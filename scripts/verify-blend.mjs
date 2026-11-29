// Checks the .blend importer against Blender itself: tests/blend_fixture.py builds a .blend (plain and
// zstd-compressed) plus Blender's own evaluation; this imports the .blend like the app does and compares
// bones, rest matrices, F-Curve values, pose matrices (incl. baked IK), the skinned / bone-parented model,
// the mask modifier and the camera. The camera is also rebuilt through blender/rigbridge_import.py.
// Set BLENDER to the executable.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Matrix4, Vector3 } from 'three';
import { readBlend } from '../src/core/blendfile.js';
import { blendToFile, listArmatures, readFCurve } from '../src/core/blend-import.js';
import { evalFCurve } from '../src/core/fcurve.js';
import { fromFile, toFile } from '../src/core/format.js';
import { evaluatePose } from '../src/core/anim.js';
import { computeWorld } from '../src/core/pose.js';
import { restMatrices } from '../src/core/rig.js';

const blender = process.env.BLENDER || 'blender';
mkdirSync('tests/out', { recursive: true });

// three.js elements are column-major, Blender rows are row-major
const matDiff = (rows, el) => Math.max(...rows.flatMap((row, r) => row.map((v, c) => Math.abs(v - el[c * 4 + r]))));
const vecDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const CONSTRAINED = ['ik_upper', 'ik_lower', 'ik_end'];

let ok = true;
const check = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); ok &&= cond; };

function runBlender(args, marker) {
  const r = spawnSync(blender, ['--background', '--factory-startup', ...args], { encoding: 'utf-8' });
  if (r.error) {
    console.error(`無法執行 Blender（${blender}）：${r.error.message}。請設定 BLENDER 環境變數。`);
    process.exit(2);
  }
  if (!r.stdout.includes(marker)) {
    console.error(r.stdout + r.stderr);
    process.exit(1);
  }
}

/** Mesh vertices as the viewport deforms them (armature-space), for pose W. */
function deformed(mesh, W, rest) {
  const out = [], v = new Vector3(), t = new Vector3(), acc = new Vector3();
  const D = mesh.skin?.bones.map((b) => W.get(b).clone().multiply(rest.get(b).clone().invert()));
  const R = mesh.skin ? null : (mesh.bone ? W.get(mesh.bone).clone() : new Matrix4()).multiply(new Matrix4().fromArray(mesh.matrix));
  for (let i = 0; i < mesh.positions.length / 3; i++) {
    v.fromArray(mesh.positions, i * 3);
    if (!D) { out.push(v.clone().applyMatrix4(R).toArray()); continue; }
    acc.set(0, 0, 0);
    for (let k = 0; k < 4; k++) {
      const w = mesh.skin.weight[i * 4 + k], bi = mesh.skin.index[i * 4 + k];
      if (w) acc.addScaledVector(bi < D.length ? t.copy(v).applyMatrix4(D[bi]) : t.copy(v), w);
    }
    out.push(acc.toArray());
  }
  return out;
}

for (const variant of ['plain', 'zstd']) {
  const blend = `tests/out/fixture_${variant}.blend`, expPath = `tests/out/fixture_${variant}.expected.json`;
  runBlender(['--python', 'tests/blend_fixture.py', '--', blend, expPath, ...(variant === 'zstd' ? ['--compress'] : [])], 'FIXTURE written');
  const exp = JSON.parse(readFileSync(expPath, 'utf-8'));
  console.log(`--- ${variant} ---`);

  const bf = await readBlend(readFileSync(blend));
  check(JSON.stringify(listArmatures(bf).sort()) === JSON.stringify([...exp.armatures].sort()), `armatures: ${listArmatures(bf).join(', ')}`);
  const { data, model, warnings, addedKeys } = blendToFile(bf, 'Hero');
  console.log(`     warnings: ${warnings.join(' | ') || '-'}; added keys: ${addedKeys}`);
  check(warnings.some((w) => w.includes('scale')), 'scale animation reported as ignored');
  check(warnings.some((w) => w.includes('unrepresentable')), 'loop that does not close reported');
  check(warnings.length === 2, 'no other warnings');
  const project = fromFile(JSON.parse(JSON.stringify(data)));

  let boneErr = 0, boneOk = Object.keys(exp.bones).length === project.rig.bones.length;
  for (const b of project.rig.bones) {
    const e = exp.bones[b.name];
    if (!e || e.parent !== b.parent || e.connect !== b.connect || e.deform !== b.deform) { boneOk = false; continue; }
    boneErr = Math.max(boneErr, vecDiff(e.head, b.head), vecDiff(e.tail, b.tail));
  }
  check(boneOk && boneErr < 1e-5, `bones: ${project.rig.bones.length}, names/parents/connect/deform match, head/tail diff ${boneErr.toExponential(1)}`);

  const rest = restMatrices(project.rig);
  const restErr = Math.max(...Object.entries(exp.rest).map(([n, m]) => matDiff(m, rest.get(n).elements)));
  check(restErr < 1e-5, `rest matrix diff ${restErr.toExponential(1)}`);

  check(project.actions[0].name === 'exact', 'active action first');
  const exactKeys = Object.entries(data.actions.find((a) => a.name === 'exact').bones).filter(([b]) => !CONSTRAINED.includes(b))
    .flatMap(([, ch]) => Object.values(ch).flatMap((axes) => Object.values(axes))).reduce((n, keys) => n + keys.length, 0);
  check(exactKeys === 16, `exact action keeps Blender's 16 keys (got ${exactKeys})`);
  const chain = project.rig.ik[0];
  check(project.rig.ik.length === 1 && chain.upper === 'ik_upper' && chain.lower === 'ik_lower' && chain.end === 'ik_end' && chain.pole[1] > 0.9,
    `Blender IK became a RigBridge IK chain (${project.rig.ik.map((c) => `${c.upper}>${c.lower}>${c.end}`).join(', ')})`);

  // Every stored F-Curve evaluated by fcurve.js vs Blender's FCurve.evaluate() at quarter frames.
  const stored = new Map();
  for (const act of bf.ids('AC')) {
    for (const kd of bf.derefPtrArray(act.get('strip_keyframe_data_array'), act.get('strip_keyframe_data_array_num'))) {
      for (const bag of bf.derefPtrArray(kd.get('channelbag_array'), kd.get('channelbag_array_num'))) {
        for (const fc of bf.derefPtrArray(bag.get('fcurve_array'), bag.get('fcurve_array_num'))) {
          stored.set(`${act.idName}|${bf.string(fc.get('rna_path'))}|${fc.get('array_index')}`, readFCurve(bf, fc));
        }
      }
    }
  }
  let evalErr = 0, evalWhere = null, evalCount = 0;
  for (const ea of exp.actions) {
    for (const c of ea.curves) {
      const curve = stored.get(`${ea.name}|${c.path}|${c.index}`);
      evalCount++;
      for (const [f, v] of c.values) {
        const d = Math.abs(evalFCurve(curve, f) - v);
        if (d > evalErr) { evalErr = d; evalWhere = `${ea.name} ${c.path}[${c.index}] @ ${f}`; }
      }
    }
  }
  check(evalCount === stored.size && evalErr < 1e-4, `F-Curve evaluation (${evalCount} curves) max diff ${evalErr.toExponential(1)} (worst ${evalWhere})`);

  const cam = project.rig.camera;
  check(cam?.bone === 'head' && Math.abs(cam.fov - exp.camera_fov) < 1e-3 && Math.abs(cam.near - 0.2) < 1e-6, `camera on bone ${cam?.bone}, vertical FOV ${cam?.fov.toFixed(3)} vs Blender ${exp.camera_fov.toFixed(3)}`);
  let meshErr = 0, camErr = 0, maskOk = true;
  const meshByName = Object.fromEntries(model.meshes.map((m) => [m.name, m]));
  check(meshByName.Tube?.skin && meshByName.Knob?.bone === 'ik_end' && model.meshes.length === 2, `model: ${model.meshes.map((m) => `${m.name}(${m.skin ? 'skinned' : `bone ${m.bone}`})`).join(', ')}`);

  for (const ea of exp.actions) {
    if (ea.name === 'unrepresentable') continue;
    const a = project.actions.find((x) => x.name === ea.name);
    if (!a) { check(false, `action ${ea.name} imported`); continue; }
    // Imported curves match Blender on whole frames; only directly representable curves also between them
    // (constraint results are baked on whole frames).
    const exact = ea.name === 'exact' || ea.name === 'muted';
    const tolOf = (name) => (exact && !CONSTRAINED.includes(name) ? 1e-4 : 2e-3);
    let worst = 0, where = null, worstTol = 1;
    for (const fr of ea.frames) {
      if (!exact && fr.frame % 1) continue;
      const W = computeWorld(project.rig, evaluatePose(a, fr.frame), rest);
      for (const [name, m] of Object.entries(fr.bones)) {
        if (fr.frame % 1 && CONSTRAINED.includes(name)) continue;
        const d = matDiff(m, W.get(name).elements);
        if (d / tolOf(name) > worst / worstTol) { worst = d; worstTol = tolOf(name); where = `${name} @ ${fr.frame}`; }
      }
      if (!fr.meshes) continue;
      camErr = Math.max(camErr, matDiff(fr.camera, W.get(cam.bone).clone().multiply(new Matrix4().fromArray(cam.matrix)).elements));
      for (const [name, e] of Object.entries(fr.meshes)) {
        const mesh = meshByName[name];
        const masked = !!mesh.mask && mesh.maskActions.has(a.name);
        if (masked) { // Blender drops the masked-out vertices; the kept ones are the ones the masked faces use
          maskOk &&= new Set(mesh.mask.index).size === e.count;
          continue;
        }
        maskOk &&= e.count === mesh.positions.length / 3;
        const ours = deformed(mesh, W, rest);
        e.positions.forEach((p, i) => { meshErr = Math.max(meshErr, vecDiff(p, ours[i])); });
      }
    }
    check(worst < worstTol, `action ${ea.name.padEnd(8)} ${a.start}-${a.end}${a.loop ? ' loop' : ''}: pose matrix diff ${worst.toExponential(1)} (limit ${worstTol}) on ${exact ? 'half' : 'whole'} frames (worst ${where})`);
  }
  check(meshErr < 2e-3, `skinned + bone-parented mesh vertices vs Blender: max diff ${meshErr.toExponential(1)}`);
  check(maskOk && meshByName.Tube.maskActions.has('ik') && !meshByName.Tube.maskActions.has('ik_off'), 'mask modifier follows its driver per action (vertex counts match Blender)');
  check(camErr < 2e-3, `camera matrix vs Blender: max diff ${camErr.toExponential(1)}`);

  // the camera survives export -> blender/rigbridge_import.py
  const json = `tests/out/fixture_${variant}.rigbridge.json`, rtPath = `tests/out/fixture_${variant}.roundtrip.json`;
  writeFileSync(json, JSON.stringify(toFile(project)));
  runBlender(['--python', 'tests/blend_roundtrip.py', '--', 'blender/rigbridge_import.py', json, rtPath], 'ROUNDTRIP written');
  const rt = JSON.parse(readFileSync(rtPath, 'utf-8'));
  const want = rest.get(cam.bone).clone().multiply(new Matrix4().fromArray(cam.matrix));
  check(matDiff(rt.matrix, want.elements) < 1e-4 && Math.abs(rt.fov - cam.fov) < 1e-3 && Math.abs(rt.clip_start - cam.near) < 1e-6,
    `camera rebuilt by rigbridge_import.py: matrix diff ${matDiff(rt.matrix, want.elements).toExponential(1)}, FOV ${rt.fov.toFixed(3)}`);
}
console.log('RESULT', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
