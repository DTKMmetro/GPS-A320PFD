import { FPM_FROM_MPS } from './units';

export interface AltitudeSample {
  tMs: number;
  altitudeM: number;
}

export interface VerticalSpeedOptions {
  /** Regression window. */
  windowMs?: number;
  /** Minimum time span before a slope is considered meaningful. */
  minSpanMs?: number;
  /** Maximum age of the newest sample before returning no value. */
  maxSampleAgeMs?: number;
  /** Absolute display/plausibility clamp. */
  maxAbsFpm?: number;
}

/**
 * Least-squares vertical speed over a sliding window of GPS ellipsoidal
 * altitude.  GPS altitude is noisy, so differentiating raw consecutive samples
 * is intentionally avoided.  The estimator never extrapolates beyond samples.
 */
export class VerticalSpeedEstimator {
  private readonly windowMs: number;
  private readonly minSpanMs: number;
  private readonly maxSampleAgeMs: number;
  private readonly maxAbsFpm: number;
  private samples: AltitudeSample[] = [];

  constructor(options: VerticalSpeedOptions = {}) {
    this.windowMs = options.windowMs ?? 6000;
    this.minSpanMs = options.minSpanMs ?? 2500;
    this.maxSampleAgeMs = options.maxSampleAgeMs ?? 5000;
    this.maxAbsFpm = options.maxAbsFpm ?? 12000;
  }

  reset(): void {
    this.samples = [];
  }

  add(tMs: number, altitudeM: number): void {
    if (!Number.isFinite(tMs) || !Number.isFinite(altitudeM)) return;
    if (altitudeM < -2000 || altitudeM > 100000) return;
    const last = this.samples[this.samples.length - 1];
    if (last && tMs <= last.tMs) return;
    this.samples.push({ tMs, altitudeM });
    const cutoff = tMs - this.windowMs;
    while (this.samples.length > 0 && this.samples[0].tMs < cutoff) this.samples.shift();
  }

  /** Newest altitude sample time, or null when empty. */
  get newestSampleMs(): number | null {
    return this.samples.length > 0 ? this.samples[this.samples.length - 1].tMs : null;
  }

  fpm(nowMs: number): number | null {
    if (!Number.isFinite(nowMs) || this.samples.length < 2) return null;
    while (this.samples.length > 0 && this.samples[0].tMs < nowMs - this.windowMs) this.samples.shift();
    const samples = this.samples;
    if (samples.length < 2) return null;
    const newest = samples[samples.length - 1];
    if (nowMs - newest.tMs > this.maxSampleAgeMs || newest.tMs - nowMs > 1000) return null;
    const oldest = samples[0];
    if (newest.tMs - oldest.tMs < this.minSpanMs) return null;

    const origin = samples[0].tMs;
    let sumT = 0;
    let sumA = 0;
    for (const sample of samples) {
      sumT += (sample.tMs - origin) / 1000;
      sumA += sample.altitudeM;
    }
    const meanT = sumT / samples.length;
    const meanA = sumA / samples.length;
    let covariance = 0;
    let variance = 0;
    for (const sample of samples) {
      const t = (sample.tMs - origin) / 1000;
      covariance += (t - meanT) * (sample.altitudeM - meanA);
      variance += (t - meanT) ** 2;
    }
    if (variance < 1e-9) return null;
    const slope = covariance / variance; // m/s
    const value = slope * FPM_FROM_MPS;
    return Number.isFinite(value) ? Math.max(-this.maxAbsFpm, Math.min(this.maxAbsFpm, value)) : null;
  }
}
