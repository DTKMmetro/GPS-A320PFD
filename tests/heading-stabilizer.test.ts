import { describe, expect, it } from 'vitest';
import {
  HeadingDisplayQuantizer,
  HeadingStabilizer,
  shortestSignedAngle,
} from '../src/live/heading-stabilizer';

const FRAME_MS = 1000 / 22;

describe('HeadingStabilizer', () => {
  it('initialises immediately and snaps on a large real turn', () => {
    const filter = new HeadingStabilizer();
    expect(filter.update(123, 0)).toBe(123);
    expect(filter.update(123, 50)).toBe(123);
    expect(filter.update(220, 100)).toBe(220);
  });

  it('damps oscillating compass jitter without moving the tape by the raw amount', () => {
    const filter = new HeadingStabilizer();
    let raw = 100;
    let nextRawAt = 0;
    let rawToggle = 0;
    const outputs: number[] = [];
    for (let i = 0; i < 12 * 22; i += 1) {
      const t = i * FRAME_MS;
      if (t >= nextRawAt) {
        raw = rawToggle % 2 === 0 ? 101.5 : 98.5;
        rawToggle += 1;
        nextRawAt += 666.6667;
      }
      const out = filter.update(raw, t)!;
      if (t >= 2000) outputs.push(out);
    }
    const spread = Math.max(...outputs) - Math.min(...outputs);
    expect(spread).toBeLessThan(1.2);
    expect(spread).toBeGreaterThan(0);
    expect(outputs.every((value) => value > 99.4 && value < 100.8)).toBe(true);
  });

  it('follows a sustained turn across north and converges to the final heading', () => {
    const filter = new HeadingStabilizer();
    let last = filter.update(350, 0)!;
    let maxStep = 0;
    for (let i = 1; i < 22 * 5; i += 1) {
      const t = i * FRAME_MS;
      const raw = t < 1000 ? 350 : 10;
      const out = filter.update(raw, t)!;
      maxStep = Math.max(maxStep, Math.abs(shortestSignedAngle(out, last)));
      last = out;
    }
    expect(Math.abs(shortestSignedAngle(last, 10))).toBeLessThan(0.8);
    expect(maxStep).toBeLessThan(6);
  });

  it('uses a shorter time constant once movement persists in one direction', () => {
    const filter = new HeadingStabilizer();
    let out = filter.update(90, 0)!;
    for (let i = 1; i < 22 * 2; i += 1) {
      const t = i * FRAME_MS;
      const raw = 90 + Math.floor(t / 300);
      out = filter.update(raw, t)!;
    }
    const rawAtTwoSeconds = 90 + Math.floor((22 * 2 - 1) * FRAME_MS / 300);
    expect(Math.abs(shortestSignedAngle(out, rawAtTwoSeconds))).toBeLessThan(4);
  });

  it('resets on invalid or missing input and snaps to the next valid heading', () => {
    const filter = new HeadingStabilizer();
    filter.update(30, 0);
    expect(filter.update(null, 50)).toBeNull();
    expect(filter.update(240, 100)).toBe(240);
  });
});

describe('HeadingDisplayQuantizer', () => {
  it('keeps whole-degree display with a hysteresis band and wraps through north', () => {
    const quantizer = new HeadingDisplayQuantizer();
    expect(quantizer.update(100.2)).toBe(100);
    expect(quantizer.update(100.6)).toBe(100);
    expect(quantizer.update(101.0)).toBe(101);
    expect(quantizer.update(100.6)).toBe(101);
    expect(quantizer.update(100.2)).toBe(100);

    quantizer.reset();
    expect(quantizer.update(359.8)).toBe(0);
    expect(quantizer.update(0.3)).toBe(0);
    expect(quantizer.update(0.9)).toBe(1);
    expect(quantizer.update(null)).toBeNull();
    expect(quantizer.update(120.4)).toBe(120);
  });
});
