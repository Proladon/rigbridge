// Project = { name, rig, actions: Action[] } plus project-wide edits that touch both rig and actions.
import { humanoidRig, viewmodelRig, emptyRig } from './templates.js';
import { generate } from './generators.js';
import { newAction, pruneEmpty } from './anim.js';
import { getBone, childrenOf, sortBones } from './rig.js';

export const TEMPLATES = {
  humanoid: { label: '第三人稱人物', rig: humanoidRig, actions: ['idle', 'walk', 'run', 'jump'] },
  viewmodel: { label: '第一人稱 Viewmodel', rig: viewmodelRig, actions: ['vm_idle', 'vm_walk', 'vm_fire'] },
  empty: { label: '空白骨架', rig: emptyRig, actions: [] },
};

export function newProject(kind = 'humanoid') {
  const t = TEMPLATES[kind];
  const rig = t.rig();
  const actions = t.actions.map((g) => generate(rig, g));
  if (!actions.length) actions.push(newAction('action'));
  return { name: rig.name, rig, actions };
}

export function renameBone(project, oldName, newName) {
  const { rig } = project;
  if (!newName || oldName === newName || getBone(rig, newName)) return false;
  getBone(rig, oldName).name = newName;
  for (const b of rig.bones) if (b.parent === oldName) b.parent = newName;
  for (const c of rig.ik) {
    for (const k of ['upper', 'lower', 'end', 'pin']) if (c[k] === oldName) c[k] = newName;
  }
  if (rig.camera?.bone === oldName) rig.camera.bone = newName;
  for (const a of project.actions) {
    if (a.channels[oldName]) {
      a.channels[newName] = a.channels[oldName];
      delete a.channels[oldName];
    }
  }
  return true;
}

/** Remove a bone; its children are re-parented to its parent. Its animation channels and IK chains are removed. */
export function deleteBone(project, name) {
  const { rig } = project;
  const b = getBone(rig, name);
  if (!b) return;
  for (const c of childrenOf(rig, name)) {
    c.parent = b.parent;
    c.connect = false;
  }
  rig.bones = rig.bones.filter((x) => x !== b);
  rig.ik = rig.ik.filter((c) => ![c.upper, c.lower, c.end].includes(name));
  for (const c of rig.ik) if (c.pin === name) c.pin = null;
  if (rig.camera?.bone === name) rig.camera = null;
  for (const a of project.actions) {
    delete a.channels[name];
    pruneEmpty(a);
  }
  sortBones(rig);
}
