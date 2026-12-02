// Pose evaluation (Blender PoseBone.matrix in armature space) and pose editing helpers incl. two-bone IK.
// pose = { [bone]: { rot:[x,y,z] (Blender XYZ euler, radians), loc:[x,y,z] (bone-local, meters) } }
import { Matrix4, Quaternion, Vector3 } from 'three';
import { eulerToQuat, quatToEuler, v3 } from './bmath.js';
import { getBone, restMatrices, inverseRest, boneLength, validateChain, childrenOf } from './rig.js';

const ONE = new Vector3(1, 1, 1);
export const zeroCh = () => ({ rot: [0, 0, 0], loc: [0, 0, 0] });

export function basisMatrix(ch, out = new Matrix4()) {
  if (!ch) return out.identity();
  return out.compose(v3(ch.loc), eulerToQuat(ch.rot), ONE);
}

/** pose_bone.matrix = parent.matrix @ parent.rest^-1 @ rest @ basis (armature space). */
export function computeWorld(rig, pose, rest = restMatrices(rig), restInv = inverseRest(rest)) {
  const W = new Map();
  const basis = new Matrix4();
  for (const b of rig.bones) {
    const M = new Matrix4();
    if (b.parent && W.has(b.parent)) M.multiplyMatrices(W.get(b.parent), restInv.get(b.parent)).multiply(rest.get(b.name));
    else M.copy(rest.get(b.name));
    M.multiply(basisMatrix(pose[b.name], basis));
    W.set(b.name, M);
  }
  return W;
}

export function clonePose(pose) {
  const out = {};
  for (const [k, v] of Object.entries(pose)) out[k] = { rot: [...v.rot], loc: [...v.loc] };
  return out;
}

const quatOf = (m) => new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(m));
const posOf = (m) => new Vector3().setFromMatrixPosition(m);

/** Mutable pose with world-space editing helpers (used by IK, gizmos and generators). */
export class PoseCtx {
  constructor(rig, pose = {}) {
    this.rig = rig;
    this.rest = restMatrices(rig);
    this.restInv = inverseRest(this.rest);
    this.pose = pose;
    this._w = null;
  }
  has(n) { return !!getBone(this.rig, n); }
  ch(n) { return (this.pose[n] ??= zeroCh()); }
  reset() { this.pose = {}; this._w = null; }
  dirty() { this._w = null; }
  worlds() { return (this._w ??= computeWorld(this.rig, this.pose, this.rest, this.restInv)); }
  world(n) { return this.worlds().get(n); }
  worldPos(n) { return posOf(this.world(n)); }
  worldQuat(n) { return quatOf(this.world(n)); }
  tailPos(n) { return new Vector3(0, boneLength(getBone(this.rig, n)), 0).applyMatrix4(this.world(n)); }
  restPos(n) { return posOf(this.rest.get(n)); }
  restQuat(n) { return quatOf(this.rest.get(n)); }

  /** Matrix the bone's basis is applied to: parent.matrix @ parent.rest^-1 @ rest. */
  base(n) {
    const b = getBone(this.rig, n);
    const M = new Matrix4();
    if (b.parent) M.multiplyMatrices(this.world(b.parent), this.restInv.get(b.parent)).multiply(this.rest.get(n));
    else M.copy(this.rest.get(n));
    return M;
  }

  setLocalRot(n, rot) { this.ch(n).rot = [...rot]; this.dirty(); }
  setLocalLoc(n, loc) { this.ch(n).loc = [...loc]; this.dirty(); }

  setWorldQuat(n, q) {
    const local = quatOf(this.base(n)).invert().multiply(q);
    const c = this.ch(n);
    c.rot = quatToEuler(local, c.rot);
    this.dirty();
  }
  rotateWorld(n, axis, angle) {
    if (!angle) return;
    this.setWorldQuat(n, new Quaternion().setFromAxisAngle(axis, angle).multiply(this.worldQuat(n)));
  }
  /** Rotate around one of the bone's own rest-relative axes (0=X,1=Y,2=Z) in local space. */
  rotateLocal(n, axisIdx, angle) {
    const q = eulerToQuat(this.ch(n).rot);
    const ax = new Vector3().setComponent(axisIdx, 1);
    q.multiply(new Quaternion().setFromAxisAngle(ax, angle));
    this.ch(n).rot = quatToEuler(q, this.ch(n).rot);
    this.dirty();
  }
  setWorldHead(n, p) {
    const base = this.base(n);
    const local = p.clone().applyMatrix4(base.clone().invert());
    // basis = T(loc) * R: head moves by loc expressed in base space
    this.ch(n).loc = [local.x, local.y, local.z];
    this.dirty();
  }
  translateWorld(n, delta) { this.setWorldHead(n, this.worldPos(n).add(delta)); }

  /**
   * Gizmo move that keeps joints attached and bone lengths fixed. Unconnected bones just translate.
   * IK chain end (wrist, ankle): solve the chain, keep the end's world rotation.
   * Other connected bone: its head is a joint (elbow, knee…). Only the joint moves: the parent's head and this
   * bone's tail stay put, so the joint slides on the circle where both lengths still fit (closest point to
   * `target`); direct children keep their world rotation. A bone whose parent is the root can't move (it would
   * swing the whole body). Returns the bones changed.
   */
  moveHead(n, target) {
    const b = getBone(this.rig, n);
    if (!b.connect || !b.parent) { this.setWorldHead(n, target); return [n]; }
    const ik = this.rig.ik.find((c) => c.end === n && validateChain(this.rig, c));
    if (ik) { this.solveIK(ik, target, this.worldQuat(n)); return [ik.upper, ik.lower, n]; }
    const p = b.parent;
    if (!getBone(this.rig, p).parent) return [];
    const A = this.worldPos(p), C = this.tailPos(n), E0 = this.worldPos(n);
    const la = A.distanceTo(E0), lb = E0.distanceTo(C), d = A.distanceTo(C);
    if (d < 1e-6) return [];
    const axis = C.clone().sub(A).divideScalar(d);
    const x = (la * la - lb * lb + d * d) / (2 * d);
    const r = Math.sqrt(Math.max(0, la * la - x * x));
    const O = A.clone().addScaledVector(axis, x);
    const off = (v) => v.clone().sub(O).projectOnPlane(axis);
    let w = off(target);
    if (w.lengthSq() < 1e-12) w = off(E0);
    if (w.lengthSq() < 1e-12) return [];
    const E = O.clone().addScaledVector(w.normalize(), r);
    const kids = childrenOf(this.rig, n).map((c) => [c.name, this.worldQuat(c.name)]);
    const aim = (bone, pivot, from, to) => {
      const q = new Quaternion().setFromUnitVectors(from.sub(pivot).normalize(), to.clone().sub(pivot).normalize());
      this.setWorldQuat(bone, q.multiply(this.worldQuat(bone)));
    };
    aim(p, A, E0.clone(), E);
    aim(n, E, this.tailPos(n), C);
    kids.forEach(([c, q]) => this.setWorldQuat(c, q));
    return [p, n, ...kids.map(([c]) => c)];
  }

  /** Pole position for a chain: its pole direction follows the rotation of the upper bone's parent. */
  polePos(chain, target) {
    const up = getBone(this.rig, chain.upper);
    const dir = v3(chain.pole).normalize();
    if (up.parent) {
      const q = this.worldQuat(up.parent).multiply(this.restQuat(up.parent).invert());
      dir.applyQuaternion(q);
    }
    const A = this.worldPos(chain.upper);
    const reach = boneLength(up) + boneLength(getBone(this.rig, chain.lower));
    return A.clone().lerp(target, 0.5).addScaledVector(dir, reach);
  }

  /**
   * Two-bone IK. Moves the lower bone's tail to `target`, bends in the chain's current plane
   * (keeps knees/elbows as hinges) and twists the plane toward the pole. Optionally sets the end bone's world rotation.
   */
  solveIK(chain, target, endQuat = null, pole = null) {
    const { upper, lower, end } = chain;
    if (endQuat === null && end && this.has(end)) endQuat = this.worldQuat(end);
    pole ||= this.polePos(chain, target);
    const A = this.worldPos(upper), B = this.worldPos(lower), C = this.tailPos(lower);
    const la = A.distanceTo(B), lb = B.distanceTo(C);
    const d = Math.min(Math.max(A.distanceTo(target), Math.abs(la - lb) + 1e-4), la + lb - 1e-4);

    // 1) bend at the middle joint
    const u = A.clone().sub(B).normalize(), v = C.clone().sub(B).normalize();
    const betaCur = Math.acos(Math.min(1, Math.max(-1, u.dot(v))));
    const betaTgt = Math.acos(Math.min(1, Math.max(-1, (la * la + lb * lb - d * d) / (2 * la * lb))));
    let R2;
    const cr = new Vector3().crossVectors(v, u);
    if (cr.length() > 1e-4) {
      R2 = new Quaternion().setFromAxisAngle(cr.normalize(), betaCur - betaTgt);
    } else {
      // straight chain: hinge around the upper bone's X axis, bend toward the pole
      const hx = new Vector3(1, 0, 0).applyQuaternion(this.worldQuat(upper));
      let best = null;
      for (const s of [1, -1]) {
        const q = new Quaternion().setFromAxisAngle(hx, s * (Math.PI - betaTgt));
        const c2 = B.clone().add(v.clone().applyQuaternion(q).multiplyScalar(lb));
        const line = c2.clone().sub(A).normalize();
        const perp = B.clone().sub(A).addScaledVector(line, -B.clone().sub(A).dot(line));
        const score = perp.dot(pole.clone().sub(A));
        if (!best || score > best.score) best = { q, score };
      }
      R2 = best.q;
    }
    const C2 = B.clone().add(C.clone().sub(B).applyQuaternion(R2));

    // 2) aim the whole chain at the target, 3) twist the bend plane toward the pole
    const w = target.clone().sub(A).normalize();
    const R3 = new Quaternion().setFromUnitVectors(C2.clone().sub(A).normalize(), w);
    const B3 = B.clone().sub(A).applyQuaternion(R3);
    const pp = pole.clone().sub(A);
    const bP = B3.clone().addScaledVector(w, -B3.dot(w)), pP = pp.addScaledVector(w, -pp.dot(w));
    let R4 = new Quaternion();
    if (bP.length() > 1e-6 && pP.length() > 1e-6) {
      const ang = Math.atan2(w.dot(new Vector3().crossVectors(bP, pP)), bP.dot(pP));
      R4 = new Quaternion().setFromAxisAngle(w, ang);
    }
    const Q = R4.multiply(R3);
    const upperQ = Q.clone().multiply(this.worldQuat(upper));
    const lowerQ = Q.clone().multiply(R2).multiply(this.worldQuat(lower));
    this.setWorldQuat(upper, upperQ);
    this.setWorldQuat(lower, lowerQ);
    if (endQuat && end && this.has(end)) this.setWorldQuat(end, endQuat);
  }
}

/** Mirror a whole pose left<->right (Blender "paste X-flipped"). */
export function mirrorPose(pose, mirrorNameFn) {
  const out = {};
  for (const [n, p] of Object.entries(pose)) {
    out[mirrorNameFn(n)] = { rot: [p.rot[0], -p.rot[1], -p.rot[2]], loc: [-p.loc[0], p.loc[1], p.loc[2]] };
  }
  return out;
}
