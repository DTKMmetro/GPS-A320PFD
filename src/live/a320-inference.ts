/**
 * Project-owned live A320 configuration/speed-reference inference.
 *
 * This is NOT an A320 autopilot/flap computer and NOT a reproduction of
 * Aerofly behaviour.  It consumes only GPS ground speed, GPS-derived AGL
 * (terrain-subtracted), V/S and freshness, and produces a heuristic flap
 * configuration plus VLS / VFE / VMAX / VAPP reference markers.  It never
 * produces FMA modes, FD/AP/A-THR/ILS/CAT, target speeds, messages or audio.
 *
 * The pure data/formulas live in `src/a320`.  Design reference:
 * docs/live-a320-inference.md (frame-driven state machine).  Lead-approved
 * deviations from the first design draft are marked with "LEAD:" below:
 *  - nominal VLS uses the 60 t/ISA formula (not FlapInfo MinimumSpeed);
 *  - VFE marker = next-configuration VFE; VMAX = min(VMO, current flap VFE),
 *    so the red/black overspeed band follows the inferred flap configuration;
 *  - VAPP 135 kt appears in approach for every configuration 0..4;
 *  - climbing is inferred/displayed (only approach excludes climb).
 *
 * No DOM, no real clock (all time comes from `input.nowMs`), no randomness.
 */

import type { SpeedMarker } from '../types';
import {
  A320_VAPP_KT,
  A320_VFE_1_PLUS_F_KT,
  A320_VFE_MAX_KT,
  A320_VLS_KT,
  A320_VMO_KT,
  FLAP_DWELL_S,
  FLAP_EXTENSION_SPEEDS_KT,
  FLAP_HYSTERESIS_KT,
  vfeNextKt,
  vmaxKt,
  type FlapConfig,
} from '../a320';

export {
  A320_APPROACH_SPEED_KT,
  A320_CRUISE_SPEED_KT,
  A320_DEFAULT_GROSS_MASS_KG,
  A320_FLAP_CONFIGS,
  A320_FLAP_MINIMUM_SPEEDS_KT,
  A320_FLAP_OPTIMUM_SPEEDS_KT,
  A320_FLAP_TABLE,
  A320_G0,
  A320_INITIAL_CLIMB_SPEED_KT,
  A320_NOMINAL_VLS_KT,
  A320_PATTERN_SPEED_KT,
  A320_RHO0,
  A320_VAPP_KT,
  A320_VFE_1_PLUS_F_KT,
  A320_VFE_MAX_KT,
  A320_VFE_NEXT_KT,
  A320_VLS_KT,
  A320_VLS_VFE_MARGIN_KT,
  A320_VMCLANDING_KT,
  A320_VMAX_KT,
  A320_VMO_KT,
  A320_WING_AREA_M2,
  A320_CL_LOW_SPEED,
  FLAP_DWELL_S,
  FLAP_EXTENSION_SPEEDS_KT,
  FLAP_EXTENSION_SPEEDS_MODEL_KT,
  FLAP_HYSTERESIS_KT,
  KT_PER_MPS,
  computeNominalVlsKt,
  ktToMps,
  mpsToKt,
  vfeNextKt,
  vmaxKt,
} from '../a320';
export type { FlapConfig } from '../a320';

export type A320InferredPhase = 'unavailable' | 'ground' | 'climb' | 'level' | 'descent';

export interface A320InferenceInput {
  /** Pipeline frame time (tests use a fake clock). */
  nowMs: number;
  /** Same as the pipeline's gpsFresh; false resets all inference state. */
  gpsFresh: boolean;
  /** Ground speed, NOT IAS.  Null/invalid means no usable velocity sample. */
  groundSpeedKt: number | null;
  /** AGL in feet from the GPS/DEM altimetry (pipeline raFt equivalent). */
  aglFt: number | null;
  /** Vertical speed in fpm or null when not estimated. */
  verticalSpeedFpm: number | null;
}

export interface A320InferenceOptions {
  /** Thresholds to select FLAPS 1..4 (default 200/180/160/150 kt). */
  extensionSpeedsKt?: readonly [number, number, number, number];
  /** Retraction hysteresis added to the threshold (default 6 kt). */
  hysteresisKt?: number;
  /** GS EMA time constant in seconds; 0 disables smoothing (tests). */
  smoothingTauS?: number;
  /** Time a new target configuration must persist (default 1 s). */
  dwellS?: number;
  /** Continuous fresh-data time required after (re)acquisition (default 2 s). */
  freshConfirmS?: number;
  /** Maximum AGL for extension/display (default 10000 ft). */
  maxExtensionAglFt?: number;
  /** AGL at/below which the aircraft is considered on the ground (default 50 ft). */
  groundEntryAglFt?: number;
  /** AGL above which a ground aircraft may become airborne (default 200 ft). */
  groundExitAglFt?: number;
  /** Time above groundExitAglFt needed to leave ground (default 1 s). */
  groundExitDwellS?: number;
  /** GS below which the aircraft is considered on the ground (default 30 kt). */
  taxiMaxSpeedKt?: number;
  /** V/S above/below which the phase is climb/descent (default ±300 fpm). */
  climbThresholdFpm?: number;
  /** Low-AGL approach window for VAPP (default 2500 ft, non-climb only). */
  approachMaxAglFt?: number;
}

export interface A320InferenceState {
  phase: A320InferredPhase;
  flapConfig: FlapConfig;
  /** True only when inferred markers are allowed to be displayed. */
  active: boolean;
  /**
   * True while the inferred climb-out configuration is the takeoff CONF 1+F
   * (FLAPS 1): slats + flaps 1, VFE/VMAX 215 kt.  This is distinct from the
   * clean approach FLAPS 1 (VFE/VMAX 230 kt).  It is a presentation
   * assumption, not a sensed flap-handle position.
   */
  onePlusF: boolean;
  /**
   * Low AGL, airborne and not climbing (phase descent or level).  VAPP is
   * appended to speedMarkers for every flapConfig while approach is true.
   */
  approach: boolean;
  /** Pure speed-table target before dwell; useful for diagnostics/tests. */
  scheduleTarget: FlapConfig;
  smoothedSpeedKt: number | null;
  speedMarkers: SpeedMarker[];
}

/** Default approach AGL threshold (lead-approved heuristic, not APK data). */
export const A320_APPROACH_MAX_AGL_FT = 2500;

/**
 * Live takeoff/climb-out configuration assumption.
 *
 * The real takeoff flap setting is selected by the crew (CONF 1+F, 2 or 3)
 * and cannot be sensed from GPS.  The previous speed-only schedule applied
 * the approach table during climb and showed FLAPS 4/3 immediately after
 * liftoff at 150–160 kt, which looked like an approach flap selection during
 * takeoff.  For the live presentation, climb-out is therefore assumed to be
 * the normal A320 takeoff configuration CONF 1+F: climb is capped at FLAPS 1
 * and its markers use the 1+F limits (VFE/VMAX 215 kt, VLS 143.1 kt, next
 * VFE 200 kt).  Above the S-speed threshold (206 kt) the inferred config
 * retracts to clean.  This is a documented presentation assumption, not a
 * reading of the actual flap handle and not a certified takeoff-flap
 * schedule.
 */
export const A320_CLIMBOUT_MAX_FLAP_CONFIG: FlapConfig = 1;

/** Defaults for the heuristic inference options (all are project choices). */
export const A320_INFERENCE_DEFAULT_OPTIONS = {
  extensionSpeedsKt: FLAP_EXTENSION_SPEEDS_KT,
  hysteresisKt: FLAP_HYSTERESIS_KT,
  smoothingTauS: 2,
  dwellS: FLAP_DWELL_S,
  freshConfirmS: 2,
  maxExtensionAglFt: 10000,
  groundEntryAglFt: 50,
  groundExitAglFt: 200,
  groundExitDwellS: 1,
  taxiMaxSpeedKt: 30,
  climbThresholdFpm: 300,
  approachMaxAglFt: A320_APPROACH_MAX_AGL_FT,
} as const;

/**
 * Pure speed-table schedule.  Thresholds are the user-required extension
 * values (default 200/180/160/150 kt); retraction needs the threshold of the
 * next lower configuration plus hysteresis (6 kt), giving 156/166/186/206.
 * Cascades through multiple configurations in one call.
 */
export function liveFlapSchedule(
  current: FlapConfig,
  speedKt: number,
  allowExtension: boolean,
  allowRetraction: boolean,
  extensionSpeedsKt: readonly [number, number, number, number] = FLAP_EXTENSION_SPEEDS_KT,
  hysteresisKt: number = FLAP_HYSTERESIS_KT,
): FlapConfig {
  let config: FlapConfig = current;
  if (!Number.isFinite(speedKt)) return config;
  for (let guard = 0; guard < 16; guard += 1) {
    let next: FlapConfig = config;
    if (
      allowExtension &&
      config < 4 &&
      speedKt <= extensionSpeedsKt[config as 0 | 1 | 2 | 3]
    ) {
      next = (config + 1) as FlapConfig;
    } else if (
      allowRetraction &&
      config > 0 &&
      speedKt >= extensionSpeedsKt[(config - 1) as 0 | 1 | 2 | 3] + hysteresisKt
    ) {
      next = (config - 1) as FlapConfig;
    }
    if (next === config) break;
    config = next;
  }
  return config;
}

/**
 * Reference markers for the inferred configuration.
 * LEAD: VLS = nominal 60 t/ISA formula; VFE = VFE of the next configuration
 * (config 0..3 only); VMAX = min(VMO, current-config VFE) — 350.1 clean,
 * then 230 / 200 / 185.1 / 177.1 with flaps 1 / 2 / 3 / 4; VAPP = 135 in
 * approach only.  Thus the red/black speed envelope follows flap selection.
 */
function buildSpeedMarkers(config: FlapConfig, approach: boolean, onePlusF = false): SpeedMarker[] {
  // CONF 1+F (takeoff/climb-out) uses the 1+F VFE 215 kt as VMAX, unlike the
  // clean flap-1 configuration whose VMAX is 230 kt.
  const vmaxValue =
    onePlusF && config === 1
      ? Math.min(A320_VMO_KT, A320_VFE_1_PLUS_F_KT)
      : vmaxKt(config);
  const markers: SpeedMarker[] = [
    { kind: 'vls', valueKt: A320_VLS_KT[config] },
    { kind: 'vmax', valueKt: vmaxValue },
  ];
  const vfe = vfeNextKt(config);
  if (vfe !== null) markers.push({ kind: 'vfe', valueKt: vfe });
  if (approach) markers.push({ kind: 'vapp', valueKt: A320_VAPP_KT });
  return markers;
}

/**
 * Frame-driven heuristic inference.  Call `update()` once per pipeline frame
 * with the current GPS/AGL/V-S values; call `reset()` on GPS loss, page hide,
 * mode change or resetTransient().  `snapshot()` is read-only.
 */
export class A320Inference {
  private readonly opts: Required<A320InferenceOptions>;
  private lastMs: number | null = null;
  private freshSinceMs: number | null = null;
  private smoothedKt: number | null = null;
  private config: FlapConfig = 0;
  private pendingTarget: FlapConfig | null = null;
  private pendingSinceMs: number | null = null;
  private ground = false;
  private groundExitSinceMs: number | null = null;
  private phase: A320InferredPhase = 'unavailable';
  private active = false;
  private approach = false;
  private scheduleTarget: FlapConfig = 0;

  constructor(options: A320InferenceOptions = {}) {
    this.opts = {
      extensionSpeedsKt: options.extensionSpeedsKt ?? FLAP_EXTENSION_SPEEDS_KT,
      hysteresisKt: options.hysteresisKt ?? FLAP_HYSTERESIS_KT,
      smoothingTauS: options.smoothingTauS ?? 2,
      dwellS: options.dwellS ?? FLAP_DWELL_S,
      freshConfirmS: options.freshConfirmS ?? 2,
      maxExtensionAglFt: options.maxExtensionAglFt ?? 10000,
      groundEntryAglFt: options.groundEntryAglFt ?? 50,
      groundExitAglFt: options.groundExitAglFt ?? 200,
      groundExitDwellS: options.groundExitDwellS ?? 1,
      taxiMaxSpeedKt: options.taxiMaxSpeedKt ?? 30,
      climbThresholdFpm: options.climbThresholdFpm ?? 300,
      approachMaxAglFt: options.approachMaxAglFt ?? A320_APPROACH_MAX_AGL_FT,
    };
  }

  /** Clear all history: next valid frame starts a new 2 s confirmation window. */
  reset(): void {
    this.lastMs = null;
    this.freshSinceMs = null;
    this.smoothedKt = null;
    this.config = 0;
    this.pendingTarget = null;
    this.pendingSinceMs = null;
    this.ground = false;
    this.groundExitSinceMs = null;
    this.phase = 'unavailable';
    this.active = false;
    this.approach = false;
    this.scheduleTarget = 0;
  }

  /** Current state without advancing any clock or timer. */
  snapshot(): A320InferenceState {
    const onePlusF = this.active && this.phase === 'climb' && this.config === 1;
    return {
      phase: this.phase,
      flapConfig: this.config,
      active: this.active,
      onePlusF,
      approach: this.approach,
      scheduleTarget: this.scheduleTarget,
      smoothedSpeedKt: this.smoothedKt,
      speedMarkers: this.active
        ? buildSpeedMarkers(this.config, this.approach, onePlusF)
        : [],
    };
  }

  /**
   * Advance by one pipeline frame.  Invalid data (gpsFresh false, missing/NaN/
   * negative speed, NaN time) resets everything and returns 'unavailable'.
   * A repeated or older nowMs is ignored (state unchanged), except that
   * invalid data still resets (GPS loss must never be ignored).
   */
  update(input: A320InferenceInput): A320InferenceState {
    const nowMs = input.nowMs;
    const rawSpeed = input.groundSpeedKt;
    if (
      input.gpsFresh !== true ||
      rawSpeed === null ||
      !Number.isFinite(rawSpeed) ||
      rawSpeed < 0 ||
      !Number.isFinite(nowMs)
    ) {
      this.reset();
      return this.snapshot();
    }

    // Frame API: a duplicate or out-of-order timestamp must not advance EMA,
    // dwell or ground timers.  (GPS-loss invalid frames above always reset.)
    if (this.lastMs !== null && nowMs <= this.lastMs) {
      return this.snapshot();
    }

    const agl =
      input.aglFt !== null && Number.isFinite(input.aglFt) ? input.aglFt : null;
    const vs =
      input.verticalSpeedFpm !== null && Number.isFinite(input.verticalSpeedFpm)
        ? input.verticalSpeedFpm
        : null;

    // Elapsed time between valid frames; large gaps are clamped to 1 s for
    // the EMA only.  Confirmation/dwell use true nowMs differences.
    const dt = this.lastMs === null ? 0 : Math.min(1, Math.max(0, (nowMs - this.lastMs) / 1000));
    this.lastMs = nowMs;
    if (this.freshSinceMs === null) this.freshSinceMs = nowMs;

    // Ground-speed EMA (tau seconds).  First valid sample seeds it at raw GS.
    if (this.smoothedKt === null || this.opts.smoothingTauS <= 0) {
      this.smoothedKt = rawSpeed;
    } else if (dt > 0) {
      const alpha = 1 - Math.exp(-dt / this.opts.smoothingTauS);
      this.smoothedKt += alpha * (rawSpeed - this.smoothedKt);
    }
    const speed = this.smoothedKt;

    // Ground state: immediate entry at low AGL or taxi speed; leaving requires
    // GS >= taxiMax and AGL above the exit threshold for the exit dwell.
    if (this.ground) {
      const above =
        speed >= this.opts.taxiMaxSpeedKt &&
        (agl === null || agl > this.opts.groundExitAglFt);
      if (above) {
        if (this.groundExitSinceMs === null) this.groundExitSinceMs = nowMs;
        if (
          nowMs - this.groundExitSinceMs >=
          this.opts.groundExitDwellS * 1000
        ) {
          this.ground = false;
          this.groundExitSinceMs = null;
        }
      } else {
        this.groundExitSinceMs = null;
      }
    } else if (
      (agl !== null && agl <= this.opts.groundEntryAglFt) ||
      speed < this.opts.taxiMaxSpeedKt
    ) {
      this.ground = true;
      this.groundExitSinceMs = null;
    }

    const confirmed =
      this.freshSinceMs !== null &&
      nowMs - this.freshSinceMs >= this.opts.freshConfirmS * 1000;

    let phase: A320InferredPhase;
    if (!confirmed) phase = 'unavailable';
    else if (this.ground) phase = 'ground';
    else if (vs !== null && vs > this.opts.climbThresholdFpm) phase = 'climb';
    else if (vs !== null && vs < -this.opts.climbThresholdFpm) phase = 'descent';
    else phase = 'level';

    if (!confirmed || phase === 'ground') {
      this.config = 0;
      this.pendingTarget = null;
      this.pendingSinceMs = null;
      this.scheduleTarget = 0;
    } else {
      // Descent/level approach phases use the full speed table.  Climb is
      // capped at the assumed takeoff configuration CONF 1+F so that the
      // approach 2/3/4 configurations are never shown during climb-out; once
      // the aircraft accelerates past the S-speed threshold the normal
      // retraction path 1->0 still applies.  Extension is limited by the
      // AGL gate; retraction is always allowed so acceleration in climb or a
      // go-around can clean the inferred configuration.
      const allowExtension =
        (phase === 'climb' || phase === 'descent' || phase === 'level') &&
        agl !== null &&
        agl <= this.opts.maxExtensionAglFt;
      const scheduleTarget = liveFlapSchedule(
        this.config,
        speed,
        allowExtension,
        true,
        this.opts.extensionSpeedsKt,
        this.opts.hysteresisKt,
      );
      const target = (
        phase === 'climb'
          ? Math.min(scheduleTarget, A320_CLIMBOUT_MAX_FLAP_CONFIG)
          : scheduleTarget
      ) as FlapConfig;
      this.scheduleTarget = target;
      if (target === this.config) {
        this.pendingTarget = null;
        this.pendingSinceMs = null;
      } else if (this.pendingTarget !== target) {
        this.pendingTarget = target;
        this.pendingSinceMs = nowMs;
      } else if (
        this.pendingSinceMs !== null &&
        nowMs - this.pendingSinceMs >= this.opts.dwellS * 1000
      ) {
        this.config = target;
        this.pendingTarget = null;
        this.pendingSinceMs = null;
      }
      // CONF 1+F is the assumed takeoff configuration.  When climb becomes
      // active at takeoff speeds, show 1+F immediately instead of exposing a
      // 1 s clean (config 0) frame while the dwell timer runs.  A speed above
      // the 206 kt retraction threshold still selects clean directly.
      if (phase === 'climb' && this.config === 0 && target === 1) {
        this.config = 1;
        this.pendingTarget = null;
        this.pendingSinceMs = null;
      }
    }

    this.phase = phase;
    this.active =
      confirmed &&
      (phase === 'climb' || phase === 'level' || phase === 'descent') &&
      agl !== null &&
      agl <= this.opts.maxExtensionAglFt;
    // LEAD: approach means low AGL, active and NOT climbing.  At AGL 3000+ the
    // markers carry no VAPP; during climb they never carry VAPP even at low AGL.
    this.approach =
      this.active &&
      phase !== 'climb' &&
      agl !== null &&
      agl <= this.opts.approachMaxAglFt;
    return this.snapshot();
  }
}
