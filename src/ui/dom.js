// Tiny DOM helpers. Panels rebuild only when their structure changes; otherwise `refresh()` updates values
// (skipping the input the user is typing in).
import { isTauri } from '@tauri-apps/api/core';
import { round } from '../core/bmath.js';

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

/** Collects field refreshers for one panel render. */
export class Form {
  constructor() { this.refreshers = []; }
  refresh() { this.refreshers.forEach((f) => f()); }

  /** edit: { begin(), set(v), end() } — begin/end bracket one undo step. */
  num(label, get, edit, { step = 0.01, digits = 3, slider = null, disabled = false } = {}) {
    const input = h('input', { type: 'number', step, disabled });
    const range = slider ? h('input', { type: 'range', min: slider[0], max: slider[1], step, disabled }) : null;
    const apply = (raw) => {
      const v = parseFloat(raw);
      if (!Number.isFinite(v)) return;
      edit.begin?.();
      edit.set(v);
    };
    input.addEventListener('input', () => apply(input.value));
    input.addEventListener('change', () => edit.end?.());
    if (range) {
      range.addEventListener('input', () => { apply(range.value); input.value = range.value; });
      range.addEventListener('change', () => edit.end?.());
    }
    const r = () => {
      const v = round(get(), digits);
      if (document.activeElement !== input) input.value = v;
      if (range && document.activeElement !== range) range.value = v;
    };
    this.refreshers.push(r);
    r();
    return h('label', { class: 'field' + (slider ? ' with-slider' : '') }, h('span', {}, label), range, input);
  }

  text(label, get, set, { multiline = false, placeholder = '' } = {}) {
    const input = multiline ? h('textarea', { rows: 3, placeholder }) : h('input', { type: 'text', placeholder });
    input.addEventListener('change', () => set(input.value));
    const r = () => { if (document.activeElement !== input) input.value = get(); };
    this.refreshers.push(r);
    r();
    return h('label', { class: 'field' + (multiline ? ' block' : '') }, h('span', {}, label), input);
  }

  check(label, get, set, { disabled = false } = {}) {
    const input = h('input', { type: 'checkbox', disabled });
    input.addEventListener('change', () => set(input.checked));
    const r = () => { input.checked = !!get(); };
    this.refreshers.push(r);
    r();
    return h('label', { class: 'check' }, input, label);
  }

  select(label, options, get, set) {
    const sel = h('select', {}, options.map(([v, t]) => h('option', { value: v }, t)));
    sel.addEventListener('change', () => set(sel.value));
    const r = () => { if (document.activeElement !== sel) sel.value = get() ?? ''; };
    this.refreshers.push(r);
    r();
    return label ? h('label', { class: 'field' }, h('span', {}, label), sel) : sel;
  }

  out(label, get) {
    const v = h('output');
    const r = () => { v.textContent = get(); };
    this.refreshers.push(r);
    r();
    return h('label', { class: 'field' }, h('span', {}, label), v);
  }
}

export const btn = (label, onclick, props = {}) => h('button', { onclick, ...props }, label);
export const section = (title, ...children) => h('section', { class: 'panel' }, h('h3', {}, title), ...children);

/** Saves a text file; resolves false when the user cancels the desktop save dialog. */
export async function download(name, text, type = 'application/json') {
  if (isTauri()) {
    // webviews handle <a download> differently per OS, so the desktop app uses a native save dialog
    const [{ save }, { writeTextFile }] = await Promise.all([import('@tauri-apps/plugin-dialog'), import('@tauri-apps/plugin-fs')]);
    const ext = name.split('.').pop();
    const path = await save({ defaultPath: name, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
    if (!path) return false;
    await writeTextFile(path, text);
    return true;
  }
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function toast(msg) {
  const t = h('div', { class: 'toast' }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 2600);
}
