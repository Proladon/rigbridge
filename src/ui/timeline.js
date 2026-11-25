// Timeline: scrub, see keys (selected bone row + all-bones summary row), drag keys to retime.
import { keyFrames, moveKeys } from '../core/anim.js';

const RULER = 22, MARK = 16, ROW = 22;

export class Timeline {
  constructor(canvas, store) {
    this.c = canvas;
    this.store = store;
    this.ctx = canvas.getContext('2d');
    new ResizeObserver(() => this.draw()).observe(canvas);
    store.on(() => this.draw());
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    this.draw();
  }

  get range() {
    const a = this.store.action;
    const pad = Math.max(2, Math.round((a.end - a.start) * 0.04));
    return [a.start - pad, a.end + pad];
  }
  fx(f) { const [a, b] = this.range; return 12 + ((f - a) / (b - a)) * (this.c.clientWidth - 24); }
  xf(x) { const [a, b] = this.range; return a + ((x - 12) / (this.c.clientWidth - 24)) * (b - a); }
  rows() {
    const s = this.store, t = s.targetBones();
    const label = !t ? '（未選骨頭）' : s.selIK ? `IK ${s.selIK}` : t.length > 1 ? `${s.sel} +${t.length - 1}` : t[0];
    return [
      { y: MARK + RULER + 4, label, bones: t ?? [], frames: t ? keyFrames(s.action, t) : [] },
      { y: MARK + RULER + 4 + ROW, label: '全部骨頭', bones: null, frames: keyFrames(s.action) },
    ];
  }

  hitKey(x, y) {
    for (const r of this.rows()) {
      if (y < r.y || y > r.y + ROW) continue;
      for (const f of r.frames) if (Math.abs(this.fx(f) - x) < 6) return { row: r, frame: f };
    }
    return null;
  }

  down(e) {
    const r = this.c.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    this.c.setPointerCapture(e.pointerId);
    const a = this.store.action;
    let hit = y > MARK + RULER ? this.hitKey(x, y) : null;
    if (hit && a.loop && hit.frame === a.end) hit = null; // closing key mirrors frame_start
    if (hit) this.drag = { ...hit, to: hit.frame };
    else { this.scrub = true; this.store.setFrame(this.clampF(this.xf(x))); }
  }
  move(e) {
    const r = this.c.getBoundingClientRect();
    const x = e.clientX - r.left;
    if (this.scrub) this.store.setFrame(this.clampF(this.xf(x)));
    else if (this.drag) { this.drag.to = this.clampF(this.xf(x)); this.draw(); }
  }
  up() {
    const s = this.store;
    if (this.drag) {
      const { frame, to, row } = this.drag;
      this.drag = null;
      if (to !== frame && !(row.bones && !row.bones.length)) s.commit(() => moveKeys(s.action, frame, to, row.bones), 'anim');
      s.setFrame(to);
    }
    this.scrub = false;
  }
  clampF(f) { const [a, b] = this.range; return Math.round(Math.min(Math.max(f, a), b)); }

  draw() {
    const c = this.c, s = this.store, a = s.action;
    const dpr = devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (c.width !== W * dpr || c.height !== H * dpr) { c.width = W * dpr; c.height = H * dpr; }
    const g = this.ctx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#16191e';
    g.fillRect(0, 0, W, H);
    // action range
    g.fillStyle = '#20252c';
    g.fillRect(this.fx(a.start), MARK, this.fx(a.end) - this.fx(a.start), H - MARK);
    // ruler
    const [r0, r1] = this.range;
    const pxPerF = (W - 24) / (r1 - r0);
    const step = [1, 2, 5, 10, 20, 50, 100].find((v) => v * pxPerF >= 28) || 100;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    for (let f = Math.ceil(r0); f <= r1; f++) {
      const x = Math.round(this.fx(f)) + 0.5;
      const major = f % step === 0;
      g.strokeStyle = major ? '#3a414c' : '#272c34';
      g.beginPath(); g.moveTo(x, MARK + (major ? 6 : 14)); g.lineTo(x, major ? H : MARK + RULER); g.stroke();
      if (major) { g.fillStyle = f >= a.start && f <= a.end ? '#9aa4b2' : '#5b6370'; g.fillText(String(f), x, MARK + 12); }
    }
    // markers
    g.textAlign = 'left';
    for (const m of a.markers || []) {
      const x = this.fx(m.frame);
      g.fillStyle = '#6cc4a1';
      g.beginPath(); g.moveTo(x - 4, 2); g.lineTo(x + 4, 2); g.lineTo(x, 9); g.fill();
      g.fillText(m.name, x + 6, 11);
    }
    // key rows
    for (const [i, row] of this.rows().entries()) {
      g.fillStyle = i === 0 ? '#1b2027' : '#181c22';
      g.fillRect(0, row.y, W, ROW - 2);
      g.fillStyle = '#6b7482';
      g.fillText(row.label, 6, row.y + 15);
      for (const f of row.frames) {
        const moving = this.drag && this.drag.row.y === row.y && this.drag.frame === f;
        const closing = a.loop && f === a.end;
        this.diamond(this.fx(moving ? this.drag.to : f), row.y + ROW / 2 - 1, i === 0 ? '#ffd166' : '#c7ced8', closing ? 0.35 : moving ? 0.6 : 1);
      }
    }
    // playhead
    const px = Math.round(this.fx(s.frame)) + 0.5;
    g.strokeStyle = '#4ea1ff';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(px, MARK); g.lineTo(px, H); g.stroke();
    g.lineWidth = 1;
    g.fillStyle = '#4ea1ff';
    g.fillRect(px - 14, MARK, 28, 15);
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.fillText(String(s.frame), px, MARK + 11);
  }

  diamond(x, y, color, alpha) {
    const g = this.ctx;
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.strokeStyle = '#0d0f12';
    g.beginPath(); g.moveTo(x, y - 6); g.lineTo(x + 6, y); g.lineTo(x, y + 6); g.lineTo(x - 6, y); g.closePath();
    g.fill(); g.stroke();
    g.globalAlpha = 1;
  }
}
