import * as THREE from "three";

const UP = new THREE.Vector3(0, 1, 0);
const TILT_AXIS = new THREE.Vector3(0, 0, 1);

/**
 * Plates are strung along one path, in index order — that order is what the
 * hover brush paints over.
 *
 * `curve` morphs the path continuously: 0 is a straight row, 0.5 a half turn,
 * 1 a closed ring. Add `rise` and the ring becomes a helix. Spacing is a
 * fraction of the plate diameter, so the default overlaps them the way the
 * slabs nest in the reference frame.
 */
export function computeLayout(params, diameter, positions, quaternions) {
  const { count, spread, curve, rise, tilt, twist } = params;
  const step = diameter * spread;
  const span = Math.max(count - 1, 1) * step;
  const theta = curve * Math.PI * 2;
  const radius = theta > 1e-3 ? span / theta : 0;
  const tiltRad = THREE.MathUtils.degToRad(tilt);

  const qHeading = new THREE.Quaternion();
  const qTilt = new THREE.Quaternion().setFromAxisAngle(TILT_AXIS, tiltRad);
  const qTwist = new THREE.Quaternion();
  const twistRad = THREE.MathUtils.degToRad(twist || 0);

  for (let i = 0; i < count; i++) {
    const t = count > 1 ? i / (count - 1) : 0.5;
    const s = (i - (count - 1) / 2) * step;

    let x = s;
    let z = 0;
    let heading = 0;

    if (radius > 0) {
      heading = s / radius;
      x = radius * Math.sin(heading);
      z = -radius * (1 - Math.cos(heading));
    }

    positions[i].set(x, (t - 0.5) * rise, z);

    qHeading.setFromAxisAngle(UP, -heading);
    // twist last, so it spins each object in its own plane rather than
    // swinging it around the world axis
    qTwist.setFromAxisAngle(UP, twistRad * t);
    quaternions[i].copy(qHeading).multiply(qTilt).multiply(qTwist);
  }
}

/**
 * Framing data for the current layout. The camera wants to sit near one end of
 * the sequence and look down it, so the plates stack up in perspective the way
 * the slabs do in the reference rather than spreading flat across the frame.
 */
export function layoutBounds(positions, count, plateRadius) {
  const center = new THREE.Vector3();
  for (let i = 0; i < count; i++) center.add(positions[i]);
  center.divideScalar(Math.max(count, 1));

  let far = 0;
  for (let i = 0; i < count; i++) {
    far = Math.max(far, positions[i].distanceTo(center));
  }

  // direction the sequence runs in, from the first plate to the last
  const axis = new THREE.Vector3().subVectors(positions[count - 1], positions[0]);
  if (axis.lengthSq() < 1e-6) axis.set(1, 0, 0);
  axis.normalize();

  const side = new THREE.Vector3().crossVectors(UP, axis).normalize();
  if (side.lengthSq() < 1e-6) side.set(0, 0, 1);

  return { center, radius: far + plateRadius, axis, side };
}

/**
 * Default camera direction. It leans towards the average plate normal so the
 * plates present their faces rather than their edges, then swings partway down
 * the row so the sequence still recedes into depth.
 */
export function defaultView(quaternions, count, axis, side) {
  const normal = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    normal.add(n.copy(UP).applyQuaternion(quaternions[i]));
  }
  if (normal.lengthSq() < 1e-6) normal.copy(UP);
  normal.normalize();
  if (normal.dot(UP) < 0) normal.negate();

  return normal
    .clone()
    .multiplyScalar(0.5)
    .addScaledVector(side, 0.9)
    .addScaledVector(axis, 0.2)
    .normalize();
}
