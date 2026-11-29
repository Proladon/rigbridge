// RigBridge file format (*.rigbridge.json): one self-describing JSON that is both the project save file
// and the hand-off to an AI agent that rebuilds the armature + actions in Blender.
import { Vector3 } from 'three';
import { RAD, DEG, round } from './bmath.js';
import { restMatrices, sortBones } from './rig.js';
import { effectiveKeys, INTERPS } from './anim.js';

export const FORMAT = 'rigbridge';
export const VERSION = 1;
export const APP_VERSION = '0.1.0';

export const README = [
  'RigBridge export: a Blender armature (skeleton) plus keyframed actions, already in Blender coordinates. Nothing needs converting except degrees -> radians.',
  'FASTEST REBUILD: run the reference importer that ships with RigBridge (blender/rigbridge_import.py) inside Blender: import it with runpy and call build("<this file>"). It creates the armature, all actions (with NLA tracks) and, if present, the preview camera (see armature.camera.note).',
  'MANUAL REBUILD (if you write your own script):',
  '1. Create an armature object at the world origin with identity transform. In EDIT mode create bones in the listed order: edit_bone.head = head, .tail = tail, .roll = radians(roll_deg), then set .parent and .use_connect, .use_deform = deform.',
  '2. In POSE mode set every pose bone rotation_mode = "XYZ".',
  '3. For each action: create bpy.data.actions.new(name), set use_fake_user, assign it to the armature (Blender 4.4+/5.x: use action.fcurve_ensure_for_datablock(obj, data_path, index=i, group_name=bone)).',
  '   data_path = pose.bones["<bone>"].rotation_euler (values: radians(degrees in file)) or pose.bones["<bone>"].location (meters as-is); index 0/1/2 = x/y/z.',
  '4. Every key is [frame, value] or [frame, value, interpolation]. Default interpolation is BEZIER. Set handle_left_type = handle_right_type = "AUTO_CLAMPED" on every key and fcurve.auto_smoothing = "NONE".',
  '5. If action.loop is true, add a CYCLES modifier (default settings) to every F-Curve of that action BEFORE calling fcurve.update(); loop curves already end with a closing key equal to the first key.',
  '6. Then call fcurve.update() so Blender computes the handles. Unkeyed pose channels mean "rest pose" (0).',
  '7. Set scene fps = action.fps and the action frame range to [frame_start, frame_end] (action.use_frame_range = True, action.use_cyclic = loop).',
  'rest_axes / rotation_hints describe each bone\'s local axes in the rest pose, so you can reason about what a rotation does (e.g. "x+" on thigh.L swings the leg backward).',
  'ik_chains are authoring helpers only: the keyframes are complete forward-kinematics data, so no IK constraints are needed to reproduce the motion.',
];

export const CONVENTIONS = {
  coordinate_system: 'Blender armature space: right-handed, Z up, character faces -Y, +X is the character\'s LEFT side. Units: meters.',
  bones: 'head/tail/roll_deg are exactly Blender EditBone.head/.tail/.roll (roll stored in degrees). Bones are listed parents-first.',
  rotation: 'Pose bone rotation_mode="XYZ" (Blender euler, R = Rz*Ry*Rx), relative to the rest pose, in bone-local axes (local Y points head->tail). Values in DEGREES in this file.',
  location: 'Pose bone location in bone-local rest axes, meters. Connected bones have no location keys.',
  keys: '[frame, value] or [frame, value, "LINEAR"|"CONSTANT"|"BEZIER"]; default BEZIER with AUTO_CLAMPED handles and F-Curve auto_smoothing NONE.',
  loop: 'loop=true: frame_end is the same pose as frame_start; every curve has keys at both; add a CYCLES F-Curve modifier.',
};

const DIRS = [
  [new Vector3(1, 0, 0), 'left (+X)'], [new Vector3(-1, 0, 0), 'right (-X)'],
  [new Vector3(0, -1, 0), 'forward (-Y)'], [new Vector3(0, 1, 0), 'back (+Y)'],
  [new Vector3(0, 0, 1), 'up (+Z)'], [new Vector3(0, 0, -1), 'down (-Z)'],
];
function dirLabel(v) {
  const parts = DIRS.map(([d, l]) => [v.dot(d), l]).filter(([s]) => s > 0.35).sort((a, b) => b[0] - a[0]);
  return parts.map(([, l]) => l).join(' + ') || 'n/a';
}

const r = (a, d) => a.map((x) => round(x, d));

function exportKeys(keys, action, conv, digits) {
  return effectiveKeys(keys, action).map((k) => {
    const out = [round(k.f, 3), round(conv(k.v), digits)];
    if (k.i !== 'BEZIER') out.push(k.i);
    return out;
  });
}

const CAMERA_NOTE = 'Optional preview camera, vertical field of view. Without matrix: at the bone head looking along the bone (+Y) with bone +Z as up. '
  + 'With matrix (4 rows): the Blender camera object matrix (camera looks along its local -Z, +Y up) relative to the bone pose matrix, or to the armature object when bone is null. clip_start: near clip in meters.';

function cameraOut(c) {
  return {
    bone: c.bone,
    fov_deg: c.fov,
    ...(c.near != null ? { clip_start: c.near } : {}),
    ...(c.matrix ? { matrix: [0, 1, 2, 3].map((row) => [0, 1, 2, 3].map((col) => round(c.matrix[col * 4 + row], 6))) } : {}),
    note: CAMERA_NOTE,
  };
}

export function toFile(project) {
  const { rig } = project;
  const rest = restMatrices(rig);
  const bones = rig.bones.map((b) => {
    const m = rest.get(b.name);
    const ax = [0, 1, 2].map((i) => new Vector3().setFromMatrixColumn(m, i));
    return {
      name: b.name,
      parent: b.parent,
      head: r(b.head, 5),
      tail: r(b.tail, 5),
      roll_deg: round(b.roll * RAD, 4),
      connect: !!b.connect,
      deform: !!b.deform,
      length: round(new Vector3(...b.tail).distanceTo(new Vector3(...b.head)), 5),
      rest_axes: { x: r(ax[0].toArray(), 3), y: r(ax[1].toArray(), 3), z: r(ax[2].toArray(), 3) },
      rotation_hints: {
        'x+': `tail swings toward ${dirLabel(ax[2])}`,
        'y+': 'twist around the bone axis',
        'z+': `tail swings toward ${dirLabel(ax[0].clone().negate())}`,
      },
      ...(b.display ? { display: b.display } : {}),
    };
  });
  const actions = project.actions.map((a) => {
    const chans = {};
    for (const [bone, ch] of Object.entries(a.channels)) {
      const out = {};
      for (const [prop, name, conv, d] of [['loc', 'location_m', (v) => v, 5], ['rot', 'rotation_euler_deg', (v) => v * RAD, 3]]) {
        const axes = {};
        ch[prop].forEach((keys, i) => { if (keys.length) axes['xyz'[i]] = exportKeys(keys, a, conv, d); });
        if (Object.keys(axes).length) out[name] = axes;
      }
      if (Object.keys(out).length) chans[bone] = out;
    }
    return {
      name: a.name,
      fps: a.fps,
      frame_start: a.start,
      frame_end: a.end,
      loop: !!a.loop,
      notes: a.notes || '',
      markers: (a.markers || []).map((m) => ({ frame: m.frame, name: m.name })),
      ...(a.meta ? { meta: a.meta } : {}),
      bones: chans,
    };
  });
  return {
    format: FORMAT,
    version: VERSION,
    generator: `RigBridge ${APP_VERSION}`,
    exported_at: new Date().toISOString(),
    README,
    conventions: CONVENTIONS,
    armature: {
      name: rig.name,
      kind: rig.kind || 'custom',
      bone_count: bones.length,
      bones,
      ik_chains: rig.ik.map((c) => ({ name: c.name, upper: c.upper, lower: c.lower, end: c.end, pole_dir: r(c.pole, 4), pin_to: c.pinOn ? c.pin : null, pin_bone: c.pin })),
      camera: rig.camera ? cameraOut(rig.camera) : null,
    },
    actions,
  };
}

// ---------------- import (trust boundary: user-supplied file) ----------------
class FormatError extends Error {}
const fail = (msg) => { throw new FormatError(msg); };
const num = (v, what) => (typeof v === 'number' && Number.isFinite(v) ? v : fail(`${what}: 不是有效數字`));
const vec = (v, what) => (Array.isArray(v) && v.length === 3 ? v.map((x, i) => num(x, `${what}[${i}]`)) : fail(`${what}: 需要 [x, y, z]`));
const str = (v, what) => (typeof v === 'string' && v.length ? v : fail(`${what}: 需要文字`));

function cameraIn(c, names) {
  if (!c || (c.bone == null ? !Array.isArray(c.matrix) : !names.has(c.bone))) return null;
  const cam = { bone: c.bone ?? null, fov: num(c.fov_deg ?? 60, 'camera.fov_deg') };
  if (c.clip_start != null) cam.near = num(c.clip_start, 'camera.clip_start');
  if (c.matrix != null) {
    if (!Array.isArray(c.matrix) || c.matrix.length !== 4 || !c.matrix.every((r) => Array.isArray(r) && r.length === 4)) fail('camera.matrix: 需要 4x4');
    cam.matrix = [0, 1, 2, 3].flatMap((col) => [0, 1, 2, 3].map((row) => num(c.matrix[row][col], 'camera.matrix')));
  }
  return cam;
}

export function fromFile(data) {
  if (!data || data.format !== FORMAT) fail('不是 RigBridge 檔案（format 欄位不符）');
  if (data.version !== VERSION) fail(`不支援的版本 ${data.version}`);
  const A = data.armature || fail('缺少 armature');
  if (!Array.isArray(A.bones) || !A.bones.length) fail('armature.bones 為空');
  const names = new Set();
  const bones = A.bones.map((b, i) => {
    const name = str(b.name, `bones[${i}].name`);
    if (names.has(name)) fail(`骨頭名稱重複：${name}`);
    names.add(name);
    return {
      name,
      parent: b.parent == null ? null : str(b.parent, `${name}.parent`),
      head: vec(b.head, `${name}.head`),
      tail: vec(b.tail, `${name}.tail`),
      roll: num(b.roll_deg ?? 0, `${name}.roll_deg`) * DEG,
      connect: !!b.connect,
      deform: b.deform !== false,
      display: b.display && typeof b.display === 'object' ? b.display : null,
    };
  });
  for (const b of bones) if (b.parent && !names.has(b.parent)) fail(`${b.name} 的父骨 ${b.parent} 不存在`);
  const rig = sortBones({
    name: typeof A.name === 'string' ? A.name : 'Armature',
    kind: typeof A.kind === 'string' ? A.kind : 'custom',
    bones,
    ik: (Array.isArray(A.ik_chains) ? A.ik_chains : []).filter((c) => names.has(c.upper) && names.has(c.lower) && names.has(c.end)).map((c) => ({
      name: String(c.name || `${c.end}_ik`),
      upper: c.upper, lower: c.lower, end: c.end,
      pole: Array.isArray(c.pole_dir) ? vec(c.pole_dir, `${c.name}.pole_dir`) : [0, -1, 0],
      pin: names.has(c.pin_bone) ? c.pin_bone : names.has(c.pin_to) ? c.pin_to : null,
      pinOn: !!c.pin_to,
    })),
    camera: cameraIn(A.camera, names),
  });

  const actions = (Array.isArray(data.actions) ? data.actions : []).map((a, ai) => {
    const act = {
      name: str(a.name, `actions[${ai}].name`),
      fps: num(a.fps ?? 30, `${a.name}.fps`),
      start: num(a.frame_start ?? 0, `${a.name}.frame_start`),
      end: num(a.frame_end ?? 30, `${a.name}.frame_end`),
      loop: !!a.loop,
      notes: typeof a.notes === 'string' ? a.notes : '',
      markers: (Array.isArray(a.markers) ? a.markers : []).map((m) => ({ frame: num(m.frame, 'marker.frame'), name: String(m.name ?? '') })),
      channels: {},
      ...(a.meta && typeof a.meta === 'object' ? { meta: a.meta } : {}),
    };
    if (act.end <= act.start) fail(`${act.name}: frame_end 必須大於 frame_start`);
    for (const [bone, ch] of Object.entries(a.bones || {})) {
      if (!names.has(bone)) continue;
      const c = (act.channels[bone] = { rot: [[], [], []], loc: [[], [], []] });
      for (const [prop, key, conv] of [['loc', 'location_m', (v) => v], ['rot', 'rotation_euler_deg', (v) => v * DEG]]) {
        const axes = ch[key] || {};
        [...'xyz'].forEach((ax, i) => {
          const keys = Array.isArray(axes[ax]) ? axes[ax] : [];
          c[prop][i] = keys
            .map((k, ki) => {
              if (!Array.isArray(k) || k.length < 2) fail(`${act.name}/${bone}/${key}.${ax}[${ki}] 格式錯誤`);
              const interp = k[2] ?? 'BEZIER';
              if (!INTERPS.includes(interp)) fail(`未知的插值 ${interp}`);
              return { f: num(k[0], 'frame'), v: conv(num(k[1], 'value')), i: interp };
            })
            .filter((k) => !(act.loop && k.f >= act.end))
            .sort((p, q) => p.f - q.f);
        });
      }
    }
    return act;
  });
  if (!actions.length) actions.push({ name: 'action', fps: 30, start: 0, end: 30, loop: false, notes: '', markers: [], channels: {} });
  return { name: rig.name, rig, actions };
}

export { FormatError };
