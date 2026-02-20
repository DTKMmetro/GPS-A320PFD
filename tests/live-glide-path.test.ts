import { describe, expect, it } from 'vitest';
import {
  computeGlidePathDeviation,
  expectedGlideHeightFt,
  FEET_PER_NAUTICAL_MILE,
  GLIDE_PATH_ANGLE_DEG,
  GLIDE_PATH_FULL_SCALE_DEG,
} from '../src/live/glide-path';
import { LivePfdPipeline, type AltimetrySource, type GpsFix } from '../src/live/pipeline';
import { DEFAULT_SETTINGS } from '../src/settings';

function fix(overrides: Partial<GpsFix> = {}): GpsFix {
  return {
    timestampMs: 0,
    latitude: 23.3924,
    longitude: 113.2988,
    accuracyM: 5,
    ellipsoidAltM: 300,
    altitudeAccuracyM: 8,
    groundSpeedKt: 150,
    trackDeg: 90,
    ...overrides,
  };
}

function stubGeo(terrainM = 0): AltimetrySource {
  return {
    altimetry(ellipsoidM: number) {
      const mslM = ellipsoidM;
      return {
        mslM,
        mslFt: mslM * 3.280839895,
        aglM: mslM - terrainM,
        aglFt: (mslM - terrainM) * 3.280839895,
        terrainSource: 'fine',
      };
    },
  };
}

function descendingPipeline(options: { lsEnabled?: boolean; distanceNm?: number } = {}): LivePfdPipeline {
  const pipeline = new LivePfdPipeline();
  pipeline.setGeo(stubGeo(0));
  pipeline.setSettings({
    ...DEFAULT_SETTINGS,
    lsEnabled: options.lsEnabled ?? true,
    distanceNm: options.distanceNm ?? 3,
  });
  for (let t = 0; t <= 6000; t += 500) {
    pipeline.pushGps(fix({ timestampMs: t, ellipsoidAltM: 300 - 2 * (t / 1000) }));
    pipeline.snapshot(t);
  }
  return pipeline;
}

describe('synthetic live vertical glide path (3° nominal)', () => {
  it('computes the theoretical 3° height from distance', () => {
    expect(GLIDE_PATH_ANGLE_DEG).toBe(3);
    expect(GLIDE_PATH_FULL_SCALE_DEG).toBe(0.8);
    expect(expectedGlideHeightFt(0)).toBe(0);
    expect(expectedGlideHeightFt(1)).toBeCloseTo(FEET_PER_NAUTICAL_MILE * Math.tan((3 * Math.PI) / 180), 5);
    expect(expectedGlideHeightFt(5)).toBeCloseTo(1592.18, 2);
    expect(expectedGlideHeightFt(5, 0)).toBe(0);
    expect(expectedGlideHeightFt(Number.NaN)).toBe(0);
  });

  it('is centred on path, positive above path, negative below path, with ±1.5 clamp', () => {
    const distanceNm = 5;
    const onPathFt = expectedGlideHeightFt(distanceNm);
    const centre = computeGlidePathDeviation({
      radioAltitudeFt: onPathFt,
      distanceNm,
      verticalSpeedFpm: -800,
      gpsFresh: true,
    })!;
    expect(centre.pathAngleDeg).toBe(3);
    expect(centre.actualAngleDeg).toBeCloseTo(3, 5);
    expect(centre.deviation).toBeCloseTo(0, 5);
    expect(centre.expectedHeightFt).toBeCloseTo(onPathFt, 5);

    const above = computeGlidePathDeviation({
      radioAltitudeFt: onPathFt + 500,
      distanceNm,
      verticalSpeedFpm: -800,
      gpsFresh: true,
    })!;
    expect(above.actualAngleDeg).toBeGreaterThan(3);
    expect(above.deviation).toBeGreaterThan(0);
    expect(above.deviation).toBeLessThanOrEqual(1.5);

    const below = computeGlidePathDeviation({
      radioAltitudeFt: onPathFt - 500,
      distanceNm,
      verticalSpeedFpm: -800,
      gpsFresh: true,
    })!;
    expect(below.actualAngleDeg).toBeLessThan(3);
    expect(below.deviation).toBeLessThan(0);
    expect(below.deviation).toBeGreaterThanOrEqual(-1.5);

    expect(
      computeGlidePathDeviation({
        radioAltitudeFt: 2000,
        distanceNm: 1,
        verticalSpeedFpm: -800,
        gpsFresh: true,
      })!.deviation,
    ).toBe(1.5);
    expect(
      computeGlidePathDeviation({
        radioAltitudeFt: 0,
        distanceNm: 1,
        verticalSpeedFpm: -800,
        gpsFresh: true,
      })!.deviation,
    ).toBe(-1.5);
  });

  it('is inactive when GPS is stale, missing fields, not descending, or distance is zero', () => {
    const base = {
      radioAltitudeFt: 1000,
      distanceNm: 5,
      verticalSpeedFpm: -800,
      gpsFresh: true,
    };
    expect(computeGlidePathDeviation({ ...base, gpsFresh: false })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, radioAltitudeFt: null })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, radioAltitudeFt: -1 })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, radioAltitudeFt: Number.NaN })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, distanceNm: null })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, distanceNm: 0 })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, distanceNm: -2 })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, verticalSpeedFpm: null })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, verticalSpeedFpm: -50 })).toBeNull();
    expect(computeGlidePathDeviation({ ...base, verticalSpeedFpm: 500 })).toBeNull();
  });
});

describe('live pipeline glide-path integration', () => {
  it('shows the synthetic G/S deviation and guidance only when LS is on, descending and RA is displayed', () => {
    const pipeline = descendingPipeline({ lsEnabled: true, distanceNm: 3 });
    const state = pipeline.snapshot(6000);
    expect(state.showRa).toBe(true);
    expect(state.raFt!).toBeGreaterThan(900);
    expect(state.raFt!).toBeLessThan(1000);
    expect(state.verticalSpeedFpm!).toBeLessThan(-300);
    expect(state.ls.sourceAvailable).toBe(true);
    expect(state.ls.guidanceVisible).toBe(true);
    expect(state.ls.gsDeviation).not.toBeNull();
    expect(state.ls.gsDeviation!).toBeLessThan(0.2);
    expect(state.ls.gsDeviation!).toBeGreaterThan(-0.3);
    expect(state.ls.gsMode).toBe('track');
    expect(state.ls.locDeviation).toBeNull();
    expect(state.ls.locMode).toBe('off');

    // LS switch off: raw state source exists, but guidance and pointers hide.
    const off = descendingPipeline({ lsEnabled: false, distanceNm: 3 }).snapshot(6000);
    expect(off.ls.sourceAvailable).toBe(true);
    expect(off.ls.guidanceVisible).toBe(false);
    expect(off.ls.gsDeviation).toBeNull();
    expect(off.ls.gsMode).toBe('off');
    expect(off.ls.locMode).toBe('off');
  });

  it('stays inactive in level flight and climbs, above the RA gate, with zero distance, or after GPS loss', () => {
    const level = new LivePfdPipeline();
    level.setGeo(stubGeo(0));
    level.setSettings({ ...DEFAULT_SETTINGS, lsEnabled: true, distanceNm: 3 });
    for (let t = 0; t <= 6000; t += 500) level.pushGps(fix({ timestampMs: t, ellipsoidAltM: 300 }));
    expect(level.snapshot(6000).ls.sourceAvailable).toBe(false);

    const climbing = new LivePfdPipeline();
    climbing.setGeo(stubGeo(0));
    climbing.setSettings({ ...DEFAULT_SETTINGS, lsEnabled: true, distanceNm: 3 });
    for (let t = 0; t <= 6000; t += 500) climbing.pushGps(fix({ timestampMs: t, ellipsoidAltM: 300 + 2 * (t / 1000) }));
    const up = climbing.snapshot(6000);
    expect(up.verticalSpeedFpm!).toBeGreaterThan(300);
    expect(up.ls.sourceAvailable).toBe(false);
    expect(up.ls.guidanceVisible).toBe(false);

    const high = new LivePfdPipeline();
    high.setGeo(stubGeo(0));
    high.setSettings({ ...DEFAULT_SETTINGS, lsEnabled: true, distanceNm: 3 });
    for (let t = 0; t <= 6000; t += 500) high.pushGps(fix({ timestampMs: t, ellipsoidAltM: 1000 - 2 * (t / 1000) }));
    const highState = high.snapshot(6000);
    expect(highState.showRa).toBe(false);
    expect(highState.ls.sourceAvailable).toBe(false);

    const zeroDistance = descendingPipeline({ lsEnabled: true, distanceNm: 0 });
    expect(zeroDistance.snapshot(6000).ls.sourceAvailable).toBe(false);

    const stale = descendingPipeline({ lsEnabled: true, distanceNm: 3 }).snapshot(12000);
    expect(stale.speedKt).toBeNull();
    expect(stale.ls.sourceAvailable).toBe(false);
    expect(stale.ls.guidanceVisible).toBe(false);
    expect(stale.ls.gsDeviation).toBeNull();
    expect(stale.ls.gsMode).toBe('off');
  });
});
