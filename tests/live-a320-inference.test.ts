import { describe, expect, it } from 'vitest';
import type { SpeedMarker } from '../src/types';
import {
  A320Inference,
  A320_VAPP_KT,
  A320_VFE_NEXT_KT,
  A320_VLS_KT,
  vmaxKt,
  FLAP_EXTENSION_SPEEDS_KT,
  FLAP_EXTENSION_SPEEDS_MODEL_KT,
  FLAP_HYSTERESIS_KT,
  liveFlapSchedule,
  type A320InferenceInput,
  type A320InferenceOptions,
  type A320InferenceState,
  type FlapConfig,
} from '../src/live/a320-inference';

type FramePatch = Partial<Omit<A320InferenceInput, 'nowMs'>>;

/** Build a frame with neutral defaults; tests override only what they exercise. */
function frame(nowMs: number, patch: FramePatch = {}): A320InferenceInput {
  return {
    nowMs,
    gpsFresh: true,
    groundSpeedKt: 180,
    aglFt: 3000,
    verticalSpeedFpm: -1000,
    ...patch,
  };
}

/**
 * Feed one frame per 100 ms from `fromMs` to `toMs` inclusive.  The fake clock
 * is the only time source; no real timers are used anywhere in these tests.
 */
function feed(
  inf: A320Inference,
  fromMs: number,
  toMs: number,
  patch: FramePatch | ((t: number) => FramePatch) = {},
  stepMs = 100,
): A320InferenceState {
  let state = inf.snapshot();
  for (let t = fromMs; t <= toMs; t += stepMs) {
    const resolved = typeof patch === 'function' ? patch(t) : patch;
    state = inf.update(frame(t, resolved));
  }
  return state;
}

function expectedMarkers(config: FlapConfig, approach: boolean, onePlusF = false): SpeedMarker[] {
  const markers: SpeedMarker[] = [
    { kind: 'vls', valueKt: A320_VLS_KT[config] },
    { kind: 'vmax', valueKt: onePlusF && config === 1 ? 215 : vmaxKt(config) },
  ];
  if (config < 4) markers.push({ kind: 'vfe', valueKt: A320_VFE_NEXT_KT[config] });
  if (approach) markers.push({ kind: 'vapp', valueKt: A320_VAPP_KT });
  return markers;
}

function expectMarkers(
  state: A320InferenceState,
  config: FlapConfig,
  approach: boolean,
): void {
  expect(state.flapConfig).toBe(config);
  expect(state.approach).toBe(approach);
  expect(state.speedMarkers).toEqual(expectedMarkers(config, approach, state.onePlusF));
  const allowed = new Set(['vls', 'vfe', 'vmax', 'vapp']);
  for (const marker of state.speedMarkers) expect(allowed.has(marker.kind)).toBe(true);
}

function stateAt(
  speedKt: number,
  aglFt = 3000,
  vsFpm: number | null = -1000,
  options: A320InferenceOptions = {},
): A320InferenceState {
  const inf = new A320Inference({ smoothingTauS: 0, ...options });
  return feed(inf, 0, 3000, { groundSpeedKt: speedKt, aglFt, verticalSpeedFpm: vsFpm });
}

describe('liveFlapSchedule — pure 200/180/160/150 schedule with 6 kt hysteresis', () => {
  it('extends at 200/180/160/150 kt, holds the 6 kt dead bands and retracts at 206/186/166/156', () => {
    const cases: Array<[FlapConfig, number, boolean, boolean, FlapConfig, string]> = [
      [0, 200.1, true, true, 0, 'just above 200 stays clean'],
      [0, 200.0, true, true, 1, 'exactly 200 selects FLAPS 1'],
      [0, 180, true, true, 2, '180 cascades to FLAPS 2 directly'],
      [0, 160, true, true, 3, '160 cascades to FLAPS 3 directly'],
      [0, 150, true, true, 4, '150 cascades to FLAPS 4'],
      [0, 149.9, true, true, 4, 'below 150 remains FLAPS 4'],
      [1, 205.9, true, true, 1, 'within 200..206 hysteresis holds FLAPS 1'],
      [1, 206.0, true, true, 0, '206 retracts FLAPS 1 to clean'],
      [2, 185.9, true, true, 2, 'within 180..186 hysteresis holds FLAPS 2'],
      [2, 186.0, true, true, 1, '186 retracts FLAPS 2 to FLAPS 1'],
      [3, 165.9, true, true, 3, 'within 160..166 hysteresis holds FLAPS 3'],
      [3, 166.0, true, true, 2, '166 retracts FLAPS 3 to FLAPS 2'],
      [4, 155.9, true, true, 4, 'within 150..156 hysteresis holds FLAPS 4'],
      [4, 156.0, true, true, 3, '156 retracts FLAPS 4 to FLAPS 3'],
      [4, 250, true, true, 0, '250 cascades all the way from 4 to clean'],
      [0, 120, false, true, 0, 'extension disabled'],
      [4, 120, true, false, 4, 'retraction disabled'],
      [1, Number.NaN, true, true, 1, 'non-finite speed leaves config unchanged'],
      [1, Number.POSITIVE_INFINITY, true, true, 1, 'infinite speed leaves config unchanged'],
    ];
    for (const [current, speed, allowExtension, allowRetraction, expected, label] of cases) {
      expect(liveFlapSchedule(current, speed, allowExtension, allowRetraction), label).toBe(
        expected,
      );
    }
    expect(liveFlapSchedule(0, 150, true, true, undefined, 6)).toBe(4);
    expect(liveFlapSchedule(1, 205.9, true, true, undefined, 0)).toBe(0);
    expect(liveFlapSchedule(4, 205.9, false, true, undefined, 6)).toBe(1);
  });

  it('supports the OptimumSpeed-derived backup table without changing the default', () => {
    expect([...FLAP_EXTENSION_SPEEDS_KT]).toEqual([200, 180, 160, 150]);
    expect([...FLAP_EXTENSION_SPEEDS_MODEL_KT]).toEqual([200, 180, 150, 140]);
    expect(FLAP_HYSTERESIS_KT).toBe(6);
    const model = FLAP_EXTENSION_SPEEDS_MODEL_KT;
    expect(liveFlapSchedule(0, 200, true, true, model)).toBe(1);
    expect(liveFlapSchedule(0, 190, true, true, model)).toBe(1);
    expect(liveFlapSchedule(0, 180, true, true, model)).toBe(2); // model table selects FLAPS 2 at 180
    expect(liveFlapSchedule(0, 149, true, true, model)).toBe(3);
    expect(liveFlapSchedule(0, 140, true, true, model)).toBe(4);
    expect(liveFlapSchedule(0, 150, true, true)).toBe(4); // default still uses 150 for FLAPS 4
    expect(liveFlapSchedule(3, 145, true, true, model)).toBe(3); // next model threshold is 140
    expect(liveFlapSchedule(3, 140, true, true, model)).toBe(4);
    expect(liveFlapSchedule(4, 146, true, true, model)).toBe(3); // 140 + 6
    expect(liveFlapSchedule(4, 145.9, true, true, model)).toBe(4);
  });
});

describe('A320Inference — availability, confirmation and speed smoothing', () => {
  it('starts unavailable and resets for missing/invalid frames', () => {
    const inf = new A320Inference();
    expect(inf.snapshot()).toEqual({
      phase: 'unavailable',
      flapConfig: 0,
      active: false,
      onePlusF: false,
      approach: false,
      scheduleTarget: 0,
      smoothedSpeedKt: null,
      speedMarkers: [],
    });

    const invalid: FramePatch[] = [
      { gpsFresh: false },
      { groundSpeedKt: null },
      { groundSpeedKt: Number.NaN },
      { groundSpeedKt: -0.1 },
      { groundSpeedKt: Number.POSITIVE_INFINITY },
    ];
    for (const patch of invalid) {
      const state = inf.update(frame(100, patch));
      expect(state).toEqual({
        phase: 'unavailable',
        flapConfig: 0,
        active: false,
        onePlusF: false,
        approach: false,
        scheduleTarget: 0,
        smoothedSpeedKt: null,
        speedMarkers: [],
      });
    }
    const nanTime = inf.update(frame(Number.NaN));
    expect(nanTime.phase).toBe('unavailable');
    expect(nanTime.active).toBe(false);
  });

  it('requires 2 s of continuous fresh data and 1 s dwell before committing the initial configuration', () => {
    const inf = new A320Inference();
    let state = feed(inf, 0, 1900, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: -1000 });
    expect(state.phase).toBe('unavailable');
    expect(state.active).toBe(false);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(0);
    expect(state.smoothedSpeedKt).toBeCloseTo(180, 9);
    expect(state.speedMarkers).toEqual([]);

    state = inf.update(frame(2000, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: -1000 }));
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(2);
    expect(state.speedMarkers).toEqual(expectedMarkers(0, false));

    state = feed(inf, 2100, 2900, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: -1000 });
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(2);

    state = inf.update(frame(3000, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: -1000 }));
    expect(state.flapConfig).toBe(2);
    expect(state.scheduleTarget).toBe(2);
    expect(state.active).toBe(true);
    expectMarkers(state, 2, false);
  });

  it('cascades directly from clean to FLAPS 4 at 150 kt on first activation', () => {
    const inf = new A320Inference();
    const state = feed(inf, 0, 3000, {
      groundSpeedKt: 150,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(4);
    expect(state.scheduleTarget).toBe(4);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 129.7 },
      { kind: 'vmax', valueKt: 177.1 },
    ]);
  });

  it('starts EMA from the first sample and uses tau=2 s (dt from frame timestamps)', () => {
    const inf = new A320Inference({ smoothingTauS: 2 });
    let state = inf.update(frame(0, { groundSpeedKt: 100 }));
    expect(state.smoothedSpeedKt).toBe(100);
    state = inf.update(frame(2000, { groundSpeedKt: 200 }));
    // The 2 s gap is clamped to a 1 s EMA step; tau = 2 s -> 1 - exp(-0.5).
    expect(state.smoothedSpeedKt).toBeCloseTo(100 + (1 - Math.exp(-0.5)) * 100, 9);

    const halfSecond = new A320Inference({ smoothingTauS: 2 });
    halfSecond.update(frame(0, { groundSpeedKt: 100 }));
    const halfState = halfSecond.update(frame(500, { groundSpeedKt: 200 }));
    expect(halfState.smoothedSpeedKt).toBeCloseTo(
      100 + (1 - Math.exp(-0.25)) * 100,
      9,
    );

    const raw = new A320Inference({ smoothingTauS: 0 });
    raw.update(frame(0, { groundSpeedKt: 100 }));
    const rawState = raw.update(frame(2000, { groundSpeedKt: 200 }));
    expect(rawState.smoothedSpeedKt).toBe(200);

    // A long frame gap is clamped to 1 s for the EMA (design reference).
    const gap = new A320Inference({ smoothingTauS: 2 });
    gap.update(frame(0, { groundSpeedKt: 100 }));
    const gapState = gap.update(frame(10000, { groundSpeedKt: 200 }));
    expect(gapState.smoothedSpeedKt).toBeCloseTo(100 + (1 - Math.exp(-0.5)) * 100, 9);
  });

  it('derives climb / descent / level from V/S ±300 fpm, treating unknown V/S as level', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    let state = feed(inf, 0, 2000, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: 300 });
    expect(state.phase).toBe('level');
    expect(state.active).toBe(true);

    state = inf.update(frame(2100, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: 301 }));
    expect(state.phase).toBe('climb');
    state = inf.update(frame(2200, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: 300 }));
    expect(state.phase).toBe('level');
    state = inf.update(frame(2300, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: -300 }));
    expect(state.phase).toBe('level');
    state = inf.update(frame(2400, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: -301 }));
    expect(state.phase).toBe('descent');
    state = inf.update(frame(2500, { groundSpeedKt: 180, aglFt: 3000, verticalSpeedFpm: null }));
    expect(state.phase).toBe('level');
    expect(state.active).toBe(true);
  });
});

describe('A320Inference — dwell, hysteresis, cascade and climb retraction', () => {
  it('holds a configuration through the 200..206 dead band and switches on exact 160/166 kt boundaries', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    const base = { aglFt: 3000, verticalSpeedFpm: -1000 };
    let state = feed(inf, 0, 3000, { ...base, groundSpeedKt: 175 });
    expect(state.phase).toBe('descent');
    expect(state.flapConfig).toBe(2);

    // 160.1 kt is above the FLAPS 2 -> 3 selection threshold (160 kt).
    state = feed(inf, 3100, 3600, { ...base, groundSpeedKt: 160.1 });
    expect(state.flapConfig).toBe(2);

    // At exactly 160.0 kt the target becomes 3; the 1 s dwell is checked at 0.9/1.0 s.
    state = inf.update(frame(3700, { ...base, groundSpeedKt: 160.0 }));
    expect(state.flapConfig).toBe(2);
    expect(state.scheduleTarget).toBe(3);
    state = feed(inf, 3800, 4600, { ...base, groundSpeedKt: 160.0 });
    expect(state.flapConfig).toBe(2); // 0.9 s only
    state = inf.update(frame(4700, { ...base, groundSpeedKt: 160.0 }));
    expect(state.flapConfig).toBe(3); // full 1.0 s -> FLAPS 3

    // 165.9 kt is inside the 160..166 retraction dead band: hold FLAPS 3.
    state = feed(inf, 4800, 5800, { ...base, groundSpeedKt: 165.9 });
    expect(state.flapConfig).toBe(3);
    expect(state.scheduleTarget).toBe(3);

    // At exactly 166.0 kt the target is 2; commit only after a full second.
    state = inf.update(frame(5900, { ...base, groundSpeedKt: 166.0 }));
    expect(state.flapConfig).toBe(3);
    expect(state.scheduleTarget).toBe(2);
    state = feed(inf, 6000, 6800, { ...base, groundSpeedKt: 166.0 });
    expect(state.flapConfig).toBe(3); // 0.9 s only
    state = inf.update(frame(6900, { ...base, groundSpeedKt: 166.0 }));
    expect(state.flapConfig).toBe(2);

    // 200..206 boundary with the same state machine (no EMA): establish
    // FLAPS 1 at 200 kt, then hold through 205.9 and retract at 206.0.
    const clean = new A320Inference({ smoothingTauS: 0 });
    state = feed(clean, 0, 3000, { ...base, groundSpeedKt: 200 });
    expect(state.flapConfig).toBe(1);
    state = feed(clean, 3100, 3600, { ...base, groundSpeedKt: 205.9 });
    expect(state.flapConfig).toBe(1);
    state = clean.update(frame(3700, { ...base, groundSpeedKt: 206.0 }));
    expect(state.flapConfig).toBe(1);
    expect(state.scheduleTarget).toBe(0);
    state = feed(clean, 3800, 4600, { ...base, groundSpeedKt: 206.0 });
    expect(state.flapConfig).toBe(1); // 0.9 s
    state = clean.update(frame(4700, { ...base, groundSpeedKt: 206.0 }));
    expect(state.flapConfig).toBe(0);
  });

  it('assumes climb-out CONF 1+F (VMAX 215) and retracts to clean at 206 kt', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    const desc = { groundSpeedKt: 150, aglFt: 2000, verticalSpeedFpm: -1000 };
    let state = feed(inf, 0, 3000, desc);
    expect(state.phase).toBe('descent');
    expectMarkers(state, 4, true);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 129.7 },
      { kind: 'vmax', valueKt: 177.1 },
      { kind: 'vapp', valueKt: 135 },
    ]);

    // Same low AGL, now climbing: inference continues, approach/VAPP is off,
    // and the climb-out assumption replaces approach FLAPS 4 with CONF 1+F.
    state = feed(inf, 3100, 4100, {
      groundSpeedKt: 155,
      aglFt: 2000,
      verticalSpeedFpm: 800,
    });
    expect(state.phase).toBe('climb');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(1);
    expect(state.onePlusF).toBe(true);
    expectMarkers(state, 1, false);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 143.1 },
      { kind: 'vmax', valueKt: 215 },
      { kind: 'vfe', valueKt: 200 },
    ]);

    // 156/166/186 kt do not select approach FLAPS 2/3/4 or clean flap-1 in
    // takeoff climb-out: CONF 1+F remains until the 206 kt retraction.
    for (const [t0, speed] of [[4200, 156], [5300, 166], [6400, 186]]) {
      state = feed(inf, t0, t0 + 1000, {
        groundSpeedKt: speed,
        aglFt: 2000,
        verticalSpeedFpm: 800,
      });
      expect(state.phase).toBe('climb');
      expect(state.flapConfig).toBe(1);
      expect(state.onePlusF).toBe(true);
      expectMarkers(state, 1, false);
      expect(state.speedMarkers.find((m) => m.kind === 'vmax')?.valueKt).toBe(215);
    }

    // 206 kt -> clean after 1 s dwell.
    state = inf.update(frame(7500, { groundSpeedKt: 206, aglFt: 2000, verticalSpeedFpm: 800 }));
    expect(state.flapConfig).toBe(1);
    expect(state.scheduleTarget).toBe(0);
    expect(state.onePlusF).toBe(true);
    state = feed(inf, 7600, 8400, {
      groundSpeedKt: 206,
      aglFt: 2000,
      verticalSpeedFpm: 800,
    });
    expect(state.flapConfig).toBe(1);
    expect(state.onePlusF).toBe(true);
    state = inf.update(frame(8500, { groundSpeedKt: 206, aglFt: 2000, verticalSpeedFpm: 800 }));
    expect(state.flapConfig).toBe(0);
    expect(state.onePlusF).toBe(false);
    expect(state.phase).toBe('climb');
    expect(state.active).toBe(true);
    expectMarkers(state, 0, false);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 185.6 },
      { kind: 'vmax', valueKt: 350.1 },
      { kind: 'vfe', valueKt: 230 },
    ]);
  });

  it('never shows approach FLAPS 2/3/4 during takeoff climb-out at 150-180 kt', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 150,
      aglFt: 500,
      verticalSpeedFpm: 1500,
    });
    expect(state.phase).toBe('climb');
    expect(state.flapConfig).toBe(1);
    expect(state.onePlusF).toBe(true);
    let t = 3000;
    for (const speed of [150, 155, 160, 170, 180]) {
      state = feed(inf, t, t + 1500, {
        groundSpeedKt: speed,
        aglFt: 1000,
        verticalSpeedFpm: 1500,
      });
      t += 1500;
      expect(state.phase).toBe('climb');
      expect(state.flapConfig).toBe(1);
      expect(state.onePlusF).toBe(true);
      const values = state.speedMarkers.map((m) => m.valueKt);
      expect(values).not.toContain(139.7);
      expect(values).not.toContain(133.2);
      expect(values).not.toContain(129.7);
      expect(values).toContain(215);
    }
  });

  it('reacquiring GPS while already airborne in climb also infers (no non-climb exclusion)', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    const state = feed(inf, 0, 3000, {
      groundSpeedKt: 160,
      aglFt: 500,
      verticalSpeedFpm: 1500,
    });
    expect(state.phase).toBe('climb');
    expect(state.active).toBe(true);
    expect(state.flapConfig).toBe(1);
    expect(state.onePlusF).toBe(true);
    expect(state.approach).toBe(false);
    expect(state.smoothedSpeedKt).toBe(160);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 143.1 },
      { kind: 'vmax', valueKt: 215 },
      { kind: 'vfe', valueKt: 200 },
    ]);
  });
});

describe('A320Inference — ground state, AGL gates and markers', () => {
  it('hides takeoff/landing rolls on the ground at any speed', () => {
    const inf = new A320Inference();
    let state = feed(inf, 0, 5000, {
      groundSpeedKt: 140,
      aglFt: 0,
      verticalSpeedFpm: 0,
    });
    expect(state.phase).toBe('ground');
    expect(state.active).toBe(false);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(0);
    expect(state.speedMarkers).toEqual([]);

    // Slow taxi is also ground even with an unknown AGL.
    const taxi = new A320Inference();
    state = feed(taxi, 0, 3000, { groundSpeedKt: 20, aglFt: null, verticalSpeedFpm: 0 });
    expect(state.phase).toBe('ground');
    expect(state.active).toBe(false);
    expect(state.speedMarkers).toEqual([]);
  });

  it('requires takeoff ground-exit hysteresis (AGL > 200 ft, GS >= 30 kt, 1 s) and then infers climb', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 150,
      aglFt: 0,
      verticalSpeedFpm: 0,
    });
    expect(state.phase).toBe('ground');
    expect(state.active).toBe(false);
    expect(state.speedMarkers).toEqual([]);

    state = inf.update(frame(3100, { groundSpeedKt: 150, aglFt: 300, verticalSpeedFpm: 1500 }));
    expect(state.phase).toBe('ground');
    expect(state.active).toBe(false);
    state = feed(inf, 3200, 4000, {
      groundSpeedKt: 150,
      aglFt: 300,
      verticalSpeedFpm: 1500,
    });
    expect(state.phase).toBe('ground'); // 0.9 s of exit candidacy
    expect(state.speedMarkers).toEqual([]);

    state = inf.update(frame(4100, { groundSpeedKt: 150, aglFt: 300, verticalSpeedFpm: 1500 }));
    expect(state.phase).toBe('climb');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(false);
    // CONF 1+F is shown immediately on climb activation (no 1 s clean frame).
    expect(state.flapConfig).toBe(1);
    expect(state.onePlusF).toBe(true);
    expect(state.scheduleTarget).toBe(1);
    expect(state.phase).toBe('climb');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(false);
    expectMarkers(state, 1, false);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 143.1 },
      { kind: 'vmax', valueKt: 215 },
      { kind: 'vfe', valueKt: 200 },
    ]);
    state = feed(inf, 4200, 5000, {
      groundSpeedKt: 150,
      aglFt: 300,
      verticalSpeedFpm: 1500,
    });
    expect(state.flapConfig).toBe(1);
    expect(state.onePlusF).toBe(true);

    // 186 kt is still below the 1->0 retraction threshold; 206 kt cleans after
    // the 1 s dwell.
    state = inf.update(frame(5200, { groundSpeedKt: 186, aglFt: 300, verticalSpeedFpm: 1500 }));
    expect(state.flapConfig).toBe(1);
    expect(state.scheduleTarget).toBe(1);
    state = feed(inf, 5300, 6100, {
      groundSpeedKt: 186,
      aglFt: 300,
      verticalSpeedFpm: 1500,
    });
    expect(state.flapConfig).toBe(1);
    state = inf.update(frame(6200, { groundSpeedKt: 206, aglFt: 300, verticalSpeedFpm: 1500 }));
    expect(state.flapConfig).toBe(1);
    expect(state.scheduleTarget).toBe(0);
    state = feed(inf, 6300, 7100, {
      groundSpeedKt: 206,
      aglFt: 300,
      verticalSpeedFpm: 1500,
    });
    expect(state.flapConfig).toBe(1);
    state = inf.update(frame(7200, { groundSpeedKt: 206, aglFt: 300, verticalSpeedFpm: 1500 }));
    expect(state.flapConfig).toBe(0);
    expect(state.onePlusF).toBe(false);
    expect(state.phase).toBe('climb');
    expectMarkers(state, 0, false);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 185.6 },
      { kind: 'vmax', valueKt: 350.1 },
      { kind: 'vfe', valueKt: 230 },
    ]);
  });

  it('treats AGL <= 50 ft as ground, then needs AGL > 200 ft for 1 s to become airborne again', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 145,
      aglFt: 400,
      verticalSpeedFpm: -1000,
    });
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(true);
    expectMarkers(state, 4, true);

    state = inf.update(frame(3100, { groundSpeedKt: 140, aglFt: 20, verticalSpeedFpm: 0 }));
    expect(state.phase).toBe('ground');
    expect(state.flapConfig).toBe(0);
    expect(state.active).toBe(false);
    expect(state.approach).toBe(false);
    expect(state.speedMarkers).toEqual([]);

    state = feed(inf, 3200, 3400, {
      groundSpeedKt: 140,
      aglFt: 100,
      verticalSpeedFpm: 0,
    });
    expect(state.phase).toBe('ground');
    expect(state.active).toBe(false);

    state = feed(inf, 3500, 4400, {
      groundSpeedKt: 140,
      aglFt: 201,
      verticalSpeedFpm: 0,
    });
    expect(state.phase).toBe('ground'); // only 0.9 s above the 200 ft exit threshold
    expect(state.active).toBe(false);
    expect(state.speedMarkers).toEqual([]);

    state = inf.update(frame(4500, { groundSpeedKt: 140, aglFt: 201, verticalSpeedFpm: 0 }));
    expect(state.phase).toBe('level');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(true);
    expect(state.flapConfig).toBe(0); // 1 s dwell for target 4 starts now
    expect(state.scheduleTarget).toBe(4);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 185.6 },
      { kind: 'vmax', valueKt: 350.1 },
      { kind: 'vfe', valueKt: 230 },
      { kind: 'vapp', valueKt: 135 },
    ]);

    state = feed(inf, 4600, 5400, {
      groundSpeedKt: 140,
      aglFt: 201,
      verticalSpeedFpm: 0,
    });
    expect(state.flapConfig).toBe(0); // 0.9 s
    state = inf.update(frame(5500, { groundSpeedKt: 140, aglFt: 201, verticalSpeedFpm: 0 }));
    expect(state.flapConfig).toBe(4);
    expect(state.phase).toBe('level');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(true);
    expectMarkers(state, 4, true);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 129.7 },
      { kind: 'vmax', valueKt: 177.1 },
      { kind: 'vapp', valueKt: 135 },
    ]);
  });

  it('gates extension/display at AGL 10000 ft while still allowing retraction above it', () => {
    const inf = new A320Inference();
    let state = feed(inf, 0, 5000, {
      groundSpeedKt: 180,
      aglFt: 12000,
      verticalSpeedFpm: -1000,
    });
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(false);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(0);
    expect(state.speedMarkers).toEqual([]);

    state = inf.update(frame(5100, { groundSpeedKt: 180, aglFt: 9000, verticalSpeedFpm: -1000 }));
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(true);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(2);
    expect(state.speedMarkers).toEqual(expectedMarkers(0, false));

    state = feed(inf, 5200, 6000, {
      groundSpeedKt: 180,
      aglFt: 9000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(0); // 0.9 s dwell
    state = inf.update(frame(6100, { groundSpeedKt: 180, aglFt: 9000, verticalSpeedFpm: -1000 }));
    expect(state.flapConfig).toBe(2);
    expectMarkers(state, 2, false);

    // At exactly 10000 ft the aircraft is still active; just above it is not.
    const boundary = new A320Inference();
    state = feed(boundary, 0, 3000, {
      groundSpeedKt: 180,
      aglFt: 10000,
      verticalSpeedFpm: -1000,
    });
    expect(state.active).toBe(true);
    expect(state.flapConfig).toBe(2);
    expect(state.approach).toBe(false);
    state = boundary.update(frame(3100, {
      groundSpeedKt: 180,
      aglFt: 10000.1,
      verticalSpeedFpm: -1000,
    }));
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(false);
    // Extension is blocked above 10000 ft, but the already-inferred config 2
    // is only retracted once speed reaches 186 kt; hidden markers are empty.
    expect(state.flapConfig).toBe(2);
    expect(state.scheduleTarget).toBe(2);
    expect(state.speedMarkers).toEqual([]);
  });

  it('does not infer/display markers when AGL is unknown', () => {
    const inf = new A320Inference();
    const state = feed(inf, 0, 5000, {
      groundSpeedKt: 180,
      aglFt: null,
      verticalSpeedFpm: -1000,
    });
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(false);
    expect(state.approach).toBe(false);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(0);
    expect(state.speedMarkers).toEqual([]);
  });

  it('activates immediately when AGL becomes known after the 2 s confirmation was already established', () => {
    const inf = new A320Inference();
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 180,
      aglFt: null,
      verticalSpeedFpm: -1000,
    });
    expect(state.active).toBe(false);
    state = inf.update(frame(3100, {
      groundSpeedKt: 180,
      aglFt: 8000,
      verticalSpeedFpm: -1000,
    }));
    // Confirmation was already obtained with AGL unknown, so once AGL is
    // known the state is active immediately and the 1 s dwell starts.
    expect(state.active).toBe(true);
    expect(state.phase).toBe('descent');
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(2);
    state = feed(inf, 3200, 4000, {
      groundSpeedKt: 180,
      aglFt: 8000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(0); // 0.9 s dwell
    state = inf.update(frame(4100, {
      groundSpeedKt: 180,
      aglFt: 8000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.flapConfig).toBe(2);
    state = inf.update(frame(5100, { groundSpeedKt: 180, aglFt: 8000, verticalSpeedFpm: -1000 }));
    expect(state.flapConfig).toBe(2);
  });
});

describe('A320Inference — loss, reset, duplicate timestamps and gating', () => {
  it('resets on GPS loss and requires 2 s fresh confirmation + 1 s dwell after reacquisition', () => {
    const inf = new A320Inference();
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.phase).toBe('descent');
    expect(state.flapConfig).toBe(2);
    expect(state.active).toBe(true);

    state = inf.update(frame(3100, {
      gpsFresh: false,
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state).toEqual({
      phase: 'unavailable',
      flapConfig: 0,
      active: false,
      onePlusF: false,
      approach: false,
      scheduleTarget: 0,
      smoothedSpeedKt: null,
      speedMarkers: [],
    });

    state = feed(inf, 3200, 5100, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.phase).toBe('unavailable');
    expect(state.active).toBe(false);
    expect(state.flapConfig).toBe(0);
    expect(state.speedMarkers).toEqual([]);

    state = inf.update(frame(5200, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(true);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(2);

    state = feed(inf, 5300, 6100, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(0);
    state = inf.update(frame(6200, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.flapConfig).toBe(2);
  });

  it('reset() clears clock, EMA, config and markers; the next frame starts a new confirmation window', () => {
    const inf = new A320Inference();
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(2);
    inf.reset();
    expect(inf.snapshot()).toEqual({
      phase: 'unavailable',
      flapConfig: 0,
      active: false,
      onePlusF: false,
      approach: false,
      scheduleTarget: 0,
      smoothedSpeedKt: null,
      speedMarkers: [],
    });

    state = feed(inf, 10000, 11900, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.phase).toBe('unavailable');
    expect(state.active).toBe(false);
    expect(state.speedMarkers).toEqual([]);
    state = inf.update(frame(12000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.phase).toBe('descent');
    expect(state.active).toBe(true);
    expect(state.flapConfig).toBe(0);
    expect(state.scheduleTarget).toBe(2);
    state = feed(inf, 12100, 12900, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(0);
    state = inf.update(frame(13000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.flapConfig).toBe(2);
  });

  it('ignores duplicate or out-of-order frame timestamps (EMA, dwell and ground timers do not advance)', () => {
    const inf = new A320Inference();
    let state = feed(inf, 0, 2000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.scheduleTarget).toBe(2);
    expect(state.flapConfig).toBe(0);
    const before = inf.snapshot();

    const duplicate = inf.update(frame(2000, {
      groundSpeedKt: 120,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    const outOfOrder = inf.update(frame(1900, {
      groundSpeedKt: 120,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(duplicate).toEqual(before);
    expect(outOfOrder).toEqual(before);
    expect(duplicate.smoothedSpeedKt).toBeCloseTo(180, 9);

    // The pending dwell still commits at the original 1 s boundary (2000 + 1000).
    state = feed(inf, 2100, 2900, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(0);
    state = inf.update(frame(3000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.flapConfig).toBe(2);

    // GPS loss is never ignored, even at an equal/older timestamp.
    state = inf.update(frame(3000, {
      gpsFresh: false,
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.phase).toBe('unavailable');
    expect(state.flapConfig).toBe(0);
    expect(state.active).toBe(false);
    expect(state.speedMarkers).toEqual([]);
  });
});

describe('A320Inference — speed markers', () => {
  it('emits VLS/VFE/VMAX (correct next-config VFE, no VFE at 4) and never demo-only markers', () => {
    const cases: Array<[number, FlapConfig, number]> = [
      [210, 0, 230],
      [190, 1, 200],
      [175, 2, 185.1],
      [155, 3, 177.1],
      [150, 4, Number.NaN],
    ];
    for (const [speedKt, config, vfe] of cases) {
      const state = stateAt(speedKt, 3000, -1000);
      expect(state.phase).toBe('descent');
      expect(state.active).toBe(true);
      expect(state.approach).toBe(false);
      const markers = state.speedMarkers;
      expect(markers).toEqual(expectedMarkers(config, false));
      expect(markers.find((m) => m.kind === 'vls')?.valueKt).toBe(A320_VLS_KT[config]);
      expect(markers.find((m) => m.kind === 'vmax')?.valueKt).toBe(vmaxKt(config));
      const vfeMarker = markers.find((m) => m.kind === 'vfe');
      if (config < 4) expect(vfeMarker?.valueKt).toBe(vfe);
      else expect(vfeMarker).toBeUndefined();
      expect(markers.find((m) => m.kind === 'vapp')).toBeUndefined();
      // Explicitly no demo/procedure-only markers or target speed.
      expect(markers.some((m) => ['f', 's', 'greenDot', 'v1', 'vr', 'v2'].includes(m.kind))).toBe(
        false,
      );
    }
    // The old FlapInfo MinimumSpeed table is not used for VLS.
    expect(stateAt(210, 3000, -1000).speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBe(
      185.6,
    );
    expect(stateAt(150, 3000, -1000).speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBe(
      129.7,
    );
  });

  it('shows VAPP 135 in approach for every configuration 0..4, including clean and full flaps', () => {
    const cases: Array<[number, FlapConfig]> = [
      [210, 0],
      [190, 1],
      [175, 2],
      [155, 3],
      [150, 4],
    ];
    for (const [speedKt, config] of cases) {
      const state = stateAt(speedKt, 2000, -1000);
      expect(state.phase).toBe('descent');
      expect(state.active).toBe(true);
      expect(state.approach).toBe(true);
      expect(state.flapConfig).toBe(config);
      expect(state.speedMarkers).toEqual(expectedMarkers(config, true));
      const vapp = state.speedMarkers.find((m) => m.kind === 'vapp');
      expect(vapp).toEqual({ kind: 'vapp', valueKt: A320_VAPP_KT });
      expect(vapp?.valueKt).toBe(135);
      for (const marker of state.speedMarkers) {
        expect(['vls', 'vfe', 'vmax', 'vapp']).toContain(marker.kind);
      }
    }
    // Clean config in approach: VLS 185.6, VMAX 350.1, VFE next 230, VAPP 135.
    expect(stateAt(210, 2000, -1000).speedMarkers).toEqual([
      { kind: 'vls', valueKt: 185.6 },
      { kind: 'vmax', valueKt: 350.1 },
      { kind: 'vfe', valueKt: 230 },
      { kind: 'vapp', valueKt: 135 },
    ]);
    // Full flaps: no VFE, but VAPP is present.
    expect(stateAt(150, 2000, -1000).speedMarkers).toEqual([
      { kind: 'vls', valueKt: 129.7 },
      { kind: 'vmax', valueKt: 177.1 },
      { kind: 'vapp', valueKt: 135 },
    ]);
  });

  it('does not show VAPP while climbing even at low AGL, or when AGL is above the approach threshold', () => {
    const climb = stateAt(155, 2000, 800);
    expect(climb.phase).toBe('climb');
    expect(climb.active).toBe(true);
    expect(climb.approach).toBe(false);
    expect(climb.speedMarkers.find((m) => m.kind === 'vapp')).toBeUndefined();
    expect(climb.onePlusF).toBe(true);
    expect(climb.speedMarkers).toEqual(expectedMarkers(1, false, true));

    const levelLow = stateAt(155, 2000, null);
    expect(levelLow.phase).toBe('level');
    expect(levelLow.active).toBe(true);
    expect(levelLow.approach).toBe(true);
    expect(levelLow.speedMarkers.find((m) => m.kind === 'vapp')).toEqual({
      kind: 'vapp',
      valueKt: 135,
    });

    const at3000 = stateAt(155, 3000, -1000);
    expect(at3000.approach).toBe(false);
    expect(at3000.speedMarkers.find((m) => m.kind === 'vapp')).toBeUndefined();
  });

  it('uses AGL 2500 ft as the approach boundary (2500 included, above excluded)', () => {
    const included = stateAt(180, 2500, -1000);
    expect(included.active).toBe(true);
    expect(included.approach).toBe(true);
    expect(included.speedMarkers.find((m) => m.kind === 'vapp')?.valueKt).toBe(135);
    const excluded = stateAt(180, 2500.1, -1000);
    expect(excluded.active).toBe(true);
    expect(excluded.approach).toBe(false);
    expect(excluded.speedMarkers.find((m) => m.kind === 'vapp')).toBeUndefined();
    expect(excluded.speedMarkers).toEqual(expectedMarkers(2, false));
  });

  it('adds/removes VAPP and markers as approach/activity changes without changing configured aircraft modes', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expectMarkers(state, 2, false);

    state = feed(inf, 3100, 3200, {
      groundSpeedKt: 180,
      aglFt: 2000,
      verticalSpeedFpm: -1000,
    });
    expectMarkers(state, 2, true);
    expect(state.speedMarkers.find((m) => m.kind === 'vapp')?.valueKt).toBe(135);

    state = feed(inf, 3300, 3400, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expectMarkers(state, 2, false);
    expect(state.speedMarkers.find((m) => m.kind === 'vapp')).toBeUndefined();

    state = feed(inf, 3500, 3600, {
      groundSpeedKt: 180,
      aglFt: 12000,
      verticalSpeedFpm: -1000,
    });
    expect(state.active).toBe(false);
    expect(state.approach).toBe(false);
    expect(state.speedMarkers).toEqual([]);
  });

  it('snapshot() is side-effect free and returns a fresh markers array', () => {
    const inf = new A320Inference({ smoothingTauS: 0 });
    const state = feed(inf, 0, 3000, {
      groundSpeedKt: 180,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.active).toBe(true);
    const first = inf.snapshot();
    first.speedMarkers.pop();
    const second = inf.snapshot();
    expect(second.speedMarkers).toEqual(expectedMarkers(2, false));
    expect(second.flapConfig).toBe(2);
    expect(second.phase).toBe('descent');
    expect(second.active).toBe(true);
    expect(second.approach).toBe(false);
  });
});

describe('A320Inference — options and default tables', () => {
  it('can opt into the OptimumSpeed-derived threshold table without changing marker formulas', () => {
    const inf = new A320Inference({
      smoothingTauS: 0,
      extensionSpeedsKt: FLAP_EXTENSION_SPEEDS_MODEL_KT,
    });
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 145,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(3); // 145 kt: model table [200,180,150,140] -> 3
    expect(state.speedMarkers).toEqual(expectedMarkers(3, false));

    state = feed(inf, 3100, 3600, {
      groundSpeedKt: 140,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    });
    expect(state.flapConfig).toBe(3); // target 4 pending since 3100
    state = inf.update(frame(4100, {
      groundSpeedKt: 140,
      aglFt: 3000,
      verticalSpeedFpm: -1000,
    }));
    expect(state.flapConfig).toBe(4);
    expect(state.speedMarkers).toEqual([
      { kind: 'vls', valueKt: 129.7 },
      { kind: 'vmax', valueKt: 177.1 },
    ]);
  });

  it('honours custom ground/approach/AGL options', () => {
    const inf = new A320Inference({
      smoothingTauS: 0,
      approachMaxAglFt: 1500,
      maxExtensionAglFt: 5000,
    });
    let state = feed(inf, 0, 3000, {
      groundSpeedKt: 180,
      aglFt: 2000,
      verticalSpeedFpm: -1000,
    });
    expect(state.active).toBe(true);
    expect(state.approach).toBe(false); // above custom 1500 ft approach threshold
    expect(state.speedMarkers.find((m) => m.kind === 'vapp')).toBeUndefined();
    expect(state.flapConfig).toBe(2);

    state = feed(inf, 3100, 3200, {
      groundSpeedKt: 180,
      aglFt: 1500,
      verticalSpeedFpm: -1000,
    });
    expect(state.approach).toBe(true);

    state = feed(inf, 3300, 3400, {
      groundSpeedKt: 180,
      aglFt: 6000,
      verticalSpeedFpm: -1000,
    });
    expect(state.active).toBe(false); // above custom 5000 ft max extension/display gate
  });
});
