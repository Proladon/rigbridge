// Procedural starting points for common game actions. Each generator samples poses
// (using world-space helpers + IK) and bakes them into ordinary editable keyframes.
import { Vector3, Quaternion } from 'three';
import { DEG, quatFromYZ, eulerToQuat, quatToEuler, v3 } from './bmath.js';
import { PoseCtx } from './pose.js';
import { newAction, insertKey, curve, forEachCurve } from './anim.js';
import { getBone } from './rig.js';

const X = new Vector3(1, 0, 0), Y = new Vector3(0, 1, 0), Z = new Vector3(0, 0, 1);
const TAU = Math.PI * 2;
const qa = (axis, ang) => new Quaternion().setFromAxisAngle(axis, ang);
const smooth = (t) => t * t * (3 - 2 * t);
const lerp = (a, b, t) => a + (b - a) * t;
const range = (start, end, step) => {
  const out = [];
  for (let f = start; f < end; f += step) out.push(f);
  return out;
};

/** Sample poseFn at frames and write keys (euler kept continuous; constant curves collapse to one key). */
function bake(rig, action, frames, poseFn, { rot = [], loc = [] }) {
  const ctx = new PoseCtx(rig);
  const samples = frames.map((f) => {
    ctx.reset();
    poseFn(ctx, f);
    return { f, pose: ctx.pose };
  });
  const has = (n) => !!getBone(rig, n);
  for (const [prop, names] of [['rot', rot], ['loc', loc]]) {
    for (const n of names.filter(has)) {
      let prev = null;
      const seq = samples.map((s) => {
        const val = s.pose[n]?.[prop] ?? [0, 0, 0];
        const e = prop === 'rot' && prev ? quatToEuler(eulerToQuat(val), prev) : [...val];
        prev = e;
        return e;
      });
      for (let a = 0; a < 3; a++) {
        const keys = curve(action, n, prop, a, true);
        samples.forEach((s, i) => insertKey(keys, s.f, seq[i][a]));
      }
    }
  }
  forEachCurve(action, (keys) => {
    if (keys.length > 1 && keys.every((k) => Math.abs(k.v - keys[0].v) < 1e-7)) keys.splice(1);
  });
  return action;
}

// ---------------- humanoid ----------------
const BODY = ['hips', 'spine', 'chest', 'neck', 'head'];
const LIMBS = ['shoulder', 'upper_arm', 'forearm', 'hand', 'thigh', 'shin', 'foot', 'toe'].flatMap((n) => [`${n}.L`, `${n}.R`]);
const HUMAN_KEYS = { rot: [...BODY, ...LIMBS], loc: ['hips'] };
const HUMAN_REQ = ['hips', 'spine', 'chest', 'thigh.L', 'shin.L', 'foot.L', 'thigh.R', 'shin.R', 'foot.R', 'upper_arm.L', 'upper_arm.R'];

function legChain(ctx, s) {
  return ctx.rig.ik.find((c) => c.end === `foot.${s}`) || { upper: `thigh.${s}`, lower: `shin.${s}`, end: `foot.${s}`, pole: [0, -1, 0] };
}

/** Ankle lift from foot pitch: heel-up pivots on the ball, toe-up pivots on the heel. */
const pitchLift = (pitch) => (pitch < 0 ? 0.13 * Math.sin(-pitch) : 0.05 * Math.sin(pitch));

function placeFoot(ctx, s, offset, pitch) {
  const rp = ctx.restPos(`foot.${s}`);
  const target = rp.add(offset);
  target.z += pitchLift(pitch);
  ctx.solveIK(legChain(ctx, s), target, qa(X, -pitch).multiply(ctx.restQuat(`foot.${s}`)));
  if (ctx.has(`toe.${s}`)) ctx.setWorldQuat(`toe.${s}`, qa(X, -Math.max(pitch, 0)).multiply(ctx.restQuat(`toe.${s}`)));
}

/** Arms from A-pose down to the body, swing forward(-)/back(+) around world X, elbows flexed. */
function arms(ctx, p, swingL, swingR, bendL, bendR) {
  for (const [s, sx, swing, bend] of [['L', 1, swingL, bendL], ['R', -1, swingR, bendR]]) {
    const ua = `upper_arm.${s}`, fa = `forearm.${s}`;
    if (!ctx.has(ua)) continue;
    ctx.rotateWorld(ua, Y, sx * p.armDown * DEG);
    ctx.rotateWorld(ua, X, swing);
    if (ctx.has(fa)) ctx.setLocalRot(fa, [-bend, 0, 0]);
  }
}

function lookAhead(ctx, pitch = 0) {
  if (ctx.has('neck')) ctx.setWorldQuat('neck', qa(X, pitch * 0.5).multiply(ctx.restQuat('neck')));
  if (ctx.has('head')) ctx.setWorldQuat('head', ctx.restQuat('head'));
}

function footTrack(p, ph) {
  const s = p.stance;
  let y, z = 0, pitch;
  if (ph < s) {
    const u = ph / s;
    y = lerp(p.yFront, p.yBack, u);
    if (u < 0.2) pitch = p.heelStrike * DEG * (1 - u / 0.2);
    else if (u > p.heelOff) pitch = -p.toeOff * DEG * ((u - p.heelOff) / (1 - p.heelOff));
    else pitch = 0;
  } else {
    const v = (ph - s) / (1 - s);
    y = lerp(p.yBack, p.yFront, 0.5 - 0.5 * Math.cos(Math.PI * v));
    z = p.stepHeight * Math.sin(Math.PI * v ** p.liftSkew);
    pitch = lerp(-p.toeOff, p.heelStrike, smooth(v)) * DEG;
  }
  return { y, z, pitch };
}

function locomotionPose(ctx, p, phi) {
  const s = p.stance;
  const peak = s >= 0.5 ? s / 2 : (s + 0.5) / 2; // highest at mid-stance (walk) or mid-flight (run)
  const hz = -p.drop + p.bob * Math.cos(TAU * (2 * phi - 2 * peak));
  const side = Math.cos(TAU * (phi - s / 2)); // +1 = weight over left foot
  const yaw = -p.hipYaw * DEG * Math.cos(TAU * phi);
  const roll = -p.hipRoll * DEG * side;
  ctx.translateWorld('hips', new Vector3(p.sway * side, 0, hz));
  ctx.rotateWorld('hips', Z, yaw);
  ctx.rotateWorld('hips', Y, roll);
  ctx.rotateWorld('spine', Y, -roll);
  ctx.rotateWorld('spine', Z, -yaw * 0.5);
  ctx.rotateWorld('spine', X, p.lean * DEG * 0.5);
  ctx.rotateWorld('chest', Z, -yaw * (0.5 + p.counter));
  ctx.rotateWorld('chest', X, p.lean * DEG * 0.5);
  lookAhead(ctx, p.lean * DEG * 0.3);
  const sw = p.armSwing * DEG * Math.cos(TAU * phi);
  const fwd = (a) => Math.max(0, -a) / (p.armSwing * DEG || 1);
  arms(ctx, p, sw, -sw, (p.elbow + p.elbowSwing * fwd(sw)) * DEG, (p.elbow + p.elbowSwing * fwd(-sw)) * DEG);
  for (const [sd, off] of [['L', 0], ['R', 0.5]]) {
    const t = footTrack(p, (phi + off) % 1);
    placeFoot(ctx, sd, new Vector3(0, t.y, t.z), t.pitch);
  }
}

function locomotion(name, p, rig) {
  const T = Math.round(p.frames);
  const action = newAction(name, { start: 0, end: T, loop: true });
  const stride = p.yBack - p.yFront;
  const speed = stride / ((p.stance * T) / action.fps);
  action.notes = `In-place ${name} cycle (${T} frames, 2 steps). Left foot contact at frame 0, right at ${T / 2}. Matching forward root-motion speed ≈ ${speed.toFixed(2)} m/s.`;
  action.markers = [{ frame: 0, name: 'contact_L' }, { frame: Math.round(T / 2), name: 'contact_R' }];
  action.meta = { in_place: true, root_motion_speed_mps: +speed.toFixed(3) };
  return bake(rig, action, range(0, T, Math.max(1, Math.round(p.keyEvery))), (ctx, f) => locomotionPose(ctx, p, f / T), HUMAN_KEYS);
}

const LOCO_PARAMS = [
  ['frames', '循環影格數', 8, 80, 1], ['keyEvery', '每幾格一個關鍵影格', 1, 10, 1],
  ['yFront', '腳前伸 (m, 負=前)', -0.6, 0, 0.01], ['yBack', '腳後蹬 (m)', 0, 0.7, 0.01],
  ['stepHeight', '抬腳高度 (m)', 0, 0.5, 0.01], ['stance', '著地比例', 0.2, 0.8, 0.01],
  ['drop', '骨盆下沉 (m)', 0, 0.2, 0.005], ['bob', '上下起伏 (m)', 0, 0.1, 0.005],
  ['sway', '左右重心 (m)', 0, 0.08, 0.005], ['hipYaw', '骨盆扭轉 (°)', 0, 20, 0.5],
  ['hipRoll', '骨盆側傾 (°)', 0, 10, 0.5], ['lean', '身體前傾 (°)', -10, 30, 0.5],
  ['counter', '胸口反向扭轉', 0, 1.5, 0.05], ['armSwing', '手臂擺幅 (°)', 0, 70, 1],
  ['armDown', '手臂下垂 (°)', 0, 60, 1], ['elbow', '手肘彎曲 (°)', 0, 120, 1],
  ['elbowSwing', '前擺時多彎 (°)', 0, 60, 1], ['heelStrike', '腳跟著地翹腳尖 (°)', 0, 40, 1],
  ['heelOff', '腳跟離地時機', 0.3, 0.95, 0.01], ['toeOff', '蹬地腳尖角度 (°)', 0, 60, 1],
  ['liftSkew', '抬腳曲線偏移', 0.3, 2, 0.05],
];

function idle(rig, p) {
  const T = Math.round(p.frames);
  const action = newAction('idle', { start: 0, end: T, loop: true, notes: `Standing idle with breathing and a slow weight shift (${T} frames).` });
  return bake(rig, action, range(0, T, Math.max(1, Math.round(p.keyEvery))), (ctx, f) => {
    const ph = TAU * (f / T);
    const a = p.amount;
    ctx.translateWorld('hips', new Vector3(0.012 * a * Math.sin(ph), 0, -p.drop + 0.003 * a * Math.sin(ph * 2)));
    ctx.rotateWorld('hips', Y, -1.2 * a * DEG * Math.sin(ph));
    ctx.rotateWorld('spine', Y, 1.2 * a * DEG * Math.sin(ph));
    ctx.rotateWorld('chest', X, -1.2 * a * DEG * Math.sin(ph * 2));
    lookAhead(ctx, 0.8 * a * DEG * Math.sin(ph * 2 + 1));
    const sw = 1.5 * a * DEG * Math.sin(ph * 2);
    arms(ctx, p, sw, sw, p.elbow * DEG, p.elbow * DEG);
    for (const sd of ['L', 'R']) placeFoot(ctx, sd, new Vector3(), 0);
  }, HUMAN_KEYS);
}

const JUMP_KEYS = [
  { f: 0, hz: 0, hy: 0, lean: 0, arms: 0, elbow: 12, ground: true, pitch: 0 },
  { f: 8, hz: -0.24, hy: 0.06, lean: 24, arms: 45, elbow: 18, ground: true, pitch: 0 },
  { f: 12, hz: 0.04, hy: -0.02, lean: -4, arms: -150, elbow: 10, ground: true, pitch: -35 },
  { f: 16, hz: 0.32, hy: 0, lean: 0, arms: -160, elbow: 20, reach: 0.66, pitch: -20 },
  { f: 20, hz: 0.42, hy: 0, lean: 4, arms: -120, elbow: 30, reach: 0.55, pitch: -5 },
  { f: 25, hz: 0.3, hy: 0, lean: 2, arms: -60, elbow: 30, reach: 0.74, pitch: -10 },
  { f: 29, hz: -0.2, hy: 0.04, lean: 18, arms: -30, elbow: 25, ground: true, pitch: 0 },
  { f: 34, hz: -0.08, hy: 0.01, lean: 8, arms: 5, elbow: 15, ground: true, pitch: 0 },
  { f: 40, hz: 0, hy: 0, lean: 0, arms: 0, elbow: 12, ground: true, pitch: 0 },
];

function jump(rig, p) {
  const scale = p.frames / 40;
  const keys = JUMP_KEYS.map((k) => ({ ...k, f: Math.round(k.f * scale), hz: k.hz * (k.hz > 0 ? p.height : p.crouch) }));
  const end = keys[keys.length - 1].f;
  const action = newAction('jump', {
    start: 0, end, loop: false,
    notes: 'In-place standing jump: anticipation crouch, takeoff, airborne tuck, landing absorb, recover. Hips location carries the vertical motion.',
    markers: [{ frame: keys[2].f, name: 'takeoff' }, { frame: keys[6].f, name: 'land' }],
  });
  const byFrame = new Map(keys.map((k) => [k.f, k]));
  return bake(rig, action, keys.map((k) => k.f), (ctx, f) => {
    const k = byFrame.get(f);
    ctx.translateWorld('hips', new Vector3(0, k.hy, k.hz));
    ctx.rotateWorld('hips', X, k.lean * 0.35 * DEG);
    ctx.rotateWorld('spine', X, k.lean * 0.35 * DEG);
    ctx.rotateWorld('chest', X, k.lean * 0.3 * DEG);
    lookAhead(ctx, -k.lean * 0.4 * DEG);
    arms(ctx, p, k.arms * DEG, k.arms * DEG, k.elbow * DEG, k.elbow * DEG);
    for (const sd of ['L', 'R']) {
      if (k.ground) placeFoot(ctx, sd, new Vector3(), k.pitch * DEG);
      else {
        const hipZ = ctx.worldPos(`thigh.${sd}`).z;
        const rp = ctx.restPos(`foot.${sd}`);
        placeFoot(ctx, sd, new Vector3(0, -0.04, hipZ - k.reach - rp.z), k.pitch * DEG);
      }
    }
  }, HUMAN_KEYS);
}

// ---------------- FPS viewmodel ----------------
// Hand placement relative to the weapon bone (weapon local: X right, Y forward/barrel, Z up).
// y = finger direction of the hand bone, z = palm normal.
const GRIPS = {
  R: { pos: [0.02, -0.07, -0.045], y: [-0.1, 0.75, 0.65], z: [-1, 0, 0] },
  L: { pos: [-0.035, 0.16, -0.035], y: [0.45, 0.85, 0.25], z: [0.75, 0, 0.66] },
};
const FINGERS = ['index', 'middle', 'ring', 'pinky'];
const VM_KEYS = {
  rot: ['weapon', 'camera', ...['upper_arm', 'forearm', 'hand'].flatMap((n) => [`${n}.L`, `${n}.R`]),
    ...[...FINGERS, 'thumb'].flatMap((f) => [1, 2, 3].flatMap((i) => [`${f}.0${i}.L`, `${f}.0${i}.R`]))],
  loc: ['weapon', 'camera'],
};
const VM_REQ = ['weapon', 'camera', 'upper_arm.L', 'forearm.L', 'hand.L', 'upper_arm.R', 'forearm.R', 'hand.R'];

function curl(ctx, s, { thumb, index, others }) {
  const seg = [0.8, 1, 0.7];
  for (const f of FINGERS) {
    const a = (f === 'index' ? index : others) * DEG;
    seg.forEach((m, i) => { if (ctx.has(`${f}.0${i + 1}.${s}`)) ctx.setLocalRot(`${f}.0${i + 1}.${s}`, [a * m, 0, 0]); });
  }
  [0.3, 0.8, 0.8].forEach((m, i) => { if (ctx.has(`thumb.0${i + 1}.${s}`)) ctx.setLocalRot(`thumb.0${i + 1}.${s}`, [thumb * DEG * m, 0, 0]); });
}

/** w/cam = { pos:[x,y,z] mm in the bone's own axes, rot:[pitch,roll,yaw] deg }. Hands follow the weapon via IK. */
function viewmodelPose(ctx, w, cam) {
  for (const [n, t] of [['weapon', w], ['camera', cam]]) {
    if (!ctx.has(n)) continue;
    ctx.translateWorld(n, v3(t.pos).multiplyScalar(0.001).applyQuaternion(ctx.restQuat(n)));
    ctx.setLocalRot(n, t.rot.map((d) => d * DEG));
  }
  const W = ctx.world('weapon'), wq = ctx.worldQuat('weapon');
  for (const s of ['L', 'R']) {
    const chain = ctx.rig.ik.find((c) => c.end === `hand.${s}`) || { upper: `upper_arm.${s}`, lower: `forearm.${s}`, end: `hand.${s}`, pole: [s === 'L' ? 0.4 : -0.4, 0, -1] };
    const g = GRIPS[s];
    ctx.solveIK(chain, v3(g.pos).applyMatrix4(W), wq.clone().multiply(quatFromYZ(v3(g.y), v3(g.z))));
  }
  curl(ctx, 'R', { thumb: 35, index: 22, others: 78 });
  curl(ctx, 'L', { thumb: 25, index: 45, others: 50 });
}

const zero = { pos: [0, 0, 0], rot: [0, 0, 0] };
const scaleT = (t, k) => ({ pos: t.pos.map((v) => v * k), rot: t.rot.map((v) => v * k) });

function vmIdle(rig, p) {
  const T = Math.round(p.frames);
  const action = newAction('vm_idle', { start: 0, end: T, loop: true, notes: 'Viewmodel idle: weapon held with slow breathing sway; hands are IK-locked to the weapon grips.' });
  return bake(rig, action, range(0, T, Math.max(1, Math.round(p.keyEvery))), (ctx, f) => {
    const ph = TAU * (f / T), a = p.amount;
    viewmodelPose(ctx,
      { pos: [1.5 * a * Math.sin(ph), 0, 2.5 * a * Math.sin(ph + 0.6)], rot: [0.4 * a * Math.sin(ph + 1), 0.3 * a * Math.sin(ph), 0.2 * a * Math.sin(ph)] },
      { pos: [0, 0, 0], rot: [0.15 * a * Math.sin(ph), 0, 0] });
  }, VM_KEYS);
}

function vmWalk(rig, p) {
  const T = Math.round(p.frames);
  const action = newAction('vm_walk', { start: 0, end: T, loop: true, notes: 'Viewmodel walk bob: figure-8 weapon sway, dips on each footfall (frame 0 and half-cycle).' });
  action.markers = [{ frame: 0, name: 'step_L' }, { frame: Math.round(T / 2), name: 'step_R' }];
  return bake(rig, action, range(0, T, Math.max(1, Math.round(p.keyEvery))), (ctx, f) => {
    const ph = TAU * (f / T), a = p.amount;
    viewmodelPose(ctx,
      { pos: [12 * a * Math.sin(ph), 4 * a * Math.cos(2 * ph), -9 * a * Math.cos(2 * ph)], rot: [0.8 * a * Math.cos(2 * ph), 1.5 * a * Math.sin(ph), 1 * a * Math.sin(ph)] },
      { pos: [0, 0, 0], rot: [0.4 * a * Math.cos(2 * ph), 0.4 * a * Math.sin(ph), 0] });
  }, VM_KEYS);
}

const FIRE_KEYS = [
  { f: 0, w: zero, c: zero },
  { f: 1, w: { pos: [0, -30, 4], rot: [5, 0.5, 0] }, c: { pos: [0, 0, 0], rot: [1.2, 0, 0] } },
  { f: 2, w: { pos: [0, -38, 6], rot: [8, 1, 0.5] }, c: { pos: [0, 0, 0], rot: [1.6, 0.2, 0] } },
  { f: 5, w: { pos: [0, -14, 2], rot: [3, 0.3, 0.2] }, c: { pos: [0, 0, 0], rot: [0.6, 0, 0] } },
  { f: 9, w: { pos: [0, 2, -1], rot: [-0.6, 0, 0] }, c: { pos: [0, 0, 0], rot: [-0.1, 0, 0] } },
  { f: 12, w: zero, c: zero },
];

function vmFire(rig, p) {
  const sc = p.frames / 12;
  const keys = FIRE_KEYS.map((k) => ({ ...k, f: Math.round(k.f * sc) }));
  const action = newAction('vm_fire', {
    start: 0, end: keys[keys.length - 1].f, loop: false,
    notes: 'Single shot recoil: weapon kicks back and muzzle-up, camera kicks, then settles with a small overshoot.',
    markers: [{ frame: 0, name: 'shot' }],
  });
  const byFrame = new Map(keys.map((k) => [k.f, k]));
  return bake(rig, action, keys.map((k) => k.f), (ctx, f) => {
    const k = byFrame.get(f);
    viewmodelPose(ctx, scaleT(k.w, p.kick), scaleT(k.c, p.kick));
  }, VM_KEYS);
}

const P = (key, label, min, max, step) => ({ key, label, min, max, step });

export const GENERATORS = {
  idle: { label: '人物：待機 Idle', requires: HUMAN_REQ, defaults: { frames: 60, keyEvery: 10, amount: 1, drop: 0.015, armDown: 32, elbow: 12 },
    params: [P('frames', '循環影格數', 20, 240, 1), P('keyEvery', '每幾格一個關鍵影格', 2, 30, 1), P('amount', '幅度', 0, 3, 0.1), P('drop', '膝蓋微彎 (m)', 0, 0.1, 0.005), P('armDown', '手臂下垂 (°)', 0, 60, 1), P('elbow', '手肘彎曲 (°)', 0, 90, 1)],
    build: idle },
  walk: { label: '人物：走路 Walk', requires: HUMAN_REQ,
    defaults: { frames: 28, keyEvery: 4, yFront: -0.28, yBack: 0.3, stepHeight: 0.11, stance: 0.6, drop: 0.045, bob: 0.02, sway: 0.025, hipYaw: 6, hipRoll: 3, lean: 3, counter: 0.5, armSwing: 18, armDown: 30, elbow: 12, elbowSwing: 15, heelStrike: 18, heelOff: 0.65, toeOff: 28, liftSkew: 1 },
    params: LOCO_PARAMS.map((a) => P(...a)), build: (rig, p) => locomotion('walk', p, rig) },
  run: { label: '人物：跑步 Run', requires: HUMAN_REQ,
    defaults: { frames: 18, keyEvery: 3, yFront: -0.25, yBack: 0.45, stepHeight: 0.28, stance: 0.38, drop: 0.09, bob: 0.035, sway: 0.015, hipYaw: 8, hipRoll: 3, lean: 12, counter: 0.6, armSwing: 40, armDown: 30, elbow: 85, elbowSwing: 15, heelStrike: 5, heelOff: 0.5, toeOff: 35, liftSkew: 0.6 },
    params: LOCO_PARAMS.map((a) => P(...a)), build: (rig, p) => locomotion('run', p, rig) },
  jump: { label: '人物：原地跳 Jump', requires: HUMAN_REQ, defaults: { frames: 40, height: 1, crouch: 1, armDown: 30 },
    params: [P('frames', '總長度 (影格)', 20, 120, 1), P('height', '跳躍高度倍率', 0, 2, 0.05), P('crouch', '蹲低倍率', 0, 1.5, 0.05), P('armDown', '手臂下垂 (°)', 0, 60, 1)],
    build: jump },
  vm_idle: { label: 'Viewmodel：持槍待機', requires: VM_REQ, defaults: { frames: 60, keyEvery: 10, amount: 1 },
    params: [P('frames', '循環影格數', 20, 240, 1), P('keyEvery', '每幾格一個關鍵影格', 2, 30, 1), P('amount', '晃動幅度', 0, 4, 0.1)], build: vmIdle },
  vm_walk: { label: 'Viewmodel：走路晃動', requires: VM_REQ, defaults: { frames: 24, keyEvery: 3, amount: 1 },
    params: [P('frames', '循環影格數 (兩步)', 8, 80, 1), P('keyEvery', '每幾格一個關鍵影格', 1, 12, 1), P('amount', '晃動幅度', 0, 3, 0.1)], build: vmWalk },
  vm_fire: { label: 'Viewmodel：開槍後座力', requires: VM_REQ, defaults: { frames: 12, kick: 1 },
    params: [P('frames', '總長度 (影格)', 6, 40, 1), P('kick', '後座力倍率', 0, 3, 0.05)], build: vmFire },
};

export function canGenerate(rig, key) {
  return GENERATORS[key].requires.every((n) => getBone(rig, n));
}

export function generate(rig, key, params = {}) {
  const g = GENERATORS[key];
  return g.build(rig, { ...g.defaults, ...params });
}
