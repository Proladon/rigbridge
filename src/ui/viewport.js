// 3D viewport: bones (Blender-style octahedra), proxy body shapes, IK handles, gizmo, camera preview,
// and the model read from a .blend (skinned to the pose).
// The armature group converts Blender space (Z-up) to three.js (Y-up); everything inside it is Blender space.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { computeWorld, PoseCtx } from '../core/pose.js';
import { restMatrices, boneLength, getBone, isAncestorOrSelf, validateChain, setHead, setTail } from '../core/rig.js';

const COLORS = {
  bone: 0x93a4bb, boneL: 0x7fb4e8, boneR: 0xe89a8f, sel: 0xffa94d, selMore: 0xc9732a,chain: 0xf3d36b,
  body: 0xb8b1a6, gear: 0x4f555d, ik: 0xf3d36b, ikSel: 0xffa94d, handle: 0x9fe3a8,
};

function octaGeometry() {
  const P = [[0, 0, 0], [0.1, 0.1, 0.1], [0.1, 0.1, -0.1], [-0.1, 0.1, -0.1], [-0.1, 0.1, 0.1], [0, 1, 0]];
  const F = [[0, 2, 1], [0, 3, 2], [0, 4, 3], [0, 1, 4], [5, 1, 2], [5, 2, 3], [5, 3, 4], [5, 4, 1]];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P.flat(), 3));
  g.setIndex(F.flat());
  g.computeVertexNormals();
  return g;
}
const OCTA = octaGeometry();
const IDENTITY = new THREE.Matrix4();
const BONE_CAM = new THREE.Matrix4().makeRotationX(Math.PI / 2);
const OCTA_EDGES = new THREE.EdgesGeometry(OCTA);

const sideColor = (name) => (/(\.|_)L$|Left/.test(name) ? COLORS.boneL : /(\.|_)R$|Right/.test(name) ? COLORS.boneR : COLORS.bone);
const isGear = (name) => /weapon|magazine|gun|slide|bolt/i.test(name);

export class Viewport {
  constructor(el, store) {
    this.el = el;
    this.store = store;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.autoClear = false;
    el.append(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1d2026);
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 200);
    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.enableDamping = true;

    this.scene.add(new THREE.HemisphereLight(0xdfe7f5, 0x30343c, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(2, 4, 3);
    this.scene.add(sun);
    this.grid = new THREE.GridHelper(10, 40, 0x3b414b, 0x2a2f37);
    this.scene.add(this.grid);
    const axis = (a, b, c) => new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), new THREE.LineBasicMaterial({ color: c }));
    this.grid.add(axis(new THREE.Vector3(-5, 0.001, 0), new THREE.Vector3(5, 0.001, 0), 0x9b3b3b)); // Blender X
    this.grid.add(axis(new THREE.Vector3(0, 0.001, -5), new THREE.Vector3(0, 0.001, 5), 0x4f8a3b)); // Blender Y

    this.arm = new THREE.Group();
    this.arm.rotation.x = -Math.PI / 2;
    this.scene.add(this.arm);
    this.refRoot = new THREE.Group();
    this.scene.add(this.refRoot);
    this.modelGroup = new THREE.Group();
    this.arm.add(this.modelGroup);
    this.model = null;

    this.proxy = new THREE.Object3D();
    this.arm.add(this.proxy);
    this.tc = new TransformControls(this.camera, this.renderer.domElement);
    this.tc.setSize(0.8);
    this.scene.add(this.tc.getHelper());
    this.tc.addEventListener('dragging-changed', (e) => { this.orbit.enabled = !e.value; });
    this.tc.addEventListener('mouseDown', () => this.dragStart());
    this.tc.addEventListener('objectChange', () => this.dragMove());
    this.tc.addEventListener('mouseUp', () => this.dragEnd());

    this.pipCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.01, 100);
    this.pipCam.matrixAutoUpdate = false;
    this.arm.add(this.pipCam);

    this.bones = new Map();
    this.handles = [];
    this.raycaster = new THREE.Raycaster();
    this.setupPicking();

    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    store.on((k) => this.onChange(k));
    this.rebuild();
    this.frameAll();
    const loop = () => {
      requestAnimationFrame(loop);
      this.orbit.update();
      this.render();
    };
    loop();
  }

  onChange(k) {
    if (k.has('rig') || k.has('mode')) this.rebuild();
    else if (k.has('pose') || k.has('sel') || k.has('frame')) this.updatePose();
    if (k.has('view') || k.has('action') || k.has('anim')) this.applyVisibility();
    if (k.has('project')) this.frameAll();
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / Math.max(h, 1);
    this.camera.updateProjectionMatrix();
  }

  // ---------- scene build ----------
  rebuild() {
    for (const b of this.bones.values()) {
      this.arm.remove(b.group);
      b.group.traverse((o) => { if (o.isMesh && o.geometry !== OCTA) o.geometry.dispose(); if (o.material) o.material.dispose(); });
    }
    this.bones.clear();
    const { rig } = this.store;
    this.grid.position.y = rig.kind === 'viewmodel' ? -1.6 : 0; // viewmodel origin is the eye, floor is below
    for (const b of rig.bones) {
      const len = boneLength(b);
      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      const octa = new THREE.Group();
      octa.scale.setScalar(Math.max(len, 1e-4));
      const mat = new THREE.MeshBasicMaterial({ color: sideColor(b.name), transparent: true, opacity: 0.55, depthTest: false, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(OCTA, mat);
      mesh.renderOrder = 10;
      mesh.userData = { kind: 'bone', bone: b.name };
      const wire = new THREE.LineSegments(OCTA_EDGES, new THREE.LineBasicMaterial({ color: 0x11151b, depthTest: false, transparent: true, opacity: 0.9 }));
      wire.renderOrder = 11;
      octa.add(mesh, wire);
      group.add(octa);
      const body = new THREE.Group();
      const shapes = Array.isArray(b.display) ? b.display : b.display ? [b.display] : [];
      for (const s of shapes) {
        const bm = new THREE.MeshStandardMaterial({ color: isGear(b.name) ? COLORS.gear : COLORS.body, roughness: 0.75, metalness: isGear(b.name) ? 0.3 : 0 });
        let m;
        if (s.shape === 'capsule') {
          m = new THREE.Mesh(new THREE.CapsuleGeometry(s.r, Math.max(len - 2 * s.r, 0.001), 4, 12), bm);
          m.position.y = len / 2;
        } else if (s.shape === 'box') {
          const L = s.len ?? len, o = s.offset || [0, 0, 0];
          m = new THREE.Mesh(new THREE.BoxGeometry(s.w, L, s.h), bm);
          m.position.set(o[0], len / 2 + o[1], o[2]);
        } else continue;
        m.userData = { kind: 'body', bone: b.name };
        body.add(m);
      }
      group.add(body);
      this.arm.add(group);
      this.bones.set(b.name, { group, octa, mesh, body, mat });
    }
    this.buildHandles();
    this.applyVisibility();
    this.updatePose();
  }

  buildHandles() {
    for (const h of this.handles) { this.arm.remove(h); h.geometry.dispose(); h.material.dispose(); }
    this.handles = [];
    const s = this.store;
    const mk = (geo, color, data) => {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 }));
      m.renderOrder = 12;
      m.userData = data;
      this.arm.add(m);
      this.handles.push(m);
      return m;
    };
    if (s.mode === 'pose') {
      const chains = s.rig.ik.filter((c) => validateChain(s.rig, c));
      for (const c of chains) mk(new THREE.BoxGeometry(0.035, 0.035, 0.035), COLORS.ik, { kind: 'ik', chain: c.name });
      // joint dots: grab a connected bone's head (elbow, knee…) to move it; IK ends already have the yellow box
      const ends = new Set(chains.map((c) => c.end));
      for (const b of s.rig.bones) {
        if (b.connect && getBone(s.rig, b.parent)?.parent && !ends.has(b.name)) mk(new THREE.SphereGeometry(Math.min(0.012, boneLength(b) * 0.15), 12, 8), COLORS.handle, { kind: 'joint', bone: b.name });
      }
    } else {
      mk(new THREE.SphereGeometry(0.012, 12, 8), COLORS.handle, { kind: 'rigHandle', which: 'head' });
      mk(new THREE.SphereGeometry(0.012, 12, 8), COLORS.handle, { kind: 'rigHandle', which: 'tail' });
    }
  }

  applyVisibility() {
    const v = this.store.view;
    for (const b of this.bones.values()) {
      b.octa.visible = v.bones || this.store.mode === 'rig';
      b.body.visible = v.body;
    }
    this.refRoot.visible = v.ref;
    const m = this.model;
    this.modelGroup.visible = v.ref && !!m && m.needs.every((n) => this.bones.has(n));
    const action = this.store.action?.name;
    for (const { data, full, masked } of m?.parts || []) {
      // Mask modifier: on for the actions that enable it; actions made later in RigBridge use its saved state
      const useMask = !!masked && (m.actions.has(action) ? data.maskActions.has(action) : data.maskDefault);
      full.visible = !useMask;
      if (masked) masked.visible = useMask;
    }
  }

  /** Model from a .blend (see core/blend-model.js), or null to remove it. Bound to the current rig's rest pose. */
  setModel(model) {
    for (const o of [...this.modelGroup.children]) {
      o.traverse((x) => { x.geometry?.dispose(); if (x.material) [x.material].flat().forEach((mt) => mt.dispose()); });
      this.modelGroup.remove(o);
    }
    this.model = null;
    if (!model?.meshes.length) return this.applyVisibility();
    this.arm.updateMatrixWorld(true);
    const armWorld = this.arm.matrixWorld;
    const rest = restMatrices(this.store.rig);
    const bones = new Map();
    const boneObj = (name) => {
      if (!bones.has(name)) {
        const b = new THREE.Bone();
        b.matrixAutoUpdate = false;
        this.modelGroup.add(b);
        bones.set(name, b);
      }
      return bones.get(name);
    };
    const parts = [];
    const needs = new Set();
    for (const data of model.meshes) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
      geo.setIndex(new THREE.BufferAttribute(data.index, 1));
      geo.computeVertexNormals();
      if (data.skin) {
        geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(data.skin.index, 4));
        geo.setAttribute('skinWeight', new THREE.BufferAttribute(data.skin.weight, 4));
        data.skin.bones.forEach((n) => needs.add(n));
      } else if (data.bone) needs.add(data.bone);
      const colors = [...new Set([...data.groups, ...(data.mask?.groups || [])].map((g) => g.color))];
      const mats = colors.map((c) => new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(c[0], c[1], c[2], THREE.LinearSRGBColorSpace), roughness: 0.7 }));
      const make = (index, groups) => {
        const g = new THREE.BufferGeometry();
        for (const [k, a] of Object.entries(geo.attributes)) g.setAttribute(k, a);
        g.setIndex(new THREE.BufferAttribute(index, 1));
        for (const gr of groups) g.addGroup(gr.start, gr.count, colors.indexOf(gr.color));
        let mesh;
        if (data.skin) {
          mesh = new THREE.SkinnedMesh(g, mats);
          // the extra last bone stays at rest: Blender leaves unweighted vertices where they are
          const sk = [...data.skin.bones.map(boneObj), boneObj('')];
          const inv = [...data.skin.bones.map((n) => armWorld.clone().multiply(rest.get(n) || new THREE.Matrix4()).invert()), armWorld.clone().invert()];
          this.modelGroup.add(mesh);
          mesh.updateMatrixWorld(true);
          mesh.bind(new THREE.Skeleton(sk, inv), mesh.matrixWorld); // explicit bind matrix: keeps our rest-pose inverses
          mesh.frustumCulled = false;
        } else {
          mesh = new THREE.Mesh(g, mats);
          mesh.matrixAutoUpdate = false;
          this.modelGroup.add(mesh);
        }
        return mesh;
      };
      parts.push({ data, full: make(data.index, data.groups), masked: data.mask ? make(data.mask.index, data.mask.groups) : null });
    }
    this.model = { parts, bones, needs: [...needs], actions: new Set(model.actions || []) };
    this.updatePose();
    this.applyVisibility();
  }

  updateModel(W) {
    const m = this.model;
    if (!m) return;
    for (const [name, b] of m.bones) {
      const w = name && W.get(name);
      if (w) b.matrix.copy(w);
      b.matrixWorldNeedsUpdate = true;
    }
    for (const { data, full, masked } of m.parts) {
      if (data.skin) continue;
      const base = data.bone ? W.get(data.bone) : null;
      if (data.bone && !base) continue;
      for (const o of [full, masked]) {
        if (!o) continue;
        o.matrix.fromArray(data.matrix);
        if (base) o.matrix.premultiply(base);
        o.matrixWorldNeedsUpdate = true;
      }
    }
  }

  worlds() {
    const s = this.store;
    const rest = restMatrices(s.rig);
    return s.mode === 'rig' ? rest : computeWorld(s.rig, s.pose, rest);
  }

  updatePose() {
    const s = this.store;
    const W = this.worlds();
    this.W = W;
    const chain = s.selIK ? s.rig.ik.find((c) => c.name === s.selIK) : null;
    for (const [name, b] of this.bones) {
      b.group.matrix.copy(W.get(name));
      b.group.matrixWorldNeedsUpdate = true;
      const inChain = chain && [chain.upper, chain.lower, chain.end].includes(name);
      const more = s.selMore.has(name);
      b.mat.color.setHex(name === s.sel ? COLORS.sel : more ? COLORS.selMore : inChain ? COLORS.chain : sideColor(name));
      b.mat.opacity = name === s.sel ? 0.9 : more ? 0.8 : 0.55;
    }
    for (const h of this.handles) {
      const d = h.userData;
      if (d.kind === 'ik') {
        const c = s.rig.ik.find((x) => x.name === d.chain);
        const lo = getBone(s.rig, c.lower);
        h.position.set(0, boneLength(lo), 0).applyMatrix4(W.get(c.lower));
        h.material.color.setHex(s.selIK === c.name ? COLORS.ikSel : COLORS.ik);
      } else if (d.kind === 'joint') {
        h.position.setFromMatrixPosition(W.get(d.bone));
        h.material.color.setHex(s.sel === d.bone && s.gizmoMode === 'translate' ? COLORS.sel : COLORS.handle);
      } else {
        const b = s.sel && getBone(s.rig, s.sel);
        h.visible = !!b;
        if (b) h.position.fromArray(d.which === 'head' ? b.head : b.tail);
        h.material.color.setHex(s.rigHandle === d.which ? COLORS.sel : COLORS.handle);
      }
    }
    this.updateModel(W);
    if (!this.drag) this.syncGizmo();
  }

  syncGizmo() {
    const s = this.store, tc = this.tc, p = this.proxy;
    if (s.playing) return tc.detach();
    if (s.mode === 'rig') {
      const b = s.sel && getBone(s.rig, s.sel);
      if (!b) return tc.detach();
      p.position.fromArray(s.rigHandle === 'head' ? b.head : b.tail);
      p.quaternion.identity();
      tc.setMode('translate');
      tc.setSpace('world');
      return tc.attach(p);
    }
    if (s.selIK) {
      const c = s.rig.ik.find((x) => x.name === s.selIK);
      if (!c) return tc.detach();
      p.position.set(0, boneLength(getBone(s.rig, c.lower)), 0).applyMatrix4(this.W.get(c.lower));
      p.quaternion.identity();
      tc.setMode('translate');
      tc.setSpace('world');
      return tc.attach(p);
    }
    const b = s.sel && getBone(s.rig, s.sel);
    if (!b) return tc.detach();
    this.W.get(b.name).decompose(p.position, p.quaternion, p.scale);
    p.scale.set(1, 1, 1);
    tc.setMode(s.gizmoMode);
    tc.setSpace(s.gizmoSpace);
    tc.attach(p);
  }

  // ---------- gizmo drags ----------
  dragStart() {
    const s = this.store;
    s.beginEdit();
    if (s.mode === 'rig') { this.drag = { kind: 'rig' }; return; }
    const ctx = new PoseCtx(s.rig, s.pose);
    if (s.selIK) {
      const chain = s.rig.ik.find((c) => c.name === s.selIK);
      this.drag = { kind: 'ik', ctx, chain, endQuat: ctx.has(chain.end) ? ctx.worldQuat(chain.end) : null };
      return;
    }
    const sel = s.sel, rig = s.rig;
    const pins = rig.ik
      .filter((c) => c.pinOn && c.pin && getBone(rig, c.pin) && validateChain(rig, c) && ![c.upper, c.lower, c.end].includes(sel)
        && (isAncestorOrSelf(rig, sel, c.upper) || isAncestorOrSelf(rig, sel, c.pin)))
      .map((c) => ({ chain: c, rel: ctx.world(c.pin).clone().invert().multiply(ctx.world(c.end)) }));
    this.drag = { kind: 'bone', ctx, pins };
  }

  dragMove() {
    const d = this.drag, s = this.store;
    if (!d) return;
    if (d.kind === 'rig') {
      const p = this.proxy.position.toArray();
      if (s.rigHandle === 'head') setHead(s.rig, s.sel, p);
      else setTail(s.rig, s.sel, p);
      s.emit('rig');
      return;
    }
    const ctx = d.ctx;
    ctx.dirty();
    if (d.kind === 'ik') {
      ctx.solveIK(d.chain, this.proxy.position.clone(), d.endQuat);
      s.poseEdited([d.chain.upper, d.chain.lower, d.chain.end].filter((n) => ctx.has(n)));
      return;
    }
    let touched = [s.sel];
    if (this.tc.mode === 'rotate') ctx.setWorldQuat(s.sel, this.proxy.quaternion.clone());
    else touched = ctx.moveHead(s.sel, this.proxy.position.clone());
    for (const { chain, rel } of d.pins) {
      const want = ctx.world(chain.pin).clone().multiply(rel);
      const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(want));
      ctx.solveIK(chain, new THREE.Vector3().setFromMatrixPosition(want), q);
      touched.push(chain.upper, chain.lower, chain.end);
    }
    s.poseEdited(touched);
  }

  dragEnd() {
    if (!this.drag) return;
    const wasRig = this.drag.kind === 'rig';
    this.drag = null;
    this.store.endEdit();
    if (wasRig) this.store.emit('rig');
  }

  // ---------- picking ----------
  setupPicking() {
    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', (e) => {
      this.down = e.button === 0 && this.tc.axis === null ? { x: e.clientX, y: e.clientY } : null;
    });
    dom.addEventListener('pointerup', (e) => {
      if (!this.down) return;
      const moved = Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y);
      this.down = null;
      if (moved < 5) this.pick(e);
    });
  }

  pick(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const visible = (o) => { for (let x = o; x; x = x.parent) if (!x.visible) return false; return true; };
    const targets = [...this.handles];
    for (const b of this.bones.values()) targets.push(b.mesh, ...b.body.children);
    const hits = this.raycaster.intersectObjects(targets.filter(visible), false);
    const rank = { rigHandle: 0, ik: 1, joint: 1, bone: 2, body: 3 };
    hits.sort((a, b) => rank[a.object.userData.kind] - rank[b.object.userData.kind] || a.distance - b.distance);
    const s = this.store;
    const hit = hits[0]?.object.userData;
    if (!hit) return e.shiftKey ? null : s.select(null);
    if (hit.kind === 'rigHandle') { s.rigHandle = hit.which; s.emit('sel'); }
    else if (hit.kind === 'ik') s.select(null, hit.chain);
    else if (hit.kind === 'joint') { s.gizmoMode = 'translate'; s.select(hit.bone); }
    else s.select(hit.bone, null, e.shiftKey);
  }

  // ---------- camera / misc ----------
  frameAll() {
    const box = new THREE.Box3();
    const m = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
    for (const b of this.store.rig.bones) {
      box.expandByPoint(new THREE.Vector3(...b.head).applyMatrix4(m));
      box.expandByPoint(new THREE.Vector3(...b.tail).applyMatrix4(m));
    }
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const r = Math.max(sphere.radius, 0.2);
    const dist = (r * 1.25) / Math.sin((this.camera.fov * Math.PI) / 360);
    this.orbit.target.copy(sphere.center);
    this.camera.position.copy(sphere.center).add(new THREE.Vector3(0.55, 0.35, 1).normalize().multiplyScalar(dist));
    this.camera.updateProjectionMatrix();
  }

  loadReference(file) {
    const url = URL.createObjectURL(file);
    new GLTFLoader().load(url, (gltf) => {
      this.refRoot.clear();
      gltf.scene.traverse((o) => {
        if (o.isMesh) {
          o.material = new THREE.MeshStandardMaterial({ color: 0x8fb3a0, transparent: true, opacity: 0.45, depthWrite: false });
          o.renderOrder = 5;
        }
      });
      this.refRoot.add(gltf.scene);
      URL.revokeObjectURL(url);
    }, undefined, (err) => alert(`無法載入模型：${err.message || err}`));
  }

  render() {
    const r = this.renderer, s = this.store;
    const w = this.el.clientWidth, h = this.el.clientHeight;
    r.setViewport(0, 0, w, h);
    r.setScissorTest(false);
    r.clear();
    r.render(this.scene, this.camera);
    const cam = s.rig.camera;
    const base = cam && (cam.bone ? this.W?.get(cam.bone) : IDENTITY);
    if (!cam || !s.view.camPreview || !base) return;
    const pw = Math.round(Math.min(w * 0.36, 460)), ph = Math.round(pw * 9 / 16);
    this.pipCam.fov = cam.fov;
    this.pipCam.near = cam.near ?? 0.01;
    this.pipCam.aspect = pw / ph;
    this.pipCam.updateProjectionMatrix();
    // bone cameras without a matrix look along the bone (+Y) with bone +Z up; otherwise the Blender camera matrix
    this.pipCam.matrix.copy(base).multiply(cam.matrix ? new THREE.Matrix4().fromArray(cam.matrix) : BONE_CAM);
    this.pipCam.matrixWorldNeedsUpdate = true;
    const hidden = [this.grid, this.tc.getHelper(), ...this.handles, ...[...this.bones.values()].map((b) => b.octa)];
    const prev = hidden.map((o) => o.visible);
    hidden.forEach((o) => { o.visible = false; });
    const x = w - pw - 10, y = 10;
    r.setScissorTest(true);
    r.setScissor(x, y, pw, ph);
    r.setViewport(x, y, pw, ph);
    r.setClearColor(0x2b3038);
    r.clear();
    r.render(this.scene, this.pipCam);
    r.setClearColor(0x000000);
    r.setScissorTest(false);
    hidden.forEach((o, i) => { o.visible = prev[i]; });
  }
}
