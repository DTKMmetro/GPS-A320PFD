import type { AudioCueId } from '../types';

/**
 * Local GPWS audio catalogue.
 *
 * 25 of the 27 cue ids map to the user-supplied MP3 files copied verbatim
 * into `public/audio/gpws/`. `cchord` and `100_kt` have no MP3 at all and are
 * synthesised by the Web Audio backend; they must never borrow a height
 * callout file.
 */

export type SyntheticAudioCueId = 'cchord' | '100_kt';
export type AssetAudioCueId = Exclude<AudioCueId, SyntheticAudioCueId>;
export type CuePriorityTier =
  | 'critical'
  | 'high'
  | 'warning'
  | 'caution'
  | 'callout'
  | 'prompt';

export interface AudioCueSpec {
  id: AudioCueId;
  /** Local MP3 asset, or a Web Audio oscillator chime. */
  source: 'asset' | 'synth';
  /** File name below `public/audio/gpws/`; undefined for synthetic cues. */
  file?: string;
  /** Higher value = more important. Equal priorities are strictly FIFO. */
  priority: number;
  /** Coarse label for documentation and UI diagnostics. */
  tier: CuePriorityTier;
  /** Minimum delay between two starts of the same cue id (ms). */
  minRepeatMs: number;
  /** Maximum time a cue may wait before it is considered stale (ms). */
  ttlMs: number;
  /** Short human-readable label (Chinese) for logs and diagnostics. */
  label: string;
}

export const GPWS_AUDIO_DIRECTORY = 'audio/gpws';

export const SYNTHETIC_AUDIO_CUES: readonly SyntheticAudioCueId[] = ['cchord', '100_kt'];

/**
 * Exact file names copied from the supplied material folder. File names are
 * intentionally unchanged (including the 13 numeric-named height callouts).
 */
export const GPWS_AUDIO_FILES: Readonly<Record<AssetAudioCueId, string>> = {
  ra_2500: '2500.mp3',
  ra_1000: '1000.mp3',
  ra_500: '500.mp3',
  ra_400: '400.mp3',
  ra_300: '300.mp3',
  ra_200: '200.mp3',
  ra_100: '100.mp3',
  ra_50: '50.mp3',
  ra_40: '40.mp3',
  ra_30: '30.mp3',
  ra_20: '20.mp3',
  ra_10: '10.mp3',
  ra_5: '5.mp3',
  retard: 'airbus-retard.mp3',
  terrain_pull_up: 'terrain-terrain-pull-up.mp3',
  sink_rate: 'sink-rate.mp3',
  bank_angle: 'bank-angle-bank-angle.mp3',
  stall: 'airbus-stall-warning.mp3',
  overspeed: 'md-80-overspeed.mp3',
  too_low_gear: 'too-low-gear.mp3',
  too_low_flaps: 'too-low-flaps.mp3',
  whoop_whoop: 'gpws-whoop-whoop.mp3',
  autopilot_off: 'airbus-autopilot-off.mp3',
  minimums: 'minimums.mp3',
  approaching_minimums: 'approaching-minimums.mp3',
};

export const ASSET_AUDIO_CUES: readonly AssetAudioCueId[] = Object.keys(
  GPWS_AUDIO_FILES,
) as AssetAudioCueId[];

/** All 27 cue ids, in the same order as the union in `src/types.ts`. */
export const ALL_AUDIO_CUES: readonly AudioCueId[] = [
  'ra_2500',
  'ra_1000',
  'ra_500',
  'ra_400',
  'ra_300',
  'ra_200',
  'ra_100',
  'ra_50',
  'ra_40',
  'ra_30',
  'ra_20',
  'ra_10',
  'ra_5',
  'retard',
  'terrain_pull_up',
  'sink_rate',
  'bank_angle',
  'stall',
  'overspeed',
  'too_low_gear',
  'too_low_flaps',
  'whoop_whoop',
  'autopilot_off',
  'minimums',
  'approaching_minimums',
  'cchord',
  '100_kt',
];

function asset(
  id: AssetAudioCueId,
  label: string,
  tier: CuePriorityTier,
  priority: number,
  minRepeatMs: number,
  ttlMs: number,
): AudioCueSpec {
  return {
    id,
    source: 'asset',
    file: GPWS_AUDIO_FILES[id],
    label,
    tier,
    priority,
    minRepeatMs,
    ttlMs,
  };
}

function synth(
  id: SyntheticAudioCueId,
  label: string,
  priority: number,
  minRepeatMs: number,
  ttlMs: number,
): AudioCueSpec {
  return {
    id,
    source: 'synth',
    label,
    tier: 'prompt',
    priority,
    minRepeatMs,
    ttlMs,
  };
}

/**
 * Safety-oriented priority table for this simulation (not an Airbus/GPWS
 * certification claim):
 *
 *   100 terrain_pull_up (critical)
 *   95  stall, 90 overspeed          (high)
 *   80-85 sink_rate / whoop / gear / flaps / bank_angle (warning)
 *   65  autopilot_off / minimums / approaching_minimums (caution)
 *   60  retard, 50 all RA height callouts (callout, FIFO among themselves)
 *   30  cchord / 100_kt synthetic prompts (prompt)
 *
 * All `ra_*` cues share priority 50 on purpose: consecutive height callouts
 * queue in order instead of pre-empting each other. Any cue in a higher tier
 * can interrupt one in a lower tier.
 */
export const CUE_SPECS: Readonly<Record<AudioCueId, AudioCueSpec>> = {
  ra_2500: asset('ra_2500', '2500 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_1000: asset('ra_1000', '1000 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_500: asset('ra_500', '500 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_400: asset('ra_400', '400 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_300: asset('ra_300', '300 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_200: asset('ra_200', '200 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_100: asset('ra_100', '100 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_50: asset('ra_50', '50 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_40: asset('ra_40', '40 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_30: asset('ra_30', '30 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_20: asset('ra_20', '20 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_10: asset('ra_10', '10 英尺高度喊话', 'callout', 50, 2500, 8000),
  ra_5: asset('ra_5', '5 英尺高度喊话', 'callout', 50, 2500, 8000),
  retard: asset('retard', '收油门提示 RETARD', 'callout', 60, 3000, 6000),
  terrain_pull_up: asset(
    'terrain_pull_up',
    '地形拉起告警 TERRAIN PULL UP',
    'critical',
    100,
    1500,
    15000,
  ),
  sink_rate: asset('sink_rate', '下降率过大 SINK RATE', 'warning', 85, 2500, 8000),
  bank_angle: asset('bank_angle', '坡度超限 BANK ANGLE', 'warning', 80, 5000, 8000),
  stall: asset('stall', '失速警告 STALL', 'high', 95, 5000, 10000),
  overspeed: asset('overspeed', '超速警告 OVERSPEED', 'high', 90, 5000, 10000),
  too_low_gear: asset('too_low_gear', '起落架未放 TOO LOW GEAR', 'warning', 80, 3000, 8000),
  too_low_flaps: asset(
    'too_low_flaps',
    '襟翼未放 TOO LOW FLAPS',
    'warning',
    80,
    3000,
    8000,
  ),
  whoop_whoop: asset('whoop_whoop', 'GPWS 告警音 WHOOP WHOOP', 'warning', 80, 2500, 8000),
  autopilot_off: asset(
    'autopilot_off',
    '自动驾驶断开 AUTOPILOT OFF',
    'caution',
    65,
    2500,
    8000,
  ),
  minimums: asset('minimums', '到达最低标准 MINIMUMS', 'caution', 65, 3000, 8000),
  approaching_minimums: asset(
    'approaching_minimums',
    '接近最低标准 APPROACHING MINIMUMS',
    'caution',
    65,
    3000,
    8000,
  ),
  cchord: synth('cchord', 'C 大三和弦合成提示音', 30, 1500, 4000),
  '100_kt': synth('100_kt', '100 节合成双音提示', 30, 3000, 4000),
};

/** Works for both compile-time and untrusted runtime values. */
export function isAudioCueId(value: unknown): value is AudioCueId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CUE_SPECS, value);
}

/** Returns the spec or null for an unknown runtime value (never throws). */
export function findCueSpec(value: unknown): AudioCueSpec | null {
  return isAudioCueId(value) ? CUE_SPECS[value] : null;
}

export function getCueSpec(id: AudioCueId): AudioCueSpec {
  return CUE_SPECS[id];
}

function readViteBaseUrl(): string | undefined {
  try {
    return import.meta.env?.BASE_URL;
  } catch {
    return undefined;
  }
}

/**
 * Vite injects `BASE_URL`; with the project's `base: './'` it is `'./'`.
 * In plain Node/unit-test contexts without Vite it safely falls back to `'./'`.
 */
export const DEFAULT_AUDIO_BASE_URL: string = readViteBaseUrl() ?? './';

export function normalizeAudioBaseUrl(baseUrl?: string | null): string {
  if (!baseUrl) return './';
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

/** Resolve a GPWS file name below the deployable `audio/gpws/` directory. */
export function resolveAudioAsset(file: string, baseUrl?: string | null): string {
  const base = normalizeAudioBaseUrl(baseUrl ?? DEFAULT_AUDIO_BASE_URL);
  return `${base}${GPWS_AUDIO_DIRECTORY}/${file}`;
}

/**
 * Resolve a cue to a local URL. Returns null for synthetic cues (`cchord`,
 * `100_kt`), which are generated with oscillators and have no file.
 */
export function resolveCueAsset(cue: AudioCueId, baseUrl?: string | null): string | null {
  const spec = CUE_SPECS[cue];
  if (!spec || spec.source !== 'asset' || !spec.file) return null;
  return resolveAudioAsset(spec.file, baseUrl);
}
