// Starter rigs. Coordinates are Blender armature space (Z-up, faces -Y, +X = character's left), meters.
// Left-side bones are authored once and mirrored to .R (roll negated, like Blender's Symmetrize).
import { rollFromZHint } from './bmath.js';
import { mirrorName, sortBones } from './rig.js';

const cap = (r) => ({ shape: 'capsule', r });
// box: w along local X, h along local Z, len along the bone (default: bone length), offset from the bone's mid point
const box = (w, h, len = null, offset = [0, 0, 0]) => ({ shape: 'box', w, h, len, offset });

function B(name, parent, head, tail, zHint, opts = {}) {
  return {
    name, parent, head, tail,
    roll: rollFromZHint(head, tail, zHint),
    connect: !!opts.connect,
    deform: opts.deform ?? true,
    display: opts.display ?? null,
  };
}

function withMirror(bones) {
  const out = [];
  for (const b of bones) {
    out.push(b);
    const mn = mirrorName(b.name);
    if (mn === b.name) continue;
    out.push({
      ...b,
      name: mn,
      parent: b.parent ? mirrorName(b.parent) : null,
      head: [-b.head[0], b.head[1], b.head[2]],
      tail: [-b.tail[0], b.tail[1], b.tail[2]],
      roll: -b.roll,
      display: b.display ? structuredClone(b.display) : null,
    });
  }
  return out;
}

function mirrorChains(chains) {
  const out = [];
  for (const c of chains) {
    out.push(c);
    out.push({
      ...c,
      name: mirrorName(c.name),
      upper: mirrorName(c.upper), lower: mirrorName(c.lower), end: mirrorName(c.end),
      pole: [-c.pole[0], c.pole[1], c.pole[2]],
    });
  }
  return out;
}

const BACK = [0, 1, 0], UP = [0, 0, 1], DOWN = [0, 0, -1], FWD = [0, -1, 0];

export function humanoidRig() {
  const bones = withMirror([
    B('root', null, [0, 0, 0], [0, 0.3, 0], UP, { deform: false }),
    B('hips', 'root', [0, 0.02, 0.95], [0, 0.02, 1.05], FWD, { display: box(0.3, 0.16, 0.18, [0, -0.04, 0]) }),
    B('spine', 'hips', [0, 0.02, 1.05], [0, 0.03, 1.22], FWD, { connect: true, display: cap(0.12) }),
    B('chest', 'spine', [0, 0.03, 1.22], [0, 0.04, 1.42], FWD, { connect: true, display: cap(0.14) }),
    B('neck', 'chest', [0, 0.04, 1.42], [0, 0.02, 1.53], FWD, { connect: true, display: cap(0.05) }),
    B('head', 'neck', [0, 0.02, 1.53], [0, 0.02, 1.76], FWD, { connect: true, display: cap(0.1) }),
    B('shoulder.L', 'chest', [0.03, 0.0, 1.39], [0.18, 0.04, 1.40], UP, { display: cap(0.045) }),
    B('upper_arm.L', 'shoulder.L', [0.18, 0.04, 1.40], [0.36, 0.06, 1.17], BACK, { connect: true, display: cap(0.048) }),
    B('forearm.L', 'upper_arm.L', [0.36, 0.06, 1.17], [0.52, 0.02, 0.97], BACK, { connect: true, display: cap(0.04) }),
    B('hand.L', 'forearm.L', [0.52, 0.02, 0.97], [0.58, 0.01, 0.89], BACK, { connect: true, display: box(0.03, 0.08) }),
    B('thigh.L', 'hips', [0.1, 0.02, 0.93], [0.1, -0.01, 0.52], BACK, { display: cap(0.075) }),
    B('shin.L', 'thigh.L', [0.1, -0.01, 0.52], [0.1, 0.03, 0.09], BACK, { connect: true, display: cap(0.055) }),
    B('foot.L', 'shin.L', [0.1, 0.03, 0.09], [0.1, -0.1, 0.02], DOWN, { connect: true, display: box(0.09, 0.07) }),
    B('toe.L', 'foot.L', [0.1, -0.1, 0.02], [0.1, -0.17, 0.02], DOWN, { connect: true, display: box(0.085, 0.035) }),
  ]);
  const ik = mirrorChains([
    { name: 'arm_ik.L', upper: 'upper_arm.L', lower: 'forearm.L', end: 'hand.L', pole: [0, 1, 0], pin: null, pinOn: false },
    { name: 'leg_ik.L', upper: 'thigh.L', lower: 'shin.L', end: 'foot.L', pole: [0, -1, 0], pin: 'root', pinOn: true },
  ]);
  return sortBones({ name: 'Humanoid', kind: 'humanoid', bones, ik, camera: null });
}

function fingers(hand, base) {
  const z0 = base[2] + 0.003;
  // Left hand, palm facing -X (toward the body center), fingers pointing forward (-Y), index on top.
  // Local Z of every finger bone points toward the palm, so +X rotation = curl.
  const palm = [-1, 0, 0];
  const out = [];
  const defs = [
    ['index', 0.022, -0.003, [0.04, 0.025, 0.02]],
    ['middle', 0.006, -0.006, [0.045, 0.028, 0.022]],
    ['ring', -0.01, -0.004, [0.042, 0.026, 0.02]],
    ['pinky', -0.025, 0.0, [0.032, 0.02, 0.018]],
  ];
  for (const [n, dz, dy, lens] of defs) {
    let p = [base[0], base[1] + dy, z0 + dz];
    lens.forEach((len, i) => {
      const t = [p[0], p[1] - len, p[2]];
      const name = `${n}.0${i + 1}.L`;
      const parent = i === 0 ? hand : `${n}.0${i}.L`;
      out.push(B(name, parent, p, t, palm, { connect: i > 0, display: cap(0.0085) }));
      p = t;
    });
  }
  const thumb = [[-0.002, 0.062, 0.02], [-0.012, 0.032, 0.034], [-0.018, 0.007, 0.04], [-0.021, -0.013, 0.042]]
    .map((d) => d.map((v, i) => base[i] + v));
  for (let i = 0; i < 3; i++) {
    out.push(B(`thumb.0${i + 1}.L`, i === 0 ? hand : `thumb.0${i}.L`, thumb[i], thumb[i + 1], [-0.6, 0, -0.8], { connect: i > 0, display: cap(0.01) }));
  }
  return out;
}

export function viewmodelRig() {
  const bones = withMirror([
    B('root', null, [0, 0, 0], [0, 0.1, 0], UP, { deform: false }),
    B('camera', 'root', [0, 0, 0], [0, -0.1, 0], UP, { deform: false }),
    B('weapon', 'root', [-0.12, -0.4, -0.14], [-0.12, -0.7, -0.14], UP, { display: [box(0.045, 0.075, 0.62, [0, 0.04, 0.045]), box(0.032, 0.11, 0.05, [0, -0.17, -0.03])] }),
    B('magazine', 'weapon', [-0.12, -0.48, -0.15], [-0.12, -0.5, -0.28], FWD, { display: box(0.03, 0.07) }),
    B('upper_arm.L', 'root', [0.16, -0.06, -0.24], [0.14, -0.33, -0.33], UP, { display: cap(0.045) }),
    B('forearm.L', 'upper_arm.L', [0.14, -0.33, -0.33], [0.07, -0.6, -0.22], UP, { connect: true, display: cap(0.036) }),
    B('hand.L', 'forearm.L', [0.07, -0.6, -0.22], [0.06, -0.69, -0.21], [-1, 0, 0], { connect: true, display: box(0.08, 0.028) }),
    ...fingers('hand.L', [0.06, -0.69, -0.21]),
  ]);
  const ik = mirrorChains([
    { name: 'arm_ik.L', upper: 'upper_arm.L', lower: 'forearm.L', end: 'hand.L', pole: [0.4, 0, -1], pin: 'weapon', pinOn: true },
  ]);
  return sortBones({ name: 'FPS_Viewmodel', kind: 'viewmodel', bones, ik, camera: { bone: 'camera', fov: 60 } });
}

export function emptyRig() {
  return { name: 'Armature', kind: 'custom', bones: [B('root', null, [0, 0, 0], [0, 0, 0.3], FWD)], ik: [], camera: null };
}
