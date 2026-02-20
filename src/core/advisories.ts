import type { AudioCue, AudioCueId } from '../types';

export const RA_CALLOUT_THRESHOLDS_FT = [2500, 1000, 500, 400, 300, 200, 100, 50, 40, 30, 20, 10, 5] as const;

const RA_CUE_BY_THRESHOLD: Record<number, AudioCueId> = {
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

/**
 * Crossing detector for the 13 supplied altitude callouts.  Calls are made
 * only when the pipeline supplies a usable AGL source (the built-in coarse DEM
 * is labelled RA COARSE and treated as approximate; the pipeline passes
 * fineQuality=true for available coarse AGL too), only on a downward crossing,
 * and only after the aircraft has climbed at least 50 ft above the threshold
 * following a previous call.  The first sample of a data burst is used to arm
 * the detector but never causes an immediate call, avoiding spurious "1000"
 * announcements just after launching the app at low altitude.
 */
export class RadioAltCalloutTracker {
  private previousRa: number | null = null;
  private armed = new Set<number>(RA_CALLOUT_THRESHOLDS_FT);

  reset(): void {
    this.previousRa = null;
    this.armed = new Set(RA_CALLOUT_THRESHOLDS_FT);
  }

  update(raFt: number | null, fineQuality: boolean): AudioCue[] {
    if (!fineQuality || raFt === null || !Number.isFinite(raFt) || raFt < -20) {
      this.previousRa = null;
      return [];
    }
    const cues: AudioCue[] = [];
    const previous = this.previousRa;
    for (const threshold of RA_CALLOUT_THRESHOLDS_FT) {
      if (raFt >= threshold + 50) this.armed.add(threshold);
    }
    if (previous !== null) {
      for (const threshold of RA_CALLOUT_THRESHOLDS_FT) {
        if (this.armed.has(threshold) && previous > threshold && raFt <= threshold) {
          this.armed.delete(threshold);
          cues.push({ id: RA_CUE_BY_THRESHOLD[threshold], text: `${threshold} ft` });
        }
      }
    }
    this.previousRa = raFt;
    return cues;
  }
}

export type TerrainAlertLevel = 'none' | 'caution' | 'warning';

/**
 * Simplified, intentionally conservative (for a training aid) low-altitude
 * sink-rate envelope.  These are NOT certified GPWS callout laws.  They are
 * advisory demo thresholds using the same sample RA and V/S that the screen
 * displays:
 *
 *   warning: RA ≤ 1000 ft and V/S worse than -1000, -1400, -1700, -2000 fpm
 *            at RA bands 0–100, 100–300, 300–500, 500–1000 ft respectively.
 *   caution: RA ≤ 2500 ft and V/S worse than -900, -1100, -1500, -2000 fpm
 *            at RA bands 0–100, 100–500, 500–1500, 1500–2500 ft respectively.
 *
 * Exit thresholds have hysteresis so noise near a boundary does not chatter.
 * The live pipeline enables this monitor with the best available AGL (bundled
 * coarse DEM or a previously cached fine terrain source).  It is an advisory
 * training envelope, not a certified GPWS; coarse-DEM height itself is
 * approximate and may produce false or missed indications.
 */
export class TerrainSinkMonitor {
  private level: TerrainAlertLevel = 'none';

  reset(): void {
    this.level = 'none';
  }

  get currentLevel(): TerrainAlertLevel {
    return this.level;
  }

  update(raFt: number | null, fineQuality: boolean, vsFpm: number | null, active = true): { level: TerrainAlertLevel; cue: AudioCue | null } {
    if (!active || !fineQuality || raFt === null || vsFpm === null || !Number.isFinite(raFt) || !Number.isFinite(vsFpm) || raFt < -20) {
      this.level = 'none';
      return { level: 'none', cue: null };
    }

    const warningThresholds: Array<[number, number]> = [
      [100, -1000],
      [300, -1400],
      [500, -1700],
      [1000, -2000],
    ];
    const cautionThresholds: Array<[number, number]> = [
      [100, -900],
      [500, -1100],
      [1500, -1500],
      [2500, -2000],
    ];

    // For exit, require both more altitude and less sink than at entry.
    const warning = warningThresholds.some(([raLimit, vsLimit]) => raFt <= raLimit && vsFpm <= vsLimit);
    const warningExit = !warningThresholds.some(([raLimit, vsLimit]) => raFt <= raLimit + 100 && vsFpm <= vsLimit + 250);
    const caution = cautionThresholds.some(([raLimit, vsLimit]) => raFt <= raLimit && vsFpm <= vsLimit);
    const cautionExit = !cautionThresholds.some(([raLimit, vsLimit]) => raFt <= raLimit + 100 && vsFpm <= vsLimit + 200);

    let next: TerrainAlertLevel = this.level;
    if (this.level === 'none') {
      if (warning) next = 'warning';
      else if (caution) next = 'caution';
    } else if (this.level === 'caution') {
      if (warning) next = 'warning';
      else if (cautionExit) next = 'none';
    } else if (this.level === 'warning') {
      if (warningExit) next = caution && !cautionExit ? 'caution' : 'none';
    }

    let cue: AudioCue | null = null;
    if (next !== this.level) {
      if (next === 'warning') cue = { id: 'terrain_pull_up', text: 'PULL UP' };
      else if (next === 'caution') cue = { id: 'sink_rate', text: 'SINK RATE' };
      this.level = next;
    }
    return { level: this.level, cue };
  }
}
