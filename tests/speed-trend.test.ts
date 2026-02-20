import { describe, expect, it } from 'vitest';
import { SpeedTrendEstimator } from '../src/core/speed-trend';

describe('SpeedTrendEstimator — 10 s speed-trend prediction from GPS ground speed', () => {
  it('predicts a positive 10 s change from a linear acceleration', () => {
    const est = new SpeedTrendEstimator();
    // 2 kt/s acceleration: +20 kt over the 10 s prediction horizon.
    for (let i = 0; i <= 3; i += 1) est.add(i * 1000, 100 + i * 2);
    expect(est.trendKt(3000)).toBeCloseTo(20, 6);
  });

  it('predicts a negative change when decelerating', () => {
    const est = new SpeedTrendEstimator();
    for (let i = 0; i <= 3; i += 1) est.add(i * 1000, 200 - i * 1.5);
    expect(est.trendKt(3000)).toBeCloseTo(-15, 6);
  });

  it('needs enough time span, stays near zero for constant noisy speed, and rejects stale data', () => {
    const est = new SpeedTrendEstimator();
    est.add(0, 150);
    est.add(500, 150.4);
    expect(est.trendKt(500)).toBeNull(); // only 0.5 s span
    est.add(1000, 149.8);
    est.add(1500, 150.2);
    expect(Math.abs(est.trendKt(1500) ?? 99)).toBeLessThan(5);

    // Newest sample too old (GPS stalled) -> no trend arrow.
    expect(est.trendKt(7000)).toBeNull();
    est.reset();
    est.add(0, 150);
    est.add(500, 150.4);
    est.add(1000, 149.8);
    est.add(1500, 150.2);
    // Out-of-order timestamps are ignored rather than corrupting the slope.
    est.add(1500, 999);
    est.add(2000, 150.1);
    expect(Math.abs(est.trendKt(2000) ?? 99)).toBeLessThan(5);
    est.reset();
    expect(est.trendKt(2000)).toBeNull();
  });

  it('clamps implausible GPS acceleration and the displayed trend to ±40 kt', () => {
    const est = new SpeedTrendEstimator();
    est.add(0, 100);
    est.add(1000, 110); // 10 kt/s step, above the 6 kt/s plausibility clamp
    expect(est.trendKt(1000)).toBe(40);
    const decel = new SpeedTrendEstimator();
    decel.add(0, 200);
    decel.add(1000, 150);
    expect(decel.trendKt(1000)).toBe(-40);
  });
});
