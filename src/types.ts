/**
 * Shared display/data contracts.
 *
 * `live` numeric values originate from GPS and device sensors.  `live` FMA
 * modes, FD bars and target speeds are heuristic presentation inferred from
 * those sensors (see `live/a320-modes.ts`); they must never be presented as
 * actual autopilot/thrust/FCU or ILS state.  `demo` values come exclusively
 * from the local A320 procedural scenario and are labelled DEMO in tests.
 */

export type PfdMode = 'live' | 'demo';

export type PfdColor =
  | 'white'
  | 'green'
  | 'cyan'
  | 'amber'
  | 'magenta'
  | 'blue'
  | 'red';

export interface FmaLine {
  text: string;
  color: PfdColor;
  /** White new-mode highlight box (5 s in the Aerofly reference). */
  boxed?: boolean;
  /** Dimmed/armed rendering. */
  armed?: boolean;
}

/** One of the five A320 FMA columns; lines are rendered top to bottom. */
export type FmaColumn = FmaLine[];

export type SpeedMarkerKind =
  | 'v1'
  | 'vr'
  | 'v2'
  | 'vls'
  | 'vmax'
  | 'vfe'
  | 'f'
  | 's'
  | 'greenDot'
  | 'vapp'
  | 'selected';

export interface SpeedMarker {
  kind: SpeedMarkerKind;
  valueKt: number;
}

export interface FlightDirector {
  /** Display target pitch/roll in degrees (demo simulation or live inference). */
  pitchDeg: number;
  rollDeg: number;
}

export interface LsDisplay {
  /** User setting "LS航向道显示". */
  enabled: boolean;
  /** True only when this screen has a real/simulated guidance source. */
  sourceAvailable: boolean;
  guidanceVisible: boolean;
  ident: string | null;
  frequencyMhz: number | null;
  distanceNm: number | null;
  /** Normalised full-scale deviations, -1..1 (negative = below/left). */
  locDeviation: number | null;
  gsDeviation: number | null;
  courseDeg: number | null;
  locMode: 'off' | 'armed' | 'capture' | 'track';
  gsMode: 'off' | 'armed' | 'capture' | 'track';
  catLabel: string | null;
  dhFt: number | null;
}

export interface PfdMessage {
  id: string;
  text: string;
  tone: 'info' | 'caution' | 'warning' | 'demo';
}

export type ScenarioActionId =
  | 'toga'
  | 'flx'
  | 'ap1'
  | 'ap2'
  | 'appr'
  | 'descend'
  | 'auto_land'
  | 'manual_land'
  | 'retard'
  | 'reset';

export interface ScenarioAction {
  id: ScenarioActionId;
  label: string;
  enabled: boolean;
  active?: boolean;
  hint?: string;
}

export interface ScenarioLogEntry {
  step: number;
  text: string;
}

export interface ScenarioView {
  phaseId: string;
  phaseLabel: string;
  /** Reference step from the supplied A320 take-off-to-taxi procedure. */
  step: number;
  stepCount: number;
  running: boolean;
  autoLand: boolean;
  flapConfig: number | null;
  gearDown: boolean;
  prompt: string;
  actions: ScenarioAction[];
  log: ScenarioLogEntry[];
  selectedAltitudeFt: number;
}

/**
 * Audio cue identifiers used by the scenario and by the live alert monitor.
 * The audio module owns the mapping from ids to local MP3 files / synthesised
 * chimes; `cchord` and `100_kt` are synthetic, the rest are local assets.
 */
export type AudioCueId =
  | 'ra_2500'
  | 'ra_1000'
  | 'ra_500'
  | 'ra_400'
  | 'ra_300'
  | 'ra_200'
  | 'ra_100'
  | 'ra_50'
  | 'ra_40'
  | 'ra_30'
  | 'ra_20'
  | 'ra_10'
  | 'ra_5'
  | 'retard'
  | 'terrain_pull_up'
  | 'sink_rate'
  | 'bank_angle'
  | 'stall'
  | 'overspeed'
  | 'too_low_gear'
  | 'too_low_flaps'
  | 'whoop_whoop'
  | 'autopilot_off'
  | 'minimums'
  | 'approaching_minimums'
  | 'cchord'
  | '100_kt';

export interface AudioCue {
  id: AudioCueId;
  text?: string;
}

/**
 * Presentation-ready state of the PFD.  All numeric fields are nullable so
 * that stale/missing data is rendered as a flag, never as a frozen live value.
 */
export interface PfdState {
  mode: PfdMode;

  speedKt: number | null;
  speedSourceLabel: string;
  groundSpeedKt: number | null;
  targetSpeedKt: number | null;
  /**
   * Predicted IAS/GS change over the next 10 s in knots for the yellow speed
   * trend arrow (positive = accelerating, negative = decelerating).  Derived
   * from recent GPS ground-speed samples; null when unavailable.
   */
  speedTrendKt: number | null;
  speedMarkers: SpeedMarker[];

  headingDeg: number | null;
  headingSourceLabel: string;
  trackDeg: number | null;

  altitudeFt: number | null;
  altitudeSourceLabel: string;
  altitudeRefLabel: string;
  /** Formatted QNH shown beside the live altitude reference (e.g. 1013 / 29.92). */
  altitudeRefValue?: string | null;
  selectedAltitudeFt: number | null;

  raFt: number | null;
  raSourceLabel: string;
  raQuality: 'fine' | 'coarse' | 'sim';
  showRa: boolean;

  verticalSpeedFpm: number | null;
  verticalSpeedSourceLabel: string;

  pitchDeg: number | null;
  rollDeg: number | null;
  attitudeSourceLabel: string;
  attitudeState: 'valid' | 'uncalibrated' | 'unavailable' | 'stale';
  flightDirector: FlightDirector | null;

  vdevFt: number | null;
  fma: FmaColumn[];
  ls: LsDisplay;
  messages: PfdMessage[];
  /** Optional simulated airport-elevation ground band (A320 style). */
  groundBandFt: number | null;

  /** Present only in demo mode. */
  demo?: ScenarioView;
}

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

/** Last-resort empty PFD, useful for initial frame and error states. */
export function emptyPfd(mode: PfdMode): PfdState {
  return {
    mode,
    speedKt: null,
    speedSourceLabel: mode === 'live' ? 'GS GPS' : 'SIM GS',
    groundSpeedKt: null,
    targetSpeedKt: null,
    speedTrendKt: null,
    speedMarkers: [],
    headingDeg: null,
    headingSourceLabel: mode === 'live' ? 'HDG' : 'SIM HDG',
    trackDeg: null,
    altitudeFt: null,
    altitudeSourceLabel: mode === 'live' ? 'GPS ALT' : 'SIM ALT',
    altitudeRefLabel: mode === 'live' ? 'GPS' : 'SIM QNH',
    altitudeRefValue: null,
    selectedAltitudeFt: null,
    raFt: null,
    raSourceLabel: mode === 'live' ? 'RA DEM' : 'SIM RA',
    raQuality: mode === 'live' ? 'coarse' : 'sim',
    showRa: false,
    verticalSpeedFpm: null,
    verticalSpeedSourceLabel: mode === 'live' ? 'V/S GPS' : 'SIM V/S',
    pitchDeg: null,
    rollDeg: null,
    attitudeSourceLabel: mode === 'live' ? 'ATT' : 'SIM ATT',
    attitudeState: 'unavailable',
    flightDirector: null,
    vdevFt: null,
    fma: [[], [], [], [], []],
    ls: {
      enabled: true,
      sourceAvailable: false,
      guidanceVisible: false,
      ident: null,
      frequencyMhz: null,
      distanceNm: null,
      locDeviation: null,
      gsDeviation: null,
      courseDeg: null,
      locMode: 'off',
      gsMode: 'off',
      catLabel: null,
      dhFt: null,
    },
    messages: [],
    groundBandFt: null,
  };
}
