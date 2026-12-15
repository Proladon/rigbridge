// App state, undo/redo and pose-editing rules shared by viewport, panels and timeline.
import { newProject } from '../core/project.js';
import { toFile, fromFile } from '../core/format.js';
import { evaluatePose, keyPose, curve, normFrame, insertKey } from '../core/anim.js';
import { getBone, mirrorName, descendants } from '../core/rig.js';
import { zeroCh, mirrorPose } from '../core/pose.js';
const LS_KEY = 'rigbridge.project.v1';
function loadSaved() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    return raw ? fromFile(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export class Store {
  constructor() {
    this.project = loadSaved() || newProject('humanoid');
    this.mode = 'pose'; // 'pose' | 'rig'
    this.sel = null; // active bone: gizmo + properties
    this.selMore = new Set(); // other selected bones (Shift+click, pose mode); never contains `sel`
    this.selIK = null; // selected IK chain (pose mode target)
    this.rigHandle = 'tail'; // rig mode: which end of the bone the gizmo moves
    this.actionIdx = 0;
    this.frame = this.action.start;
    this.playing = false;
    this.autoKey = true;
    this.gizmoMode = 'rotate';
    this.gizmoSpace = 'local';
    this.view = { bones: true, body: true, ref: true, camPreview: true };
    this.clipboard = null;
    this.undoStack = [];
    this.redoStack = [];
    this.listeners = new Set();
    this.pose = {};
    this.refreshPose();
  }

  get rig() { return this.project.rig; }
  get action() { return this.project.actions[this.actionIdx]; }

  on(fn) { this.listeners.add(fn); }
  emit(...kinds) {
    const set = new Set(kinds);
    for (const fn of this.listeners) fn(set);
    if (set.has('rig') || set.has('anim') || set.has('action')) this.scheduleSave();
  }

  scheduleSave() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => this.saveNow(), 600);
  }

  /** Flushes a pending autosave (before closing or installing an update). */
  saveNow() {
    if (this._saveT == null) return;
    clearTimeout(this._saveT);
    this._saveT = null;
    try { localStorage.setItem(LS_KEY, JSON.stringify(toFile(this.project))); } catch { /* storage unavailable */ }
  }

  // ---------- undo ----------
  _state() { return JSON.stringify({ project: this.project, actionIdx: this.actionIdx }); }
  snapshot() {
    this.undoStack.push(this._state());
    if (this.undoStack.length > 150) this.undoStack.shift();
    this.redoStack = [];
  }
  _restore(s) {
    const st = JSON.parse(s);
    this.project = st.project;
    this.actionIdx = Math.min(st.actionIdx, this.project.actions.length - 1);
    if (this.sel && !getBone(this.rig, this.sel)) this.sel = null;
    this.selMore = new Set(this.sel ? [...this.selMore].filter((n) => getBone(this.rig, n)) : []);
    if (this.selIK && !this.rig.ik.find((c) => c.name === this.selIK)) this.selIK = null;
    this.refreshPose();
    this.emit('rig', 'anim', 'action', 'pose', 'sel');
  }
  undo() { if (this.undoStack.length) { this.redoStack.push(this._state()); this._restore(this.undoStack.pop()); } }
  redo() { if (this.redoStack.length) { this.undoStack.push(this._state()); this._restore(this.redoStack.pop()); } }

  /** One undoable edit. `kinds` says what changed. */
  commit(fn, ...kinds) {
    this.snapshot();
    fn();
    if (kinds.includes('anim') || kinds.includes('rig') || kinds.includes('action')) this.refreshPose();
    this.emit(...kinds, 'pose');
  }

  /** Continuous edits (gizmo drags, sliders): one snapshot at the start. */
  beginEdit() { if (!this._editing) { this.snapshot(); this._editing = true; } }
  endEdit(...kinds) {
    if (!this._editing) return;
    this._editing = false;
    this.emit('anim', ...kinds);
  }

  // ---------- project / selection ----------
  setProject(project) {
    this.snapshot();
    this.project = project;
    this.actionIdx = 0;
    this.sel = this.selIK = null;
    this.selMore = new Set();
    this.frame = this.action.start;
    this.refreshPose();
    this.emit('rig', 'anim', 'action', 'pose', 'sel', 'frame', 'project');
  }
  /** `add` (Shift+click, pose mode) works like Blender: adds the bone and makes it active; Shift+click on the active bone deselects it. */
  select(bone, ik = null, add = false) {
    if (add && bone && this.mode === 'pose') {
      const others = [...this.selMore, this.sel].filter((n) => n && n !== bone);
      this.sel = bone === this.sel ? others.pop() ?? null : bone;
      this.selMore = new Set(others);
      this.selIK = null;
    } else {
      this.sel = bone;
      this.selIK = ik;
      this.selMore = new Set();
    }
    if (bone && this.mode === 'rig') this.rigHandle = 'tail';
    this.emit('sel');
  }
  /** Bones the selection acts on (copy, key, delete, interpolation): the IK chain, the selected bones, or null = whole body. */
  targetBones() {
    const chain = this.selIK && this.rig.ik.find((c) => c.name === this.selIK);
    const names = chain ? [chain.upper, chain.lower, chain.end] : this.sel ? [...this.selMore, this.sel] : null;
    return names && names.filter((n) => getBone(this.rig, n));
  }
  setGizmoMode(mode) {
    this.gizmoMode = mode;
    this.emit('sel');
  }
  setMode(mode) {
    this.mode = mode;
    this.selIK = null;
    this.selMore = new Set();
    this.playing = false;
    this.emit('mode', 'sel', 'pose');
  }
  setAction(i) {
    this.actionIdx = i;
    this.frame = this.action.start;
    this.refreshPose();
    this.emit('action', 'frame', 'pose', 'anim');
  }

  // ---------- frames / pose ----------
  refreshPose() { this.pose = evaluatePose(this.action, this.frame); }
  setFrame(f) {
    this.frame = Math.round(f);
    this.refreshPose();
    this.emit('frame', 'pose');
  }
  ch(bone) { return (this.pose[bone] ??= zeroCh()); }

  /** Key bones after a pose edit when auto-key is on. Location is keyed only where it is used. */
  keyBones(bones) {
    const a = this.action;
    for (const n of bones) {
      const b = getBone(this.rig, n);
      if (!b) continue;
      const p = this.ch(n);
      keyPose(a, this.pose, [n], this.frame, { loc: false });
      const hasLoc = a.channels[n]?.loc.some((k) => k.length);
      if (!b.connect && (hasLoc || p.loc.some((v) => Math.abs(v) > 1e-9))) {
        for (let i = 0; i < 3; i++) insertKey(curve(a, n, 'loc', i, true), normFrame(a, this.frame), p.loc[i]);
      }
    }
  }
  /** Called after the live pose of `bones` changed (gizmo / fields). */
  poseEdited(bones) {
    if (this.autoKey && this.mode === 'pose') this.keyBones(bones);
    this.emit('pose', ...(this.autoKey ? ['anim'] : []));
  }

  /** One undoable pose edit (buttons, paste): keeps the live pose and keys it when auto-key is on. */
  editPose(bones, fn) {
    this.snapshot();
    fn();
    if (this.autoKey && this.mode === 'pose') this.keyBones(bones);
    this.emit('pose', 'anim');
  }

  keySelected(all = false) {
    const bones = (!all && this.targetBones()) || this.rig.bones.map((b) => b.name);
    this.commit(() => this.keyBones(bones), 'anim');
  }

  /** Copy the selected bones / IK chain (optionally with all their children), or the whole body when nothing is selected. Returns the copied names. */
  copyPose(withChildren = false) {
    const rig = this.rig, roots = this.targetBones();
    const names = roots
      ? [...new Set(roots.flatMap((n) => (withChildren ? [n, ...descendants(rig, n)] : [n])))].filter((n) => getBone(rig, n))
      : rig.bones.map((b) => b.name);
    this.clipboard = Object.fromEntries(names.map((n) => [n, structuredClone(this.ch(n))]));
    return names;
  }
  pastePose(mirror = false) {
    if (!this.clipboard) return;
    const src = mirror ? mirrorPose(this.clipboard, mirrorName) : this.clipboard;
    const names = Object.keys(src).filter((n) => getBone(this.rig, n));
    this.editPose(names, () => {
      for (const n of names) this.pose[n] = structuredClone(src[n]);
    });
  }
}
