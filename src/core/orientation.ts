import { clamp, wrap360 } from './units';

/**
 * Quaternion in [x, y, z, w] order.  The local frame used by the PFD is
 * right-handed: +x = screen right, +y = screen top / aircraft nose, +z = out
 * of the screen (roughly upward when the phone lies flat).
 */
export type Quaternion = [number, number, number, number];

export interface OrientationSample {
  timestampMs: number;
  alphaDeg: number | null;
  betaDeg: number | null;
  gammaDeg: number | null;
  /** `screen.orientation.angle` in degrees at the time of the event. */
  screenAngleDeg: number;
  absolute: boolean;
  /** Optional OS-provided magnetic heading for the top of the *display*. */
  compassHeadingDeg?: number | null;
}

export interface CalibrationData {
  version: 1;
  /** Display-frame orientation at the calibrated pose. */
  qRef: Quaternion;
  /**
   * Yaw of the calibration reference forward axis, used to define the lateral
   * frame.  For a flat/ tilt-back phone the reference is the display top; for
   * an upright phone (top nearly vertical) the reference is the screen normal
   * pointing into the display, so a vertical hand-held or mounted phone can
   * still be calibrated.
   */
  baseYawDeg: number;
  calibratedAtMs: number;
  sampleCount: number;
  screenAngleDeg: number;
}

export interface CalibratedAttitude {
  pitchDeg: number;
  rollDeg: number;
  /** Signed magnetic heading of the display top (degrees clockwise from north). */
  headingDeg: number | null;
}

/**
 * Minimum usable orientation samples for calibrateLevel.  Real mobile
 * browsers can deliver sparse orientation events (especially while stationary
 * and tilted), so a short user-gesture burst may only contain 3-4 samples.
 * The quaternion average is still well-defined for 3+ samples.
 */
export const MIN_CALIBRATION_SAMPLES = 3;

export function quatIdentity(): Quaternion {
  return [0, 0, 0, 1];
}

export function quatMultiply(a: Quaternion, b: Quaternion): Quaternion {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatConjugate(q: Quaternion): Quaternion {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatNormalize(q: Quaternion): Quaternion {
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(length) || length < 1e-12) return quatIdentity();
  return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

export function quatFromAxisAngle(axis: [number, number, number], angleDeg: number): Quaternion {
  const length = Math.hypot(axis[0], axis[1], axis[2]);
  if (length < 1e-12) return quatIdentity();
  const half = (angleDeg * Math.PI) / 360;
  const s = Math.sin(half) / length;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

export function quatRotateVector(q: Quaternion, v: [number, number, number]): [number, number, number] {
  // v' = v + 2 * cross(q.xyz, cross(q.xyz, v) + w*v)
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  const cx = y * vz - z * vy + w * vx;
  const cy = z * vx - x * vz + w * vy;
  const cz = x * vy - y * vx + w * vz;
  return [
    vx + 2 * (y * cz - z * cy),
    vy + 2 * (z * cx - x * cz),
    vz + 2 * (x * cy - y * cx),
  ];
}

/**
 * Convert W3C deviceorientation intrinsic Z-X'-Y'' angles to a quaternion
 * that maps display-frame vectors to Earth ENU coordinates (+x east, +y
 * north, +z up).  The display-angle adapter follows the same convention as
 * the browser's screen.orientation.angle (clockwise rotation of the viewport).
 */
export function quatFromDeviceEuler(
  alphaDeg: number,
  betaDeg: number,
  gammaDeg: number,
  screenAngleDeg = 0,
): Quaternion {
  const qz = quatFromAxisAngle([0, 0, 1], alphaDeg);
  const qx = quatFromAxisAngle([1, 0, 0], betaDeg);
  const qy = quatFromAxisAngle([0, 1, 0], gammaDeg);
  const qDevice = quatMultiply(quatMultiply(qz, qx), qy);
  // Display axes expressed in device axes are rotated by -screenAngle about device z.
  const qScreen = quatFromAxisAngle([0, 0, 1], -screenAngleDeg);
  return quatNormalize(quatMultiply(qDevice, qScreen));
}

export function quatFromOrientationSample(sample: OrientationSample): Quaternion | null {
  const { alphaDeg, betaDeg, gammaDeg } = sample;
  if (![alphaDeg, betaDeg, gammaDeg, sample.screenAngleDeg].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return null;
  }
  return quatFromDeviceEuler(alphaDeg as number, betaDeg as number, gammaDeg as number, sample.screenAngleDeg);
}

export function headingFromQuaternion(q: Quaternion): number {
  const forward = quatRotateVector(q, [0, 1, 0]);
  return wrap360((Math.atan2(forward[0], forward[1]) * 180) / Math.PI);
}

export function averageQuaternions(quaternions: Quaternion[]): Quaternion | null {
  const valid = quaternions.filter((q) => q.every(Number.isFinite));
  if (valid.length === 0) return null;
  let reference = quatNormalize(valid[0]);
  const sum: Quaternion = [0, 0, 0, 0];
  for (const q of valid) {
    const normalized = quatNormalize(q);
    const dot =
      normalized[0] * reference[0] +
      normalized[1] * reference[1] +
      normalized[2] * reference[2] +
      normalized[3] * reference[3];
    const sign = dot < 0 ? -1 : 1;
    sum[0] += normalized[0] * sign;
    sum[1] += normalized[1] * sign;
    sum[2] += normalized[2] * sign;
    sum[3] += normalized[3] * sign;
  }
  reference = quatNormalize(sum);
  return reference;
}

/**
 * Calibrate "aircraft level" from a stationary burst.  For a flat or tilted
 * phone the horizontal projection of the display-top vector defines the nose
 * reference.  When the phone is held upright (display top nearly vertical)
 * that projection vanishes, so the screen normal pointing into the display is
 * used instead; this keeps vertical hand-held and mounted use calibratable.
 * The remaining pitch/roll of the phone is stored in qRef and removed later.
 */
export function calibrateLevel(samples: OrientationSample[], calibratedAtMs: number): CalibrationData | null {
  const quats = samples
    .map((sample) => quatFromOrientationSample(sample))
    .filter((q): q is Quaternion => q !== null);
  if (quats.length < MIN_CALIBRATION_SAMPLES) return null;
  const qRef = averageQuaternions(quats);
  if (!qRef) return null;
  const top = quatRotateVector(qRef, [0, 1, 0]);
  const topHorizontal = Math.hypot(top[0], top[1]);
  // Flat/tilted mount: aircraft nose ~ display top.  Upright mount: the
  // display top points at the sky; the nose reference is the direction into
  // the screen (device -z), which is horizontal for an upright display.
  const forward = topHorizontal >= 0.25
    ? top
    : quatRotateVector(qRef, [0, 0, -1]);
  const horizontal = Math.hypot(forward[0], forward[1]);
  if (horizontal < 0.25) return null;
  return {
    version: 1,
    qRef,
    baseYawDeg: wrap360((Math.atan2(forward[0], forward[1]) * 180) / Math.PI),
    calibratedAtMs,
    sampleCount: quats.length,
    screenAngleDeg: samples[samples.length - 1].screenAngleDeg,
  };
}

function isCalibration(value: unknown): value is CalibrationData {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CalibrationData>;
  return (
    candidate.version === 1 &&
    Array.isArray(candidate.qRef) &&
    candidate.qRef.length === 4 &&
    candidate.qRef.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    typeof candidate.baseYawDeg === 'number' &&
    Number.isFinite(candidate.baseYawDeg)
  );
}

export function sanitizeCalibration(value: unknown): CalibrationData | null {
  return isCalibration(value) ? (value as CalibrationData) : null;
}

/**
 * Remove the calibrated mounting pose and return pitch/roll relative to it.
 * The delta quaternion is conjugated into the frame whose forward axis is the
 * horizontal projection of the phone top at calibration.  This is what makes
 * a tilted or flat phone usable after calibration.
 */
export function attitudeFromCalibration(
  calibration: CalibrationData,
  sample: OrientationSample,
): CalibratedAttitude | null {
  const qCur = quatFromOrientationSample(sample);
  if (!qCur) return null;
  return attitudeFromQuaternion(calibration, qCur, sample.absolute, sample.compassHeadingDeg ?? null, sample.screenAngleDeg);
}

/** Quaternion-only core used by calibration tests and future native adapters. */
export function attitudeFromQuaternion(
  calibration: CalibrationData,
  qCurrent: Quaternion,
  absolute = true,
  compassHeadingDeg: number | null = null,
  screenAngleDeg = 0,
): CalibratedAttitude | null {
  const qCur = quatNormalize(qCurrent);
  const qRef = quatNormalize(calibration.qRef);
  // A compass heading is clockwise from north, whereas Rz(angle) maps +y to
  // heading -angle, so the lateral reference frame is Rz(-baseYaw).
  const qBase = quatFromAxisAngle([0, 0, 1], -calibration.baseYawDeg);
  const qDeltaWorld = quatMultiply(qCur, quatConjugate(qRef));
  const qA = quatNormalize(quatMultiply(quatMultiply(quatConjugate(qBase), qDeltaWorld), qBase));

  const right = quatRotateVector(qA, [1, 0, 0]);
  const forward = quatRotateVector(qA, [0, 1, 0]);
  const up = quatRotateVector(qA, [0, 0, 1]);
  const pitchDeg = (Math.asin(clamp(forward[2], -1, 1)) * 180) / Math.PI;
  const rollDeg = (Math.atan2(-right[2], up[2]) * 180) / Math.PI;

  let headingDeg: number | null;
  if (typeof compassHeadingDeg === 'number' && Number.isFinite(compassHeadingDeg)) {
    // Native compass headings describe the device top.  Rotate to display top.
    headingDeg = wrap360(compassHeadingDeg + screenAngleDeg);
  } else if (absolute) {
    headingDeg = headingFromQuaternion(qCur);
  } else {
    headingDeg = null;
  }
  return { pitchDeg, rollDeg, headingDeg };
}
