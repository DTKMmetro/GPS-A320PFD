import { describe, expect, it } from 'vitest';
import {
  attitudeFromCalibration,
  attitudeFromQuaternion,
  averageQuaternions,
  calibrateLevel,
  headingFromQuaternion,
  quatConjugate,
  quatFromAxisAngle,
  quatFromDeviceEuler,
  quatFromOrientationSample,
  quatMultiply,
  quatNormalize,
  quatRotateVector,
  type OrientationSample,
  type Quaternion,
} from '../src/core/orientation';

function attitudeAtReference(reference: Quaternion, current: Quaternion) {
  const forward = quatRotateVector(reference, [0, 1, 0]);
  const baseYawDeg = (Math.atan2(forward[0], forward[1]) * 180) / Math.PI;
  return attitudeFromQuaternion(
    { version: 1, qRef: reference, baseYawDeg, calibratedAtMs: 0, sampleCount: 20, screenAngleDeg: 0 },
    current,
    true,
    null,
    0,
  );
}

describe('quaternion orientation core', () => {
  it('maps the W3C identity pose to heading north', () => {
    expect(quatFromDeviceEuler(0, 0, 0)).toEqual([0, 0, 0, 1]);
    expect(headingFromQuaternion(quatFromDeviceEuler(0, 0, 0))).toBeCloseTo(0, 6);
  });

  it('rotates heading west for alpha=90 degrees', () => {
    const q = quatFromDeviceEuler(90, 0, 0);
    expect(headingFromQuaternion(q)).toBeCloseTo(270, 6);
  });

  it('applies the display-angle adapter so a landscape screen rotates the nose axis', () => {
    const q = quatFromDeviceEuler(0, 0, 0, 90);
    // UI top is device +x (east) when the viewport angle is +90.
    expect(headingFromQuaternion(q)).toBeCloseTo(90, 6);
    const forward = quatRotateVector(q, [0, 1, 0]);
    expect(forward[0]).toBeCloseTo(1, 6);
    expect(forward[1]).toBeCloseTo(0, 6);
  });

  it('normalizes and averages quaternions across the double-cover branch', () => {
    const a: Quaternion = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
    const b: Quaternion = [0, 0, -Math.sin(Math.PI / 8), -Math.cos(Math.PI / 8)];
    const avg = averageQuaternions([a, b]);
    expect(avg).not.toBeNull();
    expect(Math.abs(avg![3])).toBeCloseTo(Math.cos(Math.PI / 8), 6);
  });

  it('calibrates a 20 degree tilted phone and reports level at rest', () => {
    const mount = quatFromAxisAngle([1, 0, 0], 20);
    const eulerSamples: OrientationSample[] = Array.from({ length: 20 }, () => ({
      timestampMs: 0,
      alphaDeg: 0,
      betaDeg: 20,
      gammaDeg: 0,
      screenAngleDeg: 0,
      absolute: true,
    }));
    const cal = calibrateLevel(eulerSamples, 1234);
    expect(cal).not.toBeNull();
    expect(cal!.qRef[0]).toBeCloseTo(mount[0], 6);
    const attitude = attitudeFromQuaternion(cal!, mount);
    expect(attitude!.pitchDeg).toBeCloseTo(0, 5);
    expect(attitude!.rollDeg).toBeCloseTo(0, 5);
  });

  it('recovers a 5 degree nose-up and 7 degree right-bank relative to an arbitrary tilted mount', () => {
    const mount = quatMultiply(quatFromAxisAngle([1, 0, 0], 18), quatFromAxisAngle([0, 1, 0], -11));
    const qPitch = quatFromAxisAngle([1, 0, 0], 5);
    const qRoll = quatFromAxisAngle([0, 1, 0], 7);
    // Attitude update: first establish roll in the body frame, then pitch
    // about the reference right axis (R = Rx(pitch) * Ry(roll)).
    const current = quatMultiply(quatMultiply(qPitch, qRoll), mount);
    const attitude = attitudeAtReference(mount, current)!;
    expect(attitude.pitchDeg).toBeCloseTo(5, 4);
    expect(attitude.rollDeg).toBeCloseTo(7, 4);
  });

  it('does not mix heading into roll when the mount is yawed', () => {
    const yaw = quatFromAxisAngle([0, 0, 1], 35);
    const mountTilt = quatFromAxisAngle([1, 0, 0], 12);
    const mount = quatMultiply(yaw, mountTilt);
    const roll = quatFromAxisAngle([0, 1, 0], -8);
    // Roll about the aircraft's longitudinal axis at its calibration heading.
    const current = quatMultiply(quatMultiply(yaw, roll), mountTilt);
    const attitude = attitudeAtReference(mount, current)!;
    expect(Math.abs(attitude.pitchDeg)).toBeLessThan(1e-4);
    expect(attitude.rollDeg).toBeCloseTo(-8, 4);
  });

  it('calibrates an upright phone (beta 90°) using the screen normal as forward and maps tilt-back to nose-up', () => {
    const vertical = (betaDeg: number): OrientationSample[] =>
      Array.from({ length: 20 }, () => ({
        timestampMs: 0,
        alphaDeg: 0,
        betaDeg,
        gammaDeg: 0,
        screenAngleDeg: 0,
        absolute: true,
      }));
    const samples = vertical(90);
    const cal = calibrateLevel(samples, 0);
    expect(cal).not.toBeNull();
    const rest = attitudeFromCalibration(cal!, samples[0])!;
    expect(rest.pitchDeg).toBeCloseTo(0, 6);
    expect(rest.rollDeg).toBeCloseTo(0, 6);

    const pitchedUp = attitudeFromCalibration(cal!, vertical(100)[0])!;
    expect(pitchedUp.pitchDeg).toBeCloseTo(10, 4);
    expect(pitchedUp.rollDeg).toBeCloseTo(0, 4);
    const pitchedDown = attitudeFromCalibration(cal!, vertical(80)[0])!;
    expect(pitchedDown.pitchDeg).toBeCloseTo(-10, 4);
    expect(pitchedDown.rollDeg).toBeCloseTo(0, 4);

    // A right roll is a body rotation about the screen normal (device +z is
    // the opposite of the aircraft-forward reference -z).
    const rolledRight = quatMultiply(cal!.qRef, quatFromAxisAngle([0, 0, 1], -10));
    const roll = attitudeFromQuaternion(cal!, rolledRight)!;
    expect(roll.pitchDeg).toBeCloseTo(0, 4);
    expect(roll.rollDeg).toBeCloseTo(10, 4);
  });

  it('accepts a nearly vertical phone (beta 88°) and preserves the +10° pitch response', () => {
    const make = (betaDeg: number): OrientationSample[] =>
      Array.from({ length: 20 }, () => ({
        timestampMs: 0,
        alphaDeg: 0,
        betaDeg,
        gammaDeg: 0,
        screenAngleDeg: 0,
        absolute: true,
      }));
    const cal = calibrateLevel(make(88), 0);
    expect(cal).not.toBeNull();
    const rest = attitudeFromCalibration(cal!, make(88)[0])!;
    expect(rest.pitchDeg).toBeCloseTo(0, 5);
    expect(rest.rollDeg).toBeCloseTo(0, 5);
    const pitchedUp = attitudeFromCalibration(cal!, make(98)[0])!;
    expect(pitchedUp.pitchDeg).toBeCloseTo(10, 4);
    expect(pitchedUp.rollDeg).toBeCloseTo(0, 4);
  });

  it('returns null heading when relative orientation has no compass reference', () => {
    const q = quatFromAxisAngle([1, 0, 0], 20);
    const cal = {
      version: 1 as const,
      qRef: q,
      baseYawDeg: 0,
      calibratedAtMs: 0,
      sampleCount: 10,
      screenAngleDeg: 0,
    };
    const relative: OrientationSample = {
      timestampMs: 1,
      alphaDeg: 0,
      betaDeg: 20,
      gammaDeg: 0,
      screenAngleDeg: 0,
      absolute: false,
    };
    expect(attitudeFromCalibration(cal, relative)!.headingDeg).toBeNull();
  });

  it('keeps heading and attitude independent of screen rotation compensation', () => {
    const q = quatFromDeviceEuler(10, 15, -5, 90);
    const forward = quatRotateVector(q, [0, 1, 0]);
    expect(Math.hypot(forward[0], forward[1], forward[2])).toBeCloseTo(1, 6);
  });
});

describe('orientation sample validation', () => {
  it('rejects non-finite or null angles', () => {
    expect(
      quatFromOrientationSample({
        timestampMs: 0,
        alphaDeg: null,
        betaDeg: 0,
        gammaDeg: 0,
        screenAngleDeg: 0,
        absolute: true,
      }),
    ).toBeNull();
    expect(
      quatFromOrientationSample({
        timestampMs: 0,
        alphaDeg: 0,
        betaDeg: Number.NaN,
        gammaDeg: 0,
        screenAngleDeg: 0,
        absolute: true,
      }),
    ).toBeNull();
  });

  it('is normalized after multiplication', () => {
    const q = quatMultiply(quatFromAxisAngle([0, 0, 1], 30), quatConjugate(quatFromAxisAngle([1, 0, 0], 10)));
    expect(Math.hypot(...q)).toBeCloseTo(1, 10);
  });
});
