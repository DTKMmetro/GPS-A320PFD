import { describe, expect, it } from 'vitest';
import { RadioAltCalloutTracker, TerrainSinkMonitor } from '../src/core/advisories';

describe('radio-altitude callout crossing detector', () => {
  it('calls each descending threshold once and ignores coarse AGL', () => {
    const tracker = new RadioAltCalloutTracker();
    expect(tracker.update(2600, true)).toEqual([]);
    const cues = [];
    // Descend just through each threshold.  Values are chosen so every
    // threshold produces one crossing and the audio list is easy to inspect.
    for (const next of [2520, 2470, 1020, 980, 520, 480, 420, 380, 320, 280, 220, 180, 120, 80, 60, 40, 25, 15, 8, 3]) {
      cues.push(...tracker.update(next, true).map((cue) => cue.id));
    }
    expect(cues).toEqual([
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
    ]);
    expect(tracker.update(900, false)).toEqual([]);
    expect(tracker.update(40, false)).toEqual([]);
  });

  it('does not fire for the first sample after acquisition and needs re-arm after a call', () => {
    const tracker = new RadioAltCalloutTracker();
    expect(tracker.update(800, true)).toEqual([]);
    expect(tracker.update(450, true).map((c) => c.id)).toEqual(['ra_500']);
    expect(tracker.update(420, true)).toEqual([]);
    // Not enough climb to re-arm 500.
    expect(tracker.update(480, true)).toEqual([]);
    expect(tracker.update(430, true)).toEqual([]);
    // Climb > 550 ft re-arms, then descend again.
    expect(tracker.update(560, true)).toEqual([]);
    expect(tracker.update(490, true).map((c) => c.id)).toEqual(['ra_500']);
  });

  it('emits thresholds in descending order when several are crossed in one update', () => {
    const tracker = new RadioAltCalloutTracker();
    tracker.update(1200, true);
    expect(tracker.update(380, true).map((c) => c.id)).toEqual(['ra_1000', 'ra_500', 'ra_400']);
  });

  it('resets the previous sample after coarse data so resumption does not call a stale crossing', () => {
    const tracker = new RadioAltCalloutTracker();
    tracker.update(1200, true);
    expect(tracker.update(800, true).map((c) => c.id)).toEqual(['ra_1000']);
    expect(tracker.update(800, false)).toEqual([]);
    expect(tracker.update(480, true)).toEqual([]);
  });
});

describe('sink-rate / pull-up advisory envelope', () => {
  it('stays silent during a normal 700 fpm approach', () => {
    const monitor = new TerrainSinkMonitor();
    for (let ra = 2500; ra >= 0; ra -= 100) {
      expect(monitor.update(ra, true, -700).level).toBe('none');
    }
  });

  it('does not flag an 800 fpm approach or a normal flare at 50 ft', () => {
    const monitor = new TerrainSinkMonitor();
    // A normal 800 fpm final approach crosses RA 100 while still descending
    // at the same rate; the old RA<100 / -800 fpm caution boundary fired here.
    for (const ra of [1000, 700, 500, 250, 130, 100, 80, 60, 50, 40, 30, 20, 10, 0]) {
      expect(monitor.update(ra, true, -800).level, `RA ${ra} at -800 fpm`).toBe('none');
    }
    // A genuinely excessive sink at low altitude still raises the caution.
    expect(monitor.update(50, true, -950).level).toBe('caution');
  });

  it('emits PULL UP when low and descending fast, with hysteresis before release', () => {
    const monitor = new TerrainSinkMonitor();
    expect(monitor.update(400, true, -1150).level).toBe('caution');
    const entered = monitor.update(250, true, -1800);
    expect(entered.level).toBe('warning');
    expect(entered.cue?.id).toBe('terrain_pull_up');
    // Still inside warning hysteresis: no second cue or chattering.
    expect(monitor.update(280, true, -1700)).toEqual({ level: 'warning', cue: null });
    expect(monitor.update(650, true, -900).level).toBe('none');
  });

  it('requires fine terrain and clears when inactive', () => {
    const monitor = new TerrainSinkMonitor();
    expect(monitor.update(200, false, -4000).level).toBe('none');
    expect(monitor.update(200, true, -4000).cue?.id).toBe('terrain_pull_up');
    expect(monitor.update(200, true, -4000, false)).toEqual({ level: 'none', cue: null });
  });
});
