/**
 * Live, sensor-driven A320-style FMA/FD display inference.
 *
 * This is a presentation layer built from GPS ground speed, DEM-derived AGL,
 * GPS vertical speed, selected altitude and time.  It does not know the
 * thrust-lever position, FCU selections, flight-director switches or
 * autopilot state, so its modes are inferred, not actual aircraft modes.
 *
 * The reference sequence follows the owner's Aerofly recording:
 *   ground:      ALT armed, 1 FD 2 (no A/THR, no FD bar until TOGA)
 *   takeoff:     MAN TOGA / SRS / RWY
 *   liftoff:     RWY -> RWY TRK
 *   ~320 ft AGL: MAN TOGA -> THR CLB, A/THR becomes active
 *   ~1000 ft:    SRS -> CLB
 *   descent:     SPEED / DES
 *   capture:     SPEED / ALT* -> SPEED / ALT (SPEED / ALT CRZ when a
 *                cruise-style high-altitude level-off is held)
 *   approach:    low and descending -> LAND; ~50 ft -> FLARE; touchdown ->
 *                ROLL OUT (the same presentation sequence as the internal demo,
 *                but inferred here from GPS/DEM only: no real autoland)
 * Numeric thresholds and dwells are implementation choices for these
 * sensors, not certified A320 data.  LAND/FLARE/ROLL OUT are project display
 * approximations, not evidence of an actual ILS or automatic landing.
 */

import type { FmaColumn, FmaLine, FlightDirector } from '../types';

export type LiveA320ModePhase =
  | 'ground'
  | 'takeoff_roll'
  | 'initial_climb'
  | 'thrust_reduction'
  | 'climb'
  | 'altitude'
  | 'descent'
  | 'landing'
  | 'flare'
  | 'rollout';

export interface A320LiveModesInput {
  /** Pipeline frame time (fake clock in tests). */
  nowMs: number;
  /** Same as the pipeline GPS freshness; false shows amber lost-data FMA. */
  gpsFresh: boolean;
  hadGps: boolean;
  groundSpeedKt: number | null;
  /** Raw DEM/GPS AGL in ft (not limited to the 2500 ft RA display gate). */
  aglFt: number | null;
  verticalSpeedFpm: number | null;
  altitudeFt: number | null;
  selectedAltitudeFt: number | null;
}

export interface A320LiveModesState {
  phase: LiveA320ModePhase;
  fma: FmaColumn[];
  flightDirector: FlightDirector | null;
  targetSpeedKt: number | null;
}

export interface A320LiveModesOptions {
  takeoffSpeedKt?: number;
  takeoffAccelKtPerSec?: number;
  takeoffAccelWindowMs?: number;
  takeoffAccelMinSpanMs?: number;
  takeoffFallbackSpeedKt?: number;
  liftoffAglFt?: number;
  liftoffDwellMs?: number;
  thrustReductionAglFt?: number;
  accelerationAltitudeAglFt?: number;
  altitudeCaptureZoneFt?: number;
  altitudeCaptureDwellMs?: number;
  altitudeCaptureBandFt?: number;
  altitudeCaptureStableFpm?: number;
  altitudeHoldBandFt?: number;
  altitudeHoldFpm?: number;
  cruiseMinSelectedAltitudeFt?: number;
  cruiseDwellMs?: number;
  apEngageDelayMs?: number;
  descentThresholdFpm?: number;
  descentDwellMs?: number;
  levelOffFpm?: number;
  levelOffDwellMs?: number;
  modeBoxMs?: number;
  groundResetAglFt?: number;
  groundResetSpeedKt?: number;
  groundResetDwellMs?: number;
  taxiArmSpeedKt?: number;
  takeoffAglCeilingFt?: number;
  takeoffTargetSpeedKt?: number;
  climbTargetSpeedKt?: number;
  landingAglFt?: number;
  flareAglFt?: number;
  rolloutAglFt?: number;
  approachAbortAglFt?: number;
}

export const A320_LIVE_MODE_DEFAULTS = {
  takeoffSpeedKt: 20,
  // A takeoff roll accelerates briskly from rest.  A 2 s ground-speed window
  // separates that from a slowly taxiing aircraft, and also avoids relying
  // on a single frame-to-frame GPS delta.  Above 45 kt we enter takeoff even
  // without a usable acceleration trend (e.g. the app was opened mid-roll).
  takeoffAccelKtPerSec: 3,
  takeoffAccelWindowMs: 2000,
  takeoffAccelMinSpanMs: 800,
  takeoffFallbackSpeedKt: 45,
  liftoffAglFt: 40,
  liftoffDwellMs: 1000,
  thrustReductionAglFt: 320,
  accelerationAltitudeAglFt: 1000,
  altitudeCaptureZoneFt: 1000,
  // A level-off first shows ALT (confirmed capture) and only later, when the
  // selected altitude is in the cruise-style band, ALT CRZ.  A low-level
  // 3000 ft capture stays on ALT, as in the owner's 2026-12-30 reference clip.
  altitudeCaptureDwellMs: 1000,
  // Initial capture uses a tight band.  Once ALT is displayed, a wider hold
  // band absorbs small GPS altitude/V-S jitter without dropping to ALT* or
  // losing ALT CRZ.  A sustained descent below -descentThresholdFpm still
  // starts the DES mode after descentDwellMs.
  altitudeCaptureBandFt: 250,
  altitudeCaptureStableFpm: 300,
  altitudeHoldBandFt: 400,
  altitudeHoldFpm: 800,
  cruiseMinSelectedAltitudeFt: 10000,
  cruiseDwellMs: 3000,
  // AP1 is an inferred presentation label, engaged a few seconds after the
  // THR CLB thrust mode and before CLB, following the takeoff reference.
  apEngageDelayMs: 4000,
  descentThresholdFpm: 300,
  descentDwellMs: 1000,
  levelOffFpm: 300,
  levelOffDwellMs: 2500,
  // Aerofly's FMA mode-change events are 5.0 s pulses (system.tmd), so the
  // white new-mode box lasts 5 s in the reference.  The owner's earlier
  // recording only bounded it to roughly 5-10 s.
  modeBoxMs: 5000,
  groundResetAglFt: 40,
  groundResetSpeedKt: 40,
  groundResetDwellMs: 2000,
  taxiArmSpeedKt: 12,
  takeoffAglCeilingFt: 150,
  takeoffTargetSpeedKt: 150,
  climbTargetSpeedKt: 209,
  landingAglFt: 400,
  flareAglFt: 50,
  rolloutAglFt: 1,
  approachAbortAglFt: 600,
} as const;

const STALE_COLUMNS = (hadGps: boolean): FmaColumn[] => [
  [{ text: hadGps ? 'GPS LOST' : 'GPS ---', color: 'amber' }],
  [{ text: 'GS ---', color: 'amber' }],
  [{ text: 'HDG ---', color: 'amber' }],
  [{ text: 'ALT ---', color: 'amber' }],
  [{ text: 'RA ---', color: 'amber' }],
];

function finite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function modeLine(text: string, color: FmaLine['color'], boxed = false): FmaLine {
  return boxed ? { text, color, boxed: true } : { text, color };
}

function armedLine(text: string): FmaLine {
  return { text, color: 'blue', armed: true };
}

export class A320LiveModes {
  private readonly cfg: Required<A320LiveModesOptions>;
  private mode: LiveA320ModePhase = 'ground';
  private takeoffArmed = true;
  private takeoffBoxAt: number | null = null;
  private liftoffBoxAt: number | null = null;
  private thrustClimbBoxAt: number | null = null;
  private climbBoxAt: number | null = null;
  private altitudeBoxAt: number | null = null;
  private descentBoxAt: number | null = null;
  private athrBoxAt: number | null = null;
  private landingBoxAt: number | null = null;
  private flareBoxAt: number | null = null;
  private rolloutBoxAt: number | null = null;
  private altBoxAt: number | null = null;
  private captureSince: number | null = null;
  private altCaptured = false;
  private ap1Engaged = false;
  private ap1BoxAt: number | null = null;
  private ap1Since: number | null = null;
  private liftoffSince: number | null = null;
  private groundResetSince: number | null = null;
  private descentSince: number | null = null;
  private levelSince: number | null = null;
  private crzSince: number | null = null;
  private cruiseLevel = false;
  private groundSpeedHistory: Array<{ tMs: number; gs: number }> = [];

  constructor(options: A320LiveModesOptions = {}) {
    this.cfg = { ...A320_LIVE_MODE_DEFAULTS, ...options };
  }

  /** Current phase (also useful for diagnostics/tests). */
  get phase(): LiveA320ModePhase {
    return this.mode;
  }

  reset(): void {
    this.mode = 'ground';
    this.takeoffArmed = true;
    this.takeoffBoxAt = null;
    this.liftoffBoxAt = null;
    this.thrustClimbBoxAt = null;
    this.climbBoxAt = null;
    this.altitudeBoxAt = null;
    this.descentBoxAt = null;
    this.athrBoxAt = null;
    this.landingBoxAt = null;
    this.flareBoxAt = null;
    this.rolloutBoxAt = null;
    this.altBoxAt = null;
    this.captureSince = null;
    this.altCaptured = false;
    this.ap1Engaged = false;
    this.ap1BoxAt = null;
    this.ap1Since = null;
    this.liftoffSince = null;
    this.groundResetSince = null;
    this.descentSince = null;
    this.levelSince = null;
    this.crzSince = null;
    this.cruiseLevel = false;
    this.groundSpeedHistory = [];
  }

  private pruneGroundSpeedHistory(nowMs: number): void {
    const cutoff = nowMs - this.cfg.takeoffAccelWindowMs;
    while (this.groundSpeedHistory.length > 0 && this.groundSpeedHistory[0].tMs < cutoff) {
      this.groundSpeedHistory.shift();
    }
  }

  /** Ground-speed acceleration from the oldest retained sample, in kt/s. */
  private groundAccelerationKtPerSec(nowMs: number, gs: number | null): number | null {
    if (gs === null || this.groundSpeedHistory.length === 0) return null;
    const oldest = this.groundSpeedHistory[0];
    const elapsedMs = nowMs - oldest.tMs;
    if (elapsedMs < this.cfg.takeoffAccelMinSpanMs) return null;
    return ((gs - oldest.gs) / elapsedMs) * 1000;
  }

  update(input: A320LiveModesInput): A320LiveModesState {
    const now = input.nowMs;
    const gs = finite(input.groundSpeedKt);
    const agl = finite(input.aglFt);
    const vs = finite(input.verticalSpeedFpm);
    const altitude = finite(input.altitudeFt);
    const selected = finite(input.selectedAltitudeFt);

    if (!input.gpsFresh) {
      // Modes are not held through a GPS outage.  Phase state is kept so a
      // brief dropout can resume, but the visible FMA shows lost-data flags.
      return {
        phase: this.mode,
        fma: STALE_COLUMNS(input.hadGps),
        flightDirector: null,
        targetSpeedKt: null,
      };
    }

    let enteredAirborneThisFrame = false;
    this.pruneGroundSpeedHistory(now);
    const acceleration = this.groundAccelerationKtPerSec(now, gs);

    // Touchdown / rejected takeoff / after-landing reset.  Require a low
    // height and low speed for a dwell so one noisy DEM sample cannot drop
    // the approach mode.  An accelerating takeoff roll is exempt: it starts
    // below 40 kt by design, and the reset dwell would otherwise cancel a
    // perfectly normal takeoff 2 s later.  A rejected takeoff decelerates,
    // loses the exemption, and still resets after the dwell.
    const acceleratingTakeoff =
      this.mode === 'takeoff_roll' &&
      gs !== null &&
      gs > this.cfg.takeoffSpeedKt &&
      acceleration !== null &&
      acceleration > 0.5;
    if (
      this.mode !== 'ground' &&
      !acceleratingTakeoff &&
      agl !== null &&
      agl <= this.cfg.groundResetAglFt &&
      (gs === null || gs <= this.cfg.groundResetSpeedKt)
    ) {
      if (this.groundResetSince === null) this.groundResetSince = now;
      if (now - this.groundResetSince >= this.cfg.groundResetDwellMs) {
        this.toGround(false);
      }
    } else {
      this.groundResetSince = null;
    }

    if (this.mode === 'ground') {
      if (!this.takeoffArmed && (gs === null || gs <= this.cfg.taxiArmSpeedKt)) {
        this.takeoffArmed = true;
      }
      // The app may be opened while already airborne.  Enter the matching
      // climb stage directly instead of showing pre-flight modes until
      // touchdown; no mode boxes are raised because no transition was seen.
      if (agl !== null && agl > this.cfg.takeoffAglCeilingFt && gs !== null && gs >= 60) {
        this.mode =
          agl >= this.cfg.accelerationAltitudeAglFt
            ? 'climb'
            : agl >= this.cfg.thrustReductionAglFt
              ? 'thrust_reduction'
              : 'initial_climb';
        this.takeoffBoxAt = null;
        this.liftoffBoxAt = null;
        this.descentSince = null;
        this.levelSince = null;
        enteredAirborneThisFrame = true;
      }
      const accelerating =
        acceleration !== null && acceleration >= this.cfg.takeoffAccelKtPerSec;
      const fastRoll = gs !== null && gs >= this.cfg.takeoffFallbackSpeedKt;
      if (
        this.takeoffArmed &&
        gs !== null &&
        gs >= this.cfg.takeoffSpeedKt &&
        (agl === null || agl <= this.cfg.takeoffAglCeilingFt) &&
        (accelerating || fastRoll)
      ) {
        this.mode = 'takeoff_roll';
        this.takeoffBoxAt = now;
        this.landingBoxAt = null;
        this.flareBoxAt = null;
        this.rolloutBoxAt = null;
        this.liftoffSince = null;
        this.descentSince = null;
        this.levelSince = null;
      }
    }

    if (this.mode === 'takeoff_roll' && agl !== null) {
      if (agl >= this.cfg.liftoffAglFt && (vs === null || vs > 0)) {
        if (this.liftoffSince === null) this.liftoffSince = now;
        if (now - this.liftoffSince >= this.cfg.liftoffDwellMs) {
          this.mode = 'initial_climb';
          this.liftoffBoxAt = now;
        }
      } else {
        this.liftoffSince = null;
      }
    }

    if (this.mode === 'initial_climb' && agl !== null && agl >= this.cfg.thrustReductionAglFt) {
      this.mode = 'thrust_reduction';
      this.thrustClimbBoxAt = now;
      this.athrBoxAt = now;
    }

    if (this.mode === 'thrust_reduction' && agl !== null && agl >= this.cfg.accelerationAltitudeAglFt) {
      this.mode = 'climb';
      this.climbBoxAt = now;
      this.descentSince = null;
      this.levelSince = null;
    }

    // Once the aircraft is in the climb regime (THR CLB/CLB or the
    // thrust-reduction stage below ACC ALT), a sustained descent outside the
    // capture window moves to SPEED / DES; a level-off moves to SPEED / ALT*.
    // This covers descents begun below 1000 ft AGL, where waiting for ACC ALT
    // would leave stale SRS/THR CLB annunciations on screen.  A descent toward
    // a selected altitude inside the capture window is altitude capture first,
    // not managed descent.
    if (this.mode === 'climb' || this.mode === 'thrust_reduction') {
      const inCaptureWindow =
        altitude !== null && selected !== null && altitude >= selected - this.cfg.altitudeCaptureZoneFt;
      const descending = vs !== null && vs < -this.cfg.descentThresholdFpm;
      const level = vs !== null && Math.abs(vs) <= this.cfg.levelOffFpm;
      if (descending) {
        if (this.descentSince === null) this.descentSince = now;
      } else {
        this.descentSince = null;
      }
      if (level) {
        if (this.levelSince === null) this.levelSince = now;
      } else {
        this.levelSince = null;
      }
      const descentConfirmed = this.descentSince !== null && now - this.descentSince >= this.cfg.descentDwellMs;
      const levelConfirmed = this.levelSince !== null && now - this.levelSince >= this.cfg.levelOffDwellMs;
      if (inCaptureWindow) {
        // Opening the app already inside the capture window is not a mode
        // transition, so it must not flash a new-mode box.
        this.enterAltitude(now, !enteredAirborneThisFrame);
      } else if (descentConfirmed) {
        this.enterDescent(now);
      } else if (levelConfirmed) {
        this.enterAltitude(now, !enteredAirborneThisFrame);
      }
    }

    // ALT* is the capture mode.  Once the aircraft is stable at the selected
    // altitude, ALT is displayed (with the 5 s new-mode box).  ALT CRZ is
    // reserved for a held cruise-style level-off at a selected altitude of at
    // least 10000 ft; a low-level capture such as 3000 ft stays on ALT.
    //
    // Sensor noise handling: entry requires selected +/-250 ft and |V/S|<=300
    // fpm for 1 s.  After capture, ALT/ALT CRZ are held through selected
    // +/-400 ft and |V/S|<=800 fpm without flashing ALT*.  ALT CRZ itself is
    // timed from ALT capture and keeps running through that smaller jitter.
    // A sustained descent below -300 fpm for 1 s starts DES even while captured
    // (the real aircraft's managed descent is initiated by the crew).
    if (this.mode === 'altitude') {
      const descending = vs !== null && vs < -this.cfg.descentThresholdFpm;
      const cruiseSelected = selected !== null && selected >= this.cfg.cruiseMinSelectedAltitudeFt;
      if (this.altCaptured) {
        if (descending) {
          if (this.descentSince === null) this.descentSince = now;
        } else {
          this.descentSince = null;
        }
        const descentConfirmed =
          this.descentSince !== null && now - this.descentSince >= this.cfg.descentDwellMs;
        if (descentConfirmed) {
          this.enterDescent(now);
        } else {
          const atHold =
            altitude !== null &&
            selected !== null &&
            Math.abs(altitude - selected) <= this.cfg.altitudeHoldBandFt &&
            (descending || vs === null || Math.abs(vs) <= this.cfg.altitudeHoldFpm);
          if (atHold && cruiseSelected) {
            if (this.crzSince === null) this.crzSince = now;
            if (now - this.crzSince >= this.cfg.cruiseDwellMs) this.cruiseLevel = true;
          } else {
            this.crzSince = null;
            this.cruiseLevel = false;
          }
          if (!atHold) {
            this.altCaptured = false;
            this.altBoxAt = null;
            this.captureSince = null;
          }
        }
      } else {
        // ALT* (or a previously captured altitude that just left the hold
        // band).  A descending aircraft that is approaching the selected
        // altitude stays on ALT*; a sustained descent elsewhere is DES.
        const approachingSelected =
          altitude !== null &&
          selected !== null &&
          altitude >= selected - this.cfg.altitudeCaptureBandFt &&
          // Only suppress DES within the tight capture band around the
          // target.  The wider +/-1000 ft zone is fine for capture from
          // below, but treating 1000 ft above/at a low selected altitude as
          // "approaching" kept a normal descent (e.g. 1000 ft approach with
          // FCU altitude 200 ft) on ALT* all the way to LAND instead of DES.
          altitude <= selected + this.cfg.altitudeCaptureBandFt &&
          vs !== null &&
          vs <= 0;
        if (descending && !approachingSelected) {
          if (this.descentSince === null) this.descentSince = now;
        } else {
          this.descentSince = null;
        }
        const descentConfirmed =
          this.descentSince !== null && now - this.descentSince >= this.cfg.descentDwellMs;
        if (descentConfirmed) {
          this.enterDescent(now);
        } else {
          const atCapture =
            altitude !== null &&
            selected !== null &&
            Math.abs(altitude - selected) <= this.cfg.altitudeCaptureBandFt;
          const stable =
            atCapture &&
            vs !== null &&
            Math.abs(vs) <= this.cfg.altitudeCaptureStableFpm;
          if (stable) {
            if (this.captureSince === null) this.captureSince = now;
            if (now - this.captureSince >= this.cfg.altitudeCaptureDwellMs) {
              this.altCaptured = true;
              this.altBoxAt = now;
              this.captureSince = null;
              this.descentSince = null;
              // The cruise timer starts when ALT is confirmed and keeps
              // running through small GPS jitter while ALT/ALT CRZ is held.
              this.crzSince = cruiseSelected ? now : null;
              this.cruiseLevel = false;
            }
          } else {
            this.captureSince = null;
            this.crzSince = null;
            this.cruiseLevel = false;
          }
        }
      }
    }

    // A level-off in managed descent returns to altitude capture.  At the
    // selected altitude the normal ALT* -> ALT/ALT CRZ dwell then applies; a
    // level-off elsewhere stays SPEED / ALT* in this simplified presentation.
    if (this.mode === 'descent') {
      const level = vs !== null && Math.abs(vs) <= this.cfg.levelOffFpm;
      if (level) {
        if (this.levelSince === null) this.levelSince = now;
      } else {
        this.levelSince = null;
      }
      if (this.levelSince !== null && now - this.levelSince >= this.cfg.levelOffDwellMs) {
        this.enterAltitude(now, true);
      }
    }

    // Project-inferred approach/landing presentation.  The real aircraft needs
    // ILS, AP and a selected approach; here these modes are a non-certified
    // visual approximation driven only by low altitude and a descent.  LAND
    // replaces ALT* at 400 ft AGL, FLARE replaces LAND at 50 ft, and touchdown
    // (~1 ft AGL) enters ROLL OUT.  A climb-away above 600 ft AGL is treated
    // as an aborted approach and restores SPEED / ALT* (not a real go-around).
    if (
      (this.mode === 'altitude' ||
        this.mode === 'descent' ||
        this.mode === 'initial_climb' ||
        this.mode === 'thrust_reduction') &&
      agl !== null &&
      agl <= this.cfg.landingAglFt &&
      vs !== null &&
      vs <= -100
    ) {
      if (agl <= this.cfg.flareAglFt) {
        this.mode = 'flare';
        this.flareBoxAt = now;
      } else {
        this.mode = 'landing';
        this.landingBoxAt = now;
      }
      this.altCaptured = false;
      this.altBoxAt = null;
      this.captureSince = null;
      this.crzSince = null;
      this.cruiseLevel = false;
      this.descentBoxAt = null;
      this.descentSince = null;
      this.levelSince = null;
    } else if (
      this.mode === 'landing' &&
      agl !== null &&
      agl <= this.cfg.flareAglFt &&
      (vs === null || vs <= 0)
    ) {
      this.mode = 'flare';
      this.flareBoxAt = now;
    }

    if (
      (this.mode === 'landing' || this.mode === 'flare') &&
      agl !== null &&
      agl > this.cfg.approachAbortAglFt
    ) {
      this.mode = 'altitude';
      this.altitudeBoxAt = now;
      this.altCaptured = false;
      this.altBoxAt = null;
      this.captureSince = null;
      this.landingBoxAt = null;
      this.flareBoxAt = null;
      this.rolloutBoxAt = null;
      this.crzSince = null;
      this.cruiseLevel = false;
      this.descentBoxAt = null;
      this.descentSince = null;
      this.levelSince = null;
    } else if (
      (this.mode === 'landing' || this.mode === 'flare') &&
      agl !== null &&
      agl <= this.cfg.rolloutAglFt &&
      (vs === null || vs <= 0)
    ) {
      this.mode = 'rollout';
      this.rolloutBoxAt = now;
    }

    // Inferred AP1 status: it appears a few seconds after THR CLB (still in
    // SRS, before CLB in the takeoff reference).  Opening the app already
    // in climb/altitude/approach shows it as already engaged (no mode box).
    // It is a presentation approximation, not actual autopilot state.
    if (
      !this.ap1Engaged &&
      (this.mode === 'thrust_reduction' ||
        this.mode === 'climb' ||
        this.mode === 'altitude' ||
        this.mode === 'descent' ||
        this.mode === 'landing' ||
        this.mode === 'flare')
    ) {
      if (this.ap1Since === null) this.ap1Since = now;
      const apDelay = this.mode === 'thrust_reduction' ? this.cfg.apEngageDelayMs : 0;
      if (now - this.ap1Since >= apDelay) {
        this.ap1Engaged = true;
        this.ap1BoxAt = enteredAirborneThisFrame ? null : now;
      }
    }

    if (gs !== null) this.groundSpeedHistory.push({ tMs: now, gs });
    const remainingBox = (start: number | null): boolean => start !== null && now - start < this.cfg.modeBoxMs;
    const ap1Line = (): FmaLine[] =>
      this.ap1Engaged ? [modeLine('AP1', 'white', remainingBox(this.ap1BoxAt))] : [];

    const fma: FmaColumn[] = [[], [], [], [], []];
    const t = this.mode;
    if (t === 'ground') {
      fma[1] = [{ text: '', color: 'blue' }, armedLine('ALT')];
      fma[4] = [modeLine('1 FD 2', 'white')];
    } else if (t === 'takeoff_roll') {
      fma[0] = [modeLine('MAN TOGA', 'white', true)];
      fma[1] = [modeLine('SRS', 'green', remainingBox(this.takeoffBoxAt)), armedLine('ALT')];
      fma[2] = [modeLine('RWY', 'green', remainingBox(this.takeoffBoxAt))];
      fma[4] = [modeLine('1 FD 2', 'white'), armedLine('A/THR')];
    } else if (t === 'initial_climb') {
      fma[0] = [modeLine('MAN TOGA', 'white', true)];
      fma[1] = [modeLine('SRS', 'green', remainingBox(this.takeoffBoxAt)), armedLine('ALT')];
      fma[2] = [modeLine('HDG', 'green', remainingBox(this.liftoffBoxAt))];
      fma[4] = [modeLine('1 FD 2', 'white'), armedLine('A/THR')];
    } else if (t === 'thrust_reduction') {
      fma[0] = [modeLine('THR CLB', 'green', remainingBox(this.thrustClimbBoxAt))];
      fma[1] = [modeLine('SRS', 'green', remainingBox(this.takeoffBoxAt)), armedLine('ALT')];
      fma[2] = [modeLine('HDG', 'green', remainingBox(this.liftoffBoxAt))];
      fma[4] = [
        ...ap1Line(),
        modeLine('1 FD 2', 'white'),
        modeLine('A/THR', 'white', remainingBox(this.athrBoxAt)),
      ];
    } else if (t === 'climb') {
      fma[0] = [modeLine('THR CLB', 'green', remainingBox(this.thrustClimbBoxAt))];
      fma[1] = [modeLine('CLB', 'green', remainingBox(this.climbBoxAt)), armedLine('ALT')];
      fma[2] = [modeLine('HDG', 'green', remainingBox(this.liftoffBoxAt))];
      fma[4] = [...ap1Line(), modeLine('1 FD 2', 'white'), modeLine('A/THR', 'white')];
    } else if (t === 'altitude') {
      fma[0] = [modeLine('SPEED', 'green', remainingBox(this.altitudeBoxAt))];
      fma[1] = [
        this.altCaptured
          ? this.cruiseLevel
            ? modeLine('ALT CRZ', 'green')
            : modeLine('ALT', 'green', remainingBox(this.altBoxAt))
          : modeLine('ALT*', 'green', remainingBox(this.altitudeBoxAt)),
      ];
      fma[2] = [modeLine('HDG', 'green', remainingBox(this.liftoffBoxAt))];
      fma[4] = [...ap1Line(), modeLine('1 FD 2', 'white'), modeLine('A/THR', 'white')];
    } else if (t === 'descent') {
      fma[0] = [modeLine('SPEED', 'green', remainingBox(this.altitudeBoxAt))];
      fma[1] = [modeLine('DES', 'green', remainingBox(this.descentBoxAt))];
      fma[2] = [modeLine('HDG', 'green', remainingBox(this.liftoffBoxAt))];
      fma[4] = [...ap1Line(), modeLine('1 FD 2', 'white'), modeLine('A/THR', 'white')];
    } else if (t === 'landing') {
      fma[0] = [modeLine('SPEED', 'green')];
      fma[1] = [modeLine('LAND', 'green', remainingBox(this.landingBoxAt))];
      fma[2] = [modeLine('HDG', 'green')];
      fma[4] = [...ap1Line(), modeLine('1 FD 2', 'white'), modeLine('A/THR', 'white')];
    } else if (t === 'flare') {
      fma[0] = [modeLine('SPEED', 'green')];
      fma[1] = [modeLine('FLARE', 'green', remainingBox(this.flareBoxAt))];
      fma[2] = [modeLine('HDG', 'green')];
      fma[4] = [...ap1Line(), modeLine('1 FD 2', 'white'), modeLine('A/THR', 'white')];
    } else {
      // ROLL OUT: thrust and vertical modes are cleared on touchdown; lateral
      // mode shows ROLL OUT and A/THR is no longer shown (as in the demo).
      fma[2] = [modeLine('ROLL OUT', 'green', remainingBox(this.rolloutBoxAt))];
      fma[4] = [modeLine('1 FD 2', 'white')];
    }

    let pitchTarget: number | null = null;
    let targetSpeedKt: number | null = this.cfg.takeoffTargetSpeedKt;
    if (t === 'takeoff_roll') {
      pitchTarget = 12;
      targetSpeedKt = this.cfg.takeoffTargetSpeedKt;
    } else if (t === 'initial_climb' || t === 'thrust_reduction') {
      pitchTarget = 15;
      targetSpeedKt = this.cfg.takeoffTargetSpeedKt;
    } else if (t === 'climb') {
      pitchTarget = 10;
      targetSpeedKt = this.cfg.climbTargetSpeedKt;
    } else if (t === 'altitude' || t === 'descent') {
      pitchTarget = 2.5;
      targetSpeedKt = this.cfg.climbTargetSpeedKt;
    } else if (t === 'landing' || t === 'flare') {
      pitchTarget = 2.5;
      targetSpeedKt = this.cfg.climbTargetSpeedKt;
    } else if (t === 'rollout') {
      pitchTarget = null;
      targetSpeedKt = null;
    }

    return {
      phase: this.mode,
      fma,
      flightDirector: pitchTarget === null ? null : { pitchDeg: pitchTarget, rollDeg: 0 },
      targetSpeedKt,
    };
  }

  /** Clear altitude capture/cruise and the vertical transition timers. */
  private clearAltitudeTimers(): void {
    this.altCaptured = false;
    this.altBoxAt = null;
    this.captureSince = null;
    this.crzSince = null;
    this.cruiseLevel = false;
    this.descentSince = null;
    this.levelSince = null;
  }

  private enterAltitude(now: number, showBox: boolean): void {
    this.mode = 'altitude';
    this.altitudeBoxAt = showBox ? now : null;
    this.descentBoxAt = null;
    this.clearAltitudeTimers();
  }

  private enterDescent(now: number): void {
    this.mode = 'descent';
    // SPEED and DES are both new modes on entry.  DES is the managed vertical
    // annunciation that replaces ALT/ALT CRZ for the inferred descent.
    this.altitudeBoxAt = now;
    this.descentBoxAt = now;
    this.clearAltitudeTimers();
  }

  private toGround(armTakeoff: boolean): void {
    this.mode = 'ground';
    this.takeoffArmed = armTakeoff;
    this.takeoffBoxAt = null;
    this.liftoffBoxAt = null;
    this.thrustClimbBoxAt = null;
    this.climbBoxAt = null;
    this.altitudeBoxAt = null;
    this.descentBoxAt = null;
    this.athrBoxAt = null;
    this.landingBoxAt = null;
    this.flareBoxAt = null;
    this.rolloutBoxAt = null;
    this.altBoxAt = null;
    this.captureSince = null;
    this.altCaptured = false;
    this.ap1Engaged = false;
    this.ap1BoxAt = null;
    this.ap1Since = null;
    this.liftoffSince = null;
    this.groundResetSince = null;
    this.descentSince = null;
    this.levelSince = null;
    this.crzSince = null;
    this.cruiseLevel = false;
    this.groundSpeedHistory = [];
  }
}
