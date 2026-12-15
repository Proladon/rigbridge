import './style.css';
import { Store } from './ui/store.js';
import { Viewport } from './ui/viewport.js';
import { Timeline } from './ui/timeline.js';
import { setupSidePanel } from './ui/sidepanel.js';
import { Outliner, Properties, ActionPanel, TopBar, Transport, jumpKey, deleteKeys, copyPose } from './ui/panels.js';

const $ = (id) => document.getElementById(id);
const store = new Store();
const viewport = new Viewport($('viewport'), store);
new TopBar($('topbar'), store, viewport);
new Outliner($('outliner'), store);
setupSidePanel($('left'));
new Properties($('properties'), store);
new ActionPanel($('actions'), store);
new Transport($('transport'), store);
const timeline = new Timeline($('timeline'), store);
store.emit('sel', 'view', 'frame');
window.rigbridge = { store, viewport, timeline }; // handy for debugging from the console
window.addEventListener('pagehide', () => store.saveNow()); // don't lose the last edit to the autosave debounce

// playback
let last = performance.now(), acc = 0;
function tick(t) {
  requestAnimationFrame(tick);
  const dt = (t - last) / 1000;
  last = t;
  if (!store.playing) { acc = 0; return; }
  const a = store.action;
  acc += Math.min(dt, 0.25);
  const step = 1 / a.fps;
  if (acc < step) return;
  const n = Math.floor(acc / step);
  acc -= n * step;
  let f = store.frame + n;
  const limit = a.loop ? a.end : a.end + 1;
  if (f >= limit || f < a.start) f = a.start + ((f - a.start) % (limit - a.start) + (limit - a.start)) % (limit - a.start);
  store.setFrame(f);
}
requestAnimationFrame(tick);

// shortcuts
window.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return;
  const k = e.key, ctrl = e.ctrlKey || e.metaKey;
  const s = store;
  const handled = () => e.preventDefault();
  if (ctrl && k.toLowerCase() === 'z') { handled(); return e.shiftKey ? s.redo() : s.undo(); }
  if (ctrl && k.toLowerCase() === 'y') { handled(); return s.redo(); }
  if (ctrl && k.toLowerCase() === 'c') { handled(); return copyPose(s); }
  if (e.altKey && e.code === 'KeyC') { handled(); return copyPose(s, true); }
  if (ctrl && k.toLowerCase() === 'v') { handled(); return s.pastePose(e.shiftKey); }
  if (ctrl) return;
  switch (k) {
    case ' ': handled(); s.playing = !s.playing; return s.emit('play', 'sel');
    case 'ArrowLeft': handled(); return s.setFrame(s.frame - 1);
    case 'ArrowRight': handled(); return s.setFrame(s.frame + 1);
    case 'ArrowUp': handled(); return jumpKey(s, -1);
    case 'ArrowDown': handled(); return jumpKey(s, 1);
    case 'Tab': handled(); return s.setMode(s.mode === 'pose' ? 'rig' : 'pose');
    case 'Escape': return s.select(null);
    case 'Delete': return s.mode === 'pose' && (timeline.deleteSelected() || deleteKeys(s));
    case 'f': case 'F': return viewport.frameAll();
  }
  if (s.mode !== 'pose') return;
  switch (k) {
    case 'i': return s.keySelected(false);
    case 'I': return s.keySelected(true);
    case 'r': case 'R': return s.setGizmoMode('rotate');
    case 'g': case 'G': return s.setGizmoMode('translate');
    case 'q': case 'Q': s.gizmoSpace = s.gizmoSpace === 'local' ? 'world' : 'local'; return s.emit('sel');
  }
});
