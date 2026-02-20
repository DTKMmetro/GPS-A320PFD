/**
 * Project-owned synthetic vertical glide-path profile for live mode.
 *
 * The live screen has no real ILS receiver or runway database.  When the
 * existing LS display switch is on, and the aircraft is descending inside the
 * displayed radio-altitude range (RA ≤ 2500 ft), this module compares the
 * current DEM/GPS radio altitude with a nominal 3° path to the manually
 * entered airport distance.  The result feeds the existing G/S pointer only:
 * it is an approximate situational-awareness cue, NOT an ILS receiver,
 * certified glide-slope guidance, or a real A320 function.
 *
 * Geometry: ground distance (ft) = distanceNm × 6076.1155; actual angle =
 * atan2(RA_ft, groundDistance_ft); angular deviation = actual − 3°.  Positive
 * means above the nominal path (the PFD draws the G/S diamond below centre).
 * Full-scale is normalised to 0.8° and clamped to the existing ±1.5 pointer
 * scale.  Earth curvature, airport/runway elevation, DEM error, wind and the
 * manual distance's estimate error are not modelled.
 */

import { clamp } from '../core/units';

export const GLIDE_PATH_ANGLE_DEG = 3;
export const GLIDE_PATH_FULL_SCALE_DEG = 0.8;
/** Require a real descent so taxi, climb and level cruise do not show a G/S. */
export const GLIDE_PATH_MIN_DESCENT_FPM = 100;
export const FEET_PER_NAUTICAL_MILE = 6076.115485564304;

export interface GlidePathInput {
  radioAltitudeFt: number | null;
  distanceNm: number | null;
  verticalSpeedFpm: number | null;
  gpsFresh: boolean;
}

export interface GlidePathResult {
  /** Normalised angular deviation, positive = above the nominal 3° path. */
  deviation: number;
  /** Theoretical height above the airport on the nominal 3° path. */
  expectedHeightFt: number;
  /** Current geometric angle from the aircraft to the airport datum (deg). */
  actualAngleDeg: number;
  pathAngleDeg: number;
  fullScaleDeg: number;
}

export function expectedGlideHeightFt(
  distanceNm: number,
  angleDeg: number = GLIDE_PATH_ANGLE_DEG,
): number {
  if (!Number.isFinite(distanceNm) || distanceNm < 0 || !Number.isFinite(angleDeg)) return 0;
  return distanceNm * FEET_PER_NAUTICAL_MILE * Math.tan((angleDeg * Math.PI) / 180);
}

export function computeGlidePathDeviation(input: GlidePathInput): GlidePathResult | null {
  if (!input.gpsFresh) return null;
  const raFt = input.radioAltitudeFt;
  const distanceNm = input.distanceNm;
  const vsFpm = input.verticalSpeedFpm;
  if (raFt === null || !Number.isFinite(raFt) || raFt < 0) return null;
  if (distanceNm === null || !Number.isFinite(distanceNm) || distanceNm <= 0) return null;
  if (vsFpm === null || !Number.isFinite(vsFpm) || vsFpm > -GLIDE_PATH_MIN_DESCENT_FPM) return null;

  const groundDistanceFt = distanceNm * FEET_PER_NAUTICAL_MILE;
  const actualAngleDeg = (Math.atan2(raFt, groundDistanceFt) * 180) / Math.PI;
  const expectedHeightFt = expectedGlideHeightFt(distanceNm);
  const deviation = clamp(
    (actualAngleDeg - GLIDE_PATH_ANGLE_DEG) / GLIDE_PATH_FULL_SCALE_DEG,
    -1.5,
    1.5,
  );
  return {
    deviation,
    expectedHeightFt,
    actualAngleDeg,
    pathAngleDeg: GLIDE_PATH_ANGLE_DEG,
    fullScaleDeg: GLIDE_PATH_FULL_SCALE_DEG,
  };
}
