// Keyframe animation that evaluates exactly like Blender F-Curves with
// AUTO_CLAMPED handles, auto_smoothing='NONE', constant extrapolation and,
// for looping actions, a default CYCLES modifier (cycle-aware handles).
//
// action = { name, fps, start, end, loop, notes, markers:[{frame,name}],
//            channels: { [bone]: { rot:[keys,keys,keys], loc:[keys,keys,keys] } } }
// key = { f, v, i }  i: 'BEZIER' | 'LINEAR' | 'CONSTANT'; rot values in radians, loc in meters.

export const INTERPS = ['BEZIER', 'LINEAR', 'CONSTANT'];
export const PROPS = ['rot', 'loc'];

export function newAction(name, opts = {}) {
  return { name, fps: 30, start: 0, end: 30, loop: false, notes: '', markers: [], channels: {}, ...opts };
}

export function curve(action, bone, prop, axis, create = false) {
  let ch = action.channels[bone];
  if (!ch) {
    if (!create) return null;
    ch = action.channels[bone] = { rot: [[], [], []], loc: [[], [], []] };
  }
  return ch[prop][axis];
}

/** Loop actions treat frame_end as frame_start (same pose). */
export const normFrame = (action, f) => (action.loop && f === action.end ? action.start : f);

export function insertKey(keys, f, v, interp) {
  const k = keys.find((k) => k.f === f);
  if (k) {
    k.v = v;
    if (interp) k.i = interp;
    return;
  }
  keys.push({ f, v, i: interp || 'BEZIER' });
  keys.sort((a, b) => a.f - b.f);
}

export function removeKey(keys, f) {
  const i = keys.findIndex((k) => k.f === f);
  if (i >= 0) keys.splice(i, 1);
  return i >= 0;
}

export function forEachCurve(action, fn) {
  for (const [bone, ch] of Object.entries(action.channels)) {
    for (const prop of PROPS) ch[prop].forEach((keys, axis) => fn(keys, bone, prop, axis));
  }
}

/** Sorted unique key frames (of one bone, or all bones). Loop actions also show the closing key at `end`. */
export function keyFrames(action, bones = null) {
  const s = new Set();
  forEachCurve(action, (keys, b) => {
    if (bones && !bones.includes(b)) return;
    for (const k of keys) s.add(k.f);
  });
  if (action.loop && s.size) s.add(action.end);
  return [...s].sort((a, b) => a - b);
}

/** Drop empty curves/channels so exports stay small. */
export function pruneEmpty(action) {
  for (const [bone, ch] of Object.entries(action.channels)) {
    if (!PROPS.some((p) => ch[p].some((k) => k.length))) delete action.channels[bone];
  }
}

/**
 * Keys as they are written to Blender. For loop actions: keys inside [start, end),
 * a key at `start` (copied from the first key if missing) and a closing key at `end` equal to it.
 */
export function effectiveKeys(keys, action) {
  if (!action.loop) return keys;
  const inner = keys.filter((k) => k.f >= action.start && k.f < action.end);
  if (!inner.length) return inner;
  const out = inner.map((k) => ({ ...k }));
  if (out[0].f !== action.start) out.unshift({ f: action.start, v: out[0].v, i: out[0].i });
  out.push({ f: action.end, v: out[0].v, i: out[0].i });
  return out;
}

// --- Blender calchandleNurb_intern() for F-Curves (HD_AUTO_ANIM, smoothing NONE) ---
function calcHandle(k, prev, next) {
  const p2x = k.f, p2y = k.v;
  let p1x, p1y, p3x, p3y;
  if (!prev) {
    p3x = next.f; p3y = next.v;
    p1x = 2 * p2x - p3x; p1y = 2 * p2y - p3y;
  } else {
    p1x = prev.f; p1y = prev.v;
  }
  if (!next) {
    p3x = 2 * p2x - p1x; p3y = 2 * p2y - p1y;
  } else {
    p3x = next.f; p3y = next.v;
  }
  const dax = p2x - p1x, day = p2y - p1y, dbx = p3x - p2x, dby = p3y - p2y;
  let lenA = dax, lenB = dbx;
  if (lenA === 0) lenA = 1;
  if (lenB === 0) lenB = 1;
  const tx = dbx / lenB + dax / lenA;
  const ty = dby / lenB + day / lenA;
  const len = tx * 2.5614;
  const hl = [p2x, p2y], hr = [p2x, p2y];
  let locked = false;
  if (len !== 0) {
    let leftV = false, rightV = false;
    if (lenA > 5 * lenB) lenA = 5 * lenB;
    if (lenB > 5 * lenA) lenB = 5 * lenA;
    const a = lenA / len;
    hl[0] = p2x - tx * a; hl[1] = p2y - ty * a;
    if (next && prev) {
      const y1 = prev.v - k.v, y2 = next.v - k.v;
      if ((y1 <= 0 && y2 <= 0) || (y1 >= 0 && y2 >= 0)) { hl[1] = k.v; locked = true; }
      else if (y1 <= 0) { if (prev.v > hl[1]) { hl[1] = prev.v; leftV = true; } }
      else if (prev.v < hl[1]) { hl[1] = prev.v; leftV = true; }
    }
    const b = lenB / len;
    hr[0] = p2x + tx * b; hr[1] = p2y + ty * b;
    if (next && prev) {
      const y1 = prev.v - k.v, y2 = next.v - k.v;
      if ((y1 <= 0 && y2 <= 0) || (y1 >= 0 && y2 >= 0)) { hr[1] = k.v; locked = true; }
      else if (y1 <= 0) { if (next.v < hr[1]) { hr[1] = next.v; rightV = true; } }
      else if (next.v > hr[1]) { hr[1] = next.v; rightV = true; }
    }
    if (leftV || rightV) {
      const h1x = hl[0] - p2x, h2x = p2x - hr[0];
      if (leftV) hr[1] = p2y + ((p2y - hl[1]) / h1x) * h2x;
      else hl[1] = p2y + ((p2y - hr[1]) / h2x) * h1x;
    }
  }
  return { hl, hr, locked };
}

/** Port of BKE_fcurve_handles_recalc() for all-auto-clamped keys. */
export function computeHandles(keys, cyclic) {
  const n = keys.length;
  if (n < 2) return keys.map((k) => ({ hl: [k.f, k.v], hr: [k.f, k.v] }));
  const first = keys[0], last = keys[n - 1];
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const prev = i > 0 ? keys[i - 1]
      : cyclic ? { f: keys[n - 2].f + (first.f - last.f), v: keys[n - 2].v + (first.v - last.v) } : null;
    const next = i < n - 1 ? keys[i + 1]
      : cyclic ? { f: keys[1].f + (last.f - first.f), v: keys[1].v + (last.v - first.v) } : null;
    const h = calcHandle(keys[i], prev, next);
    if (!cyclic && (i === 0 || i === n - 1)) h.hl[1] = h.hr[1] = keys[i].v;
    out[i] = h;
  }
  if (cyclic && (out[0].locked || out[n - 1].locked)) {
    for (const i of [0, n - 1]) out[i].hl[1] = out[i].hr[1] = keys[i].v;
  }
  return out;
}

function correctBezpart(v1, v2, v3, v4) {
  const h1 = [v1[0] - v2[0], v1[1] - v2[1]];
  const h2 = [v4[0] - v3[0], v4[1] - v3[1]];
  const len = v4[0] - v1[0], len1 = Math.abs(h1[0]), len2 = Math.abs(h2[0]);
  if (len1 + len2 === 0) return;
  if (len1 > len) { const f = len / len1; v2[0] = v1[0] - f * h1[0]; v2[1] = v1[1] - f * h1[1]; }
  if (len2 > len) { const f = len / len2; v3[0] = v4[0] - f * h2[0]; v3[1] = v4[1] - f * h2[1]; }
}

const cubic = (a, b, c, d, t) => {
  const u = 1 - t;
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
};

/** Blender's bezier F-Curve segment: key v1, its right handle v2, the next key's left handle v3, key v4 ([frame, value] each; modified). */
export function bezierSegment(v1, v2, v3, v4, frame) {
  const eps = 1.1920929e-7;
  if (Math.abs(v1[1] - v4[1]) < eps && Math.abs(v2[1] - v3[1]) < eps && Math.abs(v3[1] - v4[1]) < eps) return v1[1];
  correctBezpart(v1, v2, v3, v4);
  let lo = 0, hi = 1;
  for (let it = 0; it < 48; it++) {
    const mid = (lo + hi) / 2;
    if (cubic(v1[0], v2[0], v3[0], v4[0], mid) < frame) lo = mid;
    else hi = mid;
  }
  return cubic(v1[1], v2[1], v3[1], v4[1], (lo + hi) / 2);
}

const bezierValue = (k0, h0, k1, h1, frame) => bezierSegment([k0.f, k0.v], [...h0.hr], [...h1.hl], [k1.f, k1.v], frame);

/** Evaluate already-effective keys like Blender (constant extrapolation, cyclic wrap if loop). */
export function evalKeys(keys, frame, cyclic, handles = null) {
  const n = keys.length;
  if (!n) return null;
  if (n === 1) return keys[0].v;
  const first = keys[0], last = keys[n - 1];
  if (cyclic && (frame < first.f || frame > last.f)) {
    const p = last.f - first.f;
    frame = first.f + ((((frame - first.f) % p) + p) % p);
  }
  if (frame <= first.f) return first.v;
  if (frame >= last.f) return last.v;
  let i = 0, hi = n - 2; // last key at or before `frame`
  while (i < hi) {
    const mid = (i + hi + 1) >> 1;
    if (keys[mid].f <= frame) i = mid;
    else hi = mid - 1;
  }
  const k0 = keys[i], k1 = keys[i + 1];
  if (frame === k0.f) return k0.v;
  if (k0.i === 'CONSTANT') return k0.v;
  if (k0.i === 'LINEAR') return k0.v + ((k1.v - k0.v) * (frame - k0.f)) / (k1.f - k0.f);
  const h = handles || computeHandles(keys, cyclic);
  return bezierValue(k0, h[i], k1, h[i + 1], frame);
}

export function evalCurve(keys, frame, action) {
  const eff = effectiveKeys(keys, action);
  return evalKeys(eff, frame, action.loop && eff.length >= 2);
}

/** evalCurve() for many frames of the keys as they are now (handles computed once). */
export function curveSampler(keys, action) {
  const eff = effectiveKeys(keys, action).slice();
  const cyclic = action.loop && eff.length >= 2;
  const handles = eff.length >= 2 ? computeHandles(eff, cyclic) : null;
  return (frame) => evalKeys(eff, frame, cyclic, handles);
}

/** Pose = { [bone]: { rot:[x,y,z], loc:[x,y,z] } } — unkeyed channels are 0 (rest). */
export function evaluatePose(action, frame) {
  const pose = {};
  if (!action) return pose;
  for (const [bone, ch] of Object.entries(action.channels)) {
    const p = { rot: [0, 0, 0], loc: [0, 0, 0] };
    for (const prop of PROPS) {
      for (let a = 0; a < 3; a++) {
        const v = evalCurve(ch[prop][a], frame, action);
        if (v !== null) p[prop][a] = v;
      }
    }
    pose[bone] = p;
  }
  return pose;
}

/** Key the given bones' current pose values at `frame`. */
export function keyPose(action, pose, bones, frame, { loc = true } = {}) {
  const f = normFrame(action, frame);
  for (const b of bones) {
    const p = pose[b] || { rot: [0, 0, 0], loc: [0, 0, 0] };
    for (let a = 0; a < 3; a++) {
      insertKey(curve(action, b, 'rot', a, true), f, p.rot[a]);
      if (loc) insertKey(curve(action, b, 'loc', a, true), f, p.loc[a]);
    }
  }
}

export function deleteKeysAt(action, frame, bones = null) {
  const f = normFrame(action, frame);
  let n = 0;
  forEachCurve(action, (keys, b) => {
    if (!bones || bones.includes(b)) n += removeKey(keys, f) ? 1 : 0;
  });
  pruneEmpty(action);
  return n;
}

/** Shift the picked keys ([{ frame, bones|null }]) together by `delta` frames. Unpicked keys where they land are replaced. */
export function shiftKeys(action, picks, delta) {
  if (!delta) return;
  forEachCurve(action, (keys, b) => {
    const moving = keys.filter((k) => picks.some((p) => normFrame(action, p.frame) === k.f && (!p.bones || p.bones.includes(b))));
    if (!moving.length) return;
    for (const k of moving) k.f = normFrame(action, k.f + delta);
    const landed = new Map(moving.map((k) => [k.f, k])); // two keys landing on one frame (loop end -> start): last wins
    const kept = keys.filter((k) => !moving.includes(k) && !landed.has(k.f));
    keys.splice(0, keys.length, ...kept, ...landed.values());
    keys.sort((a, c) => a.f - c.f);
  });
}

export function setInterpAt(action, frame, interp, bones = null) {
  const f = normFrame(action, frame);
  forEachCurve(action, (keys, b) => {
    if (bones && !bones.includes(b)) return;
    for (const k of keys) if (k.f === f) k.i = interp;
  });
}
