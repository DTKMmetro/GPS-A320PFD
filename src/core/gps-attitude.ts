import { FPM_FROM_MPS, MPS_TO_KNOTS, clamp, unwrapAngleSeries } from './units';

interface TrackSample {
  tMs: number;
  trackDeg: number;
}

/**
 * Estimate the turn rate from a short window of GPS track samples.  This is
 * only used for the explicitly-labelled GPS attitude fallback when no
 * calibrated orientation sensor is available.
 */
export class TrackRateEstimator {
  private samples: TrackSample[] = [];
  private readonly windowMs: number;
  private readonly minSpanMs: number;

  constructor(options: { windowMs?: number; minSpanMs?: number } = {}) {
    this.windowMs = options.windowMs ?? 5000;
    this.minSpanMs = options.minSpanMs ?? 2000;
  }

  reset(): void {
    this.samples = [];
  }

  add(tMs: number, trackDeg: number): void {
    if (!Number.isFinite(tMs) || !Number.isFinite(trackDeg)) return;
    const last = this.samples[this.samples.length - 1];
    if (last && tMs <= last.tMs) return;
    this.samples.push({ tMs, trackDeg });
    while (this.samples.length > 0 && this.samples[0].tMs < tMs - this.windowMs) this.samples.shift();
  }

  rateDegPerSec(nowMs: number): number | null {
    if (!Number.isFinite(nowMs)) return null;
    while (this.samples.length > 0 && this.samples[0].tMs < nowMs - this.windowMs) this.samples.shift();
    if (this.samples.length < 2) return null;
    const newest = this.samples[this.samples.length - 1];
    if (nowMs - newest.tMs > 3000) return null;
    if (newest.tMs - this.samples[0].tMs < this.minSpanMs) return null;
    const times = this.samples.map((s) => (s.tMs - this.samples[0].tMs) / 1000);
    const headings = unwrapAngleSeries(this.samples.map((s) => s.trackDeg));
    const meanT = times.reduce((a, b) => a + b, 0) / times.length;
    const meanH = headings.reduce((a, b) => a + b, 0) / headings.length;
    let covariance = 0;
    let variance = 0;
    for (let i = 0; i < times.length; i += 1) {
      covariance += (times[i] - meanT) * (headings[i] - meanH);
      variance += (times[i] - meanT) ** 2;
    }
    if (variance < 1e-9) return null;
    return clamp(covariance / variance, -20, 20);
  }
}

export function bankFromTurnRate(groundSpeedKt: number | null, turnRateDegPerSec: number | null): number | null {
  if (groundSpeedKt === null || turnRateDegPerSec === null) return null;
  if (!Number.isFinite(groundSpeedKt) || !Number.isFinite(turnRateDegPerSec) || groundSpeedKt < 20) return null;
  const speedMps = groundSpeedKt / MPS_TO_KNOTS;
  const omega = (turnRateDegPerSec * Math.PI) / 180;
  const bank = (Math.atan((speedMps * omega) / 9.80665) * 180) / Math.PI;
  return clamp(bank, -45, 45);
}

/** Flight-path angle from GPS V/S and ground speed; not angle of attack or true pitch. */
export function pitchFromFlightPath(
  groundSpeedKt: number | null,
  verticalSpeedFpm: number | null,
): number | null {
  if (groundSpeedKt === null || verticalSpeedFpm === null) return null;
  if (!Number.isFinite(groundSpeedKt) || !Number.isFinite(verticalSpeedFpm) || groundSpeedKt < 20) return null;
  const vsMps = verticalSpeedFpm / FPM_FROM_MPS;
  const gsMps = groundSpeedKt / MPS_TO_KNOTS;
  return clamp((Math.atan2(vsMps, gsMps) * 180) / Math.PI, -30, 30);
}
