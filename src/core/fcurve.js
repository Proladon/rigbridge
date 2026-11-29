// Evaluation of arbitrary Blender F-Curves as stored in a .blend (port of fcurve_eval_keyframes,
// BLI_easing and the Cycles modifier). Handles come precomputed from the file, so any handle type works.
//
// curve = { keys: [{ f, v, hl:[f,v], hr:[f,v], ipo, easing, back, amplitude, period }],
//           extend: 0 constant | 1 linear, cycles: null | { before, after, beforeCount, afterCount } }
import { bezierSegment } from './anim.js';

export const IPO = { CONSTANT: 0, LINEAR: 1, BEZIER: 2, BACK: 3, BOUNCE: 4, CIRC: 5, CUBIC: 6, ELASTIC: 7, EXPO: 8, QUAD: 9, QUART: 10, QUINT: 11, SINE: 12 };
const EASE_IN = 1, EASE_OUT = 2, EASE_IN_OUT = 3;
const CYCLES_REPEAT_OFFSET = 2, CYCLES_MIRROR = 3;

// ---- BLI_easing.cc (t: time since key, b: begin, c: change, d: duration) ----
const HALF_PI = Math.PI / 2;
const POW_MIN = 0.0009765625, POW_SCALE = 1 / (1 - 0.0009765625);

function elasticBlend(t, c, d, amplitude, s, f) {
  if (c) {
    const ts = Math.abs(s);
    f = amplitude ? f * (amplitude / Math.abs(c)) : 0;
    if (Math.abs(t * d) < ts) {
      const l = Math.abs(t * d) / ts;
      f = f * l + (1 - l);
    }
  }
  return f;
}

function elasticParams(t, c, d, amplitude, period) {
  let s, f = 1;
  if (!amplitude || amplitude < Math.abs(c)) {
    s = period / 4;
    f = elasticBlend(t, c, d, amplitude, s, f);
    amplitude = c;
  } else {
    s = (period / (2 * Math.PI)) * Math.asin(c / amplitude);
  }
  return { s, f, amplitude };
}

const elasticWave = (t, d, a, s, period) => a * 2 ** (10 * t) * Math.sin(((t * d - s) * (2 * Math.PI)) / period);

const EASE = {
  [IPO.BACK]: {
    in: (t, b, c, d, k) => { t /= d; return c * t * t * ((k.back + 1) * t - k.back) + b; },
    out: (t, b, c, d, k) => { t = t / d - 1; return c * (t * t * ((k.back + 1) * t + k.back) + 1) + b; },
    inOut: (t, b, c, d, k) => {
      const o = k.back * 1.525;
      if ((t /= d / 2) < 1) return (c / 2) * (t * t * ((o + 1) * t - o)) + b;
      t -= 2;
      return (c / 2) * (t * t * ((o + 1) * t + o) + 2) + b;
    },
    auto: 'out',
  },
  [IPO.BOUNCE]: {
    out: (t, b, c, d) => {
      t /= d;
      if (t < 1 / 2.75) return c * (7.5625 * t * t) + b;
      if (t < 2 / 2.75) { t -= 1.5 / 2.75; return c * (7.5625 * t * t + 0.75) + b; }
      if (t < 2.5 / 2.75) { t -= 2.25 / 2.75; return c * (7.5625 * t * t + 0.9375) + b; }
      t -= 2.625 / 2.75;
      return c * (7.5625 * t * t + 0.984375) + b;
    },
    in: (t, b, c, d) => c - EASE[IPO.BOUNCE].out(d - t, 0, c, d) + b,
    inOut: (t, b, c, d) => (t < d / 2
      ? EASE[IPO.BOUNCE].in(t * 2, 0, c, d) * 0.5 + b
      : EASE[IPO.BOUNCE].out(t * 2 - d, 0, c, d) * 0.5 + c * 0.5 + b),
    auto: 'out',
  },
  [IPO.CIRC]: {
    in: (t, b, c, d) => { t /= d; return -c * (Math.sqrt(1 - t * t) - 1) + b; },
    out: (t, b, c, d) => { t = t / d - 1; return c * Math.sqrt(1 - t * t) + b; },
    inOut: (t, b, c, d) => {
      if ((t /= d / 2) < 1) return (-c / 2) * (Math.sqrt(1 - t * t) - 1) + b;
      t -= 2;
      return (c / 2) * (Math.sqrt(1 - t * t) + 1) + b;
    },
    auto: 'in',
  },
  [IPO.CUBIC]: {
    in: (t, b, c, d) => { t /= d; return c * t * t * t + b; },
    out: (t, b, c, d) => { t = t / d - 1; return c * (t * t * t + 1) + b; },
    inOut: (t, b, c, d) => { if ((t /= d / 2) < 1) return (c / 2) * t * t * t + b; t -= 2; return (c / 2) * (t * t * t + 2) + b; },
    auto: 'in',
  },
  [IPO.ELASTIC]: {
    in: (t, b, c, d, k) => {
      if (t === 0) return b;
      if ((t /= d) === 1) return b + c;
      t -= 1;
      const p = k.period || d * 0.3;
      const { s, f, amplitude } = elasticParams(t, c, d, k.amplitude, p);
      return -f * elasticWave(t, d, amplitude, s, p) + b;
    },
    out: (t, b, c, d, k) => {
      if (t === 0) return b;
      if ((t /= d) === 1) return b + c;
      t = -t;
      const p = k.period || d * 0.3;
      const { s, f, amplitude } = elasticParams(t, c, d, k.amplitude, p);
      return f * elasticWave(t, d, amplitude, s, p) + c + b;
    },
    inOut: (t, b, c, d, k) => {
      if (t === 0) return b;
      if ((t /= d / 2) === 2) return b + c;
      t -= 1;
      const p = k.period || d * (0.3 * 1.5);
      const { s, f, amplitude } = elasticParams(t, c, d, k.amplitude, p);
      if (t < 0) return -0.5 * f * elasticWave(t, d, amplitude, s, p) + b;
      t = -t;
      return 0.5 * f * elasticWave(t, d, amplitude, s, p) + c + b;
    },
    auto: 'out',
  },
  [IPO.EXPO]: {
    in: (t, b, c, d) => (t === 0 ? b : c * (2 ** (10 * (t / d - 1)) - POW_MIN) * POW_SCALE + b),
    out: (t, b, c, d) => (t === 0 ? b : c * (1 - (2 ** ((-10 * t) / d) - POW_MIN) * POW_SCALE) + b),
    inOut: (t, b, c, d) => {
      d *= 0.5;
      if (t === 0) return b;
      if (t < d) return EASE[IPO.EXPO].in(t, b, c * 0.5, d);
      return EASE[IPO.EXPO].out(t - d, b + c * 0.5, c * 0.5, d);
    },
    auto: 'in',
  },
  [IPO.QUAD]: {
    in: (t, b, c, d) => { t /= d; return c * t * t + b; },
    out: (t, b, c, d) => { t /= d; return -c * t * (t - 2) + b; },
    inOut: (t, b, c, d) => { if ((t /= d / 2) < 1) return (c / 2) * t * t + b; t -= 1; return (-c / 2) * (t * (t - 2) - 1) + b; },
    auto: 'in',
  },
  [IPO.QUART]: {
    in: (t, b, c, d) => { t /= d; return c * t ** 4 + b; },
    out: (t, b, c, d) => { t = t / d - 1; return -c * (t ** 4 - 1) + b; },
    inOut: (t, b, c, d) => { if ((t /= d / 2) < 1) return (c / 2) * t ** 4 + b; t -= 2; return (-c / 2) * (t ** 4 - 2) + b; },
    auto: 'in',
  },
  [IPO.QUINT]: {
    in: (t, b, c, d) => { t /= d; return c * t ** 5 + b; },
    out: (t, b, c, d) => { t = t / d - 1; return c * (t ** 5 + 1) + b; },
    inOut: (t, b, c, d) => { if ((t /= d / 2) < 1) return (c / 2) * t ** 5 + b; t -= 2; return (c / 2) * (t ** 5 + 2) + b; },
    auto: 'in',
  },
  [IPO.SINE]: {
    in: (t, b, c, d) => -c * Math.cos((t / d) * HALF_PI) + c + b,
    out: (t, b, c, d) => c * Math.sin((t / d) * HALF_PI) + b,
    inOut: (t, b, c, d) => (-c / 2) * (Math.cos((Math.PI * t) / d) - 1) + b,
    auto: 'in',
  },
};

function ease(k, t, b, c, d) {
  const e = EASE[k.ipo];
  if (!e) return b;
  const fn = k.easing === EASE_IN ? e.in : k.easing === EASE_OUT ? e.out : k.easing === EASE_IN_OUT ? e.inOut : e[e.auto];
  return fn(t, b, c, d, k);
}

// ---- fcurve_eval_keyframes ----
function extrapolate(curve, end, neighbor, handle, t) {
  if (end.ipo === IPO.CONSTANT || curve.extend === 0) return end.v;
  if (end.ipo === IPO.LINEAR) {
    if (curve.keys.length === 1) return end.v;
    const dx = neighbor.f - end.f;
    return dx === 0 ? end.v : end.v - ((neighbor.v - end.v) / dx) * (end.f - t);
  }
  const dx = end.f - handle[0];
  return dx === 0 ? end.v : end.v - ((end.v - handle[1]) / dx) * (end.f - t);
}

function evalKeyframes(curve, t) {
  const keys = curve.keys;
  const n = keys.length;
  const first = keys[0], last = keys[n - 1];
  if (first.f >= t) return extrapolate(curve, first, keys[1], first.hl, t);
  if (last.f <= t) return extrapolate(curve, last, keys[n - 2], last.hr, t);
  let lo = 1, hi = n - 1; // first key at or after t
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].f < t) lo = mid + 1;
    else hi = mid;
  }
  const prev = keys[lo - 1], next = keys[lo];
  if (Math.abs(next.f - t) < 1e-4) return next.v;
  if (Math.abs(prev.f - t) < 1e-4) return prev.v;
  const duration = next.f - prev.f;
  if (prev.ipo === IPO.CONSTANT || duration === 0) return prev.v;
  if (prev.ipo === IPO.BEZIER) return bezierSegment([prev.f, prev.v], [...prev.hr], [...next.hl], [next.f, next.v], t);
  if (prev.ipo === IPO.LINEAR) return prev.v + ((next.v - prev.v) * (t - prev.f)) / duration;
  return ease(prev, t - prev.f, prev.v, next.v - prev.v, duration);
}

// ---- Cycles modifier (fcm_cycles_time / fcm_cycles_evaluate) ----
function cyclesTime(curve, t) {
  const c = curve.cycles;
  const first = curve.keys[0], last = curve.keys[curve.keys.length - 1];
  let side = 0, mode = 0, cycles = 0, ofs = 0;
  if (t < first.f && c.before) { side = -1; mode = c.before; cycles = c.beforeCount; ofs = first.f; }
  else if (t > last.f && c.after) { side = 1; mode = c.after; cycles = c.afterCount; ofs = last.f; }
  if (!side || !mode) return { t, offset: 0 };
  const cycdx = last.f - first.f, cycdy = last.v - first.v;
  if (cycdx === 0) return { t, offset: 0 };
  const cycle = (side * (t - ofs)) / cycdx;
  const cyct = (t - ofs) % cycdx;
  if (cycles !== 0 && cycle > cycles) return { t, offset: 0 };
  let offset = 0;
  if (mode === CYCLES_REPEAT_OFFSET) offset = (side < 0 ? Math.floor((t - ofs) / cycdx) : Math.ceil((t - ofs) / cycdx)) * cycdy;
  if (cyct === 0) {
    t = side === 1 ? last.f : first.f;
    if (mode === CYCLES_MIRROR && Math.trunc(cycle) % 2) t = side === 1 ? first.f : last.f;
  } else if (mode === CYCLES_MIRROR && Math.trunc(cycle + 1) % 2) {
    t = side < 0 ? first.f - cyct : last.f - cyct;
  } else {
    t = first.f + cyct;
  }
  if (t < first.f) t += cycdx;
  return { t, offset };
}

/** Value of a Blender F-Curve at `frame`. */
export function evalFCurve(curve, frame) {
  if (!curve.cycles) return evalKeyframes(curve, frame);
  const { t, offset } = cyclesTime(curve, frame);
  return evalKeyframes(curve, t) + offset;
}
