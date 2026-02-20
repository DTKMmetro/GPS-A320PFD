import { RadioAltCalloutTracker, TerrainSinkMonitor } from '../core/advisories';
import { clamp, finiteOrNull, wrap360 } from '../core/units';
import { bankFromTurnRate, pitchFromFlightPath, TrackRateEstimator } from '../core/gps-attitude';
import {
  attitudeFromCalibration,
  sanitizeCalibration,
  type CalibrationData,
  type OrientationSample,
} from '../core/orientation';
import { VerticalSpeedEstimator } from '../core/vertical-speed';
import { SpeedTrendEstimator } from '../core/speed-trend';
import { DEFAULT_SETTINGS, formatQnhInput, type AppSettings } from '../settings';
import { emptyPfd, type AudioCue, type PfdMessage, type PfdState } from '../types';
import { A320Inference, type A320InferenceState } from './a320-inference';
import { A320LiveModes } from './a320-modes';
import { computeGlidePathDeviation } from './glide-path';
import { HeadingStabilizer } from './heading-stabilizer';

export interface GpsFix {
  timestampMs: number;
  latitude: number;
  longitude: number;
  /** Horizontal 68% (or platform-declared) accuracy in metres. */
  accuracyM: number | null;
  /** WGS-84 ellipsoidal height in metres (browser Geolocation contract). */
  ellipsoidAltM: number | null;
  /** Vertical accuracy in metres when the platform provides it. */
  altitudeAccuracyM: number | null;
  groundSpeedKt: number | null;
  /** True-north track/course over ground. */
  trackDeg: number | null;
}

export interface HeightReading {
  mslM: number;
  mslFt: number;
  aglM: number;
  aglFt: number;
  terrainSource: 'base' | 'fine';
}

export interface AltimetrySource {
  altimetry(ellipsoidM: number, lat: number, lon: number): HeightReading | null;
}

export const GPS_STALE_MS = 5000;
export const ORIENTATION_STALE_MS = 3000;

function validLatLon(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function emptyLiveMessages(): PfdMessage[] {
  return [];
}

/**
 * The long 6 s regression is deliberately stable for cruise, but it lags a
 * normal flare by several seconds.  While descending below 500 ft AGL (where
 * the flare and low-altitude advisories live), blend toward a 2.5 s
 * short-window regression; at 200 ft and below the display uses only the
 * short window.  Climbing and higher-altitude phases keep the long window.
 */
const VS_FAST_WINDOW_MS = 2500;
const VS_FAST_MIN_SPAN_MS = 1500;
const VS_FAST_START_AGL_FT = 500;
const VS_FAST_FULL_AGL_FT = 200;

/**
 * Live GPS + orientation pipeline.  Every displayed number is derived from
 * the latest valid sample; stale data is emptied and flagged rather than held
 * on screen.  A320Inference adds project-owned A320-model-derived speed
 * reference markers (VLS/VFE/VMAX/VAPP).  A320LiveModes adds a sensor-driven
 * A320-style FMA, FD guidance and target speed for presentation; these are
 * heuristic inferences, not actual autopilot/thrust/FCU state.  No ILS or
 * localizer/glideslope guidance is manufactured.
 */
export class LivePfdPipeline {
  private gps: GpsFix | null = null;
  private hadGps = false;
  private gpsError: string | null = null;
  private orientation: OrientationSample | null = null;
  private orientationSeen = false;
  private calibration: CalibrationData | null = null;
  private settings: AppSettings = { ...DEFAULT_SETTINGS };
  private geo: AltimetrySource | null = null;
  private readonly vsEstimator = new VerticalSpeedEstimator();
  private readonly vsFastEstimator = new VerticalSpeedEstimator({
    windowMs: VS_FAST_WINDOW_MS,
    minSpanMs: VS_FAST_MIN_SPAN_MS,
  });
  private readonly trackRate = new TrackRateEstimator();
  private readonly speedTrend = new SpeedTrendEstimator();
  private speedTrendVisible = false;
  private readonly callouts = new RadioAltCalloutTracker();
  private readonly sinkMonitor = new TerrainSinkMonitor();
  private readonly a320Inference = new A320Inference();
  private readonly a320Modes = new A320LiveModes();
  private readonly headingStabilizer = new HeadingStabilizer();
  private pendingCues: AudioCue[] = [];

  setGeo(geo: AltimetrySource | null): void {
    this.geo = geo;
  }

  setSettings(settings: AppSettings): void {
    const gpwsWasEnabled = this.settings.gpwsEnabled;
    this.settings = { ...settings };
    if (!settings.gpwsEnabled) {
      this.callouts.reset();
      this.pendingCues = [];
    } else if (!gpwsWasEnabled) {
      // Do not replay crossings that happened while audio was muted.
      this.callouts.reset();
    }
  }

  setCalibration(calibration: CalibrationData | null): void {
    this.calibration = sanitizeCalibration(calibration);
  }

  pushGps(fix: GpsFix): boolean {
    if (!validLatLon(fix.latitude, fix.longitude) || !Number.isFinite(fix.timestampMs)) return false;
    this.gps = fix;
    this.hadGps = true;
    this.gpsError = null;
    if (fix.ellipsoidAltM !== null && Number.isFinite(fix.ellipsoidAltM)) {
      this.vsEstimator.add(fix.timestampMs, fix.ellipsoidAltM);
      this.vsFastEstimator.add(fix.timestampMs, fix.ellipsoidAltM);
    }
    if (fix.trackDeg !== null && Number.isFinite(fix.trackDeg)) {
      this.trackRate.add(fix.timestampMs, wrap360(fix.trackDeg));
    }
    if (fix.groundSpeedKt !== null && Number.isFinite(fix.groundSpeedKt)) {
      this.speedTrend.add(fix.timestampMs, fix.groundSpeedKt);
    }
    return true;
  }

  setGpsError(message: string | null): void {
    this.gpsError = message;
  }

  pushOrientation(sample: OrientationSample): void {
    this.orientation = sample;
    this.orientationSeen = true;
  }

  /** Reset derivative/history state when going to the background or on resume. */
  resetTransient(): void {
    this.vsEstimator.reset();
    this.vsFastEstimator.reset();
    this.trackRate.reset();
    this.speedTrend.reset();
    this.speedTrendVisible = false;
    this.callouts.reset();
    this.sinkMonitor.reset();
    this.a320Inference.reset();
    this.pendingCues = [];
  }

  /** Read-only inference state for diagnostics/tests; does not advance time. */
  getInferenceState(): A320InferenceState {
    return this.a320Inference.snapshot();
  }

  /** Current inferred presentation phase for diagnostics/tests. */
  getModePhase(): string {
    return this.a320Modes.phase;
  }

  consumeCues(): AudioCue[] {
    const cues = this.pendingCues;
    this.pendingCues = [];
    return cues;
  }

  snapshot(nowMs: number): PfdState {
    const messages: PfdMessage[] = emptyLiveMessages();
    const gps = this.gps;
    const gpsAge = gps ? nowMs - gps.timestampMs : Number.POSITIVE_INFINITY;
    const gpsFresh = gps !== null && gpsAge >= 0 && gpsAge <= GPS_STALE_MS;
    const orientation = this.orientation;
    const orientationAge = orientation ? nowMs - orientation.timestampMs : Number.POSITIVE_INFINITY;
    const orientationFresh = orientation !== null && orientationAge >= 0 && orientationAge <= ORIENTATION_STALE_MS;

    if (this.gpsError) {
      messages.push({ id: 'gps-error', text: this.gpsError, tone: 'caution' });
    }
    if (!this.geo) {
      messages.push({ id: 'geo-missing', text: '地形数据未就绪', tone: 'caution' });
    }
    if (!gps || !gpsFresh) {
      messages.push({
        id: 'gps-stale',
        text: gps && this.hadGps ? 'GPS 数据已过期' : '等待 GPS 定位',
        tone: 'caution',
      });
      this.vsEstimator.reset();
      this.vsFastEstimator.reset();
      this.trackRate.reset();
      this.speedTrend.reset();
      this.speedTrendVisible = false;
    } else if (gps.accuracyM !== null && gps.accuracyM > 30) {
      messages.push({ id: 'gps-accuracy', text: 'GPS 水平精度较差', tone: 'caution' });
    }

    let altimetry: HeightReading | null = null;
    if (gpsFresh && gps && this.geo && gps.ellipsoidAltM !== null && Number.isFinite(gps.ellipsoidAltM)) {
      altimetry = this.geo.altimetry(gps.ellipsoidAltM, gps.latitude, gps.longitude);
    }

    const speedKt = gpsFresh && gps ? finiteOrNull(gps.groundSpeedKt) : null;
    // A320-style speed trend: predicted speed change over 10 s from the recent
    // GPS ground-speed slope.  The real aircraft uses inertial/ADC
    // acceleration; this is a documented non-certified approximation.  A 1/2 kt
    // hysteresis band keeps the arrow from flickering in GPS noise.
    const rawSpeedTrend = gpsFresh ? this.speedTrend.trendKt(nowMs) : null;
    if (rawSpeedTrend === null || Math.abs(rawSpeedTrend) < 1) {
      this.speedTrendVisible = false;
    } else if (Math.abs(rawSpeedTrend) > 2) {
      this.speedTrendVisible = true;
    }
    const speedTrendKt =
      gpsFresh && this.speedTrendVisible && rawSpeedTrend !== null ? rawSpeedTrend : null;
    const trackDeg = gpsFresh && gps && gps.trackDeg !== null ? wrap360(gps.trackDeg) : null;
    const altitudeFt = altimetry?.mslFt ?? null;
    const vsLongFpm = gpsFresh ? this.vsEstimator.fpm(nowMs) : null;

    // Radio altitude is shown only in the conventional low-altitude window.
    // Sub-zero readings within noise are clamped to zero; a persistently
    // negative AGL indicates a DEM/GPS datum problem and is flagged instead.
    let raFt: number | null = altimetry?.aglFt ?? null;
    const raQuality: 'fine' | 'coarse' = altimetry?.terrainSource === 'fine' ? 'fine' : 'coarse';
    if (raFt !== null && raFt < 0) {
      if (raFt >= -50) raFt = 0;
      else {
        messages.push({ id: 'ra-invalid', text: 'RA 无效：地形估计高于 GPS 高度', tone: 'caution' });
        raFt = null;
      }
    }
    const showRa = gpsFresh && raFt !== null && raFt >= 0 && raFt <= 2500;

    // Low-altitude V/S responsiveness: only on a descent, and only as the
    // aircraft gets close to the ground.  See the constants above for why this
    // is a blend rather than a replacement for the 6 s estimator.
    const vsFastFpm = gpsFresh ? this.vsFastEstimator.fpm(nowMs) : null;
    const fastWeight =
      vsLongFpm !== null && vsLongFpm < 0 && vsFastFpm !== null && raFt !== null
        ? clamp(
            (VS_FAST_START_AGL_FT - raFt) / (VS_FAST_START_AGL_FT - VS_FAST_FULL_AGL_FT),
            0,
            1,
          )
        : 0;
    const vsFpm =
      vsLongFpm !== null && vsFastFpm !== null && fastWeight > 0
        ? vsLongFpm + (vsFastFpm - vsLongFpm) * fastWeight
        : vsLongFpm;

    // Synthetic vertical glide path when LS is displayed: compare the current
    // DEM/GPS RA with a nominal 3° path to the manually entered airport
    // distance.  This is a project approximation, not an ILS receiver; it is
    // active only while descending with a displayed RA (≤2500 ft).
    const glidePath = computeGlidePathDeviation({
      radioAltitudeFt: showRa ? raFt : null,
      distanceNm: this.settings.distanceNm,
      verticalSpeedFpm: vsFpm,
      gpsFresh,
    });
    const glidePathVisible = glidePath !== null && this.settings.lsEnabled;

    // Project-owned A320-style configuration/speed-reference inference.  It
    // is driven by frame time plus GPS GS, DEM-derived AGL and the GPS V/S
    // regression.  It contributes speed-marker references.
    const a320 = this.a320Inference.update({
      nowMs,
      gpsFresh,
      groundSpeedKt: speedKt,
      aglFt: raFt,
      verticalSpeedFpm: vsFpm,
    });

    // Sensor-driven presentation modes.  This cannot observe thrust levers,
    // FCU selections or AP/FD/ATHR state; thresholds and mode boxes are a
    // documented approximation to the recorded Aerofly sequence.
    const liveModes = this.a320Modes.update({
      nowMs,
      gpsFresh,
      hadGps: this.hadGps,
      groundSpeedKt: speedKt,
      aglFt: raFt,
      verticalSpeedFpm: vsFpm,
      altitudeFt,
      selectedAltitudeFt: this.settings.selectedAltitudeFt,
    });
    // SRS takeoff target uses the configured V2 (+10 kt standard wind margin
    // commonly displayed on the A320 SRS band).  A320LiveModes itself keeps
    // its generic 150 kt default; the V2-based target applies only during the
    // SRS takeoff phases and then hands over to the normal 209 kt climb target.
    const srsTargetSpeedKt =
      liveModes.phase === 'takeoff_roll' ||
      liveModes.phase === 'initial_climb' ||
      liveModes.phase === 'thrust_reduction'
        ? this.settings.v2Kt + 10
        : liveModes.targetSpeedKt;

    // Attitude: calibrated orientation sensor first, then a clearly-labelled
    // GPS-only fallback.  An uncalibrated live sensor is not silently used as
    // if it were aircraft attitude.
    let pitchDeg: number | null = null;
    let rollDeg: number | null = null;
    let attitudeState: PfdState['attitudeState'] = 'unavailable';
    let attitudeSourceLabel = 'ATT';
    let headingDeg: number | null = null;
    let headingSourceLabel = 'HDG';

    const sensorAttitude =
      orientationFresh && this.calibration && orientation
        ? attitudeFromCalibration(this.calibration, orientation)
        : null;

    if (sensorAttitude) {
      pitchDeg = sensorAttitude.pitchDeg;
      rollDeg = sensorAttitude.rollDeg;
      attitudeState = 'valid';
      attitudeSourceLabel = 'ATT IMU';
    } else if (orientationFresh) {
      attitudeState = 'uncalibrated';
      messages.push({ id: 'att-uncalibrated', text: '姿态未校准：请校准水平面', tone: 'caution' });
    } else {
      const turnRate = gpsFresh ? this.trackRate.rateDegPerSec(nowMs) : null;
      const bank = bankFromTurnRate(speedKt, turnRate);
      const pitch = pitchFromFlightPath(speedKt, vsFpm);
      if (bank !== null && pitch !== null) {
        pitchDeg = pitch;
        rollDeg = bank;
        attitudeState = 'valid';
        attitudeSourceLabel = 'GPS EST';
        messages.push({ id: 'att-gps-est', text: '姿态为 GPS 推算', tone: 'info' });
      } else {
        attitudeState = this.orientationSeen || this.calibration ? 'stale' : 'unavailable';
      }
    }

    if (sensorAttitude?.headingDeg !== null && sensorAttitude?.headingDeg !== undefined) {
      headingDeg = this.headingStabilizer.update(wrap360(sensorAttitude.headingDeg), nowMs);
      headingSourceLabel = 'MAG';
    } else if (trackDeg !== null) {
      this.headingStabilizer.reset();
      headingDeg = trackDeg;
      headingSourceLabel = 'TRK';
    } else {
      this.headingStabilizer.reset();
    }
    if (!headingSourceLabel) headingSourceLabel = 'HDG';

    // Terrain advisories are visual whenever data is available; audio cues
    // are emitted only while the user has GPWS sound enabled.
    // The bundled 5' DEM is the only terrain source a regular user has (there
    // is no terrain download control in the UI).  Use the best available AGL
    // for the advisory envelope; RA/FMA and the external docs make clear that
    // coarse DEM advisories are approximate, not certified GPWS.
    const sink = this.sinkMonitor.update(raFt, gpsFresh, vsFpm, gpsFresh);
    if (sink.level === 'warning') {
      messages.push({ id: 'pull-up', text: 'PULL UP', tone: 'warning' });
      if (sink.cue && this.settings.gpwsEnabled) this.pendingCues.push(sink.cue);
    } else if (sink.level === 'caution') {
      messages.push({ id: 'sink-rate', text: 'SINK RATE', tone: 'caution' });
      if (sink.cue && this.settings.gpwsEnabled) this.pendingCues.push(sink.cue);
    }

    if (this.settings.gpwsEnabled && gpsFresh && raFt !== null) {
      const calls = this.callouts.update(raFt, true);
      this.pendingCues.push(...calls);
    } else {
      const coarse = this.callouts.update(null, false);
      if (coarse.length > 0) this.pendingCues.push(...coarse); // currently always empty; defensive
    }

    if (raQuality === 'coarse' && showRa) {
      messages.push({ id: 'ra-coarse', text: 'RA COARSE：粗地形估计', tone: 'info' });
    }

    const base = emptyPfd('live');
    return {
      ...base,
      speedKt,
      speedSourceLabel: 'GS GPS',
      groundSpeedKt: speedKt,
      speedTrendKt,
      // Only inferred speed references come from the A320 model module.
      speedMarkers: a320.speedMarkers,
      headingDeg,
      headingSourceLabel,
      trackDeg,
      altitudeFt,
      altitudeSourceLabel: 'GPS ALT',
      altitudeRefLabel: this.settings.qnhStd ? 'STD' : 'QNH',
      altitudeRefValue: this.settings.qnhStd
        ? null
        : formatQnhInput(this.settings.qnhHpa, this.settings.qnhUnit),
      selectedAltitudeFt: this.settings.selectedAltitudeFt,
      raFt: showRa ? raFt : raFt !== null && raFt > 2500 ? null : raFt,
      raSourceLabel: altimetry?.terrainSource === 'fine' ? 'RA FINE' : 'RA DEM',
      raQuality,
      showRa,
      verticalSpeedFpm: vsFpm,
      verticalSpeedSourceLabel: 'V/S GPS',
      pitchDeg,
      rollDeg,
      attitudeSourceLabel,
      attitudeState,
      flightDirector: liveModes.flightDirector,
      vdevFt: null,
      fma: liveModes.fma,
      targetSpeedKt: srsTargetSpeedKt,
      ls: {
        enabled: this.settings.lsEnabled,
        sourceAvailable: glidePath !== null,
        guidanceVisible: glidePathVisible,
        ident: this.settings.destinationIcao,
        frequencyMhz: this.settings.lsFrequencyMhz,
        distanceNm: clamp(this.settings.distanceNm, 0, 999.9),
        locDeviation: null,
        gsDeviation: glidePathVisible ? glidePath.deviation : null,
        courseDeg: null,
        locMode: 'off',
        gsMode: glidePathVisible ? 'track' : 'off',
        catLabel: null,
        dhFt: null,
      },
      messages,
      groundBandFt: null,
    };
  }
}
