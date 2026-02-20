/**
 * A320 reference data used by the live GPS inference demo.
 *
 * NOT CERTIFIED A320 DATA.  These are project-owned, derived approximations
 * for a non-operational demonstration.  Values are based on the user-provided
 * Aerofly A320 parameter files (a320.tmc / copilot.tmc) and public A320
 * reference formulas; only derived parameters live here — no raw APK/TMC
 * files are copied into the project.
 *
 * 60 t / ISA sea-level VLS values are a *nominal* formula result (not the
 * FlapInfo.MinimumSpeed fields and not a weight/configuration-indexed
 * Airbus VLS).  The flaps inference thresholds 200/180/160/150 kt and the
 * 6 kt retraction hysteresis are the product's chosen heuristics and are
 * intentionally kept independent from FlapInfo.OptimumSpeed.
 */

/** m/s → kt conversion used throughout the derived A320 data. */
export const KT_PER_MPS = 1.9438444924406;

export type FlapConfig = 0 | 1 | 2 | 3 | 4;

export const A320_FLAP_CONFIGS: readonly FlapConfig[] = [0, 1, 2, 3, 4];

export function mpsToKt(valueMps: number): number {
  return valueMps * KT_PER_MPS;
}

export function ktToMps(valueKt: number): number {
  return valueKt / KT_PER_MPS;
}

/* -------------------------------------------------------------------------- */
/* Flap / airspeed limits (VFE, VMO/MMO reference data)                       */
/* -------------------------------------------------------------------------- */

/**
 * Maximum airspeed for the *current* flap configuration, derived from
 * copilot.tmc FlapInfo MaximumSpeed: 180.0 / 118.3 / 102.9 / 95.2 / 91.1 m/s.
 * The PFD's red/black VMAX barber uses VMAX = min(VMO, current VFE), so with
 * flaps extended it moves down with the flap configuration (see vmaxKt()).
 * Config 0 keeps the VMO value (350.1 kt) rather than the 349.9 kt VNE-derived
 * FlapInfo limit, matching the clean-configuration marker used previously.
 */
export const A320_VFE_MAX_KT: readonly [number, number, number, number, number] = [
  349.9, 230.0, 200.0, 185.1, 177.1,
];

/**
 * VFE of the *next* flap configuration for markers: index 0..3 are
 * 230 / 200 / 185.1 / 177.1 kt; index 4 has no next configuration (NaN).
 */
export const A320_VFE_NEXT_KT: readonly [number, number, number, number, number] = [
  230.0, 200.0, 185.1, 177.1, Number.NaN,
];

/** VFE for the 1+F takeoff configuration; kept for reference only. */
export const A320_VFE_1_PLUS_F_KT = 215.0;

/** VMO from a320.tmc MaximumAirspeed 180.1 m/s (350.1 kt). */
export const A320_VMO_KT = 350.1;

/** Clean-configuration VMAX: VMO, not the Flap0 VNE-derived 349.9 kt. */
export const A320_VMAX_KT = A320_VMO_KT;

/**
 * PFD VMAX (red/black overspeed barber) for the current flap configuration.
 * On the A320 the maximum permitted speed is the lowest of VMO/MMO and the
 * current flap VFE; config 0 (clean) uses VMO 350.1 kt.  With flaps extended
 * the band moves down with the configuration:
 *   clean 350.1, 1 230.0, 2 200.0, 3 185.1, 4 177.1 kt.
 * The next-flap limit is still reported separately by the VFE marker.
 */
export function vmaxKt(config: number): number {
  if (!Number.isInteger(config) || config < 0 || config > 4) return A320_VMAX_KT;
  return config === 0 ? A320_VMAX_KT : Math.min(A320_VMAX_KT, A320_VFE_MAX_KT[config]);
}

/**
 * VFE next marker value, or null for flap configuration 4 (no next config).
 */
export function vfeNextKt(config: FlapConfig): number | null {
  if (!Number.isInteger(config) || config < 0 || config > 4) return null;
  const value = A320_VFE_NEXT_KT[config];
  return Number.isFinite(value) ? value : null;
}

/* -------------------------------------------------------------------------- */
/* Nominal VLS at 60 t / ISA sea level (derived formula, NOT FlapInfo minimum) */
/* -------------------------------------------------------------------------- */

export const A320_DEFAULT_GROSS_MASS_KG = 60000;
export const A320_G0 = 9.80665;
export const A320_RHO0 = 1.225;
export const A320_WING_AREA_M2 = 124;

/**
 * Low-speed lift coefficients for configs 0..4.  These are the CL values
 * behind the nominal VLS demonstration (not the CLmax used for a certified
 * stall-speed schedule).
 */
export const A320_CL_LOW_SPEED: readonly [number, number, number, number, number] = [
  0.85, 1.43, 1.5, 1.65, 1.74,
];

/** Minimum control speed in landing configuration (kt). */
export const A320_VMCLANDING_KT = 113.0;

/** VLS must stay at least this far below the next configuration's VFE. */
export const A320_VLS_VFE_MARGIN_KT = 5.0;

/**
 * Nominal 1g lift-equation speed at 60 000 kg, ISA sea level:
 *   V = sqrt(2 * m * g / (rho * S * CL)) * m/s→kt
 * then floored at VMCLANDING (113 kt) and capped at VFE_next − 5 kt where a
 * next configuration exists.  No speedbrake factor is applied.
 *
 * Expected nominal values: [185.6, 143.1, 139.7, 133.2, 129.7] kt.
 */
export function computeNominalVlsKt(config: FlapConfig): number {
  if (!Number.isInteger(config) || config < 0 || config > 4) return Number.NaN;
  const cl = A320_CL_LOW_SPEED[config];
  if (!Number.isFinite(cl) || cl <= 0) return Number.NaN;
  const vStallMps = Math.sqrt(
    (2 * A320_DEFAULT_GROSS_MASS_KG * A320_G0) / (A320_RHO0 * A320_WING_AREA_M2 * cl),
  );
  const vStallKt = mpsToKt(vStallMps);
  const nextVfe = vfeNextKt(config);
  const upperCap =
    nextVfe !== null ? nextVfe - A320_VLS_VFE_MARGIN_KT : Number.POSITIVE_INFINITY;
  return Math.min(Math.max(vStallKt, A320_VMCLANDING_KT), upperCap);
}

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Reference nominal VLS per configuration (kt, one decimal), for the VLS
 * marker and tests: [185.6, 143.1, 139.7, 133.2, 129.7].
 * Compare thresholds/limits with the unrounded formula when precision matters.
 */
export const A320_VLS_KT: readonly [number, number, number, number, number] = [
  roundToTenth(computeNominalVlsKt(0)),
  roundToTenth(computeNominalVlsKt(1)),
  roundToTenth(computeNominalVlsKt(2)),
  roundToTenth(computeNominalVlsKt(3)),
  roundToTenth(computeNominalVlsKt(4)),
];

/** Alias with an explicit "nominal" name for the same 60 t/ISA VLS values. */
export const A320_NOMINAL_VLS_KT = A320_VLS_KT;

/* -------------------------------------------------------------------------- */
/* Reference speeds / backup values                                           */
/* -------------------------------------------------------------------------- */

/** copilot.tmc ApproachSpeed 69.45 m/s (≈135 kt); VAPP marker value. */
export const A320_VAPP_KT = 135.0;
export const A320_APPROACH_SPEED_KT = A320_VAPP_KT;

/** copilot.tmc InitialClimbSpeed and PatternSpeed (reference only). */
export const A320_INITIAL_CLIMB_SPEED_KT = 150.0;
export const A320_PATTERN_SPEED_KT = 180.0;

/** a320.tmc CruiseAirspeed 154.3 m/s (≈299.9 kt); reference only. */
export const A320_CRUISE_SPEED_KT = 299.9;

/**
 * FlapInfo OptimumSpeed converted to kt (209.9 / 199.8 / 179.8 / 150.0 /
 * 140.0).  These equal the 60 t 1g CLopt-derived speeds and are kept only as
 * a future alternative threshold table; the default inference thresholds are
 * the user-specified 200/180/160/150 kt below.
 */
export const A320_FLAP_OPTIMUM_SPEEDS_KT: readonly [
  number,
  number,
  number,
  number,
  number,
] = [209.9, 199.8, 179.8, 150.0, 140.0];

/**
 * FlapInfo MinimumSpeed converted to kt (166.6 / 130.0 / 129.8 / 127.9 /
 * 110.0).  Kept only as raw reference; these are NOT the nominal VLS used by
 * the PFD markers (see A320_VLS_KT / computeNominalVlsKt).
 */
export const A320_FLAP_MINIMUM_SPEEDS_KT: readonly [
  number,
  number,
  number,
  number,
  number,
] = [166.6, 130.0, 129.8, 127.9, 110.0];

/**
 * Compatibility table (config, minKt, optKt, maxKt).  `minKt` is the *nominal
 * formula VLS* (not FlapInfo MinimumSpeed); `optKt` is FlapInfo OptimumSpeed
 * and is a future alternative threshold only; `maxKt` is FlapInfo VFE max for
 * the current configuration.  Do not use `maxKt` for the VFE marker — the
 * marker uses the next-configuration VFE from vfeNextKt().
 *
 * Declared after A320_FLAP_OPTIMUM_SPEEDS_KT so module initialisation never
 * hits a const temporal-dead-zone ReferenceError.
 */
export const A320_FLAP_TABLE: readonly {
  config: FlapConfig;
  minKt: number;
  optKt: number;
  maxKt: number;
}[] = A320_FLAP_CONFIGS.map((config) => ({
  config,
  minKt: A320_VLS_KT[config],
  optKt: A320_FLAP_OPTIMUM_SPEEDS_KT[config],
  maxKt: A320_VFE_MAX_KT[config],
}));

/* -------------------------------------------------------------------------- */
/* Flap inference schedule (product heuristic, not APK data)                  */
/* -------------------------------------------------------------------------- */

/**
 * Default GS thresholds (kt) for extending to FLAPS 1..4.  These are the
 * user's required 200/180/160/150 schedule and match the demo thresholds.
 */
export const FLAP_EXTENSION_SPEEDS_KT: readonly [number, number, number, number] = [
  200, 180, 160, 150,
];

/**
 * Future alternative: FlapInfo.OptimumSpeed rounded (200/180/150/140).
 * Not used by default; pass as `extensionSpeedsKt` to opt in.
 */
export const FLAP_EXTENSION_SPEEDS_MODEL_KT: readonly [number, number, number, number] = [
  200, 180, 150, 140,
];

/** Retraction hysteresis added to the extension threshold (kt). */
export const FLAP_HYSTERESIS_KT = 6;

/** Default dwell before a changed target configuration is committed (s). */
export const FLAP_DWELL_S = 1;
