import { wrap360 } from '../core/units';

/**
 * Time-based low-pass filter for the displayed magnetic heading.
 *
 * Real Android/Browser compass events are sparse (roughly 1-2 Hz on the MIX
 * 2S) and can wobble by a degree or two around the true heading.  A plain
 * exponential filter with a fixed per-event alpha changes its time constant
 * when the event rate changes; this filter uses elapsed time instead.
 *
 * Large errors snap (so a real turn does not lag), and a sustained movement
 * in one direction shortens the time constant after two consistent updates.
 * Oscillating noise keeps the long time constant and is attenuated.
 */
export class HeadingStabilizer {
  private outputDeg: number | null = null;
  private lastRawDeg: number | null = null;
  private lastUpdateMs: number | null = null;
  private lastDeltaSign = 0;
  private trendCount = 0;

  reset(): void {
    this.outputDeg = null;
    this.lastRawDeg = null;
    this.lastUpdateMs = null;
    this.lastDeltaSign = 0;
    this.trendCount = 0;
  }

  /**
   * Feed the latest raw magnetic heading and the frame time in milliseconds.
   * Repeated calls with the same raw value keep converging toward it, which is
   * what makes sparse compass updates settle smoothly on a 22 Hz renderer.
   */
  update(rawDeg: number | null, nowMs: number): number | null {
    if (rawDeg === null || !Number.isFinite(rawDeg) || !Number.isFinite(nowMs)) {
      this.reset();
      return null;
    }
    const raw = wrap360(rawDeg);
    if (this.outputDeg === null || this.lastRawDeg === null || this.lastUpdateMs === null) {
      this.outputDeg = raw;
      this.lastRawDeg = raw;
      this.lastUpdateMs = nowMs;
      return raw;
    }

    const rawDelta = shortestSignedAngle(raw, this.lastRawDeg);
    if (Math.abs(rawDelta) > 0.01) {
      const sign = Math.sign(rawDelta);
      this.trendCount = sign === this.lastDeltaSign ? this.trendCount + 1 : 0;
      this.lastDeltaSign = sign;
      this.lastRawDeg = raw;
    }

    const error = shortestSignedAngle(raw, this.outputDeg);
    const dt = (nowMs - this.lastUpdateMs) / 1000;
    // A long frame gap (background/resume) must not slowly glide to a stale
    // heading, and a large error is a real turn rather than sensor noise.
    const SNAP_ERROR_DEG = 30;
    const MAX_FRAME_GAP_S = 0.5;
    if (Math.abs(error) >= SNAP_ERROR_DEG || dt >= MAX_FRAME_GAP_S) {
      this.outputDeg = raw;
    } else if (Math.abs(error) >= 0.08) {
      const tau = this.trendCount >= 2 ? 0.22 : 1.2;
      const alpha = 1 - Math.exp(-Math.max(0, dt) / tau);
      this.outputDeg = wrap360(this.outputDeg + error * alpha);
    }
    this.lastUpdateMs = nowMs;
    return this.outputDeg;
  }
}

/** Signed shortest turn from `fromDeg` to `toDeg`, in [-180, 180). */
export function shortestSignedAngle(toDeg: number, fromDeg: number): number {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

/**
 * Keep the rendered heading at whole degrees with a small hysteresis band.
 * The tape only needs 1° resolution; updating its DOM for sub-degree filtered
 * noise would defeat the smoothing by repainting the tape every frame.
 */
export class HeadingDisplayQuantizer {
  private displayedDeg: number | null = null;

  reset(): void {
    this.displayedDeg = null;
  }

  update(valueDeg: number | null): number | null {
    if (valueDeg === null || !Number.isFinite(valueDeg)) {
      this.displayedDeg = null;
      return null;
    }
    const value = wrap360(valueDeg);
    if (this.displayedDeg === null) {
      this.displayedDeg = wrap360(Math.round(value));
      return this.displayedDeg;
    }
    const error = shortestSignedAngle(value, this.displayedDeg);
    const HYSTERESIS_DEG = 0.7;
    if (Math.abs(error) >= HYSTERESIS_DEG) {
      this.displayedDeg = wrap360(Math.round(this.displayedDeg + error));
    }
    return this.displayedDeg;
  }
}
