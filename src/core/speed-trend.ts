export interface SpeedSample {
  tMs: number;
  speedKt: number;
}

export interface SpeedTrendOptions {
  /** Regression window for the ground-speed acceleration. */
  windowMs?: number;
  /** Minimum sample span before the slope is considered meaningful. */
  minSpanMs?: number;
  /** Maximum age of the newest sample before returning no value. */
  maxSampleAgeMs?: number;
  /** Plausibility clamp on the derived acceleration. */
  maxAbsAccelKtPerSec?: number;
  /** Prediction horizon shown by the A320 speed-trend arrow. */
  predictionSeconds?: number;
  /** Absolute display clamp for the predicted speed change. */
  maxAbsTrendKt?: number;
}

/**
 * Project-owned speed-trend estimate for the live PFD.
 *
 * The A320 trend arrow shows the predicted speed change over the next
 * `predictionSeconds` (10 s on the real aircraft).  Here the acceleration is
 * the least-squares slope of the recent GPS ground-speed samples, not an
 * inertial/ADC acceleration.  It is therefore a non-certified, lagged
 * presentation approximation that also changes with the GPS update rate.
 */
export class SpeedTrendEstimator {
  private readonly windowMs: number;
  private readonly minSpanMs: number;
  private readonly maxSampleAgeMs: number;
  private readonly maxAbsAccelKtPerSec: number;
  private readonly predictionSeconds: number;
  private readonly maxAbsTrendKt: number;
  private samples: SpeedSample[] = [];

  constructor(options: SpeedTrendOptions = {}) {
    this.windowMs = options.windowMs ?? 3000;
    this.minSpanMs = options.minSpanMs ?? 1000;
    this.maxSampleAgeMs = options.maxSampleAgeMs ?? 2500;
    this.maxAbsAccelKtPerSec = options.maxAbsAccelKtPerSec ?? 6;
    this.predictionSeconds = options.predictionSeconds ?? 10;
    this.maxAbsTrendKt = options.maxAbsTrendKt ?? 40;
  }

  reset(): void {
    this.samples = [];
  }

  add(tMs: number, speedKt: number): void {
    if (!Number.isFinite(tMs) || !Number.isFinite(speedKt)) return;
    if (speedKt < 0 || speedKt > 800) return;
    const last = this.samples[this.samples.length - 1];
    if (last && tMs <= last.tMs) return;
    this.samples.push({ tMs, speedKt });
    const cutoff = tMs - this.windowMs;
    while (this.samples.length > 0 && this.samples[0].tMs < cutoff) this.samples.shift();
  }

  /**
   * Predicted speed change over the prediction horizon in knots, or null when
   * the samples do not yet define a slope (or are stale / non-monotonic).
   */
  trendKt(nowMs: number): number | null {
    if (!Number.isFinite(nowMs)) return null;
    while (this.samples.length > 0 && this.samples[0].tMs < nowMs - this.windowMs) {
      this.samples.shift();
    }
    if (this.samples.length < 2) return null;
    const newest = this.samples[this.samples.length - 1];
    if (nowMs - newest.tMs > this.maxSampleAgeMs || newest.tMs - nowMs > 1000) return null;
    const oldest = this.samples[0];
    if (newest.tMs - oldest.tMs < this.minSpanMs) return null;

    const origin = oldest.tMs;
    let sumT = 0;
    let sumV = 0;
    for (const sample of this.samples) {
      sumT += (sample.tMs - origin) / 1000;
      sumV += sample.speedKt;
    }
    const meanT = sumT / this.samples.length;
    const meanV = sumV / this.samples.length;
    let covariance = 0;
    let variance = 0;
    for (const sample of this.samples) {
      const t = (sample.tMs - origin) / 1000;
      covariance += (t - meanT) * (sample.speedKt - meanV);
      variance += (t - meanT) ** 2;
    }
    if (variance < 1e-9) return null;
    const accel = Math.max(
      -this.maxAbsAccelKtPerSec,
      Math.min(this.maxAbsAccelKtPerSec, covariance / variance),
    );
    const predicted = accel * this.predictionSeconds;
    return Number.isFinite(predicted)
      ? Math.max(-this.maxAbsTrendKt, Math.min(this.maxAbsTrendKt, predicted))
      : null;
  }
}
