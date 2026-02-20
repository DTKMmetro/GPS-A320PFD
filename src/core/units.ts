export const METRES_TO_FEET = 3.280839895013123;
export const FEET_TO_METRES = 0.3048;
export const MPS_TO_KNOTS = 1.9438444924406;
export const FPM_FROM_MPS = 196.85039370078738;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function wrap360(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  return ((degrees % 360) + 360) % 360;
}

export function wrap180(degrees: number): number {
  const value = wrap360(degrees);
  return value > 180 ? value - 360 : value;
}

/** Signed shortest rotation from `from` to `to`, in [-180, 180). */
export function shortestDelta(fromDeg: number, toDeg: number): number {
  return wrap180(toDeg - fromDeg);
}

export function roundTo(value: number, step: number): number {
  if (!Number.isFinite(value) || step <= 0) return value;
  return Math.round(value / step) * step;
}

export function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clamp(t, 0, 1);
}

/** Unwrap a sequence of angles (degrees) to the nearest branch relative to the previous sample. */
export function unwrapAngleSeries(angles: number[]): number[] {
  if (angles.length === 0) return [];
  const result: number[] = [];
  let previous = angles[0];
  result.push(previous);
  for (let i = 1; i < angles.length; i += 1) {
    const next = previous + shortestDelta(previous, angles[i]);
    result.push(next);
    previous = next;
  }
  return result;
}
