// Rig (armature) data: plain JSON-able objects so undo/save are trivial.
// rig = { name, bones: Bone[], ik: IKChain[], camera: Camera | null }
// Camera = { bone: name|null, fov (vertical deg), near?, matrix?: column-major 4x4 (Blender camera, relative to bone pose / armature) }
// Bone = { name, parent, head:[x,y,z], tail:[x,y,z], roll (rad), connect, deform, display }
// IKChain = { name, upper, lower, end, pole:[x,y,z], pin: boneName|null, pinOn: bool }
import { Matrix4 } from 'three';
import { restMatrix } from './bmath.js';

export function restMatrices(rig) {
  const m = new Map();
  for (const b of rig.bones) m.set(b.name, restMatrix(b.head, b.tail, b.roll));
  return m;
}

export const getBone = (rig, name) => rig.bones.find((b) => b.name === name) || null;
export const boneLength = (b) => Math.hypot(b.tail[0] - b.head[0], b.tail[1] - b.head[1], b.tail[2] - b.head[2]);
export const childrenOf = (rig, name) => rig.bones.filter((b) => b.parent === name);

/** true if `anc` is `name` or one of its ancestors */
export function isAncestorOrSelf(rig, anc, name) {
  let cur = getBone(rig, name);
  while (cur) {
    if (cur.name === anc) return true;
    cur = cur.parent ? getBone(rig, cur.parent) : null;
  }
  return false;
}

export function descendants(rig, name) {
  const out = [];
  const walk = (n) => childrenOf(rig, n).forEach((c) => { out.push(c.name); walk(c.name); });
  walk(name);
  return out;
}

/** Keep parents before children (Blender needs parents to exist first; pose eval relies on it). */
export function sortBones(rig) {
  const byName = new Map(rig.bones.map((b) => [b.name, b]));
  const out = [];
  const seen = new Set();
  const visit = (b) => {
    if (seen.has(b.name)) return;
    seen.add(b.name);
    if (b.parent && byName.has(b.parent)) visit(byName.get(b.parent));
    else if (b.parent) b.parent = null;
    out.push(b);
  };
  rig.bones.forEach(visit);
  rig.bones = out;
  return rig;
}

const SIDE_PAIRS = [
  [/\.L$/, '.R'], [/\.R$/, '.L'], [/_L$/, '_R'], [/_R$/, '_L'],
  [/\.l$/, '.r'], [/\.r$/, '.l'], [/Left/, 'Right'], [/Right/, 'Left'], [/left/, 'right'], [/right/, 'left'],
];
/** Blender-style side name flip; returns the same name for center bones. */
export function mirrorName(name) {
  for (const [re, rep] of SIDE_PAIRS) if (re.test(name)) return name.replace(re, rep);
  return name;
}

export function uniqueName(rig, base) {
  if (!getBone(rig, base)) return base;
  for (let i = 1; ; i++) {
    const n = `${base}.${String(i).padStart(3, '0')}`;
    if (!getBone(rig, n)) return n;
  }
}

/** Move a bone head; keeps Blender's connected-bone rule (head == parent tail). */
export function setHead(rig, name, head) {
  const b = getBone(rig, name);
  b.head = [...head];
  if (b.connect && b.parent) {
    const p = getBone(rig, b.parent);
    p.tail = [...head];
    childrenOf(rig, p.name).forEach((c) => { if (c.connect) c.head = [...head]; });
  }
}

export function setTail(rig, name, tail) {
  const b = getBone(rig, name);
  b.tail = [...tail];
  childrenOf(rig, name).forEach((c) => { if (c.connect) c.head = [...tail]; });
}

export function setConnect(rig, name, connect) {
  const b = getBone(rig, name);
  b.connect = !!connect && !!b.parent;
  if (b.connect) b.head = [...getBone(rig, b.parent).tail];
}

/** Mirror a bone (and its descendants) to the other side, creating or updating the counterparts. Returns names touched. */
export function mirrorBones(rig, name) {
  const names = [name, ...descendants(rig, name)];
  const touched = [];
  for (const n of names) {
    const src = getBone(rig, n);
    const mn = mirrorName(n);
    if (mn === n) continue;
    const data = {
      name: mn,
      parent: src.parent ? mirrorName(src.parent) : null,
      head: [-src.head[0], src.head[1], src.head[2]],
      tail: [-src.tail[0], src.tail[1], src.tail[2]],
      roll: -src.roll,
      connect: src.connect,
      deform: src.deform,
      display: src.display ? JSON.parse(JSON.stringify(src.display)) : null,
    };
    if (data.parent && !getBone(rig, data.parent)) data.parent = src.parent;
    const existing = getBone(rig, mn);
    if (existing) Object.assign(existing, data);
    else rig.bones.push(data);
    touched.push(mn);
  }
  sortBones(rig);
  return touched;
}

export function validateChain(rig, c) {
  const up = getBone(rig, c.upper), lo = getBone(rig, c.lower), en = getBone(rig, c.end);
  return !!(up && lo && en && lo.parent === up.name && en.parent === lo.name);
}

export function chainOf(rig, boneName) {
  return rig.ik.find((c) => c.upper === boneName || c.lower === boneName || c.end === boneName) || null;
}

export const inverseRest = (rest) => {
  const m = new Map();
  for (const [k, v] of rest) m.set(k, new Matrix4().copy(v).invert());
  return m;
};
