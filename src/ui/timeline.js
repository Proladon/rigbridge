// Timeline: scrub on the ruler; in the key rows (selected bones + all-bones summary) click / Shift+click / box-drag
// to select keys, drag selected keys to retime them together, Delete removes them.
import { keyFrames, shiftKeys, deleteKeysAt, normFrame } from '../core/anim.js';

const RULER = 22, MARK = 16, ROW = 22;
const keyId = (row, f) => `${row}:${f}`;
const parseId = (k) => k.split(':').map(Number);

export class Timeline {
  constructor(canvas, store) {
    this.c = canvas;
    this.store = store;
    this.ctx = canvas.getContext('2d');
    this.keySel = new Set(); // selected keys as `${rowIndex}:${frame}`
    new ResizeObserver(() => this.draw()).observe(canvas);
    store.on(() => { this.syncSel(); this.draw(); });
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
  /** Loop actions show a closing key at `end` that mirrors frame_start; it can't be selected on its own. */
  closing(f) { const a = this.store.action; return a.loop && f === a.end; }

  /** Drop selected keys that no longer exist; a changed action or bone selection changes what the rows mean. */
  syncSel() {
    const s = this.store, bones = s.targetBones()?.join('|') ?? '';
    if (s.actionIdx !== this._actionIdx) this.keySel.clear();
    this._actionIdx = s.actionIdx;
    const bonesChanged = bones !== this._bones;
    this._bones = bones;
    const rows = this.rows();
    for (const k of [...this.keySel]) {
      const [i, f] = parseId(k);
      if ((i === 0 && bonesChanged) || !rows[i].frames.includes(f) || this.closing(f)) this.keySel.delete(k);
    }
  }
  picks() {
    const rows = this.rows();
    return [...this.keySel].map((k) => { const [i, f] = parseId(k); return { frame: f, bones: rows[i].bones }; });
  }
  /** Delete the selected keys; false when none are selected. */
  deleteSelected() {
    const picks = this.picks(), s = this.store;
    if (!picks.length) return false;
    this.keySel.clear();
    s.commit(() => { for (const p of picks) deleteKeysAt(s.action, p.frame, p.bones); }, 'anim');
    return true;
  }

  hitKey(x, y) {
    for (const [i, r] of this.rows().entries()) {
      if (y < r.y || y > r.y + ROW) continue;
      for (const f of r.frames) if (!this.closing(f) && Math.abs(this.fx(f) - x) < 6) return { row: i, frame: f };
    }
    return null;
  }
  boxHits(b) {
    const [x0, x1] = [Math.min(b.x0, b.x1), Math.max(b.x0, b.x1)], [y0, y1] = [Math.min(b.y0, b.y1), Math.max(b.y0, b.y1)];
    const ids = [];
    for (const [i, r] of this.rows().entries()) {
      if (y1 < r.y || y0 > r.y + ROW) continue;
      for (const f of r.frames) { const x = this.fx(f); if (!this.closing(f) && x >= x0 - 6 && x <= x1 + 6) ids.push(keyId(i, f)); }
    }
    return ids;
  }

  pos(e) { const r = this.c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  down(e) {
    const [x, y] = this.pos(e);
    this.c.setPointerCapture(e.pointerId);
    if (y <= MARK + RULER) { this.scrub = true; this.store.setFrame(this.clampF(this.xf(x))); return; }
    const hit = this.hitKey(x, y);
    if (!hit) { this.box = { x0: x, y0: y, x1: x, y1: y, add: e.shiftKey }; return; }
    const k = keyId(hit.row, hit.frame);
    if (e.shiftKey && this.keySel.has(k)) { this.keySel.delete(k); this.draw(); return; }
    if (!this.keySel.has(k)) { if (!e.shiftKey) this.keySel.clear(); this.keySel.add(k); }
    this.drag = { frame: hit.frame, delta: 0 };
    this.draw();
  }
  move(e) {
    const [x, y] = this.pos(e);
    if (this.scrub) this.store.setFrame(this.clampF(this.xf(x)));
    else if (this.drag) { this.drag.delta = this.clampDelta(this.clampF(this.xf(x)) - this.drag.frame); this.draw(); }
    else if (this.box) { this.box.x1 = x; this.box.y1 = y; this.draw(); }
  }
  up() {
    const s = this.store;
    if (this.drag) {
      const { frame, delta } = this.drag;
      this.drag = null;
      if (delta) {
        const picks = this.picks();
        // remap before commit so syncSel (run on emit) keeps the moved keys selected
        this.keySel = new Set([...this.keySel].map((k) => { const [i, f] = parseId(k); return keyId(i, normFrame(s.action, f + delta)); }));
        s.commit(() => shiftKeys(s.action, picks, delta), 'anim');
      }
      s.setFrame(frame + delta);
    } else if (this.box) {
      const b = this.box;
      this.box = null;
      if (!b.add) this.keySel.clear();
      if (Math.abs(b.x1 - b.x0) < 3 && Math.abs(b.y1 - b.y0) < 3) s.setFrame(this.clampF(this.xf(b.x0))); // plain click: scrub
      else { for (const k of this.boxHits(b)) this.keySel.add(k); this.draw(); }
    }
    this.scrub = false;
  }
  clampF(f) { const [a, b] = this.range; return Math.round(Math.min(Math.max(f, a), b)); }
  /** Keep every selected key inside the visible range. */
  clampDelta(d) {
    const fs = [...this.keySel].map((k) => parseId(k)[1]), [a, b] = this.range;
    return Math.min(Math.max(d, a - Math.min(...fs)), b - Math.max(...fs));
  }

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
    const delta = this.drag?.delta ?? 0;
    for (const [i, row] of this.rows().entries()) {
      g.fillStyle = i === 0 ? '#1b2027' : '#181c22';
      g.fillRect(0, row.y, W, ROW - 2);
      g.fillStyle = '#6b7482';
      g.fillText(row.label, 6, row.y + 15);
      for (const f of row.frames) {
        const sel = this.keySel.has(keyId(i, f));
        const color = sel ? '#ff9f43' : i === 0 ? '#ffd166' : '#c7ced8';
        this.diamond(this.fx(sel ? f + delta : f), row.y + ROW / 2 - 1, color, this.closing(f) ? 0.35 : sel && delta ? 0.7 : 1, sel);
      }
    }
    // box select
    if (this.box) {
      const b = this.box;
      g.fillStyle = 'rgba(78, 161, 255, 0.15)';
      g.strokeStyle = '#4ea1ff';
      g.fillRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
      g.strokeRect(b.x0 + 0.5, b.y0 + 0.5, b.x1 - b.x0, b.y1 - b.y0);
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

  diamond(x, y, color, alpha, selected = false) {
    const g = this.ctx;
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.strokeStyle = selected ? '#fff' : '#0d0f12';
    g.beginPath(); g.moveTo(x, y - 6); g.lineTo(x + 6, y); g.lineTo(x, y + 6); g.lineTo(x - 6, y); g.closePath();
    g.fill(); g.stroke();
    g.globalAlpha = 1;
  }
}
