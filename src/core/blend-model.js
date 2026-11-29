// Display model from a .blend: the meshes that follow the imported armature (armature-modifier skinned or
// bone/object-parented), in armature space. Viewport-only reference data, not part of the project file.
//
// mesh = { name, positions: Float32Array (xyz), index: Uint32Array (triangles), groups: [{ start, count, color }],
//          skin: { bones: string[], index: Uint16Array (4/vertex), weight: Float32Array (4/vertex) } | null,
//          bone, matrix,            // rigid meshes: placed at pose(bone) * matrix, or armature space * matrix if bone is null
//          mask, maskActions, maskDefault }  // Mask modifier: { index, groups } shown for actions in maskActions
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';

const OB_MESH = 1, PARBONE = 7;
const OB_HIDE_VIEWPORT = 1 << 0;
const MODE_REALTIME = 1 << 0;
const CD_MDEFORMVERT = 2;
const MASK_VGROUP = 0, MASK_INVERT = 1 << 0;
const EULER_ORDER = { 1: 'ZYX', 2: 'YZX', 3: 'ZXY', 4: 'XZY', 5: 'YXZ', 6: 'XYZ' }; // Blender rotation_mode -> three.js

const same = (a, b) => !!a && !!b && a.offset === b.offset;

function localMatrix(ob) {
  const add = (a, b) => a.map((v, i) => v + b[i]);
  const loc = add(ob.get('loc'), ob.get('dloc'));
  const scale = ob.get('size').map((v, i) => v * ob.get('dscale')[i]);
  const mode = ob.get('rotmode');
  let q;
  if (mode === 0) {
    const [w, x, y, z] = ob.get('quat');
    q = new Quaternion(x, y, z, w).normalize();
  } else if (mode === -1) {
    const ax = new Vector3(...ob.get('rotAxis'));
    q = ax.lengthSq() > 1e-12 ? new Quaternion().setFromAxisAngle(ax.normalize(), ob.get('rotAngle')) : new Quaternion();
  } else {
    q = new Quaternion().setFromEuler(new Euler(...ob.get('rot'), EULER_ORDER[mode] || 'ZYX'));
  }
  return new Matrix4().compose(new Vector3(...loc), q, new Vector3(...scale));
}

function worldMatrix(bf, ob, depth = 0) {
  const par = depth < 32 ? ob.deref('parent') : null;
  if (!par) return localMatrix(ob);
  return worldMatrix(bf, par, depth + 1).multiply(new Matrix4().fromArray(ob.get('parentinv'))).multiply(localMatrix(ob));
}

/**
 * Where an object sits relative to the armature: { bone, matrix, related } where matrix is relative to the
 * bone's pose matrix (bone parenting; Blender parents to the bone tail) or to armature space (bone null).
 * related: the object is parented (directly or indirectly) to the armature. Object constraints are ignored.
 */
export function objectPlacement(bf, ob, rig, boneLength, depth = 0) {
  const par = depth < 32 ? ob.deref('parent') : null;
  if (!par) return { bone: null, matrix: worldMatrix(bf, rig).invert().multiply(localMatrix(ob)), related: false };
  const rel = new Matrix4().fromArray(ob.get('parentinv')).multiply(localMatrix(ob));
  if (same(par, rig)) {
    const bone = ob.get('partype') === PARBONE ? ob.get('parsubstr') : null;
    if (bone && boneLength.has(bone)) return { bone, matrix: new Matrix4().makeTranslation(0, boneLength.get(bone), 0).multiply(rel), related: true };
    return { bone: null, matrix: rel, related: true };
  }
  const p = objectPlacement(bf, par, rig, boneLength, depth + 1);
  return { ...p, matrix: p.matrix.multiply(rel) };
}

// ---- mesh data (Blender 4.x CustomData layers / 5.x AttributeStorage) ----
function attribute(bf, me, name) {
  const st = me.has('attribute_storage') ? me.get('attribute_storage') : null;
  if (st) {
    for (const a of bf.derefArray(st.get('dna_attributes'), st.get('dna_attributes_num'))) {
      if (bf.string(a.get('name')) !== name) continue;
      const d = bf.deref(a.get('data'));
      return d && { ptr: d.get('data'), single: a.get('storage_type') !== 0 };
    }
  }
  for (const dom of ['vdata', 'edata', 'pdata', 'ldata']) {
    const cd = me.get(dom);
    const layer = cd && bf.derefArray(cd.get('layers'), cd.get('totlayer')).find((l) => l.get('name') === name);
    if (layer) return { ptr: layer.get('data'), single: false };
  }
  return null;
}

function readAttr(bf, me, name, Type, count) {
  const a = attribute(bf, me, name);
  if (!a) return null;
  if (!a.single) return bf.typed(a.ptr, Type, count);
  const v = bf.typed(a.ptr, Type, 1);
  return v && new Type(count).fill(v[0]);
}

/** Per-vertex [[group index, weight], ...] from the MDeformVert layer. */
function deformWeights(bf, me, totvert) {
  const cd = me.get('vdata');
  const layer = bf.derefArray(cd.get('layers'), cd.get('totlayer')).find((l) => l.get('type') === CD_MDEFORMVERT);
  const dverts = layer ? bf.derefArray(layer.get('data'), totvert) : [];
  return dverts.map((dv) => {
    const n = dv.get('totweight');
    const b = n > 0 && bf.block(dv.get('dw'));
    const out = [];
    for (let i = 0; b && i < n && (i + 1) * 8 <= b.size; i++) out.push([bf.dv.getInt32(b.offset + i * 8, bf.le), bf.dv.getFloat32(b.offset + i * 8 + 4, bf.le)]);
    return out;
  });
}

function materialColor(bf, ma) {
  if (!ma) return [0.8, 0.8, 0.8];
  for (const n of bf.list(ma.deref('nodetree')?.get('nodes'))) {
    if (n.get('idname') !== 'ShaderNodeBsdfPrincipled') continue;
    const s = bf.list(n.get('inputs')).find((x) => x.get('identifier') === 'Base Color');
    if (s && !s.get('link')) {
      const v = s.deref('default_value')?.get('value');
      if (v) return v.slice(0, 3);
    }
  }
  return [ma.get('r'), ma.get('g'), ma.get('b')];
}

/** Triangles of the faces passing `keep`, grouped by material slot. */
function triangulate(faceOffsets, cornerVerts, matIndex, colors, keep) {
  const bySlot = colors.map(() => []);
  for (let f = 0; f + 1 < faceOffsets.length; f++) {
    const s = faceOffsets[f], e = faceOffsets[f + 1];
    if (keep && !keep(s, e)) continue;
    const list = bySlot[Math.min(Math.max(matIndex ? matIndex[f] : 0, 0), bySlot.length - 1)];
    for (let k = s + 1; k + 1 < e; k++) list.push(cornerVerts[s], cornerVerts[k], cornerVerts[k + 1]);
  }
  const index = new Uint32Array(bySlot.reduce((n, l) => n + l.length, 0));
  const groups = [];
  let at = 0;
  bySlot.forEach((l, i) => {
    if (!l.length) return;
    index.set(l, at);
    groups.push({ start: at, count: l.length, color: colors[i] });
    at += l.length;
  });
  return { index, groups };
}

/**
 * opt: { bones: [{ name, deform }], boneLength: Map, actions: [{ name, driven(owner, path, index, fallback) }], warn }
 */
export function readModel(bf, rig, opt) {
  const deformBones = new Set(opt.bones.filter((b) => b.deform).map((b) => b.name));
  const meshes = [];
  for (const ob of bf.ids('OB')) {
    if (ob.get('type') !== OB_MESH || ob.get('restrictflag') & OB_HIDE_VIEWPORT) continue;
    const mods = bf.list(ob.get('modifiers'));
    const armMod = mods.find((m) => m.struct.name === 'ArmatureModifierData' && same(m.deref('object'), rig) && m.get('mode') & MODE_REALTIME);
    const place = objectPlacement(bf, ob, rig, opt.boneLength);
    if (!armMod && !place.related) continue;
    const me = ob.deref('data');
    const totvert = me?.get('totvert') ?? 0;
    const offsetsPtr = me && (me.get('poly_offset_indices') ?? me.get('face_offset_indices'));
    const totpoly = me?.get('totpoly') ?? me?.get('faces_num') ?? 0;
    const positions = me && readAttr(bf, me, 'position', Float32Array, totvert * 3);
    const faceOffsets = offsetsPtr && bf.typed(offsetsPtr, Int32Array, totpoly + 1);
    const cornerVerts = me && readAttr(bf, me, '.corner_vert', Int32Array, me.get('totloop'));
    if (!positions || !faceOffsets || !cornerVerts) {
      opt.warn(`網格「${ob.idName}」的格式不支援（需要 Blender 3.6 以後存的檔），已略過`);
      continue;
    }
    const matIndex = readAttr(bf, me, 'material_index', Int32Array, totpoly);
    const totcol = Math.max(me.get('totcol'), 1);
    const meMats = bf.ptrs(me.get('mat'), totcol), obMats = bf.ptrs(ob.get('mat'), totcol);
    const matbits = bf.typed(ob.get('matbits'), Uint8Array, totcol);
    const colors = Array.from({ length: totcol }, (_, i) => materialColor(bf, bf.deref(matbits?.[i] ? obMats[i] : meMats[i])));

    const groupNames = bf.list(me.get('vertex_group_names') ?? ob.get('defbase')).map((g) => g.get('name'));
    const weights = armMod || mods.some((m) => m.struct.name === 'MaskModifierData') ? deformWeights(bf, me, totvert) : [];

    const mesh = { name: ob.idName, positions, ...triangulate(faceOffsets, cornerVerts, matIndex, colors), skin: null, bone: null, matrix: null, mask: null, maskActions: new Set(), maskDefault: false };
    if (armMod) {
      // armature modifier works in armature space: bake the object placement into the vertices
      const m = place.bone ? new Matrix4() : place.matrix;
      const v = new Vector3();
      for (let i = 0; i < totvert; i++) v.fromArray(positions, i * 3).applyMatrix4(m).toArray(positions, i * 3);
      const used = [];
      const slot = new Map();
      const index = new Uint16Array(totvert * 4), weight = new Float32Array(totvert * 4);
      for (let i = 0; i < totvert; i++) {
        const ws = (weights[i] || [])
          .map(([g, w]) => [groupNames[g], w])
          .filter(([n, w]) => w > 0 && deformBones.has(n))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4);
        const total = ws.reduce((s, [, w]) => s + w, 0);
        ws.forEach(([n, w], k) => {
          if (!slot.has(n)) { slot.set(n, used.length); used.push(n); }
          index[i * 4 + k] = slot.get(n);
          weight[i * 4 + k] = w / total;
        });
        if (!ws.length) { index[i * 4] = 0xffff; weight[i * 4] = 1; } // unweighted: stays at rest (Blender behaviour)
      }
      for (let i = 0; i < index.length; i++) if (index[i] === 0xffff) index[i] = used.length; // static pseudo bone after the real ones
      mesh.skin = { bones: used, index, weight };
    } else {
      mesh.bone = place.bone;
      mesh.matrix = Float32Array.from(place.matrix.elements);
    }

    for (const m of mods) {
      if (m.struct.name === 'ArmatureModifierData') continue;
      if (m.struct.name !== 'MaskModifierData' || m.get('mode') !== MASK_VGROUP || mesh.mask) {
        opt.warn(`網格「${ob.idName}」的修改器「${m.get('name')}」不支援，已忽略`);
        continue;
      }
      // Mask (vertex group): keep faces whose vertices all pass; visibility per action (it may be driven)
      const g = groupNames.indexOf(m.get('vgroup'));
      const thr = m.get('threshold'), inv = !!(m.get('flag') & MASK_INVERT);
      const keepVert = new Uint8Array(totvert);
      for (let i = 0; i < totvert; i++) keepVert[i] = ((weights[i] || []).find(([gi]) => gi === g)?.[1] ?? 0) > thr !== inv ? 1 : 0;
      mesh.mask = triangulate(faceOffsets, cornerVerts, matIndex, colors, (s, e) => {
        for (let k = s; k < e; k++) if (!keepVert[cornerVerts[k]]) return false;
        return true;
      });
      const path = `modifiers["${m.get('name').replace(/["\\]/g, '\\$&')}"].show_viewport`;
      mesh.maskDefault = !!(m.get('mode') & MODE_REALTIME);
      for (const a of opt.actions) if (a.driven(ob, path, 0, mesh.maskDefault ? 1 : 0)) mesh.maskActions.add(a.name);
    }
    meshes.push(mesh);
  }
  return { meshes };
}
