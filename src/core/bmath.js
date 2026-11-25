// Blender-compatible math. All data lives in Blender armature space:
// right-handed, Z-up, character faces -Y, +X is the character's left, meters.
import { Vector3, Quaternion, Matrix4, Euler } from 'three';

export const DEG = Math.PI / 180;
export const RAD = 180 / Math.PI;

const _e = new Euler();

export const v3 = (a) => new Vector3(a[0], a[1], a[2]);
export const arr3 = (v) => [v.x, v.y, v.z];

/**
 * Port of Blender's vec_roll_to_mat3_normalized(): the bone rest rotation whose
 * Y column is `nor` (head->tail), twisted by `roll` radians around it.
 */
export function vecRollToMat4(nor, roll, out = new Matrix4()) {
  const x = nor.x, y = nor.y, z = nor.z;
  let theta = 1 + y;
  const thetaAlt = x * x + z * z;
  let c0, c1, c2;
  if (theta > 1e-5 || ((x || z) && theta > 1e-9)) {
    if (theta <= 1e-5) theta = thetaAlt * 0.5 + thetaAlt * thetaAlt * 0.125;
    c0 = [1 - (x * x) / theta, -x, (-x * z) / theta];
    c1 = [x, y, z];
    c2 = [(-x * z) / theta, -z, 1 - (z * z) / theta];
  } else {
    c0 = [-1, 0, 0];
    c1 = [0, -1, 0];
    c2 = [0, 0, 1];
  }
  const b = new Matrix4().set(
    c0[0], c1[0], c2[0], 0,
    c0[1], c1[1], c2[1], 0,
    c0[2], c1[2], c2[2], 0,
    0, 0, 0, 1,
  );
  return out.makeRotationAxis(nor, roll).multiply(b);
}

/** Blender Bone.matrix_local equivalent (armature space rest matrix). */
export function restMatrix(head, tail, roll, out = new Matrix4()) {
  const h = v3(head);
  const nor = v3(tail).sub(h);
  const len = nor.length();
  if (len < 1e-9) nor.set(0, 1, 0);
  else nor.divideScalar(len);
  vecRollToMat4(nor, roll, out);
  return out.setPosition(h);
}

/** Roll (radians) that makes the bone's local Z axis point as close as possible to `zHint` (like EditBone.align_roll). */
export function rollFromZHint(head, tail, zHint) {
  const nor = v3(tail).sub(v3(head)).normalize();
  const z0 = new Vector3().setFromMatrixColumn(vecRollToMat4(nor, 0), 2);
  const h = v3(zHint);
  h.addScaledVector(nor, -h.dot(nor));
  if (h.lengthSq() < 1e-12) return 0;
  h.normalize();
  return Math.atan2(nor.dot(new Vector3().crossVectors(z0, h)), z0.dot(h));
}

/** Blender rotation_mode 'XYZ' euler (radians) -> quaternion. Blender XYZ == three.js 'ZYX' (R = Rz*Ry*Rx). */
export function eulerToQuat(e, out = new Quaternion()) {
  return out.setFromEuler(_e.set(e[0], e[1], e[2], 'ZYX'));
}

const TAU = Math.PI * 2;
const wrapNear = (v, ref) => v + Math.round((ref - v) / TAU) * TAU;

/** Quaternion -> Blender XYZ euler; if `compat` is given, picks the equivalent euler closest to it (no flips). */
export function quatToEuler(q, compat = null) {
  _e.setFromQuaternion(q, 'ZYX');
  const a = [_e.x, _e.y, _e.z];
  if (!compat) return a;
  const b = [a[0] + Math.PI, Math.PI - a[1], a[2] + Math.PI];
  const wa = a.map((v, i) => wrapNear(v, compat[i]));
  const wb = b.map((v, i) => wrapNear(v, compat[i]));
  const dist = (e) => Math.abs(e[0] - compat[0]) + Math.abs(e[1] - compat[1]) + Math.abs(e[2] - compat[2]);
  return dist(wb) < dist(wa) ? wb : wa;
}

/** Quaternion from a rotation frame given desired Y and (approximate) Z directions. */
export function quatFromYZ(yDir, zDir) {
  const y = yDir.clone().normalize();
  const z = zDir.clone().addScaledVector(y, -zDir.dot(y)).normalize();
  const x = new Vector3().crossVectors(y, z);
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

export const round = (v, d) => {
  const p = 10 ** d;
  const r = Math.round(v * p) / p;
  return Object.is(r, -0) ? 0 : r;
};
