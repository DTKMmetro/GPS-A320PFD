import { describe, expect, it } from 'vitest';
import { LivePfdPipeline, type AltimetrySource, type GpsFix } from '../src/live/pipeline';
import { DEFAULT_SETTINGS } from '../src/settings';

function fix(overrides: Partial<GpsFix> = {}): GpsFix {
  return {
    timestampMs: 0,
    latitude: 23.3924,
    longitude: 113.2988,
    accuracyM: 5,
    ellipsoidAltM: 1000,
    altitudeAccuracyM: 8,
    groundSpeedKt: 150,
    trackDeg: 90,
    ...overrides,
  };
}

function stubGeo(terrainM = 0, source: 'base' | 'fine' = 'fine'): AltimetrySource {
  return {
    altimetry(ellipsoidM: number) {
      const mslM = ellipsoidM;
      return {
        mslM,
        mslFt: mslM * 3.280839895,
        aglM: mslM - terrainM,
        aglFt: (mslM - terrainM) * 3.280839895,
        terrainSource: source,
      };
    },
  };
}

describe('live PFD pipeline', () => {
  it('flags missing GPS instead of showing frozen values', () => {
    const pipeline = new LivePfdPipeline();
    const state = pipeline.snapshot(1000);
    expect(state.speedKt).toBeNull();
    expect(state.altitudeFt).toBeNull();
    expect(state.messages.some((m) => m.id === 'gps-stale')).toBe(true);
    expect(state.mode).toBe('live');
  });

  it('derives GPS altitude, radio altitude, speed, track and V/S from fixed samples', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(100));
    for (let i = 0; i <= 6; i += 1) {
      // +2 m/s climb = +393.7 fpm.
      pipeline.pushGps(fix({ timestampMs: i * 1000, ellipsoidAltM: 500 + i * 2 }));
    }
    const state = pipeline.snapshot(6000);
    expect(state.groundSpeedKt).toBeCloseTo(150, 6);
    expect(state.altitudeFt).toBeCloseTo(512 * 3.280839895, 3);
    expect(state.raFt).toBeCloseTo(412 * 3.280839895, 2);
    expect(state.showRa).toBe(true);
    expect(state.verticalSpeedFpm).toBeCloseTo(393.7008, 1);
    expect(state.raQuality).toBe('fine');
    // No orientation sensor: GPS flight-path fallback is explicit.
    expect(state.attitudeState).toBe('valid');
    expect(state.attitudeSourceLabel).toBe('GPS EST');
    expect(state.attitudeSourceLabel).not.toBe('ATT IMU');
    expect(state.headingSourceLabel).toBe('TRK');
  });

  it('tracks a normal low-altitude flare faster and does not raise a false sink-rate advisory', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'fine'));
    pipeline.setSettings({ ...DEFAULT_SETTINGS, gpwsEnabled: true });

    const FT_TO_M = 0.3048;
    const dt = 0.25;
    let t = 0;
    let hFt = 550;
    let flareAt: number | null = null;
    let sinkSeen = false;
    let vsAtThreeSeconds: number | null = null;
    let raAtThreeSeconds: number | null = null;

    for (let i = 0; i < 1000; i += 1) {
      if (flareAt === null && hFt <= 50) flareAt = t;
      const nowMs = Math.round(t * 1000);
      pipeline.pushGps(fix({ timestampMs: nowMs, ellipsoidAltM: hFt * FT_TO_M, groundSpeedKt: 137 }));
      const state = pipeline.snapshot(nowMs);
      if (state.messages.some((m) => m.id === 'sink-rate' || m.id === 'pull-up')) sinkSeen = true;
      if (flareAt !== null && t - flareAt >= 3 && vsAtThreeSeconds === null) {
        vsAtThreeSeconds = state.verticalSpeedFpm;
        raAtThreeSeconds = state.raFt;
      }

      // 800 fpm approach; at 50 ft a 3 s flare reduces the true sink rate to
      // 200 fpm.  Six seconds of uniform regression would still read about
      // -720 fpm three seconds into this flare.  The low-altitude short-window
      // blend should be materially closer to the true -300 fpm.
      let actualVsFpm = -800;
      if (flareAt !== null) {
        const intoFlare = t - flareAt;
        actualVsFpm = intoFlare < 3 ? -800 + 200 * intoFlare : -200;
      }
      hFt += (actualVsFpm / 60) * dt;
      t += dt;
      if (flareAt !== null && hFt <= 0.5) break;
    }

    expect(flareAt).not.toBeNull();
    expect(sinkSeen).toBe(false);
    expect(vsAtThreeSeconds).not.toBeNull();
    expect(raAtThreeSeconds).not.toBeNull();
    expect(raAtThreeSeconds!).toBeLessThan(50);
    expect(vsAtThreeSeconds!).toBeLessThan(0);
    expect(vsAtThreeSeconds!).toBeGreaterThan(-650);
  });

  it('ages the fix out after five seconds and clears all GPS-derived numbers', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(100));
    pipeline.pushGps(fix({ timestampMs: 0 }));
    pipeline.pushGps(fix({ timestampMs: 1000, ellipsoidAltM: 1002 }));
    pipeline.pushGps(fix({ timestampMs: 2000, ellipsoidAltM: 1004 }));
    expect(pipeline.snapshot(2000).speedKt).toBe(150);
    const stale = pipeline.snapshot(7001);
    expect(stale.speedKt).toBeNull();
    expect(stale.altitudeFt).toBeNull();
    expect(stale.verticalSpeedFpm).toBeNull();
    expect(stale.messages.some((m) => m.id === 'gps-stale')).toBe(true);
  });

  it('uses coarse AGL for advisory altitude callouts when no terrain pack is present', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'base'));
    const feetToM = 0.3048;
    // Establish 3000 ft AGL, then cross the 2500 ft boundary using bundled DEM.
    pipeline.pushGps(fix({ timestampMs: 0, ellipsoidAltM: 3000 * feetToM }));
    pipeline.pushGps(fix({ timestampMs: 1000, ellipsoidAltM: 3000 * feetToM }));
    pipeline.snapshot(1000);
    pipeline.pushGps(fix({ timestampMs: 2000, ellipsoidAltM: 2200 * feetToM }));
    const state = pipeline.snapshot(2000);
    expect(state.raQuality).toBe('coarse');
    expect(state.messages.some((m) => m.id === 'ra-coarse')).toBe(true);
    expect(state.raFt).toBeCloseTo(2200, 0);
    expect(pipeline.consumeCues().some((cue) => cue.id === 'ra_2500')).toBe(true);
  });

  it('emits height callouts only from fine terrain with GPWS enabled', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'fine'));
    // 3000 ft -> 2200 ft in 1 s after establishing a stable altitude.
    const feetToM = 0.3048;
    pipeline.pushGps(fix({ timestampMs: 0, ellipsoidAltM: 3000 * feetToM }));
    pipeline.pushGps(fix({ timestampMs: 1000, ellipsoidAltM: 3000 * feetToM }));
    pipeline.snapshot(1000);
    pipeline.pushGps(fix({ timestampMs: 2000, ellipsoidAltM: 2200 * feetToM }));
    pipeline.snapshot(2000);
    expect(pipeline.consumeCues().some((c) => c.id === 'ra_2500')).toBe(true);
    pipeline.setSettings({ ...DEFAULT_SETTINGS, gpwsEnabled: false });
    pipeline.pushGps(fix({ timestampMs: 3000, ellipsoidAltM: 800 * feetToM }));
    pipeline.snapshot(3000);
    expect(pipeline.consumeCues()).toEqual([]);
  });

  it('raises PULL UP for a low fast descent, with hysteresis, and reports the cue once', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'fine'));
    // Define terrain so the final AGL is low while maintaining a ~-1800 fpm descent.
    const vsMps = (1800 / 196.85039370078738);
    const altitudeStartM = 900;
    const finalAltitudeM = altitudeStartM - 10 * vsMps;
    const terrainM = finalAltitudeM - 70; // final AGL ~230 ft
    pipeline.setGeo(stubGeo(terrainM, 'fine'));
    for (let i = 0; i <= 10; i += 1) {
      const altM = altitudeStartM - i * vsMps;
      pipeline.pushGps(fix({ timestampMs: i * 1000, ellipsoidAltM: altM }));
    }
    const state = pipeline.snapshot(10000);
    expect(state.verticalSpeedFpm).toBeLessThan(-1700);
    expect(state.raFt).not.toBeNull();
    expect(state.raFt!).toBeLessThan(500);
    expect(state.messages.find((m) => m.id === 'pull-up')?.text).toBe('PULL UP');
    const cues = pipeline.consumeCues();
    expect(cues.some((c) => c.id === 'terrain_pull_up')).toBe(true);
    expect(cues.filter((c) => c.id === 'terrain_pull_up')).toHaveLength(1);
    expect(pipeline.snapshot(10000).messages.some((m) => m.id === 'pull-up')).toBe(true);
    expect(pipeline.consumeCues()).toEqual([]);
  });

  it('raises the advisory PULL UP with coarse terrain as well', () => {
    const pipeline = new LivePfdPipeline();
    const vsMps = 1800 / 196.85039370078738;
    const finalAltitudeM = 300 - 10 * vsMps;
    pipeline.setGeo(stubGeo(finalAltitudeM - 70, 'base'));
    for (let i = 0; i <= 10; i += 1) pipeline.pushGps(fix({ timestampMs: i * 1000, ellipsoidAltM: 300 - i * vsMps }));
    const state = pipeline.snapshot(10000);
    expect(state.messages.some((m) => m.id === 'pull-up')).toBe(true);
    expect(pipeline.consumeCues().some((cue) => cue.id === 'terrain_pull_up')).toBe(true);
  });

  it('infers A320 flap configuration from GPS GS and exposes model-derived speed markers', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'fine'));
    const altAt = (ms: number): number => 600 - 2 * (ms / 1000);
    let last = 0;
    for (let t = 0; t <= 12000; t += 500) {
      pipeline.pushGps(fix({ timestampMs: t, ellipsoidAltM: altAt(t), groundSpeedKt: 180 }));
      pipeline.snapshot(t);
      last = t;
    }

    let state = pipeline.snapshot(last);
    let inference = pipeline.getInferenceState();
    expect(inference.active).toBe(true);
    expect(inference.phase).toBe('descent');
    expect(inference.flapConfig).toBe(2);
    // 180 kt at a low AGL: inferred FLAPS 2 markers, with the nominal 60 t VLS.
    expect(state.speedMarkers.find((m) => m.kind === 'vfe')?.valueKt).toBeCloseTo(185.1, 1);
    expect(state.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBeCloseTo(139.7, 1);
    expect(state.speedMarkers.find((m) => m.kind === 'vapp')?.valueKt).toBe(135);
    // FLAPS 2 inferred: VMAX follows the current flap VFE (200 kt), not VMO.
    expect(state.speedMarkers.find((m) => m.kind === 'vmax')?.valueKt).toBeCloseTo(200, 1);
    expect(state.targetSpeedKt).toBe(209);
    expect(state.messages.some((m) => m.id === 'pull-up' || m.id === 'sink-rate')).toBe(false);
    // The sensor-driven presentation layer is independent of the flap
    // inference: opening airborne and descending for 1 s yields the inferred
    // SPEED / DES modes and a target, while the flap markers stay as above.
    expect(state.fma.map((column) => column.map((line) => line.text))).toEqual([
      ['SPEED'],
      ['DES'],
      ['HDG'],
      [],
      ['AP1', '1 FD 2', 'A/THR'],
    ]);
    expect(state.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });

    // Hold the descent, decelerate, and let the EMA + 1 s dwell + hysteresis
    // step through the remaining flap configurations.
    for (let t = 12500; t <= 19500; t += 500) {
      pipeline.pushGps(fix({ timestampMs: t, ellipsoidAltM: altAt(t), groundSpeedKt: 140 }));
      pipeline.snapshot(t);
      last = t;
    }
    state = pipeline.snapshot(last);
    inference = pipeline.getInferenceState();
    expect(inference.flapConfig).toBe(4);
    expect(state.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBeCloseTo(129.7, 1);
    expect(state.speedMarkers.find((m) => m.kind === 'vfe')).toBeUndefined();
    expect(state.speedMarkers.find((m) => m.kind === 'vapp')?.valueKt).toBe(135);

    // Losing GPS clears both the markers and the inference history.
    const stale = pipeline.snapshot(last + 6000);
    expect(stale.speedKt).toBeNull();
    expect(stale.speedMarkers).toEqual([]);
    expect(stale.targetSpeedKt).toBeNull();
    expect(stale.flightDirector).toBeNull();
    expect(stale.fma.map((column) => column.map((line) => line.text))).toEqual([
      ['GPS LOST'],
      ['GS ---'],
      ['HDG ---'],
      ['ALT ---'],
      ['RA ---'],
    ]);
    expect(pipeline.getInferenceState().phase).toBe('unavailable');
    expect(pipeline.getInferenceState().active).toBe(false);
  });

  it('uses the configured V2 + 10 kt as the SRS target during takeoff phases', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0));
    pipeline.setSettings({ ...DEFAULT_SETTINGS, v2Kt: 153 });
    for (let t = 0; t <= 1500; t += 500) {
      pipeline.pushGps(fix({ timestampMs: t, ellipsoidAltM: 10, groundSpeedKt: 0 }));
      pipeline.snapshot(t);
    }
    pipeline.pushGps(fix({ timestampMs: 2000, ellipsoidAltM: 12, groundSpeedKt: 150 }));
    let state = pipeline.snapshot(2000);
    expect(pipeline.getModePhase()).toBe('takeoff_roll');
    expect(state.targetSpeedKt).toBe(163);

    pipeline.setSettings({ ...DEFAULT_SETTINGS, v2Kt: 160 });
    state = pipeline.snapshot(2100);
    expect(pipeline.getModePhase()).toBe('takeoff_roll');
    expect(state.targetSpeedKt).toBe(170);
  });

  it('exposes a 10 s speed trend from GPS ground-speed acceleration and clears it on reset/stale', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0));
    for (let t = 0; t <= 3000; t += 500) {
      pipeline.pushGps(
        fix({ timestampMs: t, ellipsoidAltM: 100, groundSpeedKt: 100 + 2 * (t / 1000) }),
      );
      pipeline.snapshot(t);
    }
    let state = pipeline.snapshot(3000);
    expect(state.speedTrendKt).toBeCloseTo(20, 5);

    // Decelerating samples flip the arrow direction.
    pipeline.resetTransient();
    for (let t = 3500; t <= 6000; t += 500) {
      pipeline.pushGps(
        fix({ timestampMs: t, ellipsoidAltM: 100, groundSpeedKt: 200 - 2 * ((t - 3500) / 1000) }),
      );
      pipeline.snapshot(t);
    }
    state = pipeline.snapshot(6000);
    expect(state.speedTrendKt).toBeCloseTo(-20, 5);

    pipeline.resetTransient();
    state = pipeline.snapshot(6100);
    expect(state.speedTrendKt).toBeNull();

    for (let t = 7000; t <= 8000; t += 500) {
      pipeline.pushGps(
        fix({ timestampMs: t, ellipsoidAltM: 100, groundSpeedKt: 150 + 2 * ((t - 7000) / 1000) }),
      );
      pipeline.snapshot(t);
    }
    expect(pipeline.snapshot(8000).speedTrendKt).toBeCloseTo(20, 5);
    // No fresh fix for over 5 s: GPS is stale and the trend arrow is hidden.
    expect(pipeline.snapshot(13001).speedTrendKt).toBeNull();
  });
});
