import { describe, expect, it } from 'vitest';
import {
  formatAltitudeFiveDigits,
  formatFlightLevel,
  formatSelectedAltitude,
  formatVsHundreds,
  headingLabel,
  isWithin,
  roundAltitude20,
  roundRadioAltitude,
  ticksAround,
  valueToBandY,
  vsiOffsetPx,
} from '../src/core/display';
import { shortestDelta, unwrapAngleSeries, wrap180, wrap360 } from '../src/core/units';

describe('display formatting', () => {
  it('rounds altitude to A320 20 ft increments and builds five digits', () => {
    expect(roundAltitude20(3729)).toBe(3720);
    expect(roundAltitude20(3730)).toBe(3740);
    expect(formatAltitudeFiveDigits(3720)).toBe('03720');
    expect(formatAltitudeFiveDigits(-30)).toBe('00000');
    expect(formatAltitudeFiveDigits(31009)).toBe('31000');
  });

  it('rounds radio altitude with the native three bands (10 / 5 / 1 ft)', () => {
    // > 50 ft: nearest 10 ft.
    expect(roundRadioAltitude(1878)).toBe(1880);
    expect(roundRadioAltitude(1875)).toBe(1880);
    expect(roundRadioAltitude(1874.9)).toBe(1870);
    expect(roundRadioAltitude(1872)).toBe(1870);
    expect(roundRadioAltitude(2310)).toBe(2310);
    expect(roundRadioAltitude(54.9)).toBe(50);
    expect(roundRadioAltitude(55)).toBe(60);
    expect(roundRadioAltitude(50.1)).toBe(50);
    // 10 < RA ≤ 50 ft: nearest 5 ft.
    expect(roundRadioAltitude(50)).toBe(50);
    expect(roundRadioAltitude(49.9)).toBe(50);
    expect(roundRadioAltitude(47.4)).toBe(45);
    expect(roundRadioAltitude(47.5)).toBe(50);
    expect(roundRadioAltitude(12.4)).toBe(10);
    expect(roundRadioAltitude(12.5)).toBe(15);
    expect(roundRadioAltitude(10.1)).toBe(10);
    // RA ≤ 10 ft: nearest 1 ft.
    expect(roundRadioAltitude(10)).toBe(10);
    expect(roundRadioAltitude(9.5)).toBe(10);
    expect(roundRadioAltitude(9.4)).toBe(9);
    expect(roundRadioAltitude(7.5)).toBe(8);
    expect(roundRadioAltitude(7.4)).toBe(7);
    expect(roundRadioAltitude(2.4)).toBe(2);
    expect(roundRadioAltitude(2.5)).toBe(3);
    expect(roundRadioAltitude(0.49)).toBe(0);
    expect(roundRadioAltitude(0.5)).toBe(1);
    expect(roundRadioAltitude(-12)).toBe(0);
    expect(roundRadioAltitude(Number.NaN)).toBe(0);
    // One-foot sweeps show the exact display progression in each band.
    const high = new Set<number>();
    for (let raw = 1880; raw >= 1860; raw -= 1) high.add(roundRadioAltitude(raw));
    expect([...high].sort((a, b) => b - a)).toEqual([1880, 1870, 1860]);
    const mid = new Set<number>();
    for (let raw = 50; raw >= 10; raw -= 1) mid.add(roundRadioAltitude(raw));
    expect([...mid].sort((a, b) => b - a)).toEqual([50, 45, 40, 35, 30, 25, 20, 15, 10]);
    const low = new Set<number>();
    for (let raw = 10; raw >= 0; raw -= 1) low.add(roundRadioAltitude(raw));
    expect([...low].sort((a, b) => b - a)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  });

  it('formats selected altitude in hundreds of feet', () => {
    expect(formatSelectedAltitude(5000)).toBe('5000');
    expect(formatSelectedAltitude(4999.9)).toBe('5000');
    expect(formatSelectedAltitude(123456)).toBe('50000');
  });

  it('formats standard pressure altitude as a three digit flight level', () => {
    expect(formatFlightLevel(30000)).toBe('FL300');
    expect(formatFlightLevel(29960)).toBe('FL300');
    expect(formatFlightLevel(0)).toBe('FL000');
  });

  it('uses two-digit heading labels on 10 degree ticks and wraps 360 to 36', () => {
    expect(headingLabel(240)).toBe('24');
    expect(headingLabel(360)).toBe('36');
    expect(headingLabel(359)).toBe('35');
    expect(headingLabel(5)).toBe('00');
  });

  it('generates only ticks inside the window', () => {
    expect(ticksAround(150, 12, 10)).toEqual([140, 150, 160]);
    expect(ticksAround(0, 10, 5)).toEqual([-10, -5, 0, 5, 10]);
  });

  it('provides a clipped monotonic vertical-speed scale', () => {
    expect(vsiOffsetPx(0)).toBe(0);
    expect(vsiOffsetPx(2000)).toBe(194);
    expect(vsiOffsetPx(-6000)).toBe(-247);
    expect(vsiOffsetPx(99999)).toBe(247);
    expect(formatVsHundreds(-800)).toBe('−08');
    expect(formatVsHundreds(900)).toBe('+09');
    expect(vsiOffsetPx(1000)).toBeGreaterThan(vsiOffsetPx(0));
  });

  it('maps a value into the band and clamps at both ends', () => {
    expect(valueToBandY(140, 150, 5, 430, 200)).toBe(480);
    expect(valueToBandY(100, 150, 5, 430, 200)).toBe(630);
    expect(valueToBandY(500, 150, 5, 430, 200)).toBe(230);
    expect(isWithin(140, 150, 10)).toBe(true);
    expect(isWithin(139.9, 150, 10)).toBe(false);
  });
});

describe('angle utilities', () => {
  it('wraps degrees and shortest deltas across north', () => {
    expect(wrap360(-10)).toBe(350);
    expect(wrap180(190)).toBe(-170);
    expect(shortestDelta(359, 1)).toBe(2);
    expect(shortestDelta(1, 359)).toBe(-2);
  });

  it('unwraps a heading series through 359 -> 1', () => {
    expect(unwrapAngleSeries([357, 359, 1, 3])).toEqual([357, 359, 361, 363]);
  });
});
