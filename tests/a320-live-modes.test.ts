import { describe, expect, it } from 'vitest';
import {
  A320LiveModes,
  A320_LIVE_MODE_DEFAULTS,
  type A320LiveModesInput,
  type A320LiveModesState,
} from '../src/live/a320-modes';

function inp(overrides: Partial<A320LiveModesInput> = {}): A320LiveModesInput {
  return {
    nowMs: 0,
    gpsFresh: true,
    hadGps: true,
    groundSpeedKt: 0,
    aglFt: 0,
    verticalSpeedFpm: 0,
    altitudeFt: 0,
    selectedAltitudeFt: 3000,
    ...overrides,
  };
}

function texts(state: A320LiveModesState): string[][] {
  return state.fma.map((column) => column.map((line) => line.text));
}

function line(state: A320LiveModesState, col: number, index = 0) {
  return state.fma[col][index];
}

/** A fresh state machine that has climbed and entered SPEED / ALT*. */
function modesInAltitude(): A320LiveModes {
  const modes = new A320LiveModes();
  modes.update(inp({ nowMs: 0, groundSpeedKt: 10 }));
  modes.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
  modes.update(inp({ nowMs: 2000, groundSpeedKt: 140, aglFt: 100, verticalSpeedFpm: 900 }));
  modes.update(inp({ nowMs: 3000, groundSpeedKt: 150, aglFt: 320, verticalSpeedFpm: 900 }));
  modes.update(inp({ nowMs: 4000, groundSpeedKt: 160, aglFt: 1000, verticalSpeedFpm: 900 }));
  modes.update(
    inp({ nowMs: 5000, groundSpeedKt: 200, aglFt: 1600, altitudeFt: 2000, selectedAltitudeFt: 3000, verticalSpeedFpm: 900 }),
  );
  modes.update(
    inp({ nowMs: 6000, groundSpeedKt: 200, aglFt: 2500, altitudeFt: 2500, selectedAltitudeFt: 30000, verticalSpeedFpm: -800 }),
  );
  return modes;
}

describe('A320LiveModes — pre-flight and takeoff roll', () => {
  it('ground: ALT armed and 1 FD 2 only, no A/THR, no FD bar, target 150', () => {
    const modes = new A320LiveModes();
    const state = modes.update(inp({ nowMs: 1000 }));
    expect(state.phase).toBe('ground');
    expect(texts(state)).toEqual([[], ['', 'ALT'], [], [], ['1 FD 2']]);
    expect(line(state, 1, 1)).toEqual({ text: 'ALT', color: 'blue', armed: true });
    expect(line(state, 4, 0)).toEqual({ text: '1 FD 2', color: 'white' });
    expect(line(state, 4, 1)).toBeUndefined();
    expect(state.targetSpeedKt).toBe(150);
    expect(state.flightDirector).toBeNull();

    // Taxi speed alone is still ground.  Below the 20 kt takeoff threshold a
    // brief acceleration does not start the roll either.
    expect(modes.update(inp({ nowMs: 2000, groundSpeedKt: 15 })).phase).toBe('ground');
    expect(modes.update(inp({ nowMs: 3000, groundSpeedKt: 19 })).phase).toBe('ground');
    expect(modes.update(inp({ nowMs: 4000, groundSpeedKt: 19 })).phase).toBe('ground');
  });

  it('a slow taxi acceleration above 20 kt stays ground until the fallback speed', () => {
    const modes = new A320LiveModes();
    let s = modes.update(inp({ nowMs: 0, groundSpeedKt: 0 }));
    for (let nowMs = 1000; nowMs <= 21000; nowMs += 1000) {
      // ~2 kt/s is a slow taxi, not a takeoff roll.
      s = modes.update(inp({ nowMs, groundSpeedKt: 2 * (nowMs / 1000) }));
      expect(s.phase).toBe('ground');
    }
    expect(s.phase).toBe('ground');
    // Holding 43–44 kt (without the fallback threshold) still stays ground.
    s = modes.update(inp({ nowMs: 23000, groundSpeedKt: 43 }));
    expect(s.phase).toBe('ground');
    s = modes.update(inp({ nowMs: 25000, groundSpeedKt: 44 }));
    expect(s.phase).toBe('ground');
    // The 45 kt fallback still catches a mid-roll app open with no ramp.
    s = modes.update(inp({ nowMs: 26000, groundSpeedKt: 46 }));
    expect(s.phase).toBe('takeoff_roll');
  });

  it('a brisk acceleration enters takeoff roll at 20–25 kt, with MAN TOGA/SRS/RWY, boxes and FD 12°', () => {
    const modes = new A320LiveModes();
    modes.update(inp({ nowMs: 0, groundSpeedKt: 0 }));
    expect(modes.update(inp({ nowMs: 500, groundSpeedKt: 8 })).phase).toBe('ground');
    expect(modes.update(inp({ nowMs: 1000, groundSpeedKt: 16 })).phase).toBe('ground');
    let state = modes.update(inp({ nowMs: 1500, groundSpeedKt: 24 }));
    expect(state.phase).toBe('takeoff_roll');
    expect(texts(state)[0]).toEqual(['MAN TOGA']);
    expect(state.flightDirector).toEqual({ pitchDeg: 12, rollDeg: 0 });
    // The old 30 kt trigger is no longer required.
    state = modes.update(inp({ nowMs: 2000, groundSpeedKt: 32 }));
    expect(state.phase).toBe('takeoff_roll');

    // Now exercise the full FMA and the 5 s boxes from a fresh brisk roll.
    const fmaModes = new A320LiveModes();
    fmaModes.update(inp({ nowMs: 0, groundSpeedKt: 0 }));
    const entered = fmaModes.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
    expect(entered.phase).toBe('takeoff_roll');
    expect(texts(entered)).toEqual([
      ['MAN TOGA'],
      ['SRS', 'ALT'],
      ['RWY'],
      [],
      ['1 FD 2', 'A/THR'],
    ]);
    expect(line(entered, 0, 0)).toEqual({ text: 'MAN TOGA', color: 'white', boxed: true });
    expect(line(entered, 1, 0)).toEqual({ text: 'SRS', color: 'green', boxed: true });
    expect(line(entered, 1, 1)).toEqual({ text: 'ALT', color: 'blue', armed: true });
    expect(line(entered, 2, 0)).toEqual({ text: 'RWY', color: 'green', boxed: true });
    expect(line(entered, 4, 1)).toEqual({ text: 'A/THR', color: 'blue', armed: true });
    expect(entered.targetSpeedKt).toBe(A320_LIVE_MODE_DEFAULTS.takeoffTargetSpeedKt);

    // New-mode white boxes last 5 s (Aerofly event_pulse), while MAN TOGA
    // keeps its box.  Check just before and at the boundary.
    let later = fmaModes.update(inp({ nowMs: 5999, groundSpeedKt: 140, aglFt: 0, verticalSpeedFpm: 0 }));
    expect(later.phase).toBe('takeoff_roll');
    expect(line(later, 1, 0).boxed).toBe(true);
    expect(line(later, 2, 0).boxed).toBe(true);
    later = fmaModes.update(inp({ nowMs: 6000, groundSpeedKt: 140, aglFt: 0, verticalSpeedFpm: 0 }));
    expect(later.phase).toBe('takeoff_roll');
    expect(line(later, 0, 0).boxed).toBe(true);
    expect(line(later, 1, 0).boxed).toBeUndefined();
    expect(line(later, 2, 0).boxed).toBeUndefined();
  });

  it('does not ground-reset an accelerating takeoff that is still below 40 kt', () => {
    const modes = new A320LiveModes();
    modes.update(inp({ nowMs: 0, groundSpeedKt: 0 }));
    let s = modes.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
    expect(s.phase).toBe('takeoff_roll');
    // A slow-ish acceleration keeps GS at or below 40 kt for more than the
    // 2 s ground-reset dwell.  The old shared reset rule would flip to
    // ground here; the accelerating takeoff must remain in takeoff_roll.
    for (const [nowMs, groundSpeedKt] of [
      [2000, 36],
      [3000, 37],
      [4000, 38],
      [5000, 39],
      [6000, 40],
      [7000, 41],
      [8000, 44],
    ]) {
      s = modes.update(inp({ nowMs, groundSpeedKt, aglFt: 0 }));
      expect(s.phase, `GS ${groundSpeedKt} at ${nowMs} ms`).toBe('takeoff_roll');
    }
    expect(texts(s)[0]).toEqual(['MAN TOGA']);

    // A rejected takeoff decelerates: the exemption drops away and the
    // normal AGL<=40 / GS<=40 for 2 s rule still resets to ground.
    const rejected = new A320LiveModes();
    rejected.update(inp({ nowMs: 0, groundSpeedKt: 0 }));
    rejected.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
    rejected.update(inp({ nowMs: 2000, groundSpeedKt: 30 }));
    rejected.update(inp({ nowMs: 3000, groundSpeedKt: 25 }));
    rejected.update(inp({ nowMs: 4000, groundSpeedKt: 20 }));
    s = rejected.update(inp({ nowMs: 5000, groundSpeedKt: 15 }));
    expect(s.phase).toBe('ground');
  });
});

describe('A320LiveModes — liftoff and climb sequence', () => {
  it('liftoff requires 40 ft AGL plus positive V/S for 1 s, then shows HDG', () => {
    const modes = new A320LiveModes();
    modes.update(inp({ nowMs: 0, groundSpeedKt: 10 }));
    modes.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
    // AGL 39 is below the threshold, even with a climb rate.
    let s = modes.update(inp({ nowMs: 2000, groundSpeedKt: 140, aglFt: 39, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('takeoff_roll');
    // AGL 40 with negative V/S is not a liftoff.
    s = modes.update(inp({ nowMs: 3000, groundSpeedKt: 140, aglFt: 45, verticalSpeedFpm: -50 }));
    expect(s.phase).toBe('takeoff_roll');
    // Positive V/S and AGL ≥ 40 starts the dwell.
    s = modes.update(inp({ nowMs: 4000, groundSpeedKt: 140, aglFt: 45, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('takeoff_roll');
    s = modes.update(inp({ nowMs: 4999, groundSpeedKt: 140, aglFt: 45, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('takeoff_roll');
    s = modes.update(inp({ nowMs: 5000, groundSpeedKt: 140, aglFt: 45, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('initial_climb');
    expect(texts(s)).toEqual([
      ['MAN TOGA'],
      ['SRS', 'ALT'],
      ['HDG'],
      [],
      ['1 FD 2', 'A/THR'],
    ]);
    expect(line(s, 2, 0)).toEqual({ text: 'HDG', color: 'green', boxed: true });
    expect(line(s, 4, 1)).toEqual({ text: 'A/THR', color: 'blue', armed: true });
    expect(s.flightDirector).toEqual({ pitchDeg: 15, rollDeg: 0 });
    expect(s.targetSpeedKt).toBe(150);

    // Box expires 5 s after liftoff.
    s = modes.update(inp({ nowMs: 10000, groundSpeedKt: 150, aglFt: 120, verticalSpeedFpm: 900 }));
    expect(line(s, 2, 0).boxed).toBeUndefined();
    expect(s.phase).toBe('initial_climb');
  });

  it('THR CLB replaces MAN TOGA at 320 ft AGL; A/THR turns white', () => {
    const modes = new A320LiveModes();
    modes.update(inp({ nowMs: 0, groundSpeedKt: 10 }));
    modes.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
    modes.update(inp({ nowMs: 2000, groundSpeedKt: 140, aglFt: 100, verticalSpeedFpm: 900 }));
    expect(modes.update(inp({ nowMs: 3000, groundSpeedKt: 150, aglFt: 319, verticalSpeedFpm: 900 })).phase).toBe(
      'initial_climb',
    );
    let s = modes.update(inp({ nowMs: 3500, groundSpeedKt: 150, aglFt: 320, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('thrust_reduction');
    expect(texts(s)).toEqual([
      ['THR CLB'],
      ['SRS', 'ALT'],
      ['HDG'],
      [],
      ['1 FD 2', 'A/THR'],
    ]);
    expect(line(s, 0, 0)).toEqual({ text: 'THR CLB', color: 'green', boxed: true });
    expect(line(s, 4, 1)).toEqual({ text: 'A/THR', color: 'white', boxed: true });
    expect(line(s, 1, 1)).toEqual({ text: 'ALT', color: 'blue', armed: true });
    expect(s.flightDirector).toEqual({ pitchDeg: 15, rollDeg: 0 });
    expect(s.targetSpeedKt).toBe(150);
    // THR CLB box expires after 5 s.
    s = modes.update(inp({ nowMs: 8500, groundSpeedKt: 160, aglFt: 400, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('thrust_reduction');
    expect(line(s, 0, 0).boxed).toBeUndefined();
    expect(line(s, 0, 0).text).toBe('THR CLB');
    // 4 s after THR CLB, AP1 appears with its own 5 s box; by 8.5 s the A/THR
    // box has expired but AP1's box is still active.
    expect(texts(s)[4]).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(line(s, 4, 0)).toEqual({ text: 'AP1', color: 'white', boxed: true });
    expect(line(s, 4, 2)).toEqual({ text: 'A/THR', color: 'white' });
  });

  it('CLB replaces SRS at 1000 ft AGL and raises FD pitch 10° / target 209 kt', () => {
    const modes = new A320LiveModes();
    modes.update(inp({ nowMs: 0, groundSpeedKt: 10 }));
    modes.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
    modes.update(inp({ nowMs: 2000, groundSpeedKt: 140, aglFt: 100, verticalSpeedFpm: 900 }));
    modes.update(inp({ nowMs: 3000, groundSpeedKt: 150, aglFt: 320, verticalSpeedFpm: 900 }));
    expect(modes.update(inp({ nowMs: 4000, groundSpeedKt: 160, aglFt: 999, verticalSpeedFpm: 900 })).phase).toBe(
      'thrust_reduction',
    );
    let s = modes.update(inp({ nowMs: 4500, groundSpeedKt: 160, aglFt: 1000, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('climb');
    expect(texts(s)).toEqual([
      ['THR CLB'],
      ['CLB', 'ALT'],
      ['HDG'],
      [],
      ['AP1', '1 FD 2', 'A/THR'],
    ]);
    expect(line(s, 1, 0)).toEqual({ text: 'CLB', color: 'green', boxed: true });
    expect(line(s, 1, 1)).toEqual({ text: 'ALT', color: 'blue', armed: true });
    expect(line(s, 0, 0)).toEqual({ text: 'THR CLB', color: 'green', boxed: true });
    expect(line(s, 4, 0)).toEqual({ text: 'AP1', color: 'white', boxed: true });
    expect(s.flightDirector).toEqual({ pitchDeg: 10, rollDeg: 0 });
    expect(s.targetSpeedKt).toBe(209);

    // CLB box also expires after 5 s.
    s = modes.update(inp({ nowMs: 9500, groundSpeedKt: 200, aglFt: 2500, verticalSpeedFpm: 1500 }));
    expect(s.phase).toBe('climb');
    expect(line(s, 1, 0).boxed).toBeUndefined();
  });
});

describe('A320LiveModes — altitude transition, stale data and reset', () => {
  function getClimb(): A320LiveModes {
    const modes = new A320LiveModes();
    modes.update(inp({ nowMs: 0, groundSpeedKt: 10 }));
    modes.update(inp({ nowMs: 1000, groundSpeedKt: 35 }));
    modes.update(inp({ nowMs: 2000, groundSpeedKt: 140, aglFt: 100, verticalSpeedFpm: 900 }));
    modes.update(inp({ nowMs: 3000, groundSpeedKt: 150, aglFt: 320, verticalSpeedFpm: 900 }));
    modes.update(inp({ nowMs: 4000, groundSpeedKt: 160, aglFt: 1000, verticalSpeedFpm: 900 }));
    return modes;
  }

  it('SPEED / ALT* appears inside the 1000 ft capture window and then holds', () => {
    const modes = getClimb();
    let s = modes.update(inp({ nowMs: 5000, groundSpeedKt: 200, aglFt: 1500, altitudeFt: 1999, selectedAltitudeFt: 3000, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('climb');
    s = modes.update(inp({ nowMs: 5500, groundSpeedKt: 200, aglFt: 1600, altitudeFt: 2000, selectedAltitudeFt: 3000, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('altitude');
    expect(texts(s)).toEqual([
      ['SPEED'],
      ['ALT*'],
      ['HDG'],
      [],
      ['AP1', '1 FD 2', 'A/THR'],
    ]);
    expect(line(s, 0, 0)).toEqual({ text: 'SPEED', color: 'green', boxed: true });
    expect(line(s, 1, 0)).toEqual({ text: 'ALT*', color: 'green', boxed: true });
    expect(line(s, 2, 0)).toEqual({ text: 'HDG', color: 'green', boxed: true });
    expect(line(s, 4, 0)).toEqual({ text: 'AP1', color: 'white', boxed: true });
    expect(s.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
    expect(s.targetSpeedKt).toBe(209);
    // Both new-mode boxes expire after 5 s.
    s = modes.update(inp({ nowMs: 10500, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }));
    expect(s.phase).toBe('altitude');
    expect(line(s, 0, 0).boxed).toBeUndefined();
    expect(line(s, 1, 0).boxed).toBeUndefined();
  });

  it('a sustained descent shows SPEED / DES while a level-off shows SPEED / ALT*', () => {
    const modes = getClimb();
    // No capture window here: alt 5000, selected 30000.
    let s = modes.update(inp({ nowMs: 5000, groundSpeedKt: 250, aglFt: 5000, altitudeFt: 5000, selectedAltitudeFt: 30000, verticalSpeedFpm: -100 }));
    expect(s.phase).toBe('climb');
    s = modes.update(inp({ nowMs: 5500, groundSpeedKt: 250, aglFt: 5000, altitudeFt: 5000, selectedAltitudeFt: 30000, verticalSpeedFpm: -400 }));
    expect(s.phase).toBe('climb');
    s = modes.update(inp({ nowMs: 6500, groundSpeedKt: 250, aglFt: 4950, altitudeFt: 4950, selectedAltitudeFt: 30000, verticalSpeedFpm: -400 }));
    expect(s.phase).toBe('descent');
    expect(texts(s)[0]).toEqual(['SPEED']);
    expect(texts(s)[1]).toEqual(['DES']);
    expect(line(s, 0, 0)).toEqual({ text: 'SPEED', color: 'green', boxed: true });
    expect(line(s, 1, 0)).toEqual({ text: 'DES', color: 'green', boxed: true });
    expect(s.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
    expect(s.targetSpeedKt).toBe(209);

    const leveling = getClimb();
    leveling.update(inp({ nowMs: 5000, groundSpeedKt: 250, aglFt: 5000, altitudeFt: 5000, selectedAltitudeFt: 30000, verticalSpeedFpm: 50 }));
    let l = leveling.update(inp({ nowMs: 7400, groundSpeedKt: 250, aglFt: 5000, altitudeFt: 5000, selectedAltitudeFt: 30000, verticalSpeedFpm: 50 }));
    expect(l.phase).toBe('climb');
    l = leveling.update(inp({ nowMs: 7500, groundSpeedKt: 250, aglFt: 5000, altitudeFt: 5000, selectedAltitudeFt: 30000, verticalSpeedFpm: 50 }));
    expect(l.phase).toBe('altitude');
  });

  it('descending from far above a lower selected altitude shows DES instead of staying in ALT*', () => {
    const modes = new A320LiveModes();
    let s = modes.update(
      inp({
        nowMs: 1000,
        groundSpeedKt: 250,
        aglFt: 1250,
        altitudeFt: 1250,
        selectedAltitudeFt: 200,
        verticalSpeedFpm: -800,
      }),
    );
    expect(s.phase).toBe('altitude');
    expect(texts(s)[1]).toEqual(['ALT*']);
    // 1250 ft is more than 1000 ft above the selected 200 ft, so this is a
    // managed descent (the opening first frame is still altitude capture).
    s = modes.update(
      inp({
        nowMs: 2000,
        groundSpeedKt: 250,
        aglFt: 1250,
        altitudeFt: 1250,
        selectedAltitudeFt: 200,
        verticalSpeedFpm: -800,
      }),
    );
    expect(s.phase).toBe('descent');
    expect(texts(s)).toEqual([
      ['SPEED'],
      ['DES'],
      ['HDG'],
      [],
      ['AP1', '1 FD 2', 'A/THR'],
    ]);
  });

  it('shows ALT (not ALT CRZ) after a low-level capture, with a 5 s box, and switches to DES on sustained descent', () => {
    const modes = getClimb();
    let s = modes.update(
      inp({ nowMs: 5000, groundSpeedKt: 200, aglFt: 1600, altitudeFt: 2000, selectedAltitudeFt: 3000, verticalSpeedFpm: 900 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0).text).toBe('ALT*');
    // At the selected altitude but still descending fast: still ALT*.
    s = modes.update(
      inp({ nowMs: 5500, groundSpeedKt: 200, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 900 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT*');
    // Stable at selected altitude starts the capture dwell at 6.0 s.  The
    // first 1 s is still ALT*, then it becomes ALT with the new-mode box.
    s = modes.update(
      inp({ nowMs: 6000, groundSpeedKt: 200, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT*');
    s = modes.update(
      inp({ nowMs: 6999, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT*');
    s = modes.update(
      inp({ nowMs: 7000, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
    expect(s.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
    // The ALT box lasts 5 s.  At this low selected altitude it stays ALT and
    // never becomes ALT CRZ, even after a long stable period.
    s = modes.update(
      inp({ nowMs: 11999, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
    s = modes.update(
      inp({ nowMs: 12000, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green' });
    s = modes.update(
      inp({ nowMs: 30000, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green' });

    // A first descending frame stays ALT; a transient V/S excursion must not
    // flash ALT*.  After 1 s of sustained descent, SPEED / DES replaces ALT.
    s = modes.update(
      inp({ nowMs: 31000, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 2900, selectedAltitudeFt: 3000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0).text).toBe('ALT');
    s = modes.update(
      inp({ nowMs: 31999, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 2850, selectedAltitudeFt: 3000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0).text).toBe('ALT');
    s = modes.update(
      inp({ nowMs: 32000, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 2800, selectedAltitudeFt: 3000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('descent');
    expect(texts(s)).toEqual([
      ['SPEED'],
      ['DES'],
      ['HDG'],
      [],
      ['AP1', '1 FD 2', 'A/THR'],
    ]);
    expect(line(s, 0, 0)).toEqual({ text: 'SPEED', color: 'green', boxed: true });
    expect(line(s, 1, 0)).toEqual({ text: 'DES', color: 'green', boxed: true });

    // Leveling off at the selected low altitude returns through ALT*, then
    // re-captures ALT.  It still stays ALT, not ALT CRZ.
    s = modes.update(
      inp({ nowMs: 33000, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(s.phase).toBe('descent');
    s = modes.update(
      inp({ nowMs: 34500, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(s.phase).toBe('descent');
    s = modes.update(
      inp({ nowMs: 35500, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0)).toEqual({ text: 'ALT*', color: 'green', boxed: true });
    s = modes.update(
      inp({ nowMs: 36500, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT*');
    s = modes.update(
      inp({ nowMs: 37500, groundSpeedKt: 210, aglFt: 2000, altitudeFt: 3000, selectedAltitudeFt: 3000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
  });

  it('shows ALT then ALT CRZ at a high-altitude cruise level-off, then DES when a sustained descent starts', () => {
    const modes = getClimb();
    let s = modes.update(
      inp({ nowMs: 5000, groundSpeedKt: 200, aglFt: 14500, altitudeFt: 14500, selectedAltitudeFt: 15000, verticalSpeedFpm: 900 }),
    );
    expect(s.phase).toBe('altitude');
    // Stable at 15000 ft from 6.0 s: ALT appears at 7.0 s and its 3 s cruise
    // dwell yields ALT CRZ at 10.0 s.
    s = modes.update(
      inp({ nowMs: 6000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT*');
    s = modes.update(
      inp({ nowMs: 7000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
    s = modes.update(
      inp({ nowMs: 8000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
    s = modes.update(
      inp({ nowMs: 9999, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
    s = modes.update(
      inp({ nowMs: 10000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT CRZ', color: 'green' });
    // Starting a descent holds ALT CRZ through the confirmation dwell, then
    // changes to SPEED / DES rather than flashing ALT*.
    s = modes.update(
      inp({ nowMs: 12000, groundSpeedKt: 210, aglFt: 14900, altitudeFt: 14900, selectedAltitudeFt: 15000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0).text).toBe('ALT CRZ');
    s = modes.update(
      inp({ nowMs: 13000, groundSpeedKt: 210, aglFt: 14800, altitudeFt: 14800, selectedAltitudeFt: 15000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('descent');
    expect(texts(s)).toEqual([
      ['SPEED'],
      ['DES'],
      ['HDG'],
      [],
      ['AP1', '1 FD 2', 'A/THR'],
    ]);
    expect(line(s, 1, 0)).toEqual({ text: 'DES', color: 'green', boxed: true });
  });

  it('holds ALT CRZ through mild GPS altitude/V-S jitter and recaptures after leaving the hold band', () => {
    const modes = getClimb();
    // Reach altitude capture at 15000 ft selected.  Stability for 1 s yields
    // ALT at 7.0 s; the 3 s cruise dwell then yields ALT CRZ at 10.0 s.
    modes.update(
      inp({ nowMs: 5000, groundSpeedKt: 200, aglFt: 14500, altitudeFt: 14500, selectedAltitudeFt: 15000, verticalSpeedFpm: 900 }),
    );
    modes.update(
      inp({ nowMs: 6000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    let s = modes.update(
      inp({ nowMs: 7000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });

    // Small jitter while ALT is displayed must not reset the cruise dwell:
    // +50 ft/+400 fpm, then -50 ft/-450 fpm for less than the 1 s descent
    // confirmation, then back to the selected altitude.
    s = modes.update(
      inp({ nowMs: 8000, groundSpeedKt: 210, aglFt: 15050, altitudeFt: 15050, selectedAltitudeFt: 15000, verticalSpeedFpm: 400 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0).text).toBe('ALT');
    s = modes.update(
      inp({ nowMs: 9000, groundSpeedKt: 210, aglFt: 14950, altitudeFt: 14950, selectedAltitudeFt: 15000, verticalSpeedFpm: -450 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT');
    s = modes.update(
      inp({ nowMs: 9999, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
    s = modes.update(
      inp({ nowMs: 10000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT CRZ', color: 'green' });

    // Once ALT CRZ is displayed, +/-350 ft and up to +/-650 fpm jitter within
    // the hold band keeps ALT CRZ (no new mode box, no ALT* flash).  The
    // -650 fpm sample is shorter than the 1 s DES confirmation.
    s = modes.update(
      inp({ nowMs: 10500, groundSpeedKt: 210, aglFt: 15350, altitudeFt: 15350, selectedAltitudeFt: 15000, verticalSpeedFpm: 650 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT CRZ', color: 'green' });
    s = modes.update(
      inp({ nowMs: 11000, groundSpeedKt: 210, aglFt: 14650, altitudeFt: 14650, selectedAltitudeFt: 15000, verticalSpeedFpm: -650 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0)).toEqual({ text: 'ALT CRZ', color: 'green' });
    s = modes.update(
      inp({ nowMs: 12000, groundSpeedKt: 210, aglFt: 15400, altitudeFt: 15400, selectedAltitudeFt: 15000, verticalSpeedFpm: 800 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT CRZ', color: 'green' });

    // Leaving the +/-400 ft hold band drops to ALT* and clears cruise.
    s = modes.update(
      inp({ nowMs: 12500, groundSpeedKt: 210, aglFt: 15401, altitudeFt: 15401, selectedAltitudeFt: 15000, verticalSpeedFpm: 100 }),
    );
    expect(s.phase).toBe('altitude');
    expect(line(s, 1, 0).text).toBe('ALT*');
    expect(line(s, 1, 0).boxed).toBeUndefined();

    // Returning all the way inside the tight capture band re-runs the 1 s
    // capture dwell (ALT at 14.0 s) and the 3 s cruise dwell (CRZ at 17.0 s).
    s = modes.update(
      inp({ nowMs: 13000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT*');
    s = modes.update(
      inp({ nowMs: 14000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT', color: 'green', boxed: true });
    s = modes.update(
      inp({ nowMs: 15000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0).text).toBe('ALT');
    s = modes.update(
      inp({ nowMs: 17000, groundSpeedKt: 210, aglFt: 15000, altitudeFt: 15000, selectedAltitudeFt: 15000, verticalSpeedFpm: 0 }),
    );
    expect(line(s, 1, 0)).toEqual({ text: 'ALT CRZ', color: 'green' });
  });

  it('stale GPS clears modes, FD and target but preserves phase for a brief dropout', () => {
    const modes = getClimb();
    const lost = modes.update(inp({ nowMs: 5000, gpsFresh: false, hadGps: true, groundSpeedKt: null, aglFt: null, verticalSpeedFpm: null, altitudeFt: null }));
    expect(lost.phase).toBe('climb');
    expect(texts(lost)).toEqual([['GPS LOST'], ['GS ---'], ['HDG ---'], ['ALT ---'], ['RA ---']]);
    for (const col of lost.fma) {
      expect(col.every((entry) => entry.color === 'amber')).toBe(true);
    }
    expect(lost.flightDirector).toBeNull();
    expect(lost.targetSpeedKt).toBeNull();
    const never = new A320LiveModes().update(inp({ gpsFresh: false, hadGps: false, groundSpeedKt: null, aglFt: null, verticalSpeedFpm: null, altitudeFt: null }));
    expect(texts(never)[0]).toEqual(['GPS ---']);

    // Recovery returns to the inferred climb FMA.
    const recovered = modes.update(inp({ nowMs: 6000, groundSpeedKt: 160, aglFt: 1200, verticalSpeedFpm: 900, altitudeFt: 1200 }));
    expect(recovered.phase).toBe('climb');
    expect(texts(recovered)[0]).toEqual(['THR CLB']);
    expect(recovered.flightDirector).toEqual({ pitchDeg: 10, rollDeg: 0 });
    expect(recovered.targetSpeedKt).toBe(209);
  });

  it('touchdown resets after 2 s at AGL ≤ 40 ft and GS ≤ 40 kt, and re-arms takeoff below 12 kt', () => {
    const modes = getClimb();
    modes.update(inp({ nowMs: 5000, groundSpeedKt: 200, aglFt: 1600, altitudeFt: 2000, selectedAltitudeFt: 3000, verticalSpeedFpm: 900 }));
    let s = modes.update(inp({ nowMs: 5500, groundSpeedKt: 200, aglFt: 1600, altitudeFt: 2000, selectedAltitudeFt: 3000, verticalSpeedFpm: 900 }));
    expect(s.phase).toBe('altitude');
    // Low AGL at high speed must not reset.
    s = modes.update(inp({ nowMs: 6000, groundSpeedKt: 50, aglFt: 30, altitudeFt: 30, verticalSpeedFpm: 0 }));
    expect(s.phase).toBe('altitude');
    s = modes.update(inp({ nowMs: 7000, groundSpeedKt: 39, aglFt: 40, altitudeFt: 40, verticalSpeedFpm: 0 }));
    expect(s.phase).toBe('altitude');
    s = modes.update(inp({ nowMs: 8999, groundSpeedKt: 39, aglFt: 40, altitudeFt: 40, verticalSpeedFpm: 0 }));
    expect(s.phase).toBe('altitude');
    s = modes.update(inp({ nowMs: 9000, groundSpeedKt: 39, aglFt: 40, altitudeFt: 40, verticalSpeedFpm: 0 }));
    expect(s.phase).toBe('ground');
    expect(texts(s)).toEqual([[], ['', 'ALT'], [], [], ['1 FD 2']]);
    expect(s.targetSpeedKt).toBe(150);
    expect(s.flightDirector).toBeNull();

    // Disarmed at rollout speed; a new takeoff is not shown until the taxi
    // speed re-arms it.  A single stale speed sample is not enough: the new
    // time-window acceleration needs a believable ramp.
    s = modes.update(inp({ nowMs: 10000, groundSpeedKt: 35, aglFt: 0, altitudeFt: 0 }));
    expect(s.phase).toBe('ground');
    s = modes.update(inp({ nowMs: 11000, groundSpeedKt: 10, aglFt: 0, altitudeFt: 0 }));
    expect(s.phase).toBe('ground');
    s = modes.update(inp({ nowMs: 12000, groundSpeedKt: 35, aglFt: 0, altitudeFt: 0 }));
    expect(s.phase).toBe('ground');
    s = modes.update(inp({ nowMs: 12500, groundSpeedKt: 22, aglFt: 0, altitudeFt: 0 }));
    expect(s.phase).toBe('takeoff_roll');
  });

  it('opening the app while already airborne starts in a sensible climb stage without mode boxes', () => {
    const modes = new A320LiveModes();
    const s = modes.update(
      inp({ nowMs: 1000, groundSpeedKt: 250, aglFt: 5000, altitudeFt: 5000, selectedAltitudeFt: 30000, verticalSpeedFpm: 1000 }),
    );
    expect(s.phase).toBe('climb');
    expect(texts(s)).toEqual([[ 'THR CLB' ], [ 'CLB', 'ALT' ], [ 'HDG' ], [], [ 'AP1', '1 FD 2', 'A/THR' ]]);
    expect(line(s, 0, 0).boxed).toBeUndefined();
    expect(line(s, 1, 0).boxed).toBeUndefined();
    // Already inside the capture window: no box timers exist, and SPEED/ALT*
    // are shown as established modes.
    const capture = new A320LiveModes().update(
      inp({ nowMs: 1000, groundSpeedKt: 250, aglFt: 9500, altitudeFt: 9500, selectedAltitudeFt: 10000, verticalSpeedFpm: 1000 }),
    );
    expect(capture.phase).toBe('altitude');
    expect(texts(capture)[0]).toEqual(['SPEED']);
    expect(texts(capture)[1]).toEqual(['ALT*']);
    expect(texts(capture)[2]).toEqual(['HDG']);
    expect(texts(capture)[4]).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(line(capture, 0, 0).boxed).toBeUndefined();
    expect(line(capture, 1, 0).boxed).toBeUndefined();
  });
});

describe('A320LiveModes — inferred approach and landing presentation', () => {
  it('shows LAND below 400 ft descending, FLARE at 50 ft, ROLL OUT on touchdown, then ground', () => {
    const modes = modesInAltitude();
    let s = modes.update(
      inp({ nowMs: 7000, groundSpeedKt: 180, aglFt: 500, altitudeFt: 500, selectedAltitudeFt: 30000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('descent');
    expect(texts(s)[1]).toEqual(['DES']);

    // 400.1 ft is still SPEED / DES; 400.0 ft enters LAND.
    s = modes.update(
      inp({ nowMs: 7400, groundSpeedKt: 170, aglFt: 400.1, altitudeFt: 400.1, selectedAltitudeFt: 30000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('descent');
    s = modes.update(
      inp({ nowMs: 7500, groundSpeedKt: 170, aglFt: 400, altitudeFt: 400, selectedAltitudeFt: 30000, verticalSpeedFpm: -800 }),
    );
    expect(s.phase).toBe('landing');
    expect(texts(s)).toEqual([['SPEED'], ['LAND'], ['HDG'], [], ['AP1', '1 FD 2', 'A/THR']]);
    expect(line(s, 1, 0)).toEqual({ text: 'LAND', color: 'green', boxed: true });
    expect(line(s, 4, 2)).toEqual({ text: 'A/THR', color: 'white' });
    expect(s.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
    expect(s.targetSpeedKt).toBe(209);

    // LAND's new-mode box expires after 5 s, while still above 50 ft.
    s = modes.update(
      inp({ nowMs: 12499, groundSpeedKt: 150, aglFt: 200, altitudeFt: 200, selectedAltitudeFt: 30000, verticalSpeedFpm: -700 }),
    );
    expect(s.phase).toBe('landing');
    expect(line(s, 1, 0).boxed).toBe(true);
    s = modes.update(
      inp({ nowMs: 12500, groundSpeedKt: 150, aglFt: 200, altitudeFt: 200, selectedAltitudeFt: 30000, verticalSpeedFpm: -700 }),
    );
    expect(line(s, 1, 0).boxed).toBeUndefined();

    // FLARE at 50 ft; A/THR stays engaged (white).
    s = modes.update(
      inp({ nowMs: 13000, groundSpeedKt: 140, aglFt: 50, altitudeFt: 50, selectedAltitudeFt: 30000, verticalSpeedFpm: -500 }),
    );
    expect(s.phase).toBe('flare');
    expect(texts(s)).toEqual([['SPEED'], ['FLARE'], ['HDG'], [], ['AP1', '1 FD 2', 'A/THR']]);
    expect(line(s, 1, 0)).toEqual({ text: 'FLARE', color: 'green', boxed: true });

    // Touchdown at ~1 ft: vertical/thrust modes clear, ROLL OUT moves to the
    // lateral column; A/THR, FD and the target bug go away.
    s = modes.update(
      inp({ nowMs: 14000, groundSpeedKt: 136, aglFt: 1, altitudeFt: 250, selectedAltitudeFt: 5000, verticalSpeedFpm: -200 }),
    );
    expect(s.phase).toBe('rollout');
    expect(texts(s)).toEqual([[], [], ['ROLL OUT'], [], ['1 FD 2']]);
    expect(line(s, 2, 0)).toEqual({ text: 'ROLL OUT', color: 'green', boxed: true });
    expect(s.flightDirector).toBeNull();
    expect(s.targetSpeedKt).toBeNull();

    // Rollout persists until the existing AGL<=40 / GS<=40 for 2 s ground reset.
    s = modes.update(
      inp({ nowMs: 14500, groundSpeedKt: 39, aglFt: 0, altitudeFt: 250, selectedAltitudeFt: 5000, verticalSpeedFpm: 0 }),
    );
    expect(s.phase).toBe('rollout');
    s = modes.update(
      inp({ nowMs: 16499, groundSpeedKt: 35, aglFt: 0, altitudeFt: 250, selectedAltitudeFt: 5000, verticalSpeedFpm: 0 }),
    );
    expect(s.phase).toBe('rollout');
    s = modes.update(
      inp({ nowMs: 16500, groundSpeedKt: 35, aglFt: 0, altitudeFt: 250, selectedAltitudeFt: 5000, verticalSpeedFpm: 0 }),
    );
    expect(s.phase).toBe('ground');
    expect(texts(s)).toEqual([[], ['', 'ALT'], [], [], ['1 FD 2']]);
    expect(s.targetSpeedKt).toBe(150);
    expect(s.flightDirector).toBeNull();
  });

  it('does not show LAND while climbing, and returns to SPEED / ALT* if a low approach climbs above 600 ft', () => {
    const modes = modesInAltitude();
    // Below 400 ft but climbing: still SPEED / ALT*.
    let s = modes.update(
      inp({ nowMs: 7000, groundSpeedKt: 180, aglFt: 300, altitudeFt: 300, selectedAltitudeFt: 30000, verticalSpeedFpm: 500 }),
    );
    expect(s.phase).toBe('altitude');
    expect(texts(s)[1]).toEqual(['ALT*']);

    s = modes.update(
      inp({ nowMs: 8000, groundSpeedKt: 170, aglFt: 400, altitudeFt: 400, selectedAltitudeFt: 30000, verticalSpeedFpm: -700 }),
    );
    expect(s.phase).toBe('landing');
    // Go-around: climb back through 600 ft AGL; this is not a real go-around
    // mode, but the presentation must not stay stuck in LAND.
    s = modes.update(
      inp({ nowMs: 9000, groundSpeedKt: 170, aglFt: 650, altitudeFt: 650, selectedAltitudeFt: 30000, verticalSpeedFpm: 800 }),
    );
    expect(s.phase).toBe('altitude');
    expect(texts(s)).toEqual([['SPEED'], ['ALT*'], ['HDG'], [], ['AP1', '1 FD 2', 'A/THR']]);
    expect(line(s, 1, 0).boxed).toBe(true);
  });
});
