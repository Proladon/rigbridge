// Collapsible, drag-resizable left side panel. Width and collapsed state persist across sessions.
import { h } from './dom.js';

const LS_KEY = 'rigbridge.ui.left.v1';
const DEFAULT_W = 210, MIN_W = 140, COLLAPSE_BELOW = 90;

export function setupSidePanel(aside) {
  const st = { w: DEFAULT_W, collapsed: false };
  try { Object.assign(st, JSON.parse(localStorage.getItem(LS_KEY))); } catch { /* bad or missing prefs */ }
  const save = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(st)); } catch { /* storage unavailable */ } };
  // Keep the viewport usable: leave room for it and the right panel.
  const maxW = () => Math.max(MIN_W, Math.min(600, innerWidth - 320 - 240));

  const toggle = h('button', { class: 'side-toggle', onclick: () => { st.collapsed = !st.collapsed; apply(); save(); } });
  const grip = h('div', { class: 'side-grip', title: '拖曳調整寬度 · 雙擊還原', ondblclick: () => { st.w = DEFAULT_W; apply(); save(); } });
  aside.append(toggle, grip);

  function apply() {
    st.w = Math.min(Math.max(st.w, MIN_W), maxW());
    aside.classList.toggle('collapsed', st.collapsed);
    document.body.style.setProperty('--left-w', st.collapsed ? '28px' : `${st.w}px`);
    toggle.textContent = st.collapsed ? '▶ 骨頭列表' : '◀';
    toggle.title = st.collapsed ? '展開骨頭列表' : '收合骨頭列表';
    toggle.setAttribute('aria-expanded', String(!st.collapsed));
  }

  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const left = aside.getBoundingClientRect().left, startW = st.w;
    document.body.classList.add('resizing');
    const move = (ev) => {
      const w = Math.round(ev.clientX - left);
      // Dragging far enough left snaps the panel shut (keeping the old width for re-expand), like most editors.
      st.collapsed = w < COLLAPSE_BELOW;
      st.w = st.collapsed ? startW : w;
      apply();
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      document.body.classList.remove('resizing');
      save();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });
  addEventListener('resize', () => { if (!st.collapsed) apply(); });
  apply();
}
