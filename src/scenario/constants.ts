/**
 * A320 procedural DEMO scenario constants.
 *
 * !! NOT CERTIFIED A320 LOGIC !!
 * Everything in this folder is a deterministic teaching/demonstration model.
 * Speeds, heights, rates, mode logic and the PULL UP envelope are simplified
 * and MUST NOT be used for real flight, flight training or as an operational
 * reference.  The constants are centralised here so that the simplifications
 * are visible and testable; docs/a320-procedure-demo.md explains each one.
 */

export const SCENARIO_DISCLAIMER =
  'DEMO ONLY — 非认证 A320 程序演示状态机；所有方式、速度、高度和告警阈值均为简化模拟，不得用于真实飞行。';

export const STEP_COUNT = 32;

export type ScenarioPhaseId =
  | 'taxi'
  | 'takeoff_roll'
  | 'takeoff_climb'
  | 'climb'
  | 'cruise'
  | 'descent'
  | 'approach'
  | 'landing'
  | 'flare'
  | 'rollout'
  | 'taxi_in'
  | 'complete';

export interface ProcedureStep {
  step: number;
  phase: ScenarioPhaseId;
  label: string;
}

/** The 32-step reference table used by `ScenarioView.step` / `stepCount`. */
export const PROCEDURE_STEPS: readonly ProcedureStep[] = [
  { step: 1, phase: 'taxi', label: '滑行/跑道：CLB、ALT、NAV 预位' },
  { step: 2, phase: 'takeoff_roll', label: 'TOGA / FLX 起飞' },
  { step: 3, phase: 'takeoff_roll', label: '100 kt' },
  { step: 4, phase: 'takeoff_roll', label: 'V1' },
  { step: 5, phase: 'takeoff_roll', label: 'VR / Rotate' },
  { step: 6, phase: 'takeoff_climb', label: '离地' },
  { step: 7, phase: 'takeoff_climb', label: '100 ft：AP 接通' },
  { step: 8, phase: 'takeoff_climb', label: 'THR RED：THR CLB / LVR CLB' },
  { step: 9, phase: 'takeoff_climb', label: 'ACC ALT：加速、收襟翼' },
  { step: 10, phase: 'climb', label: '收襟翼（F/S 速度）' },
  { step: 11, phase: 'climb', label: '光洁构型：green dot' },
  { step: 12, phase: 'climb', label: '过渡高度：QNH → STD' },
  { step: 13, phase: 'climb', label: '巡航改平：ALT* → ALT' },
  { step: 14, phase: 'cruise', label: '巡航稳定：ALT CRZ' },
  { step: 15, phase: 'descent', label: '下降开始：DES / 选低高度' },
  { step: 16, phase: 'descent', label: '进近减速：DECELERATE / MORE DRAG' },
  { step: 17, phase: 'descent', label: 'APPR 预位：LOC / G/S 蓝' },
  { step: 18, phase: 'descent', label: 'FLAPS 1' },
  { step: 19, phase: 'descent', label: 'FLAPS 2' },
  { step: 20, phase: 'descent', label: 'FLAPS 3' },
  { step: 21, phase: 'descent', label: 'FLAPS 4 / 着陆构型' },
  { step: 22, phase: 'approach', label: 'LOC 截获：LOC* → LOC' },
  { step: 23, phase: 'approach', label: 'G/S 截获：G/S* → G/S' },
  { step: 24, phase: 'approach', label: '2500 ft：RA 恢复' },
  { step: 25, phase: 'approach', label: '1000 ft' },
  { step: 26, phase: 'approach', label: '500 ft' },
  { step: 27, phase: 'landing', label: '400 ft：LAND（自动）/ 人工继续' },
  { step: 28, phase: 'flare', label: '40 ft：FLARE（自动）/ 人工拉平' },
  { step: 29, phase: 'flare', label: 'RETARD（人工 20 ft / 自动 10 ft）' },
  { step: 30, phase: 'rollout', label: '接地' },
  { step: 31, phase: 'rollout', label: '滑跑减速 / 脱离跑道：FMA 清空' },
  { step: 32, phase: 'complete', label: '滑行 / 演示完成' },
] as const;

export const PHASE_LABELS: Record<ScenarioPhaseId, string> = {
  taxi: '滑行/跑道',
  takeoff_roll: '起飞滑跑',
  takeoff_climb: '初始爬升',
  climb: '爬升',
  cruise: '巡航',
  descent: '下降',
  approach: '进近',
  landing: '着陆',
  flare: '拉平',
  rollout: '着陆滑跑',
  taxi_in: '滑行',
  complete: '演示完成',
};

/* -------------------------------------------------------------------------- */
/* Airport, speeds and vertical profile (all illustrative)                    */
/* -------------------------------------------------------------------------- */

export const AIRPORT_ELEVATION_FT = 1000;
export const AIRPORT_ELEVATION_M = 305;
export const DEFAULT_SELECTED_ALTITUDE_FT = 30000;
/**
 * The demo accepts the same altitude range as the UI settings validation
 * (0..50000 ft) so it never silently rewrites a user's selection.  Values
 * below 5000 ft still complete the demo: at ACC ALT the lower selection
 * triggers the demonstration descent (which selects 3000 ft for the ILS).
 */
export const MIN_SELECTED_ALTITUDE_FT = 0;
export const MAX_SELECTED_ALTITUDE_FT = 50000;
/** FCU altitude selected by the demo when it starts its descent. */
export const APPROACH_SELECTED_ALTITUDE_FT = 3000;
export const TRANSITION_ALTITUDE_FT = 10000;

export const V1_KT = 144;
export const VR_KT = 151;
export const V2_KT = 155;
export const V2_PLUS_TEN_KT = 165;
export const TAKEOFF_ACCEL_KT_S = 2.2;
export const ROTATE_PITCH_RATE_DEG_S = 5;
export const ROTATE_PITCH_DEG = 8;
export const AIR_ACCEL_KT_S = 1.0;
export const AIR_DECEL_KT_S = 1.5;
export const TAXI_SPEED_KT = 15;
export const ROLLOUT_CLEAR_SPEED_KT = 60;
export const ROLLOUT_DECEL_KT_S = 2.2;
export const SRS_CLIMB_RATE_FPM = 1800;
export const CLIMB_RATE_FPM = 2200;
export const DESCENT_RATE_FPM = 2000;
export const ALT_CAPTURE_ZONE_FT = 600;
export const ALT_CAPTURE_TOLERANCE_FT = 2;
export const ALT_CAPTURE_GAIN_FPM_PER_FT = 4.0;
export const MIN_CAPTURE_VS_FPM = 300;
export const ALT_STAR_GAIN_FPM_PER_FT = 4.0;
export const ALT_CRZ_DELAY_S = 8;
export const AUTO_DESCENT_HOLD_S = 24;
export const AUTO_TOGA_DELAY_S = 2;
export const LVR_CLB_DISPLAY_S = 8;

/** Takeoff is demonstrated with FLAPS 3; the landing flaps are extended in descent. */
export const TAKEOFF_FLAP_CONFIG = 3;

/**
 * Speed at which the next flap is extended in the approach (descending speed
 * schedule): FLAPS 1 at 200 kt, 2 at 180 kt, 3 at 160 kt, 4 at 150 kt.
 * Retraction happens HYSTERESIS_KT above the corresponding extension speed.
 */
export const FLAP_EXTENSION_SPEEDS_KT: readonly number[] = [NaN, 200, 180, 160, 150];
export const FLAP_HYSTERESIS_KT = 6;
/** Managed target speeds used to force each flap extension in the demo. */
export const FLAP_TARGET_SPEEDS_KT: readonly number[] = [198, 178, 158, 148, 135];
export const MANAGED_SPEED_250_KT = 250;
/** IAS target shown above the transition altitude; FMA thrust mode is MACH. */
export const MACH_TARGET_IAS_KT = 275;
export const VAPP_KT = 135;
export const GREEN_DOT_KT = 205;
export const VMAX_KT = 350;
export const VFE_NEXT_KT: readonly number[] = [230, 200, 185, 177, NaN];
export const F_SPEED_KT = 200;
export const S_SPEED_KT = 185;
export const VLS_KT: readonly number[] = [160, 146, 138, 131, 127];

export const THR_RED_AGL_FT = 1500;
export const ACC_ALT_AGL_FT = 3000;
export const AP_ENGAGE_RA_FT = 100;
export const RA_DISPLAY_LIMIT_FT = 2500;
export const RA_CALL_LEVELS_FT: readonly number[] = [
  2500, 1000, 500, 400, 300, 200, 100, 50, 40, 30, 20, 10, 5,
];
export const APPR_ARM_RA_FT = 5000;
export const APPROACH_DECEL_RA_FT = 6000;
export const LOC_CAPTURE_RA_FT = 3200;
export const GS_CAPTURE_RA_FT = 2600;
export const MODE_CAPTURE_SECONDS = 3;
/** Reference-artwork heading/course: localizer 261°, aircraft heading 263°. */
export const ILS_COURSE_DEG = 261;
export const INITIAL_HEADING_DEG = 263;
export const ILS_DH_FT = 100;
export const ILS_IDENT_DEFAULT = 'IMNW';
export const ILS_FREQUENCY_MHZ_DEFAULT = 108.7;
export const ILS_DISTANCE_NM_DEFAULT = 7.4;
export const GS_RATE_FACTOR_FPM_PER_KT = 5.3;
export const FLARE_START_RA_FT = 40;
export const FLARE_MIN_SINK_FACTOR = 0.08;
export const THR_IDLE_RA_FT = 30;
export const RETARD_AUTO_RA_FT = 10;
export const RETARD_MANUAL_RA_FT = 20;
export const TOUCHDOWN_RA_FT = 0.2;
export const MANUAL_AP_DISCONNECT_RA_FT = 200;

/* -------------------------------------------------------------------------- */
/* VDEV and PULL UP demonstration envelope                                    */
/* -------------------------------------------------------------------------- */

/**
 * VDEV is measured against a nominal demo FMS path descending at
 * VDEV_PATH_RATE_FPM from the point DES was engaged.  The auto-pilot descends
 * at DESCENT_RATE_FPM until G/S capture, so the residual grows slowly and
 * stays inside the ±500 ft indicator range.  VDEV is hidden once G/S is
 * captured, exactly as a real PFD hides it on a G/S approach.
 */
export const VDEV_PATH_RATE_FPM = 1980;
export const VDEV_DISPLAY_LIMIT_FT = 500;

/**
 * Simplified PULL UP warning envelope.  The table gives the sink rate (fpm,
 * positive downward) that triggers at each RA; linear interpolation is used.
 * A 250 fpm hysteresis applies on release.  A normal 3° ILS at 135-160 kt
 * (about 700-850 fpm) stays well below this envelope, so the automatic
 * approach never raises a false PULL UP.
 */
export const PULL_UP_ENVELOPE: readonly { raFt: number; sinkFpm: number }[] = [
  { raFt: 0, sinkFpm: 1100 },
  { raFt: 100, sinkFpm: 1200 },
  { raFt: 500, sinkFpm: 1700 },
  { raFt: 1000, sinkFpm: 2200 },
  { raFt: 2500, sinkFpm: 3000 },
];
export const PULL_UP_MAX_RA_FT = 2500;
export const PULL_UP_HYSTERESIS_FPM = 250;
export const PULL_UP_OVERRIDE_LIMIT_FPM = 12000;

/** Keep the display log bounded; at least the most recent 8 entries are retained. */
export const MAX_LOG_ENTRIES = 80;
export const MAX_PENDING_CUES = 128;
/**
 * Internal fixed integration step.  `tick(dt)` is split into chunks of at
 * most this length, so a single large tick and many small ticks produce the
 * same trajectory (to floating-point tolerance).
 */
export const SUBSTEP_SECONDS = 0.1;

export const FLEX_TEMP_DEFAULT_C = 68;
export const FLEX_TEMP_MIN_C = 40;
export const FLEX_TEMP_MAX_C = 70;

/**
 * Pure, exported flap schedule used by the state machine and the unit tests.
 *
 * @param current current flap detent 0..4
 * @param speedKt IAS-like demo speed
 * @param allowExtension true only during the approach deceleration
 * @param allowRetraction true after ACC ALT / in descent
 */
export function nextFlapConfig(
  current: number,
  speedKt: number,
  allowExtension: boolean,
  allowRetraction: boolean,
): number {
  let config = Math.min(4, Math.max(0, Math.trunc(current)));
  if (!Number.isFinite(speedKt)) return config;
  let changed = true;
  let guard = 0;
  while (changed && guard < 16) {
    changed = false;
    guard += 1;
    if (
      allowExtension &&
      config < 4 &&
      speedKt <= FLAP_EXTENSION_SPEEDS_KT[config + 1]
    ) {
      config += 1;
      changed = true;
      continue;
    }
    if (
      allowRetraction &&
      config > 0 &&
      speedKt >= FLAP_EXTENSION_SPEEDS_KT[config] + FLAP_HYSTERESIS_KT
    ) {
      config -= 1;
      changed = true;
    }
  }
  return config;
}

/** Linear interpolation of the simplified PULL UP sink-rate envelope. */
export function pullUpSinkThresholdFpm(raFt: number): number {
  if (!Number.isFinite(raFt)) return Number.POSITIVE_INFINITY;
  if (raFt <= PULL_UP_ENVELOPE[0].raFt) return PULL_UP_ENVELOPE[0].sinkFpm;
  const last = PULL_UP_ENVELOPE[PULL_UP_ENVELOPE.length - 1];
  if (raFt >= last.raFt) return last.sinkFpm;
  for (let i = 1; i < PULL_UP_ENVELOPE.length; i += 1) {
    const a = PULL_UP_ENVELOPE[i - 1];
    const b = PULL_UP_ENVELOPE[i];
    if (raFt <= b.raFt) {
      const f = (raFt - a.raFt) / (b.raFt - a.raFt);
      return a.sinkFpm + f * (b.sinkFpm - a.sinkFpm);
    }
  }
  return last.sinkFpm;
}

/**
 * Pure pull-up state transition.
 * @param active previous warning state
 * @param raFt radio altitude
 * @param sinkFpm positive downward vertical speed
 */
export function nextPullUpState(active: boolean, raFt: number, sinkFpm: number): boolean {
  if (!Number.isFinite(raFt) || !Number.isFinite(sinkFpm)) return false;
  if (raFt <= 0 || raFt > PULL_UP_MAX_RA_FT) return false;
  if (!active) return sinkFpm > pullUpSinkThresholdFpm(raFt);
  return sinkFpm > pullUpSinkThresholdFpm(raFt) - PULL_UP_HYSTERESIS_FPM;
}
