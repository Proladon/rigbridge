// .blend -> RigBridge file data (the JSON shape fromFile() validates), read straight from the file:
// one armature object's bones, every action that animates its pose bones, the scene camera and the
// meshes that follow the armature (viewport model).
//
// RigBridge curves are XYZ-euler / location keys with AUTO_CLAMPED handles. Blender actions can use
// any handles, easing, smoothing, quaternions or other euler orders, so each channel keeps its original
// keys (converted to XYZ euler where needed) and gets extra keys only where RigBridge's curve would
// deviate from Blender's evaluation by more than ROT_TOL / LOC_TOL on some whole frame (what games sample).
// Between whole frames the curve follows RigBridge's own smooth interpolation.
//
// Bone constraints (IK, Copy Rotation, Limit Rotation) are evaluated per frame and baked into the FK
// rotation keys of the bones they move; Blender IK chains also become RigBridge IK helpers.
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { FORMAT, VERSION } from './format.js';
import { curveSampler, insertKey } from './anim.js';
import { evalFCurve, IPO } from './fcurve.js';
import { DEG, RAD, eulerToQuat, quatToEuler, rollFromZHint } from './bmath.js';
import { PoseCtx } from './pose.js';
import { objectPlacement, readModel } from './blend-model.js';

const OB_ARMATURE = 25, OB_CAMERA = 11;
const BONE_CONNECTED = 1 << 4, BONE_NO_DEFORM = 1 << 12;
const ACT_FRAME_RANGE = 1 << 12, ACT_CYCLIC = 1 << 13;
const FCURVE_MUTED = 1 << 4, FCURVE_MOD_OFF = 1 << 5;
const FMODIFIER_CYCLES = 4, FMODIFIER_OFF = (1 << 0) | (1 << 3); // disabled | muted
const CONSTRAINT_OFF = (1 << 2) | (1 << 9); // invalid | muted
const SPACE_WORLD = 0, SPACE_LOCAL = 1;
const IK_TIP = 1 << 0, IK_ROT = 1 << 1, IK_POS = 1 << 5;
const ROT_QUAT = 0, ROT_AXIS_ANGLE = -1, ROT_XYZ = 1;
// Blender rotation_mode -> three.js order (Blender "XYZ" applies X first: R = Rz*Ry*Rx = three 'ZYX').
const EULER_ORDER = { 1: 'ZYX', 2: 'YZX', 3: 'ZXY', 4: 'XZY', 5: 'YXZ', 6: 'XYZ' };

export const ROT_TOL = 0.05 * DEG;
export const LOC_TOL = 5e-5;

const STR = '"((?:[^"\\\\]|\\\\.)*)"';
const PATH = new RegExp(`^pose\\.bones\\[${STR}\\]\\.(location|rotation_euler|rotation_quaternion|rotation_axis_angle|scale)$`);
const CUSTOM_PROP = new RegExp(`^(?:pose\\.bones\\[${STR}\\])?\\[${STR}\\]$`);
const unescape = (s) => s.replace(/\\(.)/g, '$1');
const escape = (s) => s.replace(/["\\]/g, '\\$&');
const roundFrame = (f) => Math.round(f * 1e4) / 1e4;
const same = (a, b) => !!a && !!b && a.offset === b.offset;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// Armature objects whose armature data is in this file (not linked from a library).
const armatureObjects = (bf) => bf.ids('OB').filter((ob) => ob.get('type') === OB_ARMATURE && ob.deref('data'));

export function listArmatures(bf) {
  return armatureObjects(bf).map((ob) => ob.idName);
}

/** Convert armature object `objectName` (default: the only/first one), its actions, camera and model. */
export function blendToFile(bf, objectName) {
  const obs = armatureObjects(bf);
  if (!obs.length) throw new Error('這個 .blend 裡沒有骨架物件');
  const ob = objectName ? obs.find((o) => o.idName === objectName) : obs[0];
  if (!ob) throw new Error(`找不到骨架物件 ${objectName}`);
  const name = ob.idName;
  const bones = readBones(bf, ob.deref('data'));
  if (!bones.length) throw new Error(`${name} 沒有骨頭`);

  const rig = { name, bones: bones.map((b) => ({ ...b, roll: b.roll_deg * DEG })), ik: [], camera: null };
  const boneLength = new Map(bones.map((b) => [b.name, new Vector3(...b.tail).distanceTo(new Vector3(...b.head))]));
  const pchans = new Map(bf.list(ob.deref('pose')?.get('chanbase')).map((pc) => [pc.get('name'), pc]));
  const scene = currentScene(bf);
  const ctx = {
    bf, ob, name, rig, pchans,
    bones: new Set(bones.map((b) => b.name)),
    rotmodes: new Map([...pchans].map(([n, pc]) => [n, pc.get('rotmode')])),
    fps: sceneFps(scene),
    warnings: new Set(),
    added: 0,
  };
  const warn = (w) => ctx.warnings.add(w);
  ctx.constraints = readConstraints(ctx, warn);
  ctx.affected = new Set(ctx.constraints.flatMap((c) => (c.kind === 'ik' ? [c.upper, c.lower] : [c.bone])));

  const active = bf.block(ob.deref('adt')?.get('action'))?.offset;
  const converted = bf.ids('AC')
    .sort((a, b) => (b.offset === active) - (a.offset === active))
    .map((act) => convertAction(act, ctx))
    .filter(Boolean);
  connectTouching(bones, converted, warn);

  const model = readModel(bf, ob, {
    bones, boneLength, warn,
    actions: converted.map(({ file, env }) => ({
      name: file.name,
      driven: (owner, path, index, fallback) => {
        const d = findDriver(bf, owner, path, index);
        return (d && evalDriver(bf, d, (id, p) => env.read(id, p, file.frame_start))) ?? fallback;
      },
    })),
  });

  return {
    data: {
      format: FORMAT,
      version: VERSION,
      generator: 'RigBridge .blend import',
      armature: { name, kind: 'custom', bones, ik_chains: ikChains(ctx), camera: readCamera(bf, scene, ob, boneLength, warn) },
      actions: converted.map((c) => c.file),
    },
    model: { ...model, actions: converted.map((c) => c.file.name) },
    warnings: [...ctx.warnings],
    addedKeys: ctx.added,
  };
}

function readBones(bf, arm) {
  const out = [];
  const walk = (list, parent) => {
    for (const b of bf.list(list)) {
      const flag = b.get('flag');
      const head = b.get('arm_head'), tail = b.get('arm_tail');
      const m = b.get('arm_mat'); // column-major: m[8..10] is the bone's Z axis
      const roll = b.has('arm_roll') ? b.get('arm_roll') : rollFromZHint(head, tail, [m[8], m[9], m[10]]);
      out.push({ name: b.get('name'), parent, head, tail, roll_deg: roll * RAD, connect: !!(flag & BONE_CONNECTED), deform: !(flag & BONE_NO_DEFORM) });
      walk(b.get('childbase'), b.get('name'));
    }
  };
  walk(arm.get('bonebase'), null);
  return out;
}

const TOUCH_TOL = 1e-4;

/**
 * Mark bones connected when Blender left "Connected" off but the head already sits on the parent's tail
 * (elbow, knee…), so they get joint handles. Only when no action keys their location: connected bones
 * have none. The head is snapped onto the tail (Blender does the same), a move under TOUCH_TOL.
 */
function connectTouching(bones, converted, warn) {
  const byName = new Map(bones.map((b) => [b.name, b]));
  const located = new Set(converted.flatMap(({ file }) => Object.keys(file.bones).filter((n) => file.bones[n].location_m)));
  const joined = [];
  for (const b of bones) {
    const p = b.parent && byName.get(b.parent);
    if (b.connect || !p || located.has(b.name)) continue;
    if (Math.hypot(...b.head.map((v, i) => v - p.tail[i])) > TOUCH_TOL) continue;
    b.connect = true;
    b.head = [...p.tail];
    joined.push(b.name);
  }
  if (joined.length) warn(`這些骨頭的頭已貼在父骨頭尾端，匯入時設為相連：${joined.join('、')}`);
}

function currentScene(bf) {
  const glob = bf.blocks.find((b) => b.code === 'GLOB');
  return (glob && bf.view(glob)?.deref('curscene')) || bf.ids('SC')[0] || null;
}

function sceneFps(scene) {
  const r = scene?.get('r');
  const fps = r ? r.get('frs_sec') / (r.get('frs_sec_base') || 1) : 0;
  return fps > 0 ? fps : 24;
}

/** The scene camera as a RigBridge preview camera (placement at save time; camera animation is not read). */
function readCamera(bf, scene, rigOb, boneLength, warn) {
  const cam = scene?.deref('camera');
  if (!cam || cam.get('type') !== OB_CAMERA) return null;
  const data = cam.deref('data');
  if (!data || data.get('type') !== 0) {
    warn('場景相機不是透視相機，未匯入');
    return null;
  }
  if (cam.deref('adt')?.get('action') || bf.list(cam.get('constraints')).length) warn('相機的動畫與約束已忽略：相機預覽用存檔當下的位置');
  const place = objectPlacement(bf, cam, rigOb, boneLength);
  // vertical field of view the way Blender fits the sensor to the scene's render aspect
  const r = scene.get('r');
  const aspect = (r.get('xsch') * r.get('xasp')) / (r.get('ysch') * r.get('yasp')) || 16 / 9;
  const half = (sensor) => Math.atan(sensor / 2 / data.get('lens'));
  const fit = data.get('sensor_fit'); // 0 auto, 1 horizontal, 2 vertical
  const fov = fit === 2 ? 2 * half(data.get('sensor_y'))
    : fit === 1 || aspect >= 1 ? 2 * Math.atan(Math.tan(half(data.get('sensor_x'))) / aspect)
      : 2 * half(data.get('sensor_x'));
  const e = place.matrix.elements;
  return {
    bone: place.bone,
    fov_deg: fov * RAD,
    clip_start: data.get('clipsta'),
    matrix: [0, 1, 2, 3].map((row) => [0, 1, 2, 3].map((col) => e[col * 4 + row])),
  };
}

// ---------------- drivers (custom-property driven values) ----------------
function findDriver(bf, owner, path, index) {
  const fc = bf.list(owner?.deref('adt')?.get('drivers')).find((f) => f.get('array_index') === index && bf.string(f.get('rna_path')) === path);
  return fc && !(fc.get('flag') & FCURVE_MUTED) && fc.deref('driver') ? fc : null;
}

/**
 * Driver value, or null when it uses something this importer cannot evaluate. Supported: Single Property
 * variables read through `read(id, rnaPath)`, Average / Sum / Min / Max, and scripted expressions that are
 * just a variable name or a number; the driver F-Curve's keys remap the result.
 */
function evalDriver(bf, fc, read) {
  const drv = fc.deref('driver');
  const vars = new Map();
  for (const v of bf.list(drv.get('variables'))) {
    const t = v.get('targets')[0];
    const val = v.get('type') === 0 ? read(bf.deref(t.get('id')), bf.string(t.get('rna_path'))) : undefined;
    if (val === undefined) return null;
    vars.set(v.get('name'), val);
  }
  const vals = [...vars.values()], expr = drv.get('expression').trim();
  const sum = vals.reduce((a, b) => a + b, 0);
  const x = [
    () => (vals.length ? sum / vals.length : 0),
    () => (vars.has(expr) ? vars.get(expr) : /^-?\d*\.?\d+$/.test(expr) ? Number(expr) : undefined),
    () => sum,
    () => (vals.length ? Math.min(...vals) : 0),
    () => (vals.length ? Math.max(...vals) : 0),
  ][drv.get('type')]?.();
  if (x === undefined) return null;
  const curve = readFCurve(bf, fc);
  return curve.keys.length ? evalFCurve(curve, x) : x;
}

// ---------------- constraints ----------------
function readConstraints(ctx, warn) {
  const { bf, ob, rig } = ctx;
  const parent = new Map(rig.bones.map((b) => [b.name, b.parent]));
  const boneTarget = (o, sub) => (same(o, ob) && ctx.bones.has(sub) ? sub : null);
  const out = [];
  for (const b of rig.bones) {
    for (const c of bf.list(ctx.pchans.get(b.name)?.get('constraints'))) {
      if (c.get('flag') & CONSTRAINT_OFF) continue;
      const d = c.deref('data'), cname = c.get('name');
      const base = { bone: b.name, influence: c.get('enforce') };
      const driver = findDriver(bf, ob, `pose.bones["${escape(b.name)}"].constraints["${escape(cname)}"].influence`, 0);
      if (driver) base.driver = driver;
      const unsupported = () => warn(`約束「${cname}」（${b.name}）不支援，已忽略`);
      switch (d?.struct.name) {
        case 'bRotLimitConstraint': {
          const order = d.get('euler_order'), mode = ctx.rotmodes.get(b.name) ?? ROT_QUAT;
          if (c.get('ownspace') !== SPACE_LOCAL || !(order === ROT_XYZ || (order === 0 && mode <= ROT_XYZ))) { unsupported(); break; }
          const flag = d.get('flag');
          out.push({ ...base, kind: 'limitRot', axes: ['x', 'y', 'z'].map((a, i) => (flag & (1 << i) ? [d.get(`${a}min`), d.get(`${a}max`)] : null)) });
          break;
        }
        case 'bKinematicConstraint': {
          const flag = d.get('flag');
          const target = boneTarget(d.deref('tar'), d.get('subtarget'));
          if (d.get('rootbone') !== 2 || !target || !parent.get(b.name) || !(flag & IK_TIP) || !(flag & IK_POS)) {
            warn(`IK「${cname}」（${b.name}）只支援目標是骨頭、鏈長 2、Use Tail 的設定，已忽略`);
            break;
          }
          if (flag & IK_ROT) warn(`IK「${cname}」（${b.name}）的旋轉對齊已忽略`);
          out.push({ ...base, kind: 'ik', upper: parent.get(b.name), lower: b.name, target, pole: boneTarget(d.deref('poletar'), d.get('polesubtarget')), poleAngle: d.get('poleangle') });
          break;
        }
        case 'bRotateLikeConstraint': {
          const target = boneTarget(d.deref('tar'), d.get('subtarget'));
          if (!target || (d.get('flag') & 0xff) !== 7 || d.get('mix_mode') !== 0 || c.get('ownspace') !== SPACE_WORLD || c.get('tarspace') !== SPACE_WORLD) { unsupported(); break; }
          out.push({ ...base, kind: 'copyRot', target });
          break;
        }
        default:
          unsupported();
      }
    }
  }
  if (out.some((c) => c.kind === 'ik') && ob.deref('pose')?.get('iksolver') === 1) warn('骨架用的是 iTaSC IK，匯入時以 Standard IK 的方式計算');
  return out;
}

/** Rotation basis of a "look-at" frame (IK_QJacobianSolver::ConstrainPoleVector): x = dir × up, y = x × dir, z = -dir. */
function lookFrame(dir, up) {
  const x = new Vector3().crossVectors(dir, up);
  if (x.lengthSq() < 1e-12) return null;
  x.normalize();
  return new Matrix4().makeBasis(x, new Vector3().crossVectors(x, dir), dir.clone().negate());
}

/**
 * Blender's standard IK on a 2-bone chain, in the solver's order: before iterating, the seed chain is turned
 * so its root->tip axis points at the target and the upper bone's (X cos(poleAngle) + Z sin(poleAngle)) axis
 * faces the pole (IK_QJacobianSolver::Solve -> ConstrainPoleVector); the solver then only bends the middle
 * joint in that plane (around the seed's bend axis) until the lower bone's tail reaches the target.
 */
function solveIK(pc, c, w) {
  const { upper, lower } = c;
  const A = pc.worldPos(upper), T = pc.worldPos(c.target);
  const qU0 = pc.worldQuat(upper), qL0 = pc.worldQuat(lower);
  const R = new Quaternion();
  if (c.pole) {
    const seed = lookFrame(pc.tailPos(lower).sub(A).normalize(), new Vector3(Math.cos(c.poleAngle), 0, Math.sin(c.poleAngle)).applyQuaternion(qU0));
    const goal = lookFrame(T.clone().sub(A).normalize(), pc.worldPos(c.pole).sub(A).normalize());
    if (seed && goal) R.setFromRotationMatrix(goal.multiply(seed.transpose()));
  }
  const B = pc.worldPos(lower).sub(A).applyQuaternion(R).add(A), C = pc.tailPos(lower).sub(A).applyQuaternion(R).add(A);
  const la = A.distanceTo(B), lb = B.distanceTo(C);
  const d = clamp(A.distanceTo(T), Math.abs(la - lb) + 1e-6, la + lb - 1e-6);
  const qU1 = R.clone().multiply(qU0), qL1 = R.clone().multiply(qL0);
  const u = A.clone().sub(B).normalize(), v = C.clone().sub(B).normalize();
  const axis = new Vector3().crossVectors(v, u);
  if (axis.lengthSq() < 1e-12) axis.set(0, 0, 1).applyQuaternion(qL1); // straight seed: bend around the lower bone's Z
  const bend = Math.acos(clamp(u.dot(v), -1, 1)) - Math.acos(clamp((la * la + lb * lb - d * d) / (2 * la * lb), -1, 1));
  const R2 = new Quaternion().setFromAxisAngle(axis.normalize(), bend);
  const C2 = B.clone().add(C.clone().sub(B).applyQuaternion(R2));
  const Q = new Quaternion().setFromUnitVectors(C2.sub(A).normalize(), T.clone().sub(A).normalize());
  const qU = Q.clone().multiply(qU1), qL = Q.clone().multiply(R2).multiply(qL1);
  pc.setWorldQuat(upper, w < 1 ? qU0.clone().slerp(qU, w) : qU);
  pc.setWorldQuat(lower, w < 1 ? qL0.clone().slerp(qL, w) : qL);
}

function applyConstraint(pc, c, w) {
  if (c.kind === 'ik') return solveIK(pc, c, w);
  if (c.kind === 'copyRot') {
    const q = pc.worldQuat(c.target);
    return pc.setWorldQuat(c.bone, w < 1 ? pc.worldQuat(c.bone).slerp(q, w) : q);
  }
  const ch = pc.ch(c.bone); // limitRot: clamp the local (basis) euler
  const rot = ch.rot.map((v, i) => (c.axes[i] ? clamp(v, c.axes[i][0], c.axes[i][1]) : v));
  pc.setLocalRot(c.bone, w < 1 ? quatToEuler(eulerToQuat(ch.rot).slerp(eulerToQuat(rot), w), ch.rot) : rot);
}

/** RigBridge IK helpers for the Blender IK chains (pole direction from the pole bone's rest position). */
function ikChains(ctx) {
  const byName = new Map(ctx.rig.bones.map((b) => [b.name, b]));
  return ctx.constraints.filter((c) => c.kind === 'ik').flatMap((c) => {
    const lower = byName.get(c.lower), tail = new Vector3(...lower.tail);
    const end = ctx.rig.bones.filter((b) => b.parent === c.lower).sort((a, b) => new Vector3(...a.head).distanceTo(tail) - new Vector3(...b.head).distanceTo(tail))[0];
    if (!end) return [];
    const mid = new Vector3(...byName.get(c.upper).head).add(tail).multiplyScalar(0.5);
    const pole = c.pole ? new Vector3(...byName.get(c.pole).head).sub(mid) : new Vector3(0, -1, 0);
    return [{ name: c.target, upper: c.upper, lower: c.lower, end: end.name, pole_dir: pole.normalize().toArray(), pin_to: null, pin_bone: null }];
  });
}

// ---------------- actions ----------------
/** F-Curves of the action's channelbag for this object (Blender 4.4+ layered actions, or legacy `curves`). */
function actionFCurves(bf, act, ctx) {
  const bags = [];
  if (act.get('strip_keyframe_data_array_num') > 0) {
    const slots = new Map(bf.derefPtrArray(act.get('slot_array'), act.get('slot_array_num') || 0)
      .map((s) => [s.get('handle'), s.get('name') ?? s.get('identifier')]));
    for (const kd of bf.derefPtrArray(act.get('strip_keyframe_data_array'), act.get('strip_keyframe_data_array_num'))) {
      for (const bag of bf.derefPtrArray(kd.get('channelbag_array'), kd.get('channelbag_array_num'))) {
        bags.push({ slot: slots.get(bag.get('slot_handle')), fcurves: bf.derefPtrArray(bag.get('fcurve_array'), bag.get('fcurve_array_num')) });
      }
    }
  } else if (act.has('curves')) {
    bags.push({ slot: null, fcurves: bf.list(act.get('curves')) });
  }
  let best = null;
  for (const bag of bags) {
    bag.channels = [];
    bag.props = [];
    for (const fc of bag.fcurves) {
      const path = bf.string(fc.get('rna_path'));
      const m = PATH.exec(path);
      const bone = m && unescape(m[1]);
      if (bone && ctx.bones.has(bone)) bag.channels.push({ fc, bone, prop: m[2], index: fc.get('array_index') });
      else if (CUSTOM_PROP.test(path)) bag.props.push({ fc, path });
    }
    if (!bag.channels.length) continue;
    if (bag.slot === `OB${ctx.name}`) return bag;
    if (!best || bag.channels.length > best.channels.length) best = bag;
  }
  return best ?? { channels: [], props: [] };
}

/** A stored F-Curve as fcurve.js evaluates it. */
export function readFCurve(bf, fc, warn = () => {}) {
  const keys = bf.derefArray(fc.get('bezt'), fc.get('totvert')).map((b) => {
    const v = b.get('vec'); // [left handle, key, right handle] x [frame, value, -]
    return { f: v[3], v: v[4], hl: [v[0], v[1]], hr: [v[6], v[7]], ipo: b.get('ipo'), easing: b.get('easing'), back: b.get('back'), amplitude: b.get('amplitude'), period: b.get('period') };
  });
  let cycles = null;
  if (!(fc.get('flag') & FCURVE_MOD_OFF)) {
    bf.list(fc.get('modifiers')).forEach((m, i) => {
      if (m.get('flag') & FMODIFIER_OFF) return;
      const d = m.get('type') === FMODIFIER_CYCLES && i === 0 ? m.deref('data') : null; // Blender only runs Cycles first in the stack
      if (d) cycles = { before: d.get('before_mode'), after: d.get('after_mode'), beforeCount: d.get('before_cycles'), afterCount: d.get('after_cycles') };
      else warn('F-Curve 修改器（Cycles 以外）已忽略');
    });
  }
  return { keys, extend: fc.get('extend'), cycles };
}

/** Rotation of a bone's curves as a function of frame, per its rotation mode (null if none are keyed). */
function rotationSampler(g, mode) {
  const src = mode === ROT_QUAT ? g.rotation_quaternion : mode === ROT_AXIS_ANGLE ? g.rotation_axis_angle : g.rotation_euler;
  if (!src) return null;
  const val = (i, f, def) => (src[i] ? evalFCurve(src[i], f) : def);
  const at = (f) => {
    if (mode === ROT_QUAT) {
      const q = new Quaternion(val(1, f, 0), val(2, f, 0), val(3, f, 0), val(0, f, 1));
      return q.lengthSq() > 1e-12 ? q.normalize() : new Quaternion();
    }
    if (mode === ROT_AXIS_ANGLE) {
      const ax = new Vector3(val(1, f, 0), val(2, f, 1), val(3, f, 0));
      return ax.lengthSq() > 1e-12 ? new Quaternion().setFromAxisAngle(ax.normalize(), val(0, f, 0)) : new Quaternion();
    }
    return new Quaternion().setFromEuler(new Euler(val(0, f, 0), val(1, f, 0), val(2, f, 0), EULER_ORDER[mode] || 'ZYX'));
  };
  return { src, at };
}

function convertAction(act, ctx) {
  const { bf } = ctx;
  const groups = new Map();
  const bag = actionFCurves(bf, act, ctx);
  for (const { fc, bone, prop, index } of bag.channels) {
    if (fc.get('flag') & FCURVE_MUTED) continue;
    if (!fc.get('totvert')) {
      if (fc.get('fpt')) ctx.warnings.add('取樣曲線（Sample Keyframes）已忽略');
      continue;
    }
    const curve = readFCurve(bf, fc, (w) => ctx.warnings.add(w));
    if (!curve.keys.length) continue;
    const g = groups.get(bone) || groups.set(bone, {}).get(bone);
    (g[prop] ||= [])[index] = curve;
  }
  if (!groups.size) return null;
  const props = new Map();
  for (const { fc, path } of bag.props) {
    if (!(fc.get('flag') & FCURVE_MUTED) && fc.get('array_index') === 0) props.set(path, readFCurve(bf, fc));
  }

  const flag = act.get('flag');
  const manual = !!(flag & ACT_FRAME_RANGE);
  let start, end;
  const keyed = new Set();
  for (const g of groups.values()) for (const c of Object.values(g).flat()) for (const k of c?.keys || []) keyed.add(roundFrame(k.f));
  if (manual) {
    start = act.get('frame_start');
    end = act.get('frame_end');
  } else {
    start = Math.floor(Math.min(...keyed));
    end = Math.ceil(Math.max(...keyed));
  }
  if (!(end > start)) end = start + 1;
  const action = { start, end, loop: manual && !!(flag & ACT_CYCLIC) };
  const samples = [start];
  for (let s = Math.floor(start) + 1; s < end; s++) samples.push(s);
  samples.push(end);
  const fit = { action, samples, ctx, name: act.idName };

  // custom property at a frame: this action's F-Curve if it animates it, else the value stored in the file
  const env = {
    read(id, path, f) {
      const m = id && CUSTOM_PROP.exec(path);
      if (!m) return undefined;
      if (same(id, ctx.ob) && props.has(path)) return evalFCurve(props.get(path), f);
      if (m[1] === undefined) return bf.idProp(id.get('properties'), unescape(m[2]));
      const pc = same(id, ctx.ob) ? ctx.pchans.get(unescape(m[1])) : null;
      return pc ? bf.idProp(pc.get('prop'), unescape(m[2])) : undefined;
    },
  };

  const poseAt = ctx.constraints.length ? posesWithConstraints(ctx, groups, env) : null;
  const inRangeFrames = (frames) => [...frames].filter((f) => f >= start && (action.loop ? f < end : f <= end));
  const out = {};
  for (const b of ctx.rig.bones) {
    const g = groups.get(b.name);
    const constrained = poseAt && ctx.affected.has(b.name);
    if (!g && !constrained) continue;
    const ch = {};
    if (g?.location) ch.location_m = axesOut(g.location.map((c) => c && fitScalar(c, LOC_TOL, fit)), 1);
    const mode = ctx.rotmodes.get(b.name) ?? ROT_QUAT;
    if (constrained) {
      const frames = new Map(inRangeFrames(keyed).map((f) => [f, 'BEZIER']));
      ch.rotation_euler_deg = axesOut(fitRotation((f) => poseAt(f).get(b.name), frames, fit), RAD);
    } else if (mode === ROT_XYZ) {
      if (g.rotation_euler) ch.rotation_euler_deg = axesOut(g.rotation_euler.map((c) => c && fitScalar(c, ROT_TOL, fit)), RAD);
    } else {
      const rot = rotationSampler(g, mode);
      if (rot) ch.rotation_euler_deg = axesOut(fitRotation(rot.at, keyedInterp(rot.src, action), fit), RAD);
    }
    if (g?.scale?.some((c) => c && c.keys.some((k) => Math.abs(k.v - 1) > 1e-6))) ctx.warnings.add('縮放（scale）動畫已忽略：RigBridge 只支援旋轉與位移');
    if (Object.keys(ch).length) out[b.name] = ch;
  }
  return {
    file: {
      name: act.idName,
      fps: ctx.fps,
      frame_start: start,
      frame_end: end,
      loop: action.loop,
      markers: bf.list(act.get('markers')).map((m) => ({ frame: m.get('frame'), name: m.get('name') })),
      bones: out,
    },
    env,
  };
}

/** Per frame: local rotations of the constraint-driven bones after evaluating FK + constraints. */
function posesWithConstraints(ctx, groups, env) {
  const { bf } = ctx;
  const rot = new Map([...groups].map(([b, g]) => [b, rotationSampler(g, ctx.rotmodes.get(b) ?? ROT_QUAT)]));
  const cache = new Map();
  return (f) => {
    if (cache.has(f)) return cache.get(f);
    const pose = {};
    for (const [b, g] of groups) {
      const q = rot.get(b)?.at(f);
      pose[b] = { rot: q ? quatToEuler(q) : [0, 0, 0], loc: [0, 1, 2].map((i) => (g.location?.[i] ? evalFCurve(g.location[i], f) : 0)) };
    }
    const pc = new PoseCtx(ctx.rig, pose);
    for (const c of ctx.constraints) {
      const w = (c.driver && evalDriver(bf, c.driver, (id, p) => env.read(id, p, f))) ?? c.influence;
      if (w > 0) applyConstraint(pc, c, Math.min(w, 1));
    }
    const res = new Map([...ctx.affected].map((b) => [b, eulerToQuat(pc.ch(b).rot)]));
    cache.set(f, res);
    return res;
  };
}

function axesOut(curves, scale) {
  const axes = {};
  curves.forEach((keys, i) => {
    if (keys?.length) axes['xyz'[i]] = keys.map((k) => (k.i === 'BEZIER' ? [k.f, k.v * scale] : [k.f, k.v * scale, k.i]));
  });
  return axes;
}

const quatAngle = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a.dot(b))));
const warnOpenLoop = (ctx, name) => ctx.warnings.add(`循環動作「${name}」有曲線頭尾不一致：RigBridge 的循環結尾一定接回開頭姿勢`);

const INTERP = { [IPO.CONSTANT]: 'CONSTANT', [IPO.LINEAR]: 'LINEAR' };
const inRange = (f, { start, end, loop }) => (loop ? f >= start && f < end : true);

/** Frames any of the curves is keyed on (within the action), CONSTANT / LINEAR where all keys there agree. */
function keyedInterp(curves, action) {
  const ipoAt = new Map();
  for (const c of curves) {
    for (const k of c?.keys || []) {
      const f = roundFrame(k.f);
      if (f < action.start || (action.loop ? f >= action.end : f > action.end)) continue;
      const i = INTERP[k.ipo] || 'BEZIER';
      ipoAt.set(f, ipoAt.has(f) && ipoAt.get(f) !== i ? 'BEZIER' : i);
    }
  }
  return ipoAt;
}

/** Keys of one curve that RigBridge evaluates within `tol` of Blender. */
function fitScalar(curve, tol, { action, samples, ctx, name }) {
  const keys = curve.keys.filter((k) => inRange(k.f, action)).map((k) => ({ f: roundFrame(k.f), v: k.v, i: INTERP[k.ipo] || 'BEZIER' }));
  if (!keys.length) keys.push({ f: action.start, v: evalFCurve(curve, action.start), i: 'BEZIER' });
  const before = keys.length;
  const ref = samples.map((s) => evalFCurve(curve, s));
  if (action.loop && Math.abs(evalFCurve(curve, action.end) - evalFCurve(curve, action.start)) > tol) warnOpenLoop(ctx, name);
  refine(action, samples, [keys], (ev) => samples.map((s, j) => Math.abs(ev[0](s) - ref[j])), tol, (f) => insertKey(keys, f, evalFCurve(curve, f)));
  ctx.added += keys.length - before;
  return keys;
}

/** A rotation (quatAt: frame -> Quaternion) as XYZ euler keys: 3 curves keyed on the same frames, starting from `ipoAt`'s frames. */
function fitRotation(quatAt, ipoAt, { action, samples, ctx, name }) {
  if (!ipoAt.size) ipoAt.set(action.start, 'BEZIER');
  const frames = [...ipoAt.keys()].sort((a, b) => a - b);
  const keys = [[], [], []];
  let prev = [0, 0, 0];
  for (const f of frames) {
    prev = quatToEuler(quatAt(f), prev);
    keys.forEach((k, a) => k.push({ f, v: prev[a], i: ipoAt.get(f) }));
  }
  const ref = samples.map(quatAt);
  if (action.loop && quatAngle(quatAt(action.start), quatAt(action.end)) > ROT_TOL) warnOpenLoop(ctx, name);
  const cq = new Quaternion();
  refine(action, samples, keys, (ev) => samples.map((s, j) => quatAngle(eulerToQuat([ev[0](s), ev[1](s), ev[2](s)], cq), ref[j])), ROT_TOL, (f, ev) => {
    const e = quatToEuler(quatAt(f), [ev[0](f), ev[1](f), ev[2](f)]);
    keys.forEach((k, a) => insertKey(k, f, e[a]));
  });
  ctx.added += keys[0].length - frames.length;
  return keys;
}

/**
 * Add keys at whole frames until every sample is within `tol` (or no free frame can help): each pass keys
 * the worst sample between every pair of neighbouring keys.
 * curves: key arrays sharing their frames; errors(evaluators) -> error per sample; insert(frame, evaluators).
 */
function refine(action, samples, curves, errors, tol, insert) {
  const { start, end, loop } = action;
  const keyed = new Set(curves[0].map((k) => k.f));
  const free = (f) => f >= start && (loop ? f < end : f <= end) && !keyed.has(f);
  for (let guard = samples.length + 1; guard > 0; guard--) {
    const ev = curves.map((keys) => curveSampler(keys, action));
    const err = errors(ev);
    const frames = curves[0].map((k) => k.f);
    const picks = [];
    let best = null, worst = tol, next = 0;
    samples.forEach((s, j) => {
      for (; next < frames.length && frames[next] <= s; next++) {
        if (best !== null) picks.push(best);
        best = null;
        worst = tol;
      }
      if (err[j] <= worst) return;
      const f = [Math.round(s), Math.floor(s), Math.ceil(s)].find(free); // samples are whole frames except a fractional start/end
      if (f !== undefined) { best = f; worst = err[j]; }
    });
    if (best !== null) picks.push(best);
    if (!picks.length) return;
    for (const f of picks) {
      insert(f, ev);
      keyed.add(f);
    }
  }
}
