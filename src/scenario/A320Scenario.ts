/**
 * A320 procedural DEMO state machine (deterministic, DOM-free, no clocks).
 *
 * !! NOT CERTIFIED A320 LOGIC !!
 * This class is a teaching/demo model only.  Modes, targets, thresholds and
 * audio events are deliberately simplified; see docs/a320-procedure-demo.md
 * for the full list.  It must never be presented as an operational A320
 * system or used for real flight.
 *
 * Design rules:
 *  - `tick(dtSeconds)` is the only way time advances (plus it is gated by
 *    `setRunning`).  There is no Date/performance.now/random usage.
 *  - Large ticks are split into fixed SUBSTEP_SECONDS chunks, so coarse and
 *    fine tick patterns produce the same trajectory (within FP tolerance).
 *  - Modes and FMA lines are derived from aircraft state (speeds, RA, sinks,
 *    captured modes), never from a fixed screenshot timeline.
 *  - Only emitted audio cue ids exist in `types.ts`; `100_kt` and `cchord`
 *    are synthetic cues supplied by the audio module.
 */

import type {
  AudioCue,
  AudioCueId,
  FmaColumn,
  FmaLine,
  LsDisplay,
  PfdColor,
  PfdMessage,
  PfdState,
  ScenarioAction,
  ScenarioActionId,
  ScenarioLogEntry,
  ScenarioView,
  SpeedMarker,
} from '../types';
import {
  ACC_ALT_AGL_FT,
  AIRPORT_ELEVATION_FT,
  AIR_ACCEL_KT_S,
  AIR_DECEL_KT_S,
  ALT_CAPTURE_GAIN_FPM_PER_FT,
  ALT_CAPTURE_TOLERANCE_FT,
  ALT_CAPTURE_ZONE_FT,
  ALT_CRZ_DELAY_S,
  APPR_ARM_RA_FT,
  APPROACH_DECEL_RA_FT,
  APPROACH_SELECTED_ALTITUDE_FT,
  AP_ENGAGE_RA_FT,
  AUTO_DESCENT_HOLD_S,
  AUTO_TOGA_DELAY_S,
  CLIMB_RATE_FPM,
  DEFAULT_SELECTED_ALTITUDE_FT,
  DESCENT_RATE_FPM,
  FLEX_TEMP_DEFAULT_C,
  FLEX_TEMP_MAX_C,
  FLEX_TEMP_MIN_C,
  FLAP_HYSTERESIS_KT,
  FLAP_TARGET_SPEEDS_KT,
  FLARE_MIN_SINK_FACTOR,
  FLARE_START_RA_FT,
  F_SPEED_KT,
  GS_CAPTURE_RA_FT,
  GS_RATE_FACTOR_FPM_PER_KT,
  ILS_COURSE_DEG,
  INITIAL_HEADING_DEG,
  ILS_DH_FT,
  ILS_DISTANCE_NM_DEFAULT,
  ILS_FREQUENCY_MHZ_DEFAULT,
  ILS_IDENT_DEFAULT,
  LOC_CAPTURE_RA_FT,
  LVR_CLB_DISPLAY_S,
  MACH_TARGET_IAS_KT,
  MANAGED_SPEED_250_KT,
  MANUAL_AP_DISCONNECT_RA_FT,
  MAX_LOG_ENTRIES,
  MAX_PENDING_CUES,
  MAX_SELECTED_ALTITUDE_FT,
  MIN_CAPTURE_VS_FPM,
  MIN_SELECTED_ALTITUDE_FT,
  MODE_CAPTURE_SECONDS,
  PHASE_LABELS,
  PROCEDURE_STEPS,
  PULL_UP_OVERRIDE_LIMIT_FPM,
  RA_CALL_LEVELS_FT,
  RA_DISPLAY_LIMIT_FT,
  RETARD_AUTO_RA_FT,
  RETARD_MANUAL_RA_FT,
  ROLLOUT_CLEAR_SPEED_KT,
  ROLLOUT_DECEL_KT_S,
  ROTATE_PITCH_DEG,
  ROTATE_PITCH_RATE_DEG_S,
  SCENARIO_DISCLAIMER,
  S_SPEED_KT,
  SRS_CLIMB_RATE_FPM,
  STEP_COUNT,
  SUBSTEP_SECONDS,
  TAKEOFF_ACCEL_KT_S,
  TAKEOFF_FLAP_CONFIG,
  TAXI_SPEED_KT,
  THR_IDLE_RA_FT,
  THR_RED_AGL_FT,
  TOUCHDOWN_RA_FT,
  TRANSITION_ALTITUDE_FT,
  V1_KT,
  V2_KT,
  V2_PLUS_TEN_KT,
  VAPP_KT,
  VDEV_DISPLAY_LIMIT_FT,
  VDEV_PATH_RATE_FPM,
  VFE_NEXT_KT,
  VLS_KT,
  VR_KT,
  GREEN_DOT_KT,
  nextFlapConfig,
  nextPullUpState,
  pullUpSinkThresholdFpm,
  type ScenarioPhaseId,
} from './constants';
import { vmaxKt } from '../a320';

export interface A320ScenarioOptions {
  selectedAltitudeFt?: number;
  lsEnabled?: boolean;
  ident?: string;
  frequencyMhz?: number;
  distanceNm?: number;
  autoLand?: boolean;
  flexTempC?: number;
}

export type A320ScenarioPatch = A320ScenarioOptions;

type LocGsMode = 'off' | 'armed' | 'capture' | 'track';
type TakeoffMode = 'TOGA' | 'FLX';

const RA_CUE: Record<number, AudioCueId> = {
  2500: 'ra_2500',
  1000: 'ra_1000',
  500: 'ra_500',
  400: 'ra_400',
  300: 'ra_300',
  200: 'ra_200',
  100: 'ra_100',
  50: 'ra_50',
  40: 'ra_40',
  30: 'ra_30',
  20: 'ra_20',
  10: 'ra_10',
  5: 'ra_5',
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampSelectedAltitude(value: number): number {
  return Math.round(clamp(value, MIN_SELECTED_ALTITUDE_FT, MAX_SELECTED_ALTITUDE_FT));
}

function sanitizeIdent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toUpperCase();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, 8);
}

function sanitizeFrequency(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < 108 || value > 118) return undefined;
  return round2(value);
}

function sanitizeDistance(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  // Match the UI settings validation range (0..999.9 NM) so a user's
  // distance setting is not silently rewritten by the demo.
  return round1(clamp(value, 0, 999.9));
}

function sanitizeFlexTemp(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.round(clamp(value, FLEX_TEMP_MIN_C, FLEX_TEMP_MAX_C));
}

/**
 * Deterministic A320 take-off → cruise → ILS → landing → taxi presentation.
 *
 * The default demo flies at 30 000 ft (full QNH→STD / FL100 / FL300 view).
 * Configuring `selectedAltitudeFt: 5000` is also fully supported; the demo
 * then cruises at 5 000 ft and the STD/FL part is naturally skipped.
 */
export class A320Scenario {
  /* ------------------------------ configuration ------------------------- */
  private baseSelectedAltitudeFt = DEFAULT_SELECTED_ALTITUDE_FT;
  private selectedAltitudeFt = DEFAULT_SELECTED_ALTITUDE_FT;
  private lsEnabled = true;
  private ident = ILS_IDENT_DEFAULT;
  private frequencyMhz = ILS_FREQUENCY_MHZ_DEFAULT;
  private configuredDistanceNm = ILS_DISTANCE_NM_DEFAULT;
  private autoLand = true;
  private flexTempC = FLEX_TEMP_DEFAULT_C;

  /* ------------------------------- transport ----------------------------- */
  private running = true;

  /* -------------------------------- flight ------------------------------- */
  private phase: ScenarioPhaseId = 'taxi';
  private time = 0;
  private phaseEnteredAt = 0;
  private step = 1;
  private stepDone: boolean[] = [];
  private stepLogged: boolean[] = [];
  private log: ScenarioLogEntry[] = [];
  private cues: AudioCue[] = [];

  private speedKt = 0;
  /** 10 s speed-trend prediction derived from the simulated speed change. */
  private speedTrendKt = 0;
  private raFt = 0;
  private vsFpm = 0;
  private pitchDeg = 0;
  private rollDeg = 0;
  private headingDeg = INITIAL_HEADING_DEG;
  private trackDeg = INITIAL_HEADING_DEG;
  private isStd = false;

  private takeoffStarted = false;
  private takeoffMode: TakeoffMode | null = null;
  private userTakeoffAction = false;
  private liftedOff = false;
  private airborne = false;
  private thrRed = false;
  private accAlt = false;
  private flaps = TAKEOFF_FLAP_CONFIG;
  private gearDown = false;
  private navEngagedAt: number | null = null;

  private hundredKtDone = false;
  private v1Done = false;
  private vrDone = false;
  private rotationStarted = false;
  private rotationStartedAt = 0;

  private ap1 = false;
  private ap2 = false;
  private userApAction = false;
  private manualApDisconnectDone = false;

  private altStar = false;
  private altCaptured = false;
  private altCapturedAt = 0;
  private altCrz = false;
  private altCrzAt = 0;

  private descentStarted = false;
  private descentStartedAt = 0;
  private descentStartAltFt = 0;
  private vdevPathAltFt = AIRPORT_ELEVATION_FT;
  private approachDecelStarted = false;

  private apprArmed = false;
  private locMode: LocGsMode = 'off';
  private locModeAt = 0;
  private gsMode: LocGsMode = 'off';
  private gsModeAt = 0;
  private dmeNm: number | null = null;
  private dmeActive = false;

  private landEngaged = false;
  private flareEngaged = false;
  private thrIdle = false;
  private retardDone = false;
  private touchdownOccurred = false;
  private fmaCleared = false;
  private pullUpActive = false;
  private raEventsDone = new Set<number>();
  private lvrClbUntil = -1;

  private verticalSpeedOverrideFpm: number | null = null;

  constructor(options: A320ScenarioOptions = {}) {
    if (options) {
      if (typeof options.selectedAltitudeFt === 'number' && Number.isFinite(options.selectedAltitudeFt)) {
        this.baseSelectedAltitudeFt = clampSelectedAltitude(options.selectedAltitudeFt);
      }
      if (typeof options.lsEnabled === 'boolean') this.lsEnabled = options.lsEnabled;
      const ident = sanitizeIdent(options.ident);
      if (ident !== undefined) this.ident = ident;
      const frequency = sanitizeFrequency(options.frequencyMhz);
      if (frequency !== undefined) this.frequencyMhz = frequency;
      const distance = sanitizeDistance(options.distanceNm);
      if (distance !== undefined) this.configuredDistanceNm = distance;
      if (typeof options.autoLand === 'boolean') this.autoLand = options.autoLand;
      const flexTemp = sanitizeFlexTemp(options.flexTempC);
      if (flexTemp !== undefined) this.flexTempC = flexTemp;
    }
    this.running = true;
    this.resetSimulation();
  }

  /* ====================================================================== */
  /* Public API                                                              */
  /* ====================================================================== */

  /**
   * Update display / setup fields.  Unknown or invalid values are ignored.
   *
   * Selecting an altitude below the current altitude while airborne (and
   * after ACC ALT) starts the demo descent, which then selects 3 000 ft for
   * the approach.  Once descent has started, further selected-altitude
   * changes affect the FCU display only; the fixed demo approach profile is
   * unchanged.  `reset()` restores the last configured cruise altitude.
   */
  public configure(patch: A320ScenarioPatch): void {
    if (!patch || typeof patch !== 'object') return;
    if (typeof patch.lsEnabled === 'boolean') this.lsEnabled = patch.lsEnabled;
    if (patch.ident !== undefined) {
      const ident = sanitizeIdent(patch.ident);
      if (ident !== undefined) this.ident = ident;
    }
    if (patch.frequencyMhz !== undefined) {
      const frequency = sanitizeFrequency(patch.frequencyMhz);
      if (frequency !== undefined) this.frequencyMhz = frequency;
    }
    if (patch.distanceNm !== undefined) {
      const distance = sanitizeDistance(patch.distanceNm);
      if (distance !== undefined) {
        const changed = distance !== this.configuredDistanceNm;
        this.configuredDistanceNm = distance;
        // Re-applying the same configured value must not freeze the DME
        // countdown; an actual edit (or feeding the live value back) updates it.
        if (this.dmeActive && changed) this.dmeNm = distance;
      }
    }
    if (patch.flexTempC !== undefined) {
      const flexTemp = sanitizeFlexTemp(patch.flexTempC);
      if (flexTemp !== undefined) this.flexTempC = flexTemp;
    }
    if (patch.selectedAltitudeFt !== undefined) {
      const value = patch.selectedAltitudeFt;
      if (typeof value === 'number' && Number.isFinite(value)) {
        const selected = clampSelectedAltitude(value);
        const previousBase = this.baseSelectedAltitudeFt;
        this.baseSelectedAltitudeFt = selected;
        if (!this.descentStarted && !this.touchdownOccurred) {
          this.selectedAltitudeFt = selected;
          if (
            this.airborne &&
            this.accAlt &&
            (this.phase === 'climb' || this.phase === 'cruise') &&
            selected < this.altitudeFt() - 300
          ) {
            this.startDescent(true, 'configure');
          }
        } else if (selected !== previousBase) {
          // Descent/approach profile is fixed once DES has engaged.  The FCU
          // selection is mirrored for display and restored by reset().  A
          // repeated configure with the unchanged cruise value leaves the
          // temporary 3000 ft approach selection in place.
          this.selectedAltitudeFt = selected;
        }
      }
    }
    if (typeof patch.autoLand === 'boolean' && patch.autoLand !== this.autoLand) {
      this.applyAutoLandSelection(patch.autoLand, 'configure');
    }
  }

  /**
   * Set transport state.  `tick` is a no-op while paused.  After the demo has
   * completed, setRunning(true) has no effect — call reset() first.
   */
  public setRunning(value: boolean): void {
    if (value && this.phase === 'complete') return;
    this.running = value;
  }

  /**
   * Advance the scenario by `dtSeconds` of simulated time.  The value is
   * split into fixed 0.1 s internal steps.  Non-positive / non-finite values
   * are ignored.  Returns a snapshot for convenience.
   */
  public tick(dtSeconds: number): PfdState {
    if (!this.running || this.phase === 'complete') return this.snapshot();
    if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) return this.snapshot();
    let remaining = dtSeconds;
    while (remaining > 1e-9 && this.running) {
      const h = Math.min(SUBSTEP_SECONDS, remaining);
      this.substep(h);
      remaining -= h;
    }
    return this.snapshot();
  }

  /**
   * Execute a cockpit-style action.  Disabled actions are rejected (and
   * logged) without changing flight state.  `reset` is always available.
   */
  public dispatch(action: ScenarioActionId): void {
    if (action === 'reset') {
      this.reset();
      return;
    }
    const def = this.buildActions().find((item) => item.id === action);
    if (!def || !def.enabled) {
      this.pushLog(`动作 ${action} 当前不可用（未满足条件）`);
      return;
    }
    switch (action) {
      case 'toga':
        this.userTakeoffAction = true;
        this.startTakeoff('TOGA', true);
        return;
      case 'flx':
        this.userTakeoffAction = true;
        this.startTakeoff('FLX', true);
        return;
      case 'ap1':
        this.ap1 = !this.ap1;
        this.userApAction = true;
        this.pushLog(`AP1 ${this.ap1 ? '接通' : '断开'}（人工）`);
        if (this.ap1 && this.raFt >= AP_ENGAGE_RA_FT) this.markStep(7);
        return;
      case 'ap2':
        this.ap2 = !this.ap2;
        this.userApAction = true;
        this.pushLog(`AP2 ${this.ap2 ? '接通' : '断开'}（人工）`);
        return;
      case 'appr':
        this.armApproach(true);
        return;
      case 'descend':
        this.startDescent(true, 'dispatch');
        return;
      case 'auto_land':
        this.applyAutoLandSelection(true, 'action');
        return;
      case 'manual_land':
        this.applyAutoLandSelection(false, 'action');
        return;
      case 'retard':
        if (!this.retardDone) {
          this.retardDone = true;
          this.emitCue('retard');
          this.markStep(29);
          this.pushLog('RETARD：人工提前触发收油门提示');
        }
        return;
      default:
        return;
    }
  }

  /**
   * Restore the initial taxi/runway state.  Display configuration, the
   * selected auto/manual landing branch and the transport `running` flag
   * are preserved; pending cues, logs, timers and overrides are cleared.
   * The cruise altitude is restored from the last configure()/options value
   * (the temporary 3000 ft approach selection is discarded).
   */
  public reset(): void {
    this.resetSimulation();
  }

  /**
   * Test/demo hook: inject a fixed vertical speed (fpm) without changing the
   * modes.  This is how the PULL UP envelope can be exercised deterministically
   * while the normal demo never triggers it.  Pass null to return to the
   * simulated vertical profile.  Not required by the main UI.
   */
  public setVerticalSpeedOverride(fpm: number | null): void {
    if (fpm === null) {
      if (this.verticalSpeedOverrideFpm !== null) {
        this.verticalSpeedOverrideFpm = null;
        this.pushLog('测试注入：清除 V/S 覆盖，恢复正常垂直剖面');
      }
      return;
    }
    if (!Number.isFinite(fpm)) return;
    const clamped = clamp(fpm, -PULL_UP_OVERRIDE_LIMIT_FPM, PULL_UP_OVERRIDE_LIMIT_FPM);
    if (clamped === 0) {
      this.setVerticalSpeedOverride(null);
      return;
    }
    this.verticalSpeedOverrideFpm = clamped;
    this.pushLog(`测试注入：V/S 覆盖为 ${Math.round(clamped)} fpm`);
  }

  /** Remove and return all audio cues produced since the previous drain. */
  public drainCues(): AudioCue[] {
    const out = this.cues;
    this.cues = [];
    return out;
  }

  /** Current presentation state.  Safe to call while paused or completed. */
  public snapshot(): PfdState {
    const phase = this.phase;
    const showRa = !this.airborne || this.raFt <= RA_DISPLAY_LIMIT_FT;
    const speedKt = round1(this.speedKt);
    const altitude = this.altitudeFt();
    const ls = this.buildLs();
    const messages = this.buildMessages();
    const fma = this.buildFma();
    const demo: ScenarioView = {
      phaseId: phase,
      phaseLabel: PHASE_LABELS[phase],
      step: this.step,
      stepCount: STEP_COUNT,
      running: this.running,
      autoLand: this.autoLand,
      flapConfig: this.flaps,
      gearDown: this.gearDown,
      prompt: this.buildPrompt(messages),
      actions: this.buildActions(),
      log: this.log.map((entry) => ({ ...entry })),
      selectedAltitudeFt: this.selectedAltitudeFt,
    };
    return {
      mode: 'demo',
      speedKt,
      speedSourceLabel: this.airborne ? 'SIM IAS' : 'SIM GS',
      groundSpeedKt: speedKt,
      targetSpeedKt: this.displayTargetSpeed(),
      speedTrendKt: Math.abs(this.speedTrendKt) >= 1 ? round1(this.speedTrendKt) : null,
      speedMarkers: this.buildSpeedMarkers(),
      headingDeg: this.headingDeg,
      headingSourceLabel: 'SIM HDG',
      trackDeg: this.trackDeg,
      altitudeFt: Math.round(altitude),
      altitudeSourceLabel: 'SIM ALT',
      altitudeRefLabel: this.isStd ? 'STD' : 'QNH',
      selectedAltitudeFt: this.selectedAltitudeFt,
      raFt: showRa ? Math.round(this.raFt) : null,
      raSourceLabel: 'SIM RA',
      raQuality: 'sim',
      showRa,
      verticalSpeedFpm: Math.round(this.vsFpm),
      verticalSpeedSourceLabel: 'SIM V/S',
      pitchDeg: round1(this.pitchDeg),
      rollDeg: round1(this.rollDeg),
      attitudeSourceLabel: 'SIM ATT',
      attitudeState: 'valid',
      flightDirector: this.buildFlightDirector(),
      vdevFt: this.buildVdev(),
      fma,
      ls,
      messages,
      groundBandFt: AIRPORT_ELEVATION_FT,
      demo,
    };
  }

  /* ====================================================================== */
  /* Initialisation / reset                                                  */
  /* ====================================================================== */

  private resetSimulation(): void {
    this.phase = 'taxi';
    this.time = 0;
    this.phaseEnteredAt = 0;
    this.selectedAltitudeFt = this.baseSelectedAltitudeFt;
    this.step = 1;
    this.stepDone = new Array<boolean>(STEP_COUNT + 1).fill(false);
    this.stepLogged = new Array<boolean>(STEP_COUNT + 1).fill(false);
    this.stepDone[1] = true;
    this.stepLogged[1] = true;
    this.log = [];
    this.cues = [];

    this.speedKt = 0;
    this.speedTrendKt = 0;
    this.raFt = 0;
    this.vsFpm = 0;
    this.pitchDeg = 0;
    this.rollDeg = 0;
    this.headingDeg = INITIAL_HEADING_DEG;
    this.trackDeg = INITIAL_HEADING_DEG;
    this.isStd = false;

    this.takeoffStarted = false;
    this.takeoffMode = null;
    this.userTakeoffAction = false;
    this.liftedOff = false;
    this.airborne = false;
    this.thrRed = false;
    this.accAlt = false;
    this.flaps = TAKEOFF_FLAP_CONFIG;
    this.gearDown = false;
    this.navEngagedAt = null;

    this.hundredKtDone = false;
    this.v1Done = false;
    this.vrDone = false;
    this.rotationStarted = false;
    this.rotationStartedAt = 0;

    this.ap1 = false;
    this.ap2 = false;
    this.userApAction = false;
    this.manualApDisconnectDone = false;

    this.altStar = false;
    this.altCaptured = false;
    this.altCapturedAt = 0;
    this.altCrz = false;
    this.altCrzAt = 0;

    this.descentStarted = false;
    this.descentStartedAt = 0;
    this.descentStartAltFt = AIRPORT_ELEVATION_FT;
    this.vdevPathAltFt = AIRPORT_ELEVATION_FT;
    this.approachDecelStarted = false;

    this.apprArmed = false;
    this.locMode = 'off';
    this.locModeAt = 0;
    this.gsMode = 'off';
    this.gsModeAt = 0;
    this.dmeNm = null;
    this.dmeActive = false;

    this.landEngaged = false;
    this.flareEngaged = false;
    this.thrIdle = false;
    this.retardDone = false;
    this.touchdownOccurred = false;
    this.fmaCleared = false;
    this.pullUpActive = false;
    this.raEventsDone = new Set<number>();
    this.lvrClbUntil = -1;
    this.verticalSpeedOverrideFpm = null;

    this.pushLog(`演示状态机初始化：${SCENARIO_DISCLAIMER}`, 1);
    this.pushLog('初始滑行/跑道：CLB、ALT、NAV 蓝预位；A/THR 蓝预位；1 FD 2', 1);
    this.pushLog('自动播放：2 s 后自动 TOGA；也可按 TOGA / FLX。设置 30000 ft 可看到 STD/FL 与 FL100 限速。', 1);
  }

  /* ====================================================================== */
  /* Time stepping                                                           */
  /* ====================================================================== */

  private substep(h: number): void {
    this.time += h;
    this.preGates();
    const prevRa = this.raFt;
    const prevSpeedKt = this.speedKt;
    this.integrate(h);
    if (h > 0) {
      // Predicted change over 10 s from the speed actually integrated this
      // substep, smoothed with a short first-order lag so clamping at the
      // target speed decays the arrow instead of snapping it away.
      const rawTrend = clamp(((this.speedKt - prevSpeedKt) / h) * 10, -40, 40);
      const alpha = 1 - Math.exp(-h / 0.6);
      this.speedTrendKt += (rawTrend - this.speedTrendKt) * alpha;
    }
    this.postEvents(prevRa);
  }

  /** Gates that must run before integrating the next step. */
  private preGates(): void {
    if (
      !this.takeoffStarted &&
      this.phase === 'taxi' &&
      !this.userTakeoffAction &&
      this.time - this.phaseEnteredAt >= AUTO_TOGA_DELAY_S
    ) {
      this.startTakeoff('TOGA', false);
    }
    if (
      this.phase === 'cruise' &&
      this.altCrz &&
      !this.descentStarted &&
      this.airborne &&
      this.flaps === 0 &&
      this.time - this.altCrzAt >= AUTO_DESCENT_HOLD_S
    ) {
      this.startDescent(false, 'auto');
    }
  }

  private integrate(h: number): void {
    const phase = this.phase;

    /* ------------------------------- speed ------------------------------ */
    if (phase === 'taxi' || phase === 'complete') {
      // stationary on the runway / finished demo
    } else if (!this.airborne) {
      if (this.takeoffStarted && (phase === 'takeoff_roll' || phase === 'takeoff_climb')) {
        this.speedKt = Math.min(V2_PLUS_TEN_KT, this.speedKt + TAKEOFF_ACCEL_KT_S * h);
      } else if (phase === 'rollout' || phase === 'taxi_in') {
        this.speedKt = Math.max(0, this.speedKt - ROLLOUT_DECEL_KT_S * h);
      }
    } else {
      const target = this.simulationTargetSpeedKt();
      if (target !== null) {
        if (this.speedKt < target) {
          this.speedKt = Math.min(target, this.speedKt + AIR_ACCEL_KT_S * h);
        } else if (this.speedKt > target) {
          this.speedKt = Math.max(target, this.speedKt - AIR_DECEL_KT_S * h);
        }
      }
    }

    /* --------------------------------- DME ------------------------------- */
    if (this.dmeActive && this.gsEngaged() && this.airborne) {
      const dme = this.dmeNm ?? 0;
      // The demo uses IAS as ground speed (no wind model).
      this.dmeNm = Math.max(0, dme - (Math.max(0, this.speedKt) * h) / 3600);
    }

    /* ---------------------------- vertical path -------------------------- */
    if (!this.airborne) {
      this.vsFpm = 0;
      return;
    }

    const override = this.verticalSpeedOverrideFpm;
    if (override !== null) {
      this.vsFpm = override;
    } else if (!this.accAlt) {
      this.vsFpm = SRS_CLIMB_RATE_FPM;
    } else if (this.descentStarted) {
      if (this.gsEngaged()) {
        const sink = GS_RATE_FACTOR_FPM_PER_KT * Math.max(0, this.speedKt);
        if (this.raFt <= FLARE_START_RA_FT) {
          this.vsFpm =
            -sink * Math.max(FLARE_MIN_SINK_FACTOR, Math.max(0, this.raFt) / FLARE_START_RA_FT);
        } else {
          this.vsFpm = -sink;
        }
      } else {
        this.vsFpm = -DESCENT_RATE_FPM;
      }
    } else if (phase === 'climb') {
      const remaining = this.selectedAltitudeFt - this.altitudeFt();
      if (remaining <= 0) {
        this.vsFpm = 0;
      } else if (remaining <= ALT_CAPTURE_ZONE_FT) {
        this.vsFpm = clamp(
          remaining * ALT_CAPTURE_GAIN_FPM_PER_FT,
          MIN_CAPTURE_VS_FPM,
          CLIMB_RATE_FPM,
        );
      } else {
        this.vsFpm = CLIMB_RATE_FPM;
      }
    } else {
      this.vsFpm = 0;
    }

    this.raFt += (this.vsFpm * h) / 60;

    if (this.descentStarted && !this.gsEngaged() && !this.touchdownOccurred) {
      this.vdevPathAltFt -= (VDEV_PATH_RATE_FPM * h) / 60;
    }
  }

  private postEvents(prevRa: number): void {
    /* ----------------------------- takeoff roll -------------------------- */
    if (this.takeoffStarted && !this.airborne) {
      if (!this.hundredKtDone && this.speedKt >= 100) {
        this.hundredKtDone = true;
        this.emitCue('100_kt');
        this.markStep(3);
        this.pushLog(`100 kt：合成提示音 100_kt（IAS ${round1(this.speedKt)} kt）`);
      }
      if (!this.v1Done && this.speedKt >= V1_KT) {
        this.v1Done = true;
        this.markStep(4);
        this.pushLog(`V1：${V1_KT} kt（无音频素材，仅日志/提示）`);
      }
      if (!this.vrDone && this.speedKt >= VR_KT) {
        this.vrDone = true;
        this.rotationStarted = true;
        this.rotationStartedAt = this.time;
        this.markStep(5);
        this.pushLog(`VR：${VR_KT} kt — Rotate（SRS 俯仰指引）`);
      }
      if (this.rotationStarted) {
        this.pitchDeg = Math.min(
          10,
          (this.time - this.rotationStartedAt) * ROTATE_PITCH_RATE_DEG_S,
        );
        if (this.pitchDeg >= ROTATE_PITCH_DEG) this.liftOff();
      }
    }

    if (!this.airborne) {
      // Rollout / taxi-out phase progression also happens in postEvents.
      if (this.phase === 'rollout' && this.speedKt <= ROLLOUT_CLEAR_SPEED_KT) {
        this.phase = 'taxi_in';
        this.phaseEnteredAt = this.time;
        this.fmaCleared = true;
        this.ap1 = false;
        this.ap2 = false;
        this.landEngaged = false;
        this.flareEngaged = false;
        this.thrIdle = false;
        this.gearDown = false;
        this.flaps = 0;
        this.markStep(31);
        this.pushLog('滑行：速度 60 kt 以下，FMA 清空，襟翼/起落架收上参考');
      }
      if (this.phase === 'taxi_in' && this.speedKt <= TAXI_SPEED_KT) {
        this.speedKt = TAXI_SPEED_KT;
        this.phase = 'complete';
        this.phaseEnteredAt = this.time;
        this.running = false;
        this.markStep(32);
        this.pushLog('演示完成：滑行阶段 FMA 清空（非认证演示结束）');
      }
      this.updateAttitude();
      this.updatePullUp();
      return;
    }

    /* -------------------------- takeoff / climb -------------------------- */
    if (this.takeoffStarted && this.navEngagedAt === null && this.raFt >= 30) {
      this.navEngagedAt = this.time;
      this.pushLog('30 ft：NAV 接通（新方式白框保留约 10 s）');
    }
    if (!this.thrRed && this.raFt >= THR_RED_AGL_FT) {
      this.thrRed = true;
      this.lvrClbUntil = this.time + LVR_CLB_DISPLAY_S;
      this.markStep(8);
      this.pushLog(
        `THR RED（RA ${THR_RED_AGL_FT} ft）：THR CLB 绿 / A/THR 白 / SRS 保持；LVR CLB 白闪提示`,
      );
      if (this.phase === 'takeoff_climb') this.setPhase('climb');
    }
    if (!this.accAlt && this.raFt >= ACC_ALT_AGL_FT) {
      this.accAlt = true;
      this.markStep(9);
      this.pushLog(
        `ACC ALT（RA ${ACC_ALT_AGL_FT} ft）：SRS → CLB；ALT 蓝预位；加速并开始收襟翼`,
      );
    }

    const shouldStd = this.altitudeFt() >= TRANSITION_ALTITUDE_FT;
    if (shouldStd !== this.isStd) {
      this.isStd = shouldStd;
      const fl = Math.round(this.altitudeFt() / 100);
      if (shouldStd) {
        if (!this.descentStarted) this.markStep(12);
        this.pushLog(`过渡高度：QNH → STD，高度显示 FL${fl}`);
      } else {
        this.pushLog(`过渡高度：STD → QNH（当前 FL${fl} 以下恢复 QNH）`);
      }
    }

    /* --------------------- altitude capture / cruise ---------------------- */
    if (this.phase === 'climb' && this.accAlt && !this.descentStarted) {
      const remaining = this.selectedAltitudeFt - this.altitudeFt();
      if (remaining < -300) {
        // A lower altitude was selected while climbing; start the demo descent once ACC ALT is reached.
        this.startDescent(true, 'configure');
      } else if (remaining <= ALT_CAPTURE_TOLERANCE_FT) {
        this.captureAltitude();
      } else if (
        remaining <= ALT_CAPTURE_ZONE_FT &&
        !this.altStar &&
        !this.altCaptured
      ) {
        this.altStar = true;
        this.pushLog(`ALT*：距选择高度 ${Math.round(remaining)} ft，进入改平区`);
      }
    }
    if (
      this.airborne &&
      this.phase === 'cruise' &&
      this.altCaptured &&
      !this.descentStarted
    ) {
      if (!this.altCrz && this.time - this.altCapturedAt >= ALT_CRZ_DELAY_S) {
        this.altCrz = true;
        this.altCrzAt = this.time;
        this.markStep(14);
        this.pushLog('巡航稳定：ALT CRZ / A/THR SPEED-MACH，V/S 0');
      }
    }

    /* ---------------------------- mode logic ----------------------------- */
    if (this.descentStarted && !this.apprArmed && this.raFt <= APPR_ARM_RA_FT) {
      this.armApproach(false);
    }

    if (
      !this.userApAction &&
      !this.manualApDisconnectDone &&
      this.raFt >= AP_ENGAGE_RA_FT
    ) {
      if (!this.ap1 && !this.ap2) {
        this.ap1 = true;
        this.markStep(7);
        this.pushLog('100 ft：AP1 自动接通（1 FD 2 → AP1 + 1 FD 2）');
      }
      if (this.apprArmed && this.ap1 && !this.ap2) {
        this.ap2 = true;
        this.pushLog('APPR 预位：AP2 自动接通（AP1+2，CAT3 DUAL 可用）');
      }
    }

    if (
      !this.autoLand &&
      this.descentStarted &&
      (this.ap1 || this.ap2) &&
      this.raFt <= MANUAL_AP_DISCONNECT_RA_FT &&
      !this.manualApDisconnectDone
    ) {
      this.ap1 = false;
      this.ap2 = false;
      this.manualApDisconnectDone = true;
      this.pushLog('人工着陆：200 ft AP 断开，G/S、LOC 与 1 FD 2 继续引导');
    }

    if (this.apprArmed) {
      if (this.locMode === 'armed' && this.raFt <= LOC_CAPTURE_RA_FT) {
        this.locMode = 'capture';
        this.locModeAt = this.time;
        this.markStep(22);
        this.pushLog(`LOC 截获：LOC*（RA ${Math.round(this.raFt)} ft）`);
        if (this.phase === 'descent') this.setPhase('approach');
      }
      if (this.locMode === 'capture' && this.time - this.locModeAt >= MODE_CAPTURE_SECONDS) {
        this.locMode = 'track';
        this.pushLog('LOC：航向道跟踪');
      }
      if (
        this.gsMode === 'armed' &&
        this.locMode !== 'off' &&
        this.raFt <= GS_CAPTURE_RA_FT
      ) {
        this.gsMode = 'capture';
        this.gsModeAt = this.time;
        this.dmeActive = true;
        this.dmeNm = this.configuredDistanceNm;
        this.markStep(23);
        this.pushLog(`G/S 截获：G/S*（RA ${Math.round(this.raFt)} ft），DME ${round1(this.configuredDistanceNm)} NM`);
        if (this.phase === 'descent') this.setPhase('approach');
      }
      if (this.gsMode === 'capture' && this.time - this.gsModeAt >= MODE_CAPTURE_SECONDS) {
        this.gsMode = 'track';
        this.pushLog('G/S：下滑道跟踪，LOC/G/S 偏差趋于居中');
      }
    }

    /* -------------------------- 400 ft / flare ---------------------------- */
    if (this.phase === 'approach' && this.raFt <= 400) this.setPhase('landing');
    if (this.autoLand) {
      if (!this.landEngaged && this.gsEngaged() && this.raFt <= 400) {
        this.landEngaged = true;
        this.markStep(27);
        this.pushLog('400 ft：LAND 自动着陆方式接通');
      }
      if (this.landEngaged && !this.flareEngaged && this.raFt <= FLARE_START_RA_FT) {
        this.flareEngaged = true;
        this.pushLog('40 ft：FLARE 自动拉平方式接通');
      }
      if (
        this.landEngaged &&
        this.flareEngaged &&
        !this.thrIdle &&
        this.raFt <= THR_IDLE_RA_FT
      ) {
        this.thrIdle = true;
        this.pushLog('30 ft：THR IDLE（自动着陆收油门）');
      }
    } else {
      this.landEngaged = false;
      this.thrIdle = false;
    }
    if (this.phase === 'landing' && this.raFt <= FLARE_START_RA_FT) this.setPhase('flare');

    /* ------------------------ approach decel / flaps ---------------------- */
    if (this.approachDecelActive() && !this.approachDecelStarted) {
      this.approachDecelStarted = true;
      this.markStep(16);
      this.pushLog(
        `进近减速（RA ${Math.round(this.raFt)} ft）：目标速度按襟翼分段下调，DECELERATE / MORE DRAG 提示`,
      );
    }
    this.updateFlaps();

    /* ------------------------------ RA events ----------------------------- */
    if (this.liftedOff) this.handleRaCrossings(prevRa);

    /* ------------------------------ touchdown ----------------------------- */
    if (
      this.airborne &&
      this.raFt <= TOUCHDOWN_RA_FT &&
      this.vsFpm <= 0 &&
      this.phase !== 'takeoff_climb'
    ) {
      this.handleTouchdown();
    }

    this.updatePullUp();
    this.updateAttitude();
  }

  /* ====================================================================== */
  /* Events                                                                  */
  /* ====================================================================== */

  private liftOff(): void {
    if (this.airborne) return;
    this.airborne = true;
    this.liftedOff = true;
    this.rotationStarted = false;
    this.vsFpm = this.verticalSpeedOverrideFpm ?? SRS_CLIMB_RATE_FPM;
    this.pitchDeg = 10;
    this.phase = 'takeoff_climb';
    this.phaseEnteredAt = this.time;
    this.markStep(6);
    this.pushLog('离地：RA 开始增加，SRS 保持 V2+10，1 FD 2 / A/THR');
  }

  private captureAltitude(): void {
    const targetAlt = this.selectedAltitudeFt;
    this.raFt = Math.max(0, targetAlt - AIRPORT_ELEVATION_FT);
    this.vsFpm = 0;
    this.altStar = false;
    this.altCaptured = true;
    this.altCapturedAt = this.time;
    this.altCrz = false;
    this.altCrzAt = 0;
    this.phase = 'cruise';
    this.phaseEnteredAt = this.time;
    this.emitCue('cchord');
    this.markStep(13);
    this.pushLog(
      `巡航改平：ALT* → ALT（${targetAlt} ft），C-chord 合成提示，V/S 0，无 RA/ILS`,
    );
  }

  private armApproach(byUser: boolean): void {
    if (this.apprArmed || !this.airborne) return;
    this.apprArmed = true;
    this.locMode = 'armed';
    this.gsMode = 'armed';
    this.locModeAt = 0;
    this.gsModeAt = 0;
    this.markStep(17);
    this.pushLog(
      byUser
        ? 'APPR：人工预位，LOC / G/S 蓝预位（等待进近截获）'
        : `APPR 预位（RA ${Math.round(this.raFt)} ft）：LOC / G/S 蓝预位`,
    );
  }

  private startTakeoff(mode: TakeoffMode, byUser: boolean): void {
    if (this.takeoffStarted) return;
    this.takeoffStarted = true;
    this.takeoffMode = mode;
    if (byUser) this.userTakeoffAction = true;
    this.phase = 'takeoff_roll';
    this.phaseEnteredAt = this.time;
    this.markStep(2);
    this.pushLog(
      mode === 'FLX'
        ? `FLX（人工）：MAN FLX ${this.flexTempC}，SRS / RWY 绿，A/THR 蓝，开始起飞滑跑`
        : `TOGA${byUser ? '（人工）' : '（自动播放）'}：MAN TOGA 白，SRS / RWY 绿，A/THR 蓝，开始起飞滑跑`,
    );
  }

  private startDescent(byUser: boolean, source: 'auto' | 'dispatch' | 'configure'): void {
    if (this.descentStarted || !this.airborne || this.touchdownOccurred) return;
    this.descentStarted = true;
    this.descentStartedAt = this.time;
    this.altStar = false;
    this.altCaptured = false;
    this.altCrz = false;
    this.altCrzAt = 0;
    this.descentStartAltFt = this.altitudeFt();
    this.vdevPathAltFt = this.altitudeFt();
    this.selectedAltitudeFt = APPROACH_SELECTED_ALTITUDE_FT;
    this.phase = 'descent';
    this.phaseEnteredAt = this.time;
    this.markStep(15);
    const who =
      source === 'auto' ? '自动' : source === 'dispatch' ? '人工动作' : '选择较低高度';
    this.pushLog(
      `${who}下降：选择 ${APPROACH_SELECTED_ALTITUDE_FT} ft，DES / NAV；VDEV 出现（演示剖面）`,
    );
  }

  private applyAutoLandSelection(value: boolean, source: 'action' | 'configure'): void {
    if (value === this.autoLand) return;
    this.autoLand = value;
    if (value) {
      this.landEngaged = false;
      this.thrIdle = false;
      this.manualApDisconnectDone = false;
      if (this.airborne && this.raFt >= AP_ENGAGE_RA_FT) {
        this.ap1 = true;
        this.ap2 = true;
        this.pushLog('自动着陆分支：AP1+2 接通');
      }
      this.pushLog(
        `${source === 'action' ? '人工动作' : '配置'}选择自动着陆：400 ft LAND / 40 ft FLARE / 30 ft THR IDLE / 10 ft RETARD`,
      );
    } else {
      this.landEngaged = false;
      this.thrIdle = false;
      if (
        this.descentStarted &&
        this.airborne &&
        this.raFt <= MANUAL_AP_DISCONNECT_RA_FT &&
        (this.ap1 || this.ap2) &&
        !this.manualApDisconnectDone
      ) {
        this.ap1 = false;
        this.ap2 = false;
        this.manualApDisconnectDone = true;
        this.pushLog('人工着陆分支：AP 断开，LOC/G/S 与 FD 继续引导');
      }
      this.pushLog(
        `${source === 'action' ? '人工动作' : '配置'}选择人工着陆：无 LAND/FLARE 自动方式；20 ft RETARD；接地清 LOC/G/S/FMA`,
      );
    }
  }

  private updateFlaps(): void {
    if (!this.airborne) return;
    const allowExtend = this.approachDecelActive();
    const allowRetract = this.accAlt && !this.touchdownOccurred;
    const previous = this.flaps;
    const next = nextFlapConfig(this.flaps, this.speedKt, allowExtend, allowRetract);
    if (next === previous) return;
    this.flaps = next;
    const direction = next > previous ? '放出' : '收上';
    this.pushLog(
      `襟翼构型 ${previous} → ${next}（${direction}，IAS ${round1(this.speedKt)} kt，回差 ${FLAP_HYSTERESIS_KT} kt）`,
    );

    if (allowExtend) {
      for (let detent = 1; detent <= next; detent += 1) {
        if (!this.stepDone[17 + detent]) this.markStep(17 + detent);
      }
      if (next >= 3) this.gearDown = true;
    } else if (this.accAlt && !this.descentStarted) {
      if (next < previous) this.markStep(10);
      if (next === 0) this.markStep(11);
    }
  }

  private setRetardDone(reason: string): void {
    if (this.retardDone) return;
    this.retardDone = true;
    this.emitCue('retard');
    this.markStep(29);
    this.pushLog(`RETARD：${reason}`);
  }

  private handleRaCrossings(prevRa: number): void {
    if (!this.airborne) return;
    for (const level of RA_CALL_LEVELS_FT) {
      if (this.raEventsDone.has(level)) continue;
      if (prevRa > level && this.raFt <= level) {
        this.raEventsDone.add(level);
        this.onRaLevel(level);
      }
    }
  }

  private onRaLevel(level: number): void {
    const cue = RA_CUE[level];
    switch (level) {
      case 2500:
        this.markStep(24);
        this.pushLog('2500 ft：RA 恢复显示，高度喊话 ra_2500');
        break;
      case 1000:
        this.markStep(25);
        this.pushLog('1000 ft：高度喊话 ra_1000（进近构型核对）');
        break;
      case 500:
        this.markStep(26);
        this.pushLog('500 ft：高度喊话 ra_500');
        break;
      case 400:
        this.markStep(27);
        this.pushLog(
          this.autoLand
            ? '400 ft：高度喊话 ra_400；LAND 自动着陆'
            : '400 ft：高度喊话 ra_400；人工着陆继续（无 LAND 方式）',
        );
        break;
      case 300:
        this.pushLog('300 ft：高度喊话 ra_300');
        break;
      case 200:
        this.pushLog('200 ft：高度喊话 ra_200');
        break;
      case 100:
        this.pushLog('100 ft：高度喊话 ra_100');
        break;
      case 50:
        this.pushLog('50 ft：高度喊话 ra_50');
        break;
      case 40:
        this.markStep(28);
        this.pushLog(
          this.autoLand
            ? '40 ft：高度喊话 ra_40；FLARE 自动拉平生效'
            : '40 ft：高度喊话 ra_40；人工拉平开始（无 FLARE 方式）',
        );
        break;
      case 30:
        this.pushLog(
          this.autoLand ? '30 ft：高度喊话 ra_30；THR IDLE' : '30 ft：高度喊话 ra_30',
        );
        break;
      case 20:
        if (this.autoLand) {
          this.emitCue('ra_20');
          this.pushLog('20 ft：高度喊话 ra_20（自动着陆）');
        } else if (!this.retardDone) {
          this.setRetardDone('人工着陆 20 ft：ra_20 由 retard 替代（简化二选一）');
        } else {
          this.emitCue('ra_20');
          this.pushLog('20 ft：RETARD 已人工触发，补播 ra_20');
        }
        return;
      case 10:
        if (this.autoLand) {
          if (!this.retardDone) {
            this.setRetardDone('自动着陆 10 ft：以 retard 替代 ra_10（简化）');
            return;
          }
          this.emitCue('ra_10');
          this.pushLog('10 ft：RETARD 已提前触发，补播 ra_10');
        } else {
          this.emitCue('ra_10');
          this.pushLog('10 ft：高度喊话 ra_10（人工着陆）');
        }
        return;
      case 5:
        this.pushLog('5 ft：高度喊话 ra_5');
        break;
      default:
        break;
    }
    if (cue) this.emitCue(cue);
  }

  private handleTouchdown(): void {
    const autoRollout = this.autoLand && this.landEngaged;
    this.raFt = 0;
    this.vsFpm = 0;
    this.pitchDeg = 0;
    this.rollDeg = 0;
    this.airborne = false;
    this.touchdownOccurred = true;
    this.apprArmed = false;
    this.locMode = 'off';
    this.gsMode = 'off';
    this.locModeAt = 0;
    this.gsModeAt = 0;
    this.dmeActive = false;
    this.pullUpActive = false;
    this.flareEngaged = false;
    this.landEngaged = false;
    this.thrIdle = false;
    this.manualApDisconnectDone = false;
    this.phase = 'rollout';
    this.phaseEnteredAt = this.time;
    this.fmaCleared = !autoRollout;
    if (!autoRollout) {
      this.ap1 = false;
      this.ap2 = false;
    }
    this.markStep(30);
    this.pushLog(
      autoRollout
        ? '接地：自动着陆 ROLL OUT，滑跑减速；A/THR 断开'
        : '接地：人工着陆，LOC/G/S/FMA 已清除；滑跑减速',
    );
  }

  private updatePullUp(): void {
    const sink = Math.max(0, -this.vsFpm);
    const nextActive = this.airborne && nextPullUpState(this.pullUpActive, this.raFt, sink);
    if (nextActive && !this.pullUpActive) {
      this.pullUpActive = true;
      this.emitCue('terrain_pull_up');
      this.pushLog(
        `PULL UP：RA ${Math.round(this.raFt)} ft / 下降率 ${Math.round(sink)} fpm 超出演示包线（阈值 ${Math.round(pullUpSinkThresholdFpm(this.raFt))} fpm，非认证）`,
      );
    } else if (!nextActive && this.pullUpActive) {
      this.pullUpActive = false;
      this.pushLog('PULL UP 告警解除：下降率/RA 回到演示包线以内');
    }
  }

  /* ====================================================================== */
  /* Derived state / helpers                                                 */
  /* ====================================================================== */

  private altitudeFt(): number {
    return AIRPORT_ELEVATION_FT + this.raFt;
  }

  private setPhase(next: ScenarioPhaseId): void {
    if (this.phase === next) return;
    this.phase = next;
    this.phaseEnteredAt = this.time;
  }

  private approachDecelActive(): boolean {
    return (
      this.descentStarted &&
      this.airborne &&
      !this.touchdownOccurred &&
      (this.phase === 'descent' ||
        this.phase === 'approach' ||
        this.phase === 'landing' ||
        this.phase === 'flare') &&
      this.raFt <= APPROACH_DECEL_RA_FT
    );
  }

  private gsEngaged(): boolean {
    return this.gsMode === 'capture' || this.gsMode === 'track';
  }

  private simulationTargetSpeedKt(): number | null {
    if (!this.takeoffStarted || this.fmaCleared) return null;
    const phase = this.phase;
    if (
      phase === 'taxi' ||
      phase === 'rollout' ||
      phase === 'taxi_in' ||
      phase === 'complete'
    ) {
      return null;
    }
    if (!this.airborne) return V2_KT;
    if (!this.accAlt && !this.descentStarted) return V2_PLUS_TEN_KT;
    if (this.approachDecelActive()) return FLAP_TARGET_SPEEDS_KT[this.flaps];
    return this.altitudeFt() >= TRANSITION_ALTITUDE_FT
      ? MACH_TARGET_IAS_KT
      : MANAGED_SPEED_250_KT;
  }

  private displayTargetSpeed(): number | null {
    const target = this.simulationTargetSpeedKt();
    return target === null ? null : round1(target);
  }

  private showApproachCapability(): boolean {
    return (
      !this.fmaCleared &&
      this.autoLand &&
      this.apprArmed &&
      this.ap1 &&
      this.ap2 &&
      this.descentStarted &&
      (this.phase === 'descent' ||
        this.phase === 'approach' ||
        this.phase === 'landing' ||
        this.phase === 'flare')
    );
  }

  private decelerationMessage(): 'more-drag' | 'decelerate' | null {
    if (!this.airborne || !this.descentStarted || this.touchdownOccurred) return null;
    if (this.phase !== 'descent' && this.phase !== 'approach') return null;
    const target = this.simulationTargetSpeedKt();
    if (target === null) return null;
    const excess = this.speedKt - target;
    if (excess > 30) return 'more-drag';
    if (excess > 3) return 'decelerate';
    return null;
  }

  private sourceAvailable(): boolean {
    return (
      this.apprArmed &&
      !this.touchdownOccurred &&
      !this.fmaCleared &&
      this.phase !== 'rollout' &&
      this.phase !== 'taxi_in' &&
      this.phase !== 'complete'
    );
  }

  private buildVdev(): number | null {
    if (
      !this.descentStarted ||
      !this.airborne ||
      this.touchdownOccurred ||
      this.gsEngaged()
    ) {
      return null;
    }
    const raw = this.altitudeFt() - this.vdevPathAltFt;
    return Math.round(clamp(raw, -VDEV_DISPLAY_LIMIT_FT, VDEV_DISPLAY_LIMIT_FT));
  }

  private buildLs(): LsDisplay {
    const source = this.sourceAvailable();
    const locMode = this.locMode;
    const gsMode = this.gsMode;
    let locDeviation: number | null = null;
    let gsDeviation: number | null = null;
    if (source) {
      // Positive = aircraft right of localizer / above glide slope.
      if (locMode === 'armed') locDeviation = 0.55;
      else if (locMode === 'capture') {
        const progress = clamp((this.time - this.locModeAt) / MODE_CAPTURE_SECONDS, 0, 1);
        locDeviation = 0.3 * (1 - progress);
      } else if (locMode === 'track') locDeviation = 0;
      if (gsMode === 'armed') gsDeviation = 0.45;
      else if (gsMode === 'capture') {
        const progress = clamp((this.time - this.gsModeAt) / MODE_CAPTURE_SECONDS, 0, 1);
        gsDeviation = 0.25 * (1 - progress);
      } else if (gsMode === 'track') gsDeviation = 0;
    }
    const showCap = this.showApproachCapability();
    return {
      enabled: this.lsEnabled,
      sourceAvailable: source,
      guidanceVisible: source && this.lsEnabled,
      ident: source ? this.ident : null,
      frequencyMhz: source ? round2(this.frequencyMhz) : null,
      distanceNm:
        source && this.dmeActive && this.gsMode !== 'armed' && this.dmeNm !== null
          ? round1(this.dmeNm)
          : null,
      locDeviation,
      gsDeviation,
      courseDeg: source ? ILS_COURSE_DEG : null,
      locMode,
      gsMode,
      catLabel: showCap ? 'CAT3 DUAL' : null,
      dhFt: showCap ? ILS_DH_FT : null,
    };
  }

  private buildFlightDirector(): { pitchDeg: number; rollDeg: number } | null {
    if (this.fmaCleared) return null;
    const phase = this.phase;
    let pitchDeg = 0;
    if (phase === 'taxi' || phase === 'takeoff_roll') pitchDeg = 12;
    else if (phase === 'takeoff_climb') pitchDeg = 15;
    else if (phase === 'climb') pitchDeg = this.accAlt ? 10 : 15;
    else if (phase === 'cruise') pitchDeg = 2.5;
    else if (phase === 'descent') pitchDeg = -2.5;
    else if (phase === 'approach') pitchDeg = -2.5;
    else if (phase === 'landing') pitchDeg = -2.5;
    else if (phase === 'flare') pitchDeg = 4.5;
    else if (phase === 'rollout') pitchDeg = 0;
    return { pitchDeg: round1(pitchDeg), rollDeg: 0 };
  }

  private updateAttitude(): void {
    const phase = this.phase;
    if (this.airborne) {
      if (!this.accAlt) this.pitchDeg = 12;
      else if (phase === 'climb') this.pitchDeg = 10;
      else if (phase === 'cruise') this.pitchDeg = 2.5;
      else if (phase === 'descent') this.pitchDeg = -2.5;
      else if (phase === 'approach') this.pitchDeg = -2.5;
      else if (phase === 'landing') this.pitchDeg = -2;
      else if (phase === 'flare') this.pitchDeg = 4;
      else this.pitchDeg = 0;
    } else if (phase === 'takeoff_roll' && this.rotationStarted) {
      // rotation pitch is driven in postEvents
    } else {
      this.pitchDeg = 0;
    }
    this.rollDeg = 0;
  }

  /* ====================================================================== */
  /* Presentation builders                                                   */
  /* ====================================================================== */

  private buildSpeedMarkers(): SpeedMarker[] {
    const markers: SpeedMarker[] = [];
    const phase = this.phase;
    if (phase === 'rollout' || phase === 'taxi_in' || phase === 'complete') return markers;
    const push = (kind: SpeedMarker['kind'], valueKt: number): void => {
      if (Number.isFinite(valueKt)) markers.push({ kind, valueKt });
    };
    if (!this.takeoffStarted || !this.airborne) {
      push('v1', V1_KT);
      push('vr', VR_KT);
      push('v2', V2_KT);
      return markers;
    }
    if (!this.accAlt) {
      push('v2', V2_KT);
      return markers;
    }
    const clean = this.flaps === 0;
    if (clean) {
      push('greenDot', GREEN_DOT_KT);
      push('vls', VLS_KT[0]);
      push('vmax', vmaxKt(this.flaps));
      if (this.descentStarted) push('vapp', VAPP_KT);
      return markers;
    }
    if (!this.descentStarted) {
      push('f', F_SPEED_KT);
      push('s', S_SPEED_KT);
      push('vfe', VFE_NEXT_KT[this.flaps]);
      push('vls', VLS_KT[this.flaps]);
      push('vmax', vmaxKt(this.flaps));
      return markers;
    }
    if (this.flaps < 4) push('vfe', VFE_NEXT_KT[this.flaps]);
    push('vls', VLS_KT[this.flaps]);
    push('vmax', vmaxKt(this.flaps));
    push('vapp', VAPP_KT);
    return markers;
  }

  private buildMessages(): PfdMessage[] {
    const messages: PfdMessage[] = [];
    if (this.pullUpActive) {
      messages.push({ id: 'pull-up', text: 'PULL UP', tone: 'warning' });
    }
    const decel = this.decelerationMessage();
    if (decel === 'more-drag') {
      messages.push({ id: 'more-drag', text: 'MORE DRAG', tone: 'caution' });
    } else if (decel === 'decelerate') {
      messages.push({ id: 'decelerate', text: 'DECELERATE', tone: 'caution' });
    }
    if (this.time < this.lvrClbUntil) {
      messages.push({ id: 'lvr-clb', text: 'LVR CLB', tone: 'info' });
    }
    return messages;
  }

  private currentThrustLine(): FmaLine | null {
    if (this.fmaCleared) return null;
    const phase = this.phase;
    if (phase === 'rollout' || phase === 'taxi_in' || phase === 'complete') return null;
    if (!this.takeoffStarted) return null;
    if (!this.thrRed) {
      if (this.takeoffMode === 'FLX') {
        return { text: `MAN FLX ${this.flexTempC}`, color: 'white' };
      }
      return { text: 'MAN TOGA', color: 'white' };
    }
    if (!this.accAlt) return { text: 'THR CLB', color: 'green' };
    if (phase === 'descent' || phase === 'approach') {
      const target = this.simulationTargetSpeedKt();
      if (target !== null && this.speedKt > target + 2) {
        return { text: 'THR IDLE', color: 'green' };
      }
      return {
        text: this.altitudeFt() >= TRANSITION_ALTITUDE_FT ? 'MACH' : 'SPEED',
        color: 'green',
      };
    }
    if (phase === 'landing' || phase === 'flare') {
      if (this.autoLand && this.thrIdle) return { text: 'THR IDLE', color: 'green' };
      return { text: 'SPEED', color: 'green' };
    }
    return {
      text: this.altitudeFt() >= TRANSITION_ALTITUDE_FT ? 'MACH' : 'SPEED',
      color: 'green',
    };
  }

  private currentAThrLine(): FmaLine | null {
    if (this.fmaCleared) return null;
    const phase = this.phase;
    if (phase === 'rollout' || phase === 'taxi_in' || phase === 'complete') return null;
    if (!this.takeoffStarted || !this.thrRed) {
      return { text: 'A/THR', color: 'blue', armed: true };
    }
    return { text: 'A/THR', color: 'white' };
  }

  private buildFma(): FmaColumn[] {
    const columns: FmaColumn[] = [[], [], [], [], []];
    if (this.fmaCleared) return columns;
    const phase = this.phase;
    const empty = (): boolean => phase === 'taxi_in' || phase === 'complete';
    if (empty()) return columns;

    /*
     * FMA layout (5 columns, lines top-to-bottom):
     *   0: thrust mode only — MAN TOGA / MAN FLX xx / THR CLB /
     *      THR IDLE / SPEED / MACH (blank when no thrust mode is selected)
     *   1: vertical mode, then armed blue vertical modes
     *   2: lateral mode, then armed blue lateral modes
     *   3: approach capability (CAT3 DUAL / DH 100)
     *   4: AP/FD status — AP1+2 / 1 FD 2 / A/THR (A/THR is the bottom line)
     *
     * This mirrors the reference PFD: column 1 carries no A/THR line.
     */
    /* Column 0 — thrust mode only */
    const thrust = this.currentThrustLine();
    if (thrust) columns[0].push(thrust);

    /* Column 1 — vertical mode */
    const vertical = columns[1];
    if (phase === 'taxi' || phase === 'takeoff_roll') {
      if (this.takeoffStarted) vertical.push({ text: 'SRS', color: 'green' });
      vertical.push({ text: 'CLB', color: 'blue', armed: true });
      vertical.push({ text: 'ALT', color: 'blue', armed: true });
    } else if (phase === 'takeoff_climb' || (phase === 'climb' && !this.accAlt)) {
      vertical.push({ text: 'SRS', color: 'green' });
      vertical.push({ text: 'CLB', color: 'blue', armed: true });
      vertical.push({ text: 'ALT', color: 'blue', armed: true });
    } else if (phase === 'climb') {
      if (this.altStar) {
        vertical.push({ text: 'ALT*', color: 'green' });
      } else {
        vertical.push({ text: 'CLB', color: 'green' });
        vertical.push({ text: 'ALT', color: 'blue', armed: true });
      }
    } else if (phase === 'cruise') {
      if (this.altCrz) vertical.push({ text: 'ALT CRZ', color: 'green' });
      else vertical.push({ text: 'ALT', color: 'green' });
    } else if (
      phase === 'descent' ||
      phase === 'approach' ||
      phase === 'landing' ||
      phase === 'flare'
    ) {
      if (this.autoLand && this.flareEngaged) {
        vertical.push({ text: 'FLARE', color: 'green' });
      } else if (this.autoLand && this.landEngaged) {
        vertical.push({ text: 'LAND', color: 'green' });
      } else if (this.gsMode === 'capture') {
        vertical.push({ text: 'G/S*', color: 'green' });
      } else if (this.gsMode === 'track') {
        vertical.push({ text: 'G/S', color: 'green' });
      } else if (this.descentStarted) {
        vertical.push({ text: 'DES', color: 'green' });
        if (this.gsMode === 'armed') {
          vertical.push({ text: 'G/S', color: 'blue', armed: true });
        }
      }
    } else if (phase === 'rollout') {
      // Vertical column is blank during ROLL OUT.
    }
    if (
      this.apprArmed &&
      this.gsMode === 'armed' &&
      phase !== 'descent' &&
      phase !== 'approach' &&
      phase !== 'landing' &&
      phase !== 'flare' &&
      vertical.length < 3
    ) {
      vertical.push({ text: 'G/S', color: 'blue', armed: true });
    }

    /* Column 2 — lateral mode */
    const lateral = columns[2];
    if (phase === 'taxi' || phase === 'takeoff_roll' || phase === 'takeoff_climb') {
      if (this.navEngagedAt === null) {
        if (this.takeoffStarted) lateral.push({ text: 'RWY', color: 'green' });
        lateral.push({ text: 'NAV', color: 'blue', armed: true });
      } else {
        const line: FmaLine = { text: 'NAV', color: 'green' };
        if (this.time - this.navEngagedAt < 10) line.boxed = true;
        lateral.push(line);
      }
    } else if (
      phase === 'climb' ||
      phase === 'cruise' ||
      phase === 'descent' ||
      phase === 'approach' ||
      phase === 'landing' ||
      phase === 'flare'
    ) {
      if (this.locMode === 'capture') {
        lateral.push({ text: 'LOC*', color: 'green' });
      } else if (this.locMode === 'track') {
        lateral.push({ text: 'LOC', color: 'green' });
      } else {
        lateral.push({ text: 'NAV', color: 'green' });
        if (this.apprArmed && this.locMode === 'armed') {
          lateral.push({ text: 'LOC', color: 'blue', armed: true });
        }
      }
    } else if (phase === 'rollout') {
      lateral.push({ text: 'ROLL OUT', color: 'green' });
    }

    /* Column 3 — approach capability / DH */
    if (this.showApproachCapability()) {
      columns[3].push({ text: 'CAT3 DUAL', color: 'white' });
      columns[3].push({ text: `DH ${ILS_DH_FT}`, color: 'white' });
    }

    /* Column 4 — AP/FD status */
    if (!this.fmaCleared) {
      let apText: string | null = null;
      if (this.ap1 && this.ap2) apText = 'AP1+2';
      else if (this.ap1) apText = 'AP1';
      else if (this.ap2) apText = 'AP2';
      if (apText) columns[4].push({ text: apText, color: 'white' });
      columns[4].push({ text: '1 FD 2', color: 'white' });
      const athr = this.currentAThrLine();
      if (athr) columns[4].push(athr);
    }

    // The tabbed display contract is always exactly five columns.
    return [columns[0], columns[1], columns[2], columns[3], columns[4]];
  }

  private buildPrompt(messages: PfdMessage[]): string {
    const phase = this.phase;
    const fl = Math.round(this.altitudeFt() / 100);
    const ra = Math.round(this.raFt);
    const pullUp = messages.find((m) => m.id === 'pull-up');
    if (pullUp) {
      return `PULL UP — 低高度且下降率过大（RA ${ra} ft / V/S ${Math.round(this.vsFpm)} fpm）！增加推力、减小下降率并改平。演示告警，非真实 GPWS。`;
    }
    let base: string;
    switch (phase) {
      case 'taxi':
        base =
          '滑行/跑道：CLB、ALT、NAV 蓝预位，A/THR 蓝，1 FD 2。将自动 TOGA（约 2 s）或按 TOGA / FLX 开始。将巡航高度设为 30000 ft 可看到 STD/FL 与 FL100 限速；5000 ft 亦可完整演示。';
        break;
      case 'takeoff_roll':
        base = '起飞滑跑：MAN TOGA / FLX、SRS、RWY 绿；保持跑道中线；100 kt、V1、VR 自动提示。';
        break;
      case 'takeoff_climb':
        base = '初始爬升：SRS 保持 V2+10；30 ft NAV 接通并白框约 10 s；100 ft 后 AP 可接通。';
        break;
      case 'climb':
        if (!this.accAlt) {
          base = 'THR RED：LVR CLB 将推力手柄收至 CL 位；THR CLB 绿 / A/THR 白；SRS 保持至 ACC ALT。';
        } else if (this.altStar) {
          base = `ALT*：接近选择高度 ${this.selectedAltitudeFt} ft，正在改平；随后 ALT / ALT CRZ。`;
        } else {
          base = `加速爬升：CLB 方式，按 F/S 速度收襟翼至光洁构型（green dot ${GREEN_DOT_KT} kt）；VFE NEXT / VLS / VMAX 监控。`;
        }
        break;
      case 'cruise':
        base = this.altCrz
          ? `巡航 FL${fl}：ALT CRZ / ${this.altitudeFt() >= TRANSITION_ALTITUDE_FT ? 'MACH' : 'SPEED'}，A/THR 接通，V/S 0；无 RA、无 ILS。`
          : `巡航改平：ALT* → ALT（${this.selectedAltitudeFt} ft），V/S 趋于 0；随后 ALT CRZ。`;
        break;
      case 'descent':
        if (!this.apprArmed) {
          base = `下降至 ${this.selectedAltitudeFt} ft：DES / NAV，VDEV 监控中（${this.isStd ? 'STD' : 'QNH'}，${this.isStd ? `FL${fl}` : `${Math.round(this.altitudeFt())} ft`}）；保持 |VDEV| ≤ 500 ft。`;
        } else if (this.locMode === 'armed') {
          base = 'APPR 预位：LOC / G/S 蓝；等待 LOC 截获；减速并按速度放襟翼（200/180/160/150 kt）。';
        } else {
          base = 'ILS 进近：LOC* → LOC；等待 G/S 截获；减速放襟翼至 FULL，VAPP 135 kt。';
        }
        break;
      case 'approach':
        if (this.gsMode === 'capture') {
          base = 'G/S 截获：G/S*；LOC* / LOC 跟踪；减速放襟翼至 FULL，VAPP 135 kt；CAT3 DUAL / DH 100。';
        } else if (this.gsMode === 'track') {
          base = 'ILS 进近：LOC / G/S 绿；AP1+2、CAT3 DUAL / DH 100；进近构型 FULL，VAPP 135 kt；等待 2500 ft。';
        } else if (this.locMode === 'capture') {
          base = 'LOC 截获：LOC*；等待 LOC 跟踪与 G/S 截获；减速放襟翼至 FULL，VAPP 135 kt。';
        } else {
          base = 'LOC 跟踪：等待 G/S 截获；LOC / G/S 偏差趋于居中；CAT3 DUAL / DH 100。';
        }
        break;
      case 'landing':
        base = this.autoLand
          ? `自动着陆：400 ft LAND；RA ${ra} ft，VAPP 135 kt；等待 40 ft FLARE / 30 ft THR IDLE。`
          : `人工着陆：400 ft 以下（无 LAND 方式）；RA ${ra} ft；AP 将在 200 ft 断开，40 ft 人工拉平，20 ft RETARD。`;
        break;
      case 'flare':
        base = this.autoLand
          ? `FLARE：RA ${ra} ft，自动拉平；20 ft ra_20，10 ft RETARD，5 ft ra_5，随后 ROLL OUT。`
          : `人工拉平：RA ${ra} ft；20 ft RETARD（retard 替代 ra_20），10 ft ra_10，5 ft ra_5；接地后清 LOC/G/S/FMA。`;
        break;
      case 'rollout':
        base = this.fmaCleared
          ? `接地滑跑：人工着陆，LOC/G/S/FMA 已清空；减小速度至 60 kt 以下。`
          : `ROLL OUT：自动着陆滑跑（LOC/G/S 已由 ROLL OUT 替代）；减小速度至 60 kt 以下清空 FMA。`;
        break;
      case 'taxi_in':
        base = '滑行：FMA 已清空，收扰流板/襟翼；减小速度至 15 kt，演示完成。';
        break;
      case 'complete':
        base =
          '演示完成：滑行阶段 FMA 清空，起落架/襟翼参考已收上。按“复位”后重新运行（reset 保留暂停状态，需 setRunning(true) 再播放）。';
        break;
      default:
        base = '';
        break;
    }
    const moreDrag = messages.find((m) => m.id === 'more-drag');
    const decelerate = messages.find((m) => m.id === 'decelerate');
    const lvrClb = messages.find((m) => m.id === 'lvr-clb');
    let prefix = '';
    if (moreDrag) prefix = 'MORE DRAG — 增加阻力减速；';
    else if (decelerate) prefix = 'DECELERATE — 减速至管理目标；';
    else if (lvrClb) prefix = 'LVR CLB — 推力手柄收至 CL 位；';
    const paused = !this.running && phase !== 'complete' ? '已暂停 — ' : '';
    return `${paused}${prefix}${base}`;
  }

  private buildActions(): ScenarioAction[] {
    const finished = this.phase === 'rollout' || this.phase === 'taxi_in' || this.phase === 'complete';
    const airborne = this.airborne;
    const apEligible =
      airborne &&
      this.raFt >= AP_ENGAGE_RA_FT &&
      !this.fmaCleared &&
      !this.touchdownOccurred &&
      !this.manualApDisconnectDone;
    const canSelectLanding =
      !finished && !this.fmaCleared && !this.touchdownOccurred;
    const autoLandEnabled =
      !this.autoLand &&
      canSelectLanding &&
      (!airborne || this.raFt >= AP_ENGAGE_RA_FT);
    return [
      {
        id: 'toga',
        label: 'TOGA',
        enabled: this.phase === 'taxi' && !this.takeoffStarted,
        active: this.takeoffStarted && this.takeoffMode === 'TOGA' && !this.thrRed,
        hint: '开始起飞（MAN TOGA），自动播放会自行触发',
      },
      {
        id: 'flx',
        label: 'FLX',
        enabled: this.phase === 'taxi' && !this.takeoffStarted,
        active: this.takeoffStarted && this.takeoffMode === 'FLX' && !this.thrRed,
        hint: `灵活推力起飞（MAN FLX ${this.flexTempC}）`,
      },
      {
        id: 'ap1',
        label: 'AP1',
        enabled: apEligible,
        active: this.ap1,
        hint: '100 ft 以上接通/断开 AP1',
      },
      {
        id: 'ap2',
        label: 'AP2',
        enabled: apEligible,
        active: this.ap2,
        hint: '100 ft 以上接通/断开 AP2（APPR 时自动 AP2）',
      },
      {
        id: 'appr',
        label: 'APPR',
        enabled: airborne && !this.apprArmed && !finished && !this.touchdownOccurred,
        active: this.apprArmed || this.locMode !== 'off' || this.gsMode !== 'off',
        hint: '预位 LOC / G/S（蓝）；自动在下降 RA 5000 ft 预位',
      },
      {
        id: 'descend',
        label: 'DES',
        enabled:
          airborne &&
          !this.descentStarted &&
          this.accAlt &&
          (this.phase === 'climb' || this.phase === 'cruise') &&
          !this.touchdownOccurred &&
          this.altitudeFt() > APPROACH_SELECTED_ALTITUDE_FT + 300,
        active: this.descentStarted && this.phase === 'descent' && !this.touchdownOccurred,
        hint: '选择 3000 ft 并接通 DES / NAV',
      },
      {
        id: 'auto_land',
        label: '自动着陆',
        enabled: autoLandEnabled,
        active: this.autoLand,
        hint: '自动着陆分支：400 ft LAND / 40 ft FLARE / 30 ft THR IDLE / 10 ft RETARD',
      },
      {
        id: 'manual_land',
        label: '人工着陆',
        enabled: this.autoLand && canSelectLanding,
        active: !this.autoLand,
        hint: '人工着陆分支：200 ft AP 断开 / 40 ft 人工拉平 / 20 ft RETARD / 接地清 FMA',
      },
      {
        id: 'retard',
        label: 'RETARD',
        enabled:
          !this.retardDone &&
          airborne &&
          !this.touchdownOccurred &&
          !this.fmaCleared &&
          this.raFt > 0 &&
          this.raFt <= FLARE_START_RA_FT &&
          (this.phase === 'landing' || this.phase === 'flare'),
        active: this.retardDone && (this.phase === 'flare' || this.phase === 'landing'),
        hint: '在 40–20 ft 间人工提前触发收油门提示；否则人工 20 ft / 自动 10 ft 自动提示',
      },
      {
        id: 'reset',
        label: '复位',
        enabled: true,
        active: false,
        hint: '回到初始滑行/跑道状态（保留暂停状态与配置；reset 后按运行继续）',
      },
    ];
  }

  /* ====================================================================== */
  /* Utilities                                                               */
  /* ====================================================================== */

  private emitCue(id: AudioCueId): void {
    this.cues.push({ id });
    if (this.cues.length > MAX_PENDING_CUES) {
      this.cues.splice(0, this.cues.length - MAX_PENDING_CUES);
    }
  }

  private pushLog(text: string, stepOverride?: number): void {
    this.log.push({ step: stepOverride ?? this.step, text });
    if (this.log.length > MAX_LOG_ENTRIES) {
      this.log.splice(0, this.log.length - MAX_LOG_ENTRIES);
    }
  }

  private markStep(step: number): void {
    if (step < 1 || step > STEP_COUNT) return;
    if (this.stepDone[step]) return;
    this.stepDone[step] = true;
    this.syncStep();
  }

  private syncStep(): void {
    let highest = 1;
    for (let i = 2; i <= STEP_COUNT; i += 1) {
      if (this.stepDone[i] && i > highest) highest = i;
    }
    if (highest <= this.step) return;
    for (let i = this.step + 1; i <= highest; i += 1) {
      if (this.stepDone[i] && !this.stepLogged[i]) {
        this.stepLogged[i] = true;
        const entry = PROCEDURE_STEPS[i - 1];
        this.pushLog(`步骤 ${i}/${STEP_COUNT}：${entry.label}`, i);
      }
    }
    this.step = highest;
  }
}
