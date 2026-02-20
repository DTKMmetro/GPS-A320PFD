import { describe, expect, it } from 'vitest';
import {
  A320Scenario,
  PHASE_LABELS,
  PROCEDURE_STEPS,
  SCENARIO_DISCLAIMER,
  STEP_COUNT,
  nextFlapConfig,
  nextPullUpState,
  pullUpSinkThresholdFpm,
} from '../src/scenario';
import type { AudioCueId, PfdState, ScenarioActionId, ScenarioLogEntry } from '../src/types';

const AUTO_CUES: AudioCueId[] = [
  '100_kt',
  'cchord',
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
  'retard',
  'ra_5',
];

const MANUAL_CUES: AudioCueId[] = [
  '100_kt',
  'cchord',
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
  'retard',
  'ra_10',
  'ra_5',
];

interface Recorder {
  cues: AudioCueId[];
  logs: Map<string, ScenarioLogEntry>;
  stepLogs: Set<number>;
  logSteps: Set<number>;
  messages: Set<string>;
  fmaTexts: Set<string>;
  altRefs: Set<string>;
  locModes: Set<string>;
  gsModes: Set<string>;
  catLabels: Set<string>;
  showRaSeen: Set<boolean>;
  vdevSeen: number[];
  fmaAllFive: boolean;
  emptyFmaSeen: boolean;
}

function newRecorder(): Recorder {
  return {
    cues: [],
    logs: new Map(),
    stepLogs: new Set(),
    logSteps: new Set(),
    messages: new Set(),
    fmaTexts: new Set(),
    altRefs: new Set(),
    locModes: new Set(),
    gsModes: new Set(),
    catLabels: new Set(),
    showRaSeen: new Set(),
    vdevSeen: [],
    fmaAllFive: true,
    emptyFmaSeen: false,
  };
}

function collect(s: A320Scenario, rec: Recorder, snap: PfdState): void {
  for (const cue of s.drainCues()) rec.cues.push(cue.id);
  for (const entry of snap.demo?.log ?? []) {
    const key = `${entry.step}|${entry.text}`;
    if (!rec.logs.has(key)) rec.logs.set(key, entry);
    rec.logSteps.add(entry.step);
    const stepLog = /^步骤 (\d+)\/32：/.exec(entry.text);
    if (stepLog) rec.stepLogs.add(Number(stepLog[1]));
  }
  if (snap.demo) {
    for (let i = 1; i <= snap.demo.step; i += 1) rec.logSteps.add(i);
  }
  for (const message of snap.messages) rec.messages.add(message.id);
  if (snap.fma.length !== 5) rec.fmaAllFive = false;
  for (const col of snap.fma) for (const line of col) rec.fmaTexts.add(line.text);
  if (snap.fma.every((col) => col.length === 0)) rec.emptyFmaSeen = true;
  rec.altRefs.add(snap.altitudeRefLabel);
  rec.locModes.add(snap.ls.locMode);
  rec.gsModes.add(snap.ls.gsMode);
  if (snap.ls.catLabel) rec.catLabels.add(snap.ls.catLabel);
  rec.showRaSeen.add(snap.showRa);
  if (snap.vdevFt !== null) rec.vdevSeen.push(snap.vdevFt);
}

function runTo(
  s: A320Scenario,
  rec: Recorder,
  predicate: (snap: PfdState) => boolean,
  opts: { dt?: number; maxSeconds?: number } = {},
): { snap: PfdState; elapsed: number } | null {
  const dt = opts.dt ?? 0.5;
  const maxSeconds = opts.maxSeconds ?? 5000;
  let elapsed = 0;
  let snap = s.snapshot();
  collect(s, rec, snap);
  while (!predicate(snap) && elapsed < maxSeconds) {
    snap = s.tick(dt);
    elapsed += dt;
    collect(s, rec, snap);
    if (snap.demo?.phaseId === 'complete' && !predicate(snap)) break;
  }
  return predicate(snap) ? { snap, elapsed } : null;
}

function runComplete(s: A320Scenario, rec: Recorder, dt = 1): PfdState {
  let snap = s.snapshot();
  collect(s, rec, snap);
  let elapsed = 0;
  while (snap.demo?.phaseId !== 'complete' && elapsed < 6000) {
    snap = s.tick(dt);
    elapsed += dt;
    collect(s, rec, snap);
  }
  return snap;
}

function fmaTexts(snap: PfdState, col: number): string[] {
  return snap.fma[col].map((line) => line.text);
}

function action(snap: PfdState, id: ScenarioActionId) {
  const found = snap.demo?.actions.find((item) => item.id === id);
  if (!found) throw new Error(`missing action ${id}`);
  return found;
}

function countCue(rec: Recorder, id: AudioCueId): number {
  return rec.cues.filter((cue) => cue === id).length;
}

function logWith(rec: Recorder, needle: string): ScenarioLogEntry[] {
  return [...rec.logs.values()].filter((entry) => entry.text.includes(needle));
}

describe('A320Scenario — constants and initial state', () => {
  it('exports the 32-step procedure table and a clear non-certified disclaimer', () => {
    expect(STEP_COUNT).toBe(32);
    expect(PROCEDURE_STEPS).toHaveLength(32);
    expect(PROCEDURE_STEPS.map((entry) => entry.step)).toEqual(
      Array.from({ length: 32 }, (_, index) => index + 1),
    );
    for (const entry of PROCEDURE_STEPS) {
      expect(entry.label.length).toBeGreaterThan(0);
      expect(PHASE_LABELS[entry.phase]).toBeTruthy();
    }
    expect(SCENARIO_DISCLAIMER).toContain('非认证');
  });

  it('starts in the initial taxi/runway state with pre-armed modes', () => {
    const s = new A320Scenario();
    const snap = s.snapshot();
    expect(snap.mode).toBe('demo');
    expect(snap.speedKt).toBe(0);
    expect(snap.groundSpeedKt).toBe(0);
    expect(snap.speedSourceLabel).toBe('SIM GS');
    expect(snap.targetSpeedKt).toBeNull();
    expect(snap.speedMarkers).toEqual([
      { kind: 'v1', valueKt: 144 },
      { kind: 'vr', valueKt: 151 },
      { kind: 'v2', valueKt: 155 },
    ]);
    expect(snap.headingDeg).toBe(263);
    expect(snap.trackDeg).toBe(263);
    expect(snap.altitudeFt).toBe(1000);
    expect(snap.altitudeRefLabel).toBe('QNH');
    expect(snap.altitudeSourceLabel).toBe('SIM ALT');
    expect(snap.selectedAltitudeFt).toBe(30000);
    expect(snap.raFt).toBe(0);
    expect(snap.showRa).toBe(true);
    expect(snap.raQuality).toBe('sim');
    expect(snap.verticalSpeedFpm).toBe(0);
    expect(snap.pitchDeg).toBe(0);
    expect(snap.rollDeg).toBe(0);
    expect(snap.attitudeState).toBe('valid');
    expect(snap.flightDirector).toEqual({ pitchDeg: 12, rollDeg: 0 });
    expect(snap.vdevFt).toBeNull();
    expect(snap.groundBandFt).toBe(1000);
    expect(snap.messages).toEqual([]);

    expect(snap.fma).toHaveLength(5);
    expect(snap.fma[0]).toEqual([]);
    expect(snap.fma[1]).toEqual([
      { text: 'CLB', color: 'blue', armed: true },
      { text: 'ALT', color: 'blue', armed: true },
    ]);
    expect(snap.fma[2]).toEqual([{ text: 'NAV', color: 'blue', armed: true }]);
    expect(snap.fma[3]).toEqual([]);
    expect(snap.fma[4]).toEqual([
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'blue', armed: true },
    ]);

    expect(snap.ls).toEqual({
      enabled: true,
      sourceAvailable: false,
      guidanceVisible: false,
      ident: null,
      frequencyMhz: null,
      distanceNm: null,
      locDeviation: null,
      gsDeviation: null,
      courseDeg: null,
      locMode: 'off',
      gsMode: 'off',
      catLabel: null,
      dhFt: null,
    });

    const demo = snap.demo!;
    expect(demo.phaseId).toBe('taxi');
    expect(demo.phaseLabel).toBe(PHASE_LABELS.taxi);
    expect(demo.step).toBe(1);
    expect(demo.stepCount).toBe(32);
    expect(demo.running).toBe(true);
    expect(demo.autoLand).toBe(true);
    expect(demo.flapConfig).toBe(3);
    expect(demo.gearDown).toBe(false);
    expect(demo.selectedAltitudeFt).toBe(30000);
    expect(demo.prompt).toContain('TOGA');
    expect(demo.log.length).toBeGreaterThanOrEqual(3);
    expect(demo.log.every((entry) => entry.step === 1 && entry.text.length > 0)).toBe(true);
    expect(demo.actions.map((item) => item.id).sort()).toEqual(
      ['ap1', 'ap2', 'appr', 'auto_land', 'descend', 'flx', 'manual_land', 'reset', 'retard', 'toga'].sort(),
    );
    expect(action(snap, 'toga')).toMatchObject({ enabled: true });
    expect(action(snap, 'flx')).toMatchObject({ enabled: true });
    expect(action(snap, 'ap1')).toMatchObject({ enabled: false, active: false });
    expect(action(snap, 'ap2')).toMatchObject({ enabled: false, active: false });
    expect(action(snap, 'appr')).toMatchObject({ enabled: false, active: false });
    expect(action(snap, 'descend')).toMatchObject({ enabled: false, active: false });
    expect(action(snap, 'auto_land')).toMatchObject({ enabled: false, active: true });
    expect(action(snap, 'manual_land')).toMatchObject({ enabled: true, active: false });
    expect(action(snap, 'retard')).toMatchObject({ enabled: false, active: false });
    expect(action(snap, 'reset')).toMatchObject({ enabled: true, active: false });
    expect(s.drainCues()).toEqual([]);
  });

  it('paused tick does not advance state but snapshot remains readable', () => {
    const s = new A320Scenario();
    s.setRunning(false);
    const before = s.snapshot();
    const paused = s.tick(10);
    expect(paused.demo?.running).toBe(false);
    expect(paused.demo?.phaseId).toBe('taxi');
    expect(paused.demo?.step).toBe(1);
    expect(paused.speedKt).toBe(0);
    expect(paused.demo?.prompt).toContain('已暂停');
    expect(paused.demo?.actions).toEqual(before.demo?.actions);
    s.tick(0);
    s.tick(Number.NaN);
    s.tick(-5);
    expect(s.snapshot().speedKt).toBe(0);
    s.setRunning(true);
    const resumed = s.tick(2.1);
    expect(resumed.demo?.phaseId).toBe('takeoff_roll');
    expect(resumed.demo?.step).toBe(2);
    expect(action(resumed, 'reset').enabled).toBe(true);
  });

  it('applies constructor options, clamps selections and updates configuration', () => {
    const s = new A320Scenario({
      selectedAltitudeFt: 5000,
      lsEnabled: false,
      ident: 'ixyz',
      frequencyMhz: 109.5,
      distanceNm: 5.2,
      autoLand: false,
      flexTempC: 60,
    });
    let snap = s.snapshot();
    expect(snap.selectedAltitudeFt).toBe(5000);
    expect(snap.demo?.selectedAltitudeFt).toBe(5000);
    expect(snap.ls.enabled).toBe(false);
    expect(snap.demo?.autoLand).toBe(false);
    expect(action(snap, 'manual_land')).toMatchObject({ active: true, enabled: false });
    expect(action(snap, 'auto_land')).toMatchObject({ active: false, enabled: true });

    s.dispatch('flx');
    snap = s.snapshot();
    expect(snap.fma[0][0]).toEqual({ text: 'MAN FLX 60', color: 'white' });
    expect(action(snap, 'flx')).toMatchObject({ active: true, enabled: false });

    const clamped = new A320Scenario({ selectedAltitudeFt: 99000 });
    expect(clamped.snapshot().selectedAltitudeFt).toBe(50000);
    clamped.configure({ selectedAltitudeFt: 1 });
    expect(clamped.snapshot().selectedAltitudeFt).toBe(1);

    const toggled = new A320Scenario();
    toggled.dispatch('manual_land');
    expect(toggled.snapshot().demo?.autoLand).toBe(false);
    expect(action(toggled.snapshot(), 'auto_land').enabled).toBe(true);
    toggled.dispatch('auto_land');
    expect(toggled.snapshot().demo?.autoLand).toBe(true);
    expect(action(toggled.snapshot(), 'manual_land').enabled).toBe(true);

    const viaConfigure = new A320Scenario();
    viaConfigure.configure({ autoLand: false });
    let configured = viaConfigure.snapshot();
    expect(configured.demo?.autoLand).toBe(false);
    expect(action(configured, 'manual_land')).toMatchObject({ active: true, enabled: false });
    expect(action(configured, 'auto_land')).toMatchObject({ active: false, enabled: true });
    viaConfigure.configure({ autoLand: true });
    configured = viaConfigure.snapshot();
    expect(configured.demo?.autoLand).toBe(true);
    expect(action(configured, 'manual_land')).toMatchObject({ active: false, enabled: true });

    const invalid = new A320Scenario({ frequencyMhz: 500, ident: '   ', distanceNm: -4 });
    invalid.configure({ ident: '', frequencyMhz: Number.NaN, distanceNm: Number.POSITIVE_INFINITY });
    // Invalid values are ignored / sanitised rather than crashing or producing NaN displays.
    expect(Number.isFinite(invalid.snapshot().selectedAltitudeFt ?? 0)).toBe(true);
  });
});

describe('A320Scenario — take-off', () => {
  it('auto-plays TOGA, 100 kt, V1, VR, lift-off, 30 ft NAV box, 100 ft AP and SRS/V-speed changes', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    const initial = s.snapshot();
    collect(s, rec, initial);
    expect(initial.flightDirector).toEqual({ pitchDeg: 12, rollDeg: 0 });

    // Before 100 ft the AP buttons are unavailable; an early press is rejected.
    expect(action(initial, 'ap1').enabled).toBe(false);
    s.dispatch('ap1');
    expect(action(s.snapshot(), 'ap1').active).toBe(false);

    const toga = runTo(s, rec, (st) => st.demo?.phaseId === 'takeoff_roll', { dt: 0.1, maxSeconds: 4 })!;
    expect(toga).not.toBeNull();
    expect(toga.elapsed).toBeGreaterThanOrEqual(2);
    expect(toga.snap.demo?.step).toBe(2);
    expect(toga.snap.fma[0]).toEqual([{ text: 'MAN TOGA', color: 'white' }]);
    expect(toga.snap.fma[1]).toEqual([
      { text: 'SRS', color: 'green' },
      { text: 'CLB', color: 'blue', armed: true },
      { text: 'ALT', color: 'blue', armed: true },
    ]);
    expect(toga.snap.fma[2]).toEqual([
      { text: 'RWY', color: 'green' },
      { text: 'NAV', color: 'blue', armed: true },
    ]);
    expect(toga.snap.fma[4]).toEqual([
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'blue', armed: true },
    ]);
    expect(toga.snap.speedMarkers.map((m) => m.kind)).toEqual(['v1', 'vr', 'v2']);
    expect(action(toga.snap, 'toga')).toMatchObject({ enabled: false, active: true });
    expect(action(toga.snap, 'reset')).toMatchObject({ enabled: true });
    expect(action(toga.snap, 'auto_land').enabled).toBe(false);
    expect(action(toga.snap, 'manual_land').enabled).toBe(true);

    const hundred = runTo(s, rec, (st) => st.demo?.step !== undefined && st.demo.step >= 3, {
      dt: 0.1,
      maxSeconds: 60,
    })!;
    expect(hundred.snap.speedKt).toBeGreaterThanOrEqual(100);
    expect(hundred.snap.speedKt).toBeLessThan(101.2);
    expect(countCue(rec, '100_kt')).toBe(1);
    expect(logWith(rec, '100 kt：合成提示音').length).toBeGreaterThanOrEqual(1);
    expect(rec.cues.filter((cue) => cue === '100_kt')).toHaveLength(1);

    const v1 = runTo(s, rec, (st) => st.demo?.step !== undefined && st.demo.step >= 4, {
      dt: 0.1,
      maxSeconds: 40,
    })!;
    expect(v1.snap.speedKt).toBeGreaterThanOrEqual(144);
    expect(v1.snap.speedKt).toBeLessThan(145.2);
    expect(logWith(rec, 'V1：144 kt').length).toBeGreaterThanOrEqual(1);

    const vr = runTo(s, rec, (st) => st.demo?.step !== undefined && st.demo.step >= 5, {
      dt: 0.1,
      maxSeconds: 20,
    })!;
    expect(vr.snap.speedKt).toBeGreaterThanOrEqual(151);
    expect(vr.snap.speedKt).toBeLessThan(152.3);
    expect(logWith(rec, 'VR：151 kt').length).toBeGreaterThanOrEqual(1);
    expect(vr.snap.raFt).toBe(0);
    expect(vr.snap.showRa).toBe(true);

    const lifted = runTo(s, rec, (st) => st.demo?.step !== undefined && st.demo.step >= 6, {
      dt: 0.1,
      maxSeconds: 10,
    })!;
    expect(lifted.snap.demo?.phaseId).toBe('takeoff_climb');
    expect(lifted.snap.altitudeFt).toBeGreaterThanOrEqual(1000);
    expect(lifted.snap.raFt).toBeGreaterThanOrEqual(0);
    expect(lifted.snap.speedMarkers.map((m) => m.kind)).toEqual(['v2']);
    expect(lifted.snap.fma[2].map((line) => line.text)).toEqual(['RWY', 'NAV']);
    expect(logWith(rec, '离地：RA 开始增加').length).toBeGreaterThanOrEqual(1);
    expect(rec.cues).toEqual(['100_kt']);
    const rising = s.tick(0.2);
    collect(s, rec, rising);
    expect(rising.altitudeFt).toBeGreaterThan(1000);
    expect(rising.raFt).toBeGreaterThan(0);
    expect(rising.demo?.phaseId).toBe('takeoff_climb');

    const nav = runTo(
      s,
      rec,
      (st) => st.fma[2].some((line) => line.text === 'NAV' && line.boxed === true),
      { dt: 0.1, maxSeconds: 6 },
    )!;
    expect(nav).not.toBeNull();
    expect(nav.snap.fma[2][0]).toMatchObject({ text: 'NAV', color: 'green', boxed: true });
    expect(nav.snap.fma[2].some((line) => line.text === 'RWY')).toBe(false);
    expect(nav.snap.raFt).toBeGreaterThanOrEqual(30);
    expect(nav.snap.flightDirector).toEqual({ pitchDeg: 15, rollDeg: 0 });
    expect(action(nav.snap, 'ap1').enabled).toBe(false);
    expect(logWith(rec, '30 ft：NAV 接通').length).toBeGreaterThanOrEqual(1);

    // The mode-engagement box clears after about 10 s; AP1 is auto-engaged at 100 ft.
    const afterBox = s.tick(10.2);
    collect(s, rec, afterBox);
    expect(afterBox.fma[2][0]).toMatchObject({ text: 'NAV', color: 'green' });
    expect(afterBox.fma[2][0].boxed).toBeUndefined();
    expect(afterBox.raFt).toBeGreaterThanOrEqual(100);
    expect(afterBox.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(afterBox.fma[4][2]).toEqual({ text: 'A/THR', color: 'blue', armed: true });
    expect(afterBox.demo?.step).toBeGreaterThanOrEqual(7);
    expect(action(afterBox, 'ap1')).toMatchObject({ enabled: true, active: true });
    expect(action(afterBox, 'ap2')).toMatchObject({ enabled: true, active: false });
    expect(logWith(rec, '100 ft：AP1 自动接通').length).toBeGreaterThanOrEqual(1);

    // AP buttons can be operated individually after 100 ft (and toggle).
    s.dispatch('ap2');
    let userAp = s.snapshot();
    expect(fmaTexts(userAp, 4)).toEqual(['AP1+2', '1 FD 2', 'A/THR']);
    expect(action(userAp, 'ap2').active).toBe(true);
    s.dispatch('ap1');
    userAp = s.snapshot();
    expect(fmaTexts(userAp, 4)).toEqual(['AP2', '1 FD 2', 'A/THR']);
    s.dispatch('ap1');
    userAp = s.snapshot();
    expect(fmaTexts(userAp, 4)).toEqual(['AP1+2', '1 FD 2', 'A/THR']);
    expect(countCue(rec, '100_kt')).toBe(1);
    expect(rec.cues[0]).toBe('100_kt');
  });

  it('honours user FLX selection instead of auto TOGA', () => {
    const s = new A320Scenario({ flexTempC: 60 });
    s.dispatch('flx');
    const started = s.snapshot();
    expect(started.demo?.phaseId).toBe('takeoff_roll');
    expect(started.fma[0]).toEqual([{ text: 'MAN FLX 60', color: 'white' }]);
    expect(started.fma[4]).toEqual([
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'blue', armed: true },
    ]);
    expect(action(started, 'flx')).toMatchObject({ enabled: false, active: true });
    expect(action(started, 'toga')).toMatchObject({ enabled: false, active: false });
    const later = s.tick(6);
    expect(later.fma[0][0].text).toBe('MAN FLX 60');
    expect(fmaTexts(later, 1)[0]).toBe('SRS');
    expect(s.snapshot().demo?.step).toBe(2);

    // Paused user action is possible too, and does not advance the clock.
    const p = new A320Scenario();
    p.setRunning(false);
    p.dispatch('toga');
    const pre = p.snapshot();
    expect(pre.demo?.phaseId).toBe('takeoff_roll');
    expect(pre.speedKt).toBe(0);
    p.tick(5);
    expect(p.snapshot().speedKt).toBe(0);
    expect(p.snapshot().demo?.phaseId).toBe('takeoff_roll');
    p.setRunning(true);
    const moving = p.tick(1);
    expect(moving.speedKt).toBeGreaterThan(0);
    expect(moving.demo?.phaseId).toBe('takeoff_roll');
  });
});

describe('A320Scenario — climb and cruise', () => {
  it('follows THR RED, ACC ALT, flap retraction, transition altitude, ALT*→ALT/ALT CRZ with 5-column FMA', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    collect(s, rec, s.snapshot());

    const thrRed = runTo(s, rec, (st) => st.messages.some((m) => m.id === 'lvr-clb'), {
      dt: 0.2,
      maxSeconds: 220,
    })!;
    expect(thrRed).not.toBeNull();
    expect(thrRed.snap.demo?.phaseId).toBe('climb');
    expect(thrRed.snap.demo?.step).toBe(8);
    expect(thrRed.snap.altitudeRefLabel).toBe('QNH');
    expect(thrRed.snap.raFt).toBeGreaterThanOrEqual(1500);
    expect(thrRed.snap.showRa).toBe(true);
    expect(thrRed.snap.fma[0]).toEqual([{ text: 'THR CLB', color: 'green' }]);
    expect(thrRed.snap.fma[4]).toEqual([
      { text: 'AP1', color: 'white' },
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'white' },
    ]);
    expect(thrRed.snap.fma[1]).toEqual([
      { text: 'SRS', color: 'green' },
      { text: 'CLB', color: 'blue', armed: true },
      { text: 'ALT', color: 'blue', armed: true },
    ]);
    expect(thrRed.snap.fma[3]).toEqual([]);
    expect(thrRed.snap.messages).toEqual([{ id: 'lvr-clb', text: 'LVR CLB', tone: 'info' }]);
    expect(thrRed.snap.demo?.prompt).toContain('LVR CLB');
    expect(logWith(rec, 'THR RED（RA 1500 ft）').length).toBeGreaterThanOrEqual(1);

    const lvrGone = s.tick(8.4);
    collect(s, rec, lvrGone);
    expect(lvrGone.messages.some((m) => m.id === 'lvr-clb')).toBe(false);
    expect(lvrGone.demo?.step).toBe(8);
    expect(lvrGone.fma[0][0].text).toBe('THR CLB');

    const accAlt = runTo(
      s,
      rec,
      (st) =>
        (st.demo?.step ?? 0) >= 9 &&
        st.speedMarkers.some((marker) => marker.kind === 'f') &&
        st.speedMarkers.some((marker) => marker.kind === 's'),
      { dt: 0.1, maxSeconds: 80 },
    )!;
    expect(accAlt).not.toBeNull();
    expect(accAlt.snap.demo?.step).toBe(9);
    expect(accAlt.snap.altitudeFt).toBeGreaterThanOrEqual(4000);
    expect(accAlt.snap.raFt).toBeNull(); // RA is hidden above 2500 ft but altitude continues to rise
    expect(accAlt.snap.demo?.flapConfig).toBe(3);
    expect(accAlt.snap.fma[0].map((line) => line.text)).toEqual(['SPEED']);
    expect(accAlt.snap.fma[0][0].color).toBe('green');
    expect(accAlt.snap.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(accAlt.snap.fma[4][2].color).toBe('white');
    expect(accAlt.snap.fma[1].map((line) => line.text)).toEqual(['CLB', 'ALT']);
    expect(accAlt.snap.fma[1][0]).toMatchObject({ text: 'CLB', color: 'green' });
    expect(accAlt.snap.fma[1][1]).toMatchObject({ text: 'ALT', color: 'blue', armed: true });
    const accKinds = accAlt.snap.speedMarkers.map((marker) => marker.kind);
    expect(accKinds).toEqual(expect.arrayContaining(['f', 's', 'vfe', 'vls', 'vmax']));
    expect(accKinds).not.toContain('greenDot');
    expect(accAlt.snap.speedMarkers.find((m) => m.kind === 'vfe')?.valueKt).toBe(177);
    expect(accAlt.snap.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBe(131);
    expect(logWith(rec, 'ACC ALT（RA 3000 ft）').length).toBeGreaterThanOrEqual(1);

    const firstRetract = runTo(s, rec, (st) => st.demo?.flapConfig === 2, {
      dt: 0.1,
      maxSeconds: 20,
    })!;
    expect(firstRetract).not.toBeNull();
    expect(firstRetract.snap.fma[1].map((line) => line.text)).toEqual(['CLB', 'ALT']);
    expect(firstRetract.snap.demo?.step).toBeGreaterThanOrEqual(10);
    expect(logWith(rec, '襟翼构型 3 → 2（收上').length).toBeGreaterThanOrEqual(1);

    const clean = runTo(
      s,
      rec,
      (st) => st.demo?.phaseId === 'climb' && st.demo?.flapConfig === 0 && (st.demo?.step ?? 0) >= 11,
      {
        dt: 0.2,
        maxSeconds: 80,
      },
    )!;
    expect(clean).not.toBeNull();
    expect(clean.snap.altitudeFt).toBeGreaterThan(4400); // RA is hidden above 2500 ft
    expect(clean.snap.raFt).toBeNull();
    expect(clean.snap.speedKt).toBeGreaterThanOrEqual(206);
    expect(clean.snap.demo?.step).toBeGreaterThanOrEqual(11);
    expect(clean.snap.speedMarkers.map((m) => m.kind)).toEqual(['greenDot', 'vls', 'vmax']);
    expect(clean.snap.speedMarkers.find((m) => m.kind === 'greenDot')?.valueKt).toBe(205);
    expect(clean.snap.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBe(160);
    expect(clean.snap.fma[1].map((line) => line.text)).toEqual(['CLB', 'ALT']);
    expect(logWith(rec, '步骤 10/32').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, '步骤 11/32').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, '襟翼构型 1 → 0（收上').length).toBeGreaterThanOrEqual(1);

    const std = runTo(s, rec, (st) => st.altitudeRefLabel === 'STD', {
      dt: 0.2,
      maxSeconds: 300,
    })!;
    expect(std).not.toBeNull();
    expect(std.snap.altitudeFt).toBeGreaterThanOrEqual(10000);
    expect(std.snap.altitudeFt).toBeLessThan(10100);
    expect(std.snap.demo?.step).toBeGreaterThanOrEqual(12);
    expect(std.snap.showRa).toBe(false);
    expect(std.snap.raFt).toBeNull();
    expect(std.snap.fma[0].map((line) => line.text)).toEqual(['MACH']);
    expect(logWith(rec, '过渡高度：QNH → STD').length).toBeGreaterThanOrEqual(1);

    const altStar = runTo(s, rec, (st) => st.fma[1].some((line) => line.text === 'ALT*'), {
      dt: 0.1,
      maxSeconds: 900,
    })!;
    expect(altStar).not.toBeNull();
    expect(altStar.snap.demo?.phaseId).toBe('climb');
    expect(altStar.snap.fma[1]).toEqual([{ text: 'ALT*', color: 'green' }]);
    expect(altStar.snap.fma[0].map((line) => line.text)).toEqual(['MACH']);
    expect(altStar.snap.altitudeFt).toBeGreaterThan(29400);
    expect(altStar.snap.altitudeFt).toBeLessThanOrEqual(30000);
    expect(logWith(rec, 'ALT*：距选择高度').length).toBeGreaterThanOrEqual(1);

    const cruise = runTo(s, rec, (st) => st.demo?.phaseId === 'cruise', {
      dt: 0.05,
      maxSeconds: 60,
    })!;
    expect(cruise).not.toBeNull();
    expect(cruise.snap.demo?.step).toBe(13);
    expect(cruise.snap.altitudeFt).toBe(30000);
    expect(cruise.snap.altitudeRefLabel).toBe('STD');
    expect(cruise.snap.raFt).toBeNull();
    expect(cruise.snap.showRa).toBe(false);
    expect(cruise.snap.vdevFt).toBeNull();
    expect(cruise.snap.verticalSpeedFpm).toBe(0);
    expect(cruise.snap.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
    expect(cruise.snap.fma[0].map((line) => line.text)).toEqual(['MACH']);
    expect(cruise.snap.fma[1]).toEqual([{ text: 'ALT', color: 'green' }]);
    expect(cruise.snap.fma[2]).toEqual([{ text: 'NAV', color: 'green' }]);
    expect(cruise.snap.fma[3]).toEqual([]);
    expect(cruise.snap.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(cruise.snap.ls.sourceAvailable).toBe(false);
    expect(cruise.snap.ls.guidanceVisible).toBe(false);
    expect(cruise.snap.speedMarkers.map((m) => m.kind)).toEqual(['greenDot', 'vls', 'vmax']);
    expect(cruise.snap.targetSpeedKt).toBe(275);
    expect(cruise.snap.demo?.prompt).not.toContain('FL300'); // still ALT, not yet ALT CRZ
    expect(countCue(rec, 'cchord')).toBe(1);
    expect(logWith(rec, 'C-chord 合成提示').length).toBeGreaterThanOrEqual(1);

    const altCrz = runTo(s, rec, (st) => st.fma[1].some((line) => line.text === 'ALT CRZ'), {
      dt: 0.1,
      maxSeconds: 15,
    })!;
    expect(altCrz).not.toBeNull();
    expect(altCrz.snap.demo?.phaseId).toBe('cruise');
    expect(altCrz.snap.demo?.step).toBe(14);
    expect(altCrz.snap.fma[1]).toEqual([{ text: 'ALT CRZ', color: 'green' }]);
    expect(altCrz.snap.fma[0].map((line) => line.text)).toEqual(['MACH']);
    expect(altCrz.snap.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(altCrz.snap.fma[2]).toEqual([{ text: 'NAV', color: 'green' }]);
    expect(altCrz.snap.demo?.prompt).toContain('FL300');
    expect(altCrz.snap.verticalSpeedFpm).toBe(0);
    expect(altCrz.snap.fma).toHaveLength(5);
    expect(logWith(rec, '巡航稳定：ALT CRZ').length).toBeGreaterThanOrEqual(1);
    expect(altCrz.snap.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
    expect(countCue(rec, 'cchord')).toBe(1);
  });
});

describe('A320Scenario — descent, flaps, ILS', () => {
  it('auto-selects 3000 ft / DES, shows VDEV and messages, extends flaps at thresholds, then captures LOC and G/S', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    collect(s, rec, s.snapshot());

    const descent = runTo(s, rec, (st) => st.demo?.phaseId === 'descent', {
      dt: 0.5,
      maxSeconds: 1200,
    })!;
    expect(descent).not.toBeNull();
    expect(descent.snap.demo?.step).toBe(15);
    expect(descent.snap.demo?.selectedAltitudeFt).toBe(3000);
    expect(descent.snap.selectedAltitudeFt).toBe(3000);
    expect(descent.snap.altitudeRefLabel).toBe('STD');
    expect(descent.snap.altitudeFt).toBeGreaterThan(29000);
    expect(descent.snap.fma[0].map((line) => line.text)).toEqual(['MACH']);
    expect(descent.snap.fma[1]).toEqual([{ text: 'DES', color: 'green' }]);
    expect(descent.snap.fma[2]).toEqual([{ text: 'NAV', color: 'green' }]);
    expect(descent.snap.fma[3]).toEqual([]);
    expect(descent.snap.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(descent.snap.flightDirector).toEqual({ pitchDeg: -2.5, rollDeg: 0 });
    expect(descent.snap.raFt).toBeNull();
    expect(descent.snap.showRa).toBe(false);
    expect(descent.snap.vdevFt).not.toBeNull();
    expect(Math.abs(descent.snap.vdevFt!)).toBeLessThanOrEqual(500);
    expect(descent.snap.speedMarkers.map((m) => m.kind)).toEqual(['greenDot', 'vls', 'vmax', 'vapp']);
    expect(descent.snap.demo?.prompt).toContain('DES');
    expect(logWith(rec, '自动下降：选择 3000 ft').length).toBeGreaterThanOrEqual(1);

    const afterDescent = s.tick(30);
    collect(s, rec, afterDescent);
    expect(afterDescent.demo?.phaseId).toBe('descent');
    expect(afterDescent.altitudeRefLabel).toBe('STD');
    expect(afterDescent.vdevFt).not.toBeNull();
    expect(Math.abs(afterDescent.vdevFt!)).toBeLessThanOrEqual(500);
    expect(afterDescent.verticalSpeedFpm).toBe(-2000);

    const decel = runTo(s, rec, (st) => st.messages.some((m) => m.id === 'decelerate'), {
      dt: 0.5,
      maxSeconds: 800,
    })!;
    expect(decel).not.toBeNull();
    expect(decel.snap.demo?.phaseId).toBe('descent');
    expect(decel.snap.altitudeRefLabel).toBe('QNH');
    expect(decel.snap.altitudeFt).toBeLessThan(10000);
    expect(decel.snap.fma[0].map((line) => line.text)).toEqual(['THR IDLE']);
    expect(decel.snap.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
    expect(decel.snap.fma[1][0].text).toBe('DES');
    expect(decel.snap.fma[2][0].text).toBe('NAV');
    expect(decel.snap.demo?.prompt).toContain('DECELERATE');
    expect(decel.snap.vdevFt).not.toBeNull();
    expect(Math.abs(decel.snap.vdevFt!)).toBeLessThanOrEqual(500);
    expect(logWith(rec, '过渡高度：STD → QNH').length).toBeGreaterThanOrEqual(1);

    const moreDrag = runTo(s, rec, (st) => st.messages.some((m) => m.id === 'more-drag'), {
      dt: 0.1,
      maxSeconds: 120,
    })!;
    expect(moreDrag).not.toBeNull();
    expect(moreDrag.snap.demo?.step).toBe(16);
    expect(moreDrag.snap.demo?.prompt).toContain('MORE DRAG');
    expect(moreDrag.snap.fma[0].map((line) => line.text)).toEqual(['THR IDLE']);
    expect(moreDrag.snap.fma[1][0].text).toBe('DES');
    expect(moreDrag.snap.ls.sourceAvailable).toBe(false);
    expect(moreDrag.snap.vdevFt).not.toBeNull();
    expect(Math.abs(moreDrag.snap.vdevFt!)).toBeLessThanOrEqual(500);
    expect(logWith(rec, '进近减速（RA').length).toBeGreaterThanOrEqual(1);

    // Approach flaps: the transition logs carry the actual IAS at the substep
    // where the state machine changed the detent.  Thresholds are 200/180/160/150.
    const flap1 = runTo(s, rec, (st) => st.demo?.flapConfig === 1, { dt: 0.1, maxSeconds: 120 })!;
    expect(flap1).not.toBeNull();
    expect(flap1.snap.demo?.step).toBeGreaterThanOrEqual(18);
    expect(flap1.snap.speedKt).toBeLessThanOrEqual(200.2);
    expect(flap1.snap.fma[0].map((line) => line.text)).toEqual(['THR IDLE']);
    expect(flap1.snap.speedMarkers.map((m) => m.kind)).toEqual(['vfe', 'vls', 'vmax', 'vapp']);
    expect(flap1.snap.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBe(146);

    const flap2 = runTo(s, rec, (st) => st.demo?.flapConfig === 2, { dt: 0.1, maxSeconds: 40 })!;
    expect(flap2).not.toBeNull();
    expect(flap2.snap.speedKt).toBeLessThanOrEqual(180.2);
    expect(flap2.snap.demo?.step).toBeGreaterThanOrEqual(19);
    const flap3 = runTo(s, rec, (st) => st.demo?.flapConfig === 3, { dt: 0.1, maxSeconds: 40 })!;
    expect(flap3).not.toBeNull();
    expect(flap3.snap.speedKt).toBeLessThanOrEqual(160.2);
    expect(flap3.snap.demo?.step).toBeGreaterThanOrEqual(20);
    expect(flap3.snap.demo?.gearDown).toBe(true);
    const flap4 = runTo(s, rec, (st) => st.demo?.flapConfig === 4, { dt: 0.1, maxSeconds: 40 })!;
    expect(flap4).not.toBeNull();
    expect(flap4.snap.speedKt).toBeLessThanOrEqual(150.2);
    expect(flap4.snap.demo?.step).toBeGreaterThanOrEqual(21);
    expect(flap4.snap.demo?.gearDown).toBe(true);
    expect(flap4.snap.speedMarkers.map((m) => m.kind)).toEqual(['vls', 'vmax', 'vapp']);

    const extensionLogs = [...rec.logs.values()]
      .map((entry) => /襟翼构型 (\d) → (\d)（放出，IAS ([0-9.]+) kt/.exec(entry.text))
      .filter((m): m is RegExpExecArray => m !== null);
    const extensionSpeed = new Map<string, number>();
    for (const match of extensionLogs) {
      extensionSpeed.set(`${match[1]}->${match[2]}`, Number(match[3]));
    }
    expect(extensionSpeed.get('0->1')).toBeDefined();
    expect(extensionSpeed.get('0->1')!).toBeLessThanOrEqual(200);
    expect(extensionSpeed.get('0->1')!).toBeGreaterThan(199);
    expect(extensionSpeed.get('1->2')!).toBeLessThanOrEqual(180);
    expect(extensionSpeed.get('1->2')!).toBeGreaterThan(179);
    expect(extensionSpeed.get('2->3')!).toBeLessThanOrEqual(160);
    expect(extensionSpeed.get('2->3')!).toBeGreaterThan(159);
    expect(extensionSpeed.get('3->4')!).toBeLessThanOrEqual(150);
    expect(extensionSpeed.get('3->4')!).toBeGreaterThan(149);

    const armed = runTo(s, rec, (st) => st.ls.locMode === 'armed', { dt: 0.1, maxSeconds: 120 })!;
    expect(armed).not.toBeNull();
    expect(armed.snap.demo?.phaseId).toBe('descent');
    expect(armed.snap.demo?.selectedAltitudeFt).toBe(3000);
    expect(armed.snap.selectedAltitudeFt).toBe(3000);
    expect(armed.snap.ls).toMatchObject({
      enabled: true,
      sourceAvailable: true,
      guidanceVisible: true,
      ident: 'IMNW',
      frequencyMhz: 108.7,
      distanceNm: null,
    courseDeg: 261,
      locMode: 'armed',
      gsMode: 'armed',
      catLabel: 'CAT3 DUAL',
      dhFt: 100,
    });
    expect(armed.snap.ls.locDeviation).toBeGreaterThan(0);
    expect(armed.snap.ls.locDeviation!).toBeLessThanOrEqual(1);
    expect(armed.snap.ls.gsDeviation).toBeGreaterThan(0);
    expect(armed.snap.ls.gsDeviation!).toBeLessThanOrEqual(1);
    expect(armed.snap.fma[1]).toEqual([
      { text: 'DES', color: 'green' },
      { text: 'G/S', color: 'blue', armed: true },
    ]);
    expect(armed.snap.fma[2]).toEqual([
      { text: 'NAV', color: 'green' },
      { text: 'LOC', color: 'blue', armed: true },
    ]);
    expect(armed.snap.fma[3]).toEqual([
      { text: 'CAT3 DUAL', color: 'white' },
      { text: 'DH 100', color: 'white' },
    ]);
    expect(armed.snap.fma[4].map((line) => line.text)).toEqual(['AP1+2', '1 FD 2', 'A/THR']);
    expect(armed.snap.demo?.step).toBeGreaterThanOrEqual(17);
    expect(action(armed.snap, 'appr')).toMatchObject({ enabled: false, active: true });
    expect(armed.snap.raFt).toBeNull();
    expect(armed.snap.showRa).toBe(false);
    expect(logWith(rec, 'APPR 预位（RA').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'AP2 自动接通').length).toBeGreaterThanOrEqual(1);

    const locCapture = runTo(s, rec, (st) => st.ls.locMode === 'capture', {
      dt: 0.1,
      maxSeconds: 120,
    })!;
    expect(locCapture).not.toBeNull();
    expect(locCapture.snap.demo?.phaseId).toBe('approach');
    expect(locCapture.snap.demo?.step).toBe(22);
    expect(locCapture.snap.fma[2]).toEqual([{ text: 'LOC*', color: 'green' }]);
    expect(locCapture.snap.fma[1].map((line) => line.text)).toEqual(['DES', 'G/S']);
    expect(locCapture.snap.ls.locMode).toBe('capture');
    expect(locCapture.snap.ls.gsMode).toBe('armed');
    expect(locCapture.snap.ls.locDeviation).toBeGreaterThan(0);
    expect(locCapture.snap.ls.locDeviation!).toBeLessThanOrEqual(0.31);
    expect(locCapture.snap.vdevFt).not.toBeNull();
    expect(logWith(rec, 'LOC 截获：LOC*（RA').length).toBeGreaterThanOrEqual(1);

    const locTrack = runTo(s, rec, (st) => st.ls.locMode === 'track', {
      dt: 0.1,
      maxSeconds: 20,
    })!;
    expect(locTrack).not.toBeNull();
    expect(locTrack.snap.fma[2]).toEqual([{ text: 'LOC', color: 'green' }]);
    expect(locTrack.snap.ls.locDeviation).toBe(0);
    expect(locTrack.snap.ls.gsMode).toBe('armed');
    expect(locTrack.snap.ls.distanceNm).toBeNull();
    expect(logWith(rec, 'LOC：航向道跟踪').length).toBeGreaterThanOrEqual(1);

    const gsCapture = runTo(s, rec, (st) => st.ls.gsMode === 'capture', {
      dt: 0.1,
      maxSeconds: 120,
    })!;
    expect(gsCapture).not.toBeNull();
    expect(gsCapture.snap.demo?.phaseId).toBe('approach');
    expect(gsCapture.snap.demo?.step).toBe(23);
    expect(gsCapture.snap.fma[1]).toEqual([{ text: 'G/S*', color: 'green' }]);
    expect(gsCapture.snap.fma[2]).toEqual([{ text: 'LOC', color: 'green' }]);
    expect(gsCapture.snap.ls.gsMode).toBe('capture');
    expect(gsCapture.snap.ls.locMode).toBe('track');
    expect(gsCapture.snap.ls.gsDeviation).toBeGreaterThan(0);
    expect(gsCapture.snap.ls.gsDeviation!).toBeLessThanOrEqual(0.26);
    expect(gsCapture.snap.ls.distanceNm).toBe(7.4);
    expect(gsCapture.snap.vdevFt).toBeNull();
    expect(gsCapture.snap.raFt).toBeNull();
    expect(gsCapture.snap.showRa).toBe(false);
    expect(logWith(rec, 'G/S 截获：G/S*（RA').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'DME 7.4 NM').length).toBeGreaterThanOrEqual(1);

    const gsTrack = runTo(s, rec, (st) => st.ls.gsMode === 'track', {
      dt: 0.1,
      maxSeconds: 10,
    })!;
    expect(gsTrack).not.toBeNull();
    expect(gsTrack.snap.fma[1]).toEqual([{ text: 'G/S', color: 'green' }]);
    expect(gsTrack.snap.ls.gsDeviation).toBe(0);
    expect(gsTrack.snap.ls.distanceNm).not.toBeNull();
    expect(gsTrack.snap.ls.distanceNm!).toBeLessThan(7.4);
    expect(logWith(rec, 'G/S：下滑道跟踪').length).toBeGreaterThanOrEqual(1);

    // AAC-visible LS info can be re-configured live.  Turning LS off hides
    // guidance but does not remove the FMA LOC/G/S modes.
    s.configure({ lsEnabled: false, ident: 'IXYZ', frequencyMhz: 109.5, distanceNm: 5.2 });
    let live = s.snapshot();
    expect(live.ls).toMatchObject({
      enabled: false,
      sourceAvailable: true,
      guidanceVisible: false,
      ident: 'IXYZ',
      frequencyMhz: 109.5,
      distanceNm: 5.2,
      locMode: 'track',
      gsMode: 'track',
    });
    expect(live.fma[1][0].text).toBe('G/S');
    expect(live.fma[2][0].text).toBe('LOC');
    const decremented = s.tick(3);
    collect(s, rec, decremented);
    expect(decremented.ls.distanceNm).not.toBeNull();
    expect(decremented.ls.distanceNm!).toBeLessThan(5.2);
    // Re-applying the same configured distance must not reset the live countdown.
    s.configure({ distanceNm: 5.2 });
    expect(s.snapshot().ls.distanceNm!).toBeLessThan(5.2);
    s.configure({ lsEnabled: true });
    expect(s.snapshot().ls.guidanceVisible).toBe(true);
    expect(s.snapshot().ls.sourceAvailable).toBe(true);

    // RA display returns below 2500 ft.
    const raBack = runTo(
      s,
      rec,
      (st) => st.demo?.phaseId === 'approach' && st.showRa && st.raFt !== null && st.raFt <= 2500,
      { dt: 0.1, maxSeconds: 60 },
    )!;
    expect(raBack).not.toBeNull();
    expect(raBack.snap.raFt!).toBeLessThanOrEqual(2500);
    expect(raBack.snap.raFt!).toBeGreaterThan(2400);
    expect(raBack.snap.ls.guidanceVisible).toBe(true);
    expect(rec.cues).toContain('ra_2500');
    expect(countCue(rec, 'ra_2500')).toBe(1);

    expect(rec.vdevSeen.length).toBeGreaterThan(10);
    for (const vdev of rec.vdevSeen) expect(Math.abs(vdev)).toBeLessThanOrEqual(500);
    expect(rec.messages.has('pull-up')).toBe(false);
    expect(rec.fmaTexts.has('PULL UP')).toBe(false);
  });

  it('accepts the 5000 ft configuration from the main settings and still completes the demo', () => {
    const s = new A320Scenario();
    s.configure({ selectedAltitudeFt: 5000 });
    expect(s.snapshot().selectedAltitudeFt).toBe(5000);
    const rec = newRecorder();
    const snap = runComplete(s, rec, 2);
    expect(snap.demo?.phaseId).toBe('complete');
    expect(snap.demo?.step).toBe(32);
    expect(snap.demo?.running).toBe(false);
    expect(rec.altRefs.has('STD')).toBe(false);
    expect(rec.altRefs.has('QNH')).toBe(true);
    expect(logWith(rec, 'QNH → STD').length).toBe(0);
    expect(rec.cues).toEqual(AUTO_CUES);
    expect(snap.fma).toEqual([[], [], [], [], []]);
    expect(snap.demo?.flapConfig).toBe(0);
    expect(snap.demo?.gearDown).toBe(false);
    expect(snap.altitudeFt).toBe(1000);
    expect(snap.selectedAltitudeFt).toBe(3000);
    expect(rec.messages.has('pull-up')).toBe(false);
    // All procedure steps except the (never reached) transition-altitude step are exercised.
    expect(rec.stepLogs.has(12)).toBe(false);
    expect(rec.stepLogs.has(32)).toBe(true);

    // Even an out-of-range-low selection accepted by the UI (0..50000 ft)
    // must not deadlock the demo: the lower selection starts the descent at
    // ACC ALT and the fixed 3000 ft approach profile still completes.
    const veryLow = new A320Scenario({ selectedAltitudeFt: 0 });
    const recVeryLow = newRecorder();
    const snapVeryLow = runComplete(veryLow, recVeryLow, 2);
    expect(snapVeryLow.demo?.phaseId).toBe('complete');
    expect(snapVeryLow.demo?.step).toBe(32);
    expect(snapVeryLow.selectedAltitudeFt).toBe(3000);
    expect(recVeryLow.altRefs.has('STD')).toBe(false);
    expect(snapVeryLow.fma).toEqual([[], [], [], [], []]);
  });

  it('re-applying the unchanged selected altitude during descent keeps the temporary 3000 ft selection', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    collect(s, rec, s.snapshot());
    const descent = runTo(s, rec, (st) => st.demo?.phaseId === 'descent', {
      dt: 2,
      maxSeconds: 1400,
    })!;
    expect(descent).not.toBeNull();
    expect(descent.snap.selectedAltitudeFt).toBe(3000);
    s.configure({ selectedAltitudeFt: 30000 });
    let snap = s.snapshot();
    expect(snap.selectedAltitudeFt).toBe(3000);
    expect(snap.demo?.selectedAltitudeFt).toBe(3000);
    s.configure({ selectedAltitudeFt: 5000 });
    snap = s.snapshot();
    expect(snap.selectedAltitudeFt).toBe(5000);
    expect(snap.demo?.selectedAltitudeFt).toBe(5000);
    s.reset();
    snap = s.snapshot();
    expect(snap.selectedAltitudeFt).toBe(5000);
    expect(snap.demo?.selectedAltitudeFt).toBe(5000);
  });
});

describe('A320Scenario — landing branches', () => {
  it('auto landing: LAND → FLARE → THR IDLE → ROLL OUT, then FMA clears in taxi and demo completes', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    collect(s, rec, s.snapshot());
    const landed = runTo(
      s,
      rec,
      (st) => st.demo?.phaseId === 'landing' && st.fma[1].some((line) => line.text === 'LAND'),
      { dt: 0.2, maxSeconds: 2600 },
    )!;
    expect(landed).not.toBeNull();
    expect(landed.snap.demo?.step).toBeGreaterThanOrEqual(27);
    expect(landed.snap.raFt!).toBeLessThanOrEqual(400);
    expect(landed.snap.flightDirector).toEqual({ pitchDeg: -2.5, rollDeg: 0 });
    expect(landed.snap.fma[0].map((line) => line.text)).toEqual(['SPEED']);
    expect(landed.snap.fma[1]).toEqual([{ text: 'LAND', color: 'green' }]);
    expect(landed.snap.fma[2]).toEqual([{ text: 'LOC', color: 'green' }]);
    expect(landed.snap.fma[3]).toEqual([
      { text: 'CAT3 DUAL', color: 'white' },
      { text: 'DH 100', color: 'white' },
    ]);
    expect(landed.snap.fma[4].map((line) => line.text)).toEqual(['AP1+2', '1 FD 2', 'A/THR']);
    expect(landed.snap.ls).toMatchObject({
      sourceAvailable: true,
      guidanceVisible: true,
      catLabel: 'CAT3 DUAL',
      dhFt: 100,
      locMode: 'track',
      gsMode: 'track',
    });
    expect(landed.snap.demo?.prompt).toContain('自动着陆');
    expect(logWith(rec, 'LAND 自动着陆方式接通').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'ra_400').length).toBeGreaterThanOrEqual(1);

    const flare = runTo(
      s,
      rec,
      (st) => st.demo?.phaseId === 'flare' && st.fma[1].some((line) => line.text === 'FLARE'),
      { dt: 0.05, maxSeconds: 120 },
    )!;
    expect(flare).not.toBeNull();
    expect(flare.snap.demo?.step).toBeGreaterThanOrEqual(28);
    expect(flare.snap.raFt!).toBeLessThanOrEqual(40);
    expect(flare.snap.fma[1]).toEqual([{ text: 'FLARE', color: 'green' }]);
    expect(flare.snap.fma[2]).toEqual([{ text: 'LOC', color: 'green' }]);
    expect(logWith(rec, 'FLARE 自动拉平方式接通').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'ra_40').length).toBeGreaterThanOrEqual(1);

    const idle = runTo(
      s,
      rec,
      (st) =>
        st.demo?.phaseId === 'flare' &&
        st.fma[1].some((line) => line.text === 'FLARE') &&
        st.fma[0].some((line) => line.text === 'THR IDLE'),
      { dt: 0.05, maxSeconds: 10 },
    )!;
    expect(idle).not.toBeNull();
    expect(idle.snap.raFt!).toBeLessThanOrEqual(30);
    expect(idle.snap.fma[0].map((line) => line.text)).toEqual(['THR IDLE']);
    expect(idle.snap.fma[4].map((line) => line.text)).toEqual(['AP1+2', '1 FD 2', 'A/THR']);
    expect(idle.snap.fma[1]).toEqual([{ text: 'FLARE', color: 'green' }]);
    expect(logWith(rec, '30 ft：THR IDLE').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'ra_30').length).toBeGreaterThanOrEqual(1);

    const rollout = runTo(s, rec, (st) => st.demo?.phaseId === 'rollout', {
      dt: 0.1,
      maxSeconds: 20,
    })!;
    expect(rollout).not.toBeNull();
    expect(rollout.snap.demo?.step).toBe(30);
    expect(rollout.snap.demo?.phaseId).toBe('rollout');
    expect(rollout.snap.raFt).toBe(0);
    expect(rollout.snap.showRa).toBe(true);
    expect(rollout.snap.altitudeFt).toBe(1000);
    expect(rollout.snap.fma[0]).toEqual([]);
    expect(rollout.snap.fma[1]).toEqual([]);
    expect(rollout.snap.fma[2]).toEqual([{ text: 'ROLL OUT', color: 'green' }]);
    expect(rollout.snap.fma[3]).toEqual([]);
    expect(rollout.snap.fma[4].map((line) => line.text)).toEqual(['AP1+2', '1 FD 2']);
    expect(rollout.snap.flightDirector).toEqual({ pitchDeg: 0, rollDeg: 0 });
    expect(rollout.snap.ls.sourceAvailable).toBe(false);
    expect(rollout.snap.ls.locMode).toBe('off');
    expect(rollout.snap.ls.gsMode).toBe('off');
    expect(logWith(rec, '接地：自动着陆 ROLL OUT').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'ra_5').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, '以 retard 替代 ra_10').length).toBeGreaterThanOrEqual(1);
    expect(rec.cues).toContain('ra_20');
    expect(rec.cues).not.toContain('ra_10');
    expect(countCue(rec, 'retard')).toBe(1);

    const taxi = runTo(s, rec, (st) => st.demo?.phaseId === 'taxi_in', {
      dt: 0.5,
      maxSeconds: 120,
    })!;
    expect(taxi).not.toBeNull();
    expect(taxi.snap.demo?.step).toBe(31);
    expect(taxi.snap.speedKt).toBeLessThanOrEqual(60);
    expect(taxi.snap.demo?.flapConfig).toBe(0);
    expect(taxi.snap.demo?.gearDown).toBe(false);
    expect(taxi.snap.fma).toEqual([[], [], [], [], []]);
    expect(taxi.snap.flightDirector).toBeNull();
    expect(taxi.snap.ls.sourceAvailable).toBe(false);
    expect(taxi.snap.ls.guidanceVisible).toBe(false);
    expect(action(taxi.snap, 'retard')).toMatchObject({ enabled: false, active: false });
    expect(logWith(rec, 'FMA 清空，襟翼/起落架收上参考').length).toBeGreaterThanOrEqual(1);

    const done = runTo(s, rec, (st) => st.demo?.phaseId === 'complete', {
      dt: 0.5,
      maxSeconds: 120,
    })!;
    expect(done).not.toBeNull();
    expect(done.snap.demo?.step).toBe(32);
    expect(done.snap.demo?.running).toBe(false);
    expect(done.snap.speedKt).toBe(15);
    expect(done.snap.fma).toEqual([[], [], [], [], []]);
    expect(rec.cues).toEqual(AUTO_CUES);
  });

  it('manual landing: AP disconnects at 200 ft, no LAND/FLARE, retard at 20 ft, ra_10 at 10 ft, FMA clears on touchdown', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    collect(s, rec, s.snapshot());
    s.dispatch('manual_land');
    let snap = s.snapshot();
    expect(snap.demo?.autoLand).toBe(false);
    expect(action(snap, 'manual_land')).toMatchObject({ enabled: false, active: true });
    expect(action(snap, 'auto_land')).toMatchObject({ enabled: true, active: false });
    expect(logWith(rec, '人工动作选择人工着陆').length).toBe(0);

    const disconnect = runTo(
      s,
      rec,
      (st) => st.demo?.phaseId === 'landing' && st.raFt !== null && st.raFt <= 200,
      { dt: 0.5, maxSeconds: 2600 },
    )!;
    expect(disconnect).not.toBeNull();
    expect(disconnect.snap.raFt!).toBeLessThanOrEqual(200);
    expect(disconnect.snap.fma[4]).toEqual([
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'white' },
    ]);
    expect(disconnect.snap.fma[1]).toEqual([{ text: 'G/S', color: 'green' }]);
    expect(disconnect.snap.fma[2]).toEqual([{ text: 'LOC', color: 'green' }]);
    expect(disconnect.snap.fma[3]).toEqual([]);
    expect(disconnect.snap.ls.catLabel).toBeNull();
    expect(disconnect.snap.ls.dhFt).toBeNull();
    expect(disconnect.snap.ls.sourceAvailable).toBe(true);
    expect(disconnect.snap.ls.guidanceVisible).toBe(true);
    expect(action(disconnect.snap, 'ap1').enabled).toBe(false);
    expect(action(disconnect.snap, 'ap2').enabled).toBe(false);
    expect(action(disconnect.snap, 'auto_land').enabled).toBe(true);
    expect(logWith(rec, '人工着陆：200 ft AP 断开').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, '人工动作选择人工着陆：无 LAND/FLARE').length).toBeGreaterThanOrEqual(1);

    const retro = runTo(
      s,
      rec,
      (st) => st.demo?.phaseId === 'flare' && st.raFt !== null && st.raFt <= 19,
      { dt: 0.1, maxSeconds: 40 },
    )!;
    expect(retro).not.toBeNull();
    expect(retro.snap.raFt!).toBeLessThanOrEqual(20);
    expect(retro.snap.demo?.step).toBeGreaterThanOrEqual(29);
    expect(retro.snap.fma[0].map((line) => line.text)).toEqual(['SPEED']);
    expect(retro.snap.fma[4]).toEqual([
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'white' },
    ]);
    expect(retro.snap.fma[1]).toEqual([{ text: 'G/S', color: 'green' }]);
    expect(retro.snap.fma[2]).toEqual([{ text: 'LOC', color: 'green' }]);
    expect(retro.snap.fma[3]).toEqual([]);
    expect(retro.snap.flightDirector).toEqual({ pitchDeg: 4.5, rollDeg: 0 });
    expect(rec.cues).toContain('retard');
    expect(rec.cues).not.toContain('ra_20');
    expect(countCue(rec, 'retard')).toBe(1);
    expect(action(retro.snap, 'retard')).toMatchObject({ enabled: false, active: true });
    expect(logWith(rec, '人工着陆 20 ft：ra_20 由 retard 替代').length).toBeGreaterThanOrEqual(1);
    expect(rec.fmaTexts.has('LAND')).toBe(false);
    expect(rec.fmaTexts.has('FLARE')).toBe(false);
    expect(rec.fmaTexts.has('CAT3 DUAL')).toBe(false);
    expect(rec.fmaTexts.has('AP1')).toBe(true);
    expect(rec.fmaTexts.has('AP1+2')).toBe(true);

    const ten = runTo(
      s,
      rec,
      (st) => st.demo?.phaseId === 'flare' && st.raFt !== null && st.raFt <= 9,
      { dt: 0.1, maxSeconds: 20 },
    )!;
    expect(ten).not.toBeNull();
    expect(ten.snap.raFt!).toBeLessThanOrEqual(10);
    expect(rec.cues).toContain('ra_10');
    expect(rec.cues).not.toContain('ra_20');
    expect(ten.snap.fma[1]).toEqual([{ text: 'G/S', color: 'green' }]);
    expect(countCue(rec, 'ra_10')).toBe(1);

    const touchdown = runTo(s, rec, (st) => st.demo?.phaseId === 'rollout', {
      dt: 0.1,
      maxSeconds: 20,
    })!;
    expect(touchdown).not.toBeNull();
    expect(touchdown.snap.demo?.step).toBe(30);
    expect(touchdown.snap.raFt).toBe(0);
    expect(touchdown.snap.showRa).toBe(true);
    expect(touchdown.snap.fma).toEqual([[], [], [], [], []]);
    expect(touchdown.snap.flightDirector).toBeNull();
    expect(touchdown.snap.ls.sourceAvailable).toBe(false);
    expect(touchdown.snap.ls.guidanceVisible).toBe(false);
    expect(touchdown.snap.ls.locMode).toBe('off');
    expect(touchdown.snap.ls.gsMode).toBe('off');
    expect(touchdown.snap.ls.ident).toBeNull();
    expect(touchdown.snap.messages).toEqual([]);
    expect(action(touchdown.snap, 'retard')).toMatchObject({ enabled: false, active: false });
    expect(logWith(rec, '接地：人工着陆，LOC/G/S/FMA 已清除').length).toBeGreaterThanOrEqual(1);

    const complete = runTo(s, rec, (st) => st.demo?.phaseId === 'complete', {
      dt: 0.5,
      maxSeconds: 160,
    })!;
    expect(complete).not.toBeNull();
    expect(complete.snap.demo?.step).toBe(32);
    expect(complete.snap.demo?.running).toBe(false);
    expect(rec.cues).toEqual(MANUAL_CUES);
    expect(rec.messages.has('pull-up')).toBe(false);
    expect(rec.fmaAllFive).toBe(true);
    expect(rec.logSteps.has(1)).toBe(true);
    expect(rec.stepLogs.has(2)).toBe(true);
    expect(rec.stepLogs.has(32)).toBe(true);
    expect(logWith(rec, 'AP2 自动接通').length).toBeGreaterThanOrEqual(1);

    s.reset();
    snap = s.snapshot();
    expect(snap.demo?.autoLand).toBe(false); // branch selection survives reset
    expect(snap.demo?.running).toBe(false); // transport state survives reset
    expect(snap.selectedAltitudeFt).toBe(30000);
    expect(snap.demo?.step).toBe(1);
    expect(snap.demo?.phaseId).toBe('taxi');
    expect(snap.speedKt).toBe(0);
    expect(snap.fma[0]).toEqual([]);
    expect(snap.fma[4]).toEqual([
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'blue', armed: true },
    ]);
    expect(s.drainCues()).toEqual([]);
  });
});

describe('A320Scenario — full auto run, reset, determinism', () => {
  it('runs from the initial state to completion with tick only and fulfils the scripted cue/FMA contract', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    const snap = runComplete(s, rec, 1);
    expect(snap.demo?.phaseId).toBe('complete');
    expect(snap.demo?.running).toBe(false);
    expect(snap.demo?.step).toBe(32);
    expect(snap.demo?.stepCount).toBe(32);
    expect(rec.fmaAllFive).toBe(true);
    expect(rec.emptyFmaSeen).toBe(true);
    expect(rec.cues).toEqual(AUTO_CUES);
    expect(countCue(rec, '100_kt')).toBe(1);
    expect(countCue(rec, 'cchord')).toBe(1);
    expect(countCue(rec, 'terrain_pull_up')).toBe(0);
    for (const cue of AUTO_CUES) expect(countCue(rec, cue)).toBe(1);
    expect(rec.cues).not.toContain('ra_10');
    expect(rec.cues).not.toContain('sink_rate');
    expect(rec.cues).not.toContain('autopilot_off');
    expect(Array.from(rec.messages).sort()).toEqual(['decelerate', 'lvr-clb', 'more-drag']);
    expect(rec.altRefs).toEqual(new Set(['QNH', 'STD']));
    expect(rec.showRaSeen).toEqual(new Set([true, false]));
    expect(rec.locModes).toEqual(new Set(['off', 'armed', 'capture', 'track']));
    expect(rec.gsModes).toEqual(new Set(['off', 'armed', 'capture', 'track']));
    expect(rec.catLabels).toEqual(new Set(['CAT3 DUAL']));
    expect(rec.vdevSeen.length).toBeGreaterThan(0);
    for (const vdev of rec.vdevSeen) expect(Math.abs(vdev)).toBeLessThanOrEqual(500);
    for (const text of [
      'MAN TOGA',
      'SRS',
      'RWY',
      'NAV',
      '1 FD 2',
      'AP1',
      'THR CLB',
      'CLB',
      'ALT',
      'SPEED',
      'MACH',
      'ALT*',
      'ALT CRZ',
      'AP1+2',
      'DES',
      'G/S',
      'G/S*',
      'LOC',
      'LOC*',
      'CAT3 DUAL',
      'DH 100',
      'THR IDLE',
      'LAND',
      'FLARE',
      'ROLL OUT',
    ]) {
      expect(rec.fmaTexts.has(text), `FMA text ${text}`).toBe(true);
    }
    // Every procedure step (2..32) was logged; step 1 is the initial state.
    for (let step = 2; step <= 32; step += 1) {
      expect(rec.stepLogs.has(step), `step ${step}`).toBe(true);
    }
    expect(rec.logSteps.has(1)).toBe(true);
    expect(logWith(rec, 'THR RED（RA 1500 ft）').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'ACC ALT（RA 3000 ft）').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, '过渡高度：QNH → STD，高度显示 FL100').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'ALT*：距选择高度').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, '自动下降：选择 3000 ft').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, '进近减速（RA').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'APPR 预位（RA').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'G/S 截获：G/S*（RA').length).toBeGreaterThanOrEqual(1);
    expect(logWith(rec, 'PULL UP').length).toBe(0);
    expect(snap.messages).toEqual([]);
    expect(snap.fma).toEqual([[], [], [], [], []]);
    expect(snap.fma).toHaveLength(5);
    expect(snap.flightDirector).toBeNull();
    expect(snap.vdevFt).toBeNull();
    expect(snap.messages).toEqual([]);
    expect(snap.speedKt).toBe(15);
    expect(snap.targetSpeedKt).toBeNull();
    expect(snap.speedMarkers).toEqual([]);
    expect(snap.groundSpeedKt).toBe(15);
    expect(snap.altitudeFt).toBe(1000);
    expect(snap.altitudeRefLabel).toBe('QNH');
    expect(snap.raFt).toBe(0);
    expect(snap.showRa).toBe(true);
    expect(snap.verticalSpeedFpm).toBe(0);
    expect(snap.pitchDeg).toBe(0);
    expect(snap.rollDeg).toBe(0);
    expect(snap.selectedAltitudeFt).toBe(3000);
    expect(snap.demo?.selectedAltitudeFt).toBe(3000);
    expect(snap.groundBandFt).toBe(1000);
    expect(snap.ls).toMatchObject({
      enabled: true,
      sourceAvailable: false,
      guidanceVisible: false,
      ident: null,
      frequencyMhz: null,
      distanceNm: null,
      locDeviation: null,
      gsDeviation: null,
      courseDeg: null,
      locMode: 'off',
      gsMode: 'off',
      catLabel: null,
      dhFt: null,
    });
    expect(snap.demo?.autoLand).toBe(true);
    expect(snap.demo?.flapConfig).toBe(0);
    expect(snap.demo?.gearDown).toBe(false);
    expect(snap.demo?.prompt).toContain('演示完成');
    const log = snap.demo!.log;
    expect(log.length).toBeGreaterThanOrEqual(8);
    expect(log.length).toBeLessThanOrEqual(80);
    for (const entry of log) {
      expect(entry.step).toBeGreaterThanOrEqual(1);
      expect(entry.step).toBeLessThanOrEqual(32);
      expect(entry.text.length).toBeGreaterThan(0);
    }
    expect(action(snap, 'reset')).toMatchObject({ enabled: true, active: false });
    expect(action(snap, 'toga').enabled).toBe(false);
    expect(action(snap, 'ap1').enabled).toBe(false);
    expect(action(snap, 'ap2').enabled).toBe(false);
    expect(action(snap, 'appr').enabled).toBe(false);
    expect(action(snap, 'descend').enabled).toBe(false);
    expect(action(snap, 'retard')).toMatchObject({ enabled: false, active: false });
    expect(action(snap, 'auto_land')).toMatchObject({ active: true, enabled: false });
    expect(action(snap, 'manual_land').enabled).toBe(false);

    // Completed demo: setRunning(true) has no effect until reset().
    s.setRunning(true);
    expect(s.snapshot().demo?.running).toBe(false);
    expect(s.tick(10).demo?.step).toBe(32);

    // Reset restores the initial state, discards the temporary 3000 ft
    // selection, preserves configuration/transport and clears pending cues.
    s.reset();
    const reset = s.snapshot();
    expect(reset.demo?.phaseId).toBe('taxi');
    expect(reset.demo?.step).toBe(1);
    expect(reset.demo?.running).toBe(false);
    expect(reset.speedKt).toBe(0);
    expect(reset.altitudeFt).toBe(1000);
    expect(reset.raFt).toBe(0);
    expect(reset.selectedAltitudeFt).toBe(30000);
    expect(reset.demo?.selectedAltitudeFt).toBe(30000);
    expect(reset.demo?.flapConfig).toBe(3);
    expect(reset.demo?.gearDown).toBe(false);
    expect(reset.demo?.autoLand).toBe(true);
    expect(reset.ls.sourceAvailable).toBe(false);
    expect(reset.fma[0]).toEqual([]);
    expect(reset.fma[2]).toEqual([{ text: 'NAV', color: 'blue', armed: true }]);
    expect(reset.fma[4]).toEqual([
      { text: '1 FD 2', color: 'white' },
      { text: 'A/THR', color: 'blue', armed: true },
    ]);
    expect(reset.flightDirector).toEqual({ pitchDeg: 12, rollDeg: 0 });
    expect(reset.messages).toEqual([]);
    expect(reset.demo?.log.length).toBe(3);
    expect(s.drainCues()).toEqual([]);
    expect(s.tick(20).demo?.step).toBe(1); // still paused after reset
    s.setRunning(true);
    const restarted = s.tick(2.1);
    expect(restarted.demo?.phaseId).toBe('takeoff_roll');
    expect(restarted.demo?.step).toBe(2);
    expect(restarted.demo?.running).toBe(true);
    expect(restarted.fma[0][0].text).toBe('MAN TOGA');
    expect(s.drainCues()).toEqual([]);
  });

  it('mid-flight reset works via dispatch("reset") while running and clears pending cues', () => {
    const s = new A320Scenario();
    let snap = s.tick(100);
    expect(snap.demo?.phaseId).toBe('takeoff_climb');
    snap = s.tick(80);
    expect(snap.demo?.phaseId).toBe('climb');
    snap = s.tick(20);
    expect(snap.demo?.phaseId).toBe('climb');
    // Cues from take-off are still pending until drained or reset.
    expect(s.drainCues().length).toBeGreaterThan(0);
    s.tick(1);
    expect(s.drainCues().length).toBe(0);

    const beforeReset = s.snapshot();
    expect(beforeReset.speedKt).toBeGreaterThan(150);
    expect(action(beforeReset, 'reset').enabled).toBe(true);
    s.dispatch('reset');
    const after = s.snapshot();
    expect(after.demo?.phaseId).toBe('taxi');
    expect(after.demo?.step).toBe(1);
    expect(after.demo?.running).toBe(true); // transport preserved while running
    expect(after.speedKt).toBe(0);
    expect(after.altitudeFt).toBe(1000);
    expect(after.raFt).toBe(0);
    expect(after.selectedAltitudeFt).toBe(30000);
    expect(after.fma[1]).toEqual([
      { text: 'CLB', color: 'blue', armed: true },
      { text: 'ALT', color: 'blue', armed: true },
    ]);
    expect(s.drainCues()).toEqual([]);
    const restarted = s.tick(2.1);
    expect(restarted.demo?.phaseId).toBe('takeoff_roll');
    expect(restarted.demo?.step).toBe(2);
  });

  it('coarse and fine tick sizes produce the same trajectory (fixed internal sub-step)', () => {
    const withoutLog = (snap: PfdState): PfdState => ({
      ...snap,
      demo: snap.demo ? { ...snap.demo, log: [] } : undefined,
    });
    const fine = new A320Scenario();
    const fineRec = newRecorder();
    const fineEnd = runComplete(fine, fineRec, 1);
    const coarse = new A320Scenario();
    const coarseRec = newRecorder();
    const coarseEnd = runComplete(coarse, coarseRec, 60);
    expect(fineEnd.demo?.phaseId).toBe('complete');
    expect(coarseEnd.demo?.phaseId).toBe('complete');
    // Final state matches including FMA, LS, actions, prompt and step.  Only
    // integer-rounded log text can differ by 1 ft at a mode-engagement boundary
    // because the last partial 0.1 s sub-step may align one sub-step differently
    // at a coarse tick boundary.
    expect(withoutLog(coarseEnd)).toEqual(withoutLog(fineEnd));
    expect(coarseEnd.demo?.log.length).toBe(fineEnd.demo?.log.length);
    expect(coarseEnd.demo?.log.length).toBe(80);
    expect(coarseRec.cues).toEqual(fineRec.cues);
    expect(coarseRec.stepLogs).toEqual(fineRec.stepLogs);

    // A single very large tick also lands on the same final state.
    const jumbo = new A320Scenario();
    const jumboRec = newRecorder();
    collect(jumbo, jumboRec, jumbo.snapshot());
    let elapsed = 0;
    let snap = jumbo.snapshot();
    while (snap.demo?.phaseId !== 'complete' && elapsed < 6000) {
      snap = jumbo.tick(10000);
      elapsed += 10000;
      collect(jumbo, jumboRec, snap);
    }
    expect(withoutLog(snap)).toEqual(withoutLog(fineEnd));
    expect(jumboRec.cues).toEqual(fineRec.cues);
    // Earlier checkpoints also match: 600 s of flight, fine vs one coarse tick.
    const a = new A320Scenario();
    const b = new A320Scenario();
    for (let i = 0; i < 6000; i += 1) a.tick(0.1);
    b.tick(600);
    const sa = a.snapshot();
    const sb = b.snapshot();
    expect(sa.demo?.phaseId).toBe('climb');
    expect(sb.demo?.phaseId).toBe(sa.demo?.phaseId);
    expect(sb.demo?.step).toBe(sa.demo?.step);
    expect(sb.demo?.flapConfig).toBe(sa.demo?.flapConfig);
    expect(sb.altitudeRefLabel).toBe(sa.altitudeRefLabel);
    expect(sb.showRa).toBe(sa.showRa);
    expect(sb.fma.map((col) => col.map((line) => line.text))).toEqual(
      sa.fma.map((col) => col.map((line) => line.text)),
    );
    expect(sb.speedKt!).toBeCloseTo(sa.speedKt!, 0);
    expect(sb.altitudeFt!).toBeCloseTo(sa.altitudeFt!, -1);
    expect(Math.abs(sb.altitudeFt! - sa.altitudeFt!)).toBeLessThanOrEqual(10);
  });
});

describe('A320Scenario — flap schedule and PULL UP envelope', () => {
  it('flap schedule extends at 200/180/160/150 kt with 6 kt hysteresis and cascades', () => {
    expect(nextFlapConfig(0, 250, true, true)).toBe(0);
    expect(nextFlapConfig(0, 200.1, true, true)).toBe(0);
    expect(nextFlapConfig(0, 200, true, true)).toBe(1);
    expect(nextFlapConfig(1, 200, true, false)).toBe(1); // no retraction allowed; no extension below 180
    expect(nextFlapConfig(1, 205.9, true, true)).toBe(1); // dead band holds
    expect(nextFlapConfig(1, 206, true, true)).toBe(0);
    expect(nextFlapConfig(1, 180.1, true, true)).toBe(1);
    expect(nextFlapConfig(1, 180, true, true)).toBe(2);
    expect(nextFlapConfig(2, 185.9, true, true)).toBe(2);
    expect(nextFlapConfig(2, 186, true, true)).toBe(1);
    expect(nextFlapConfig(2, 160.1, true, true)).toBe(2);
    expect(nextFlapConfig(2, 160, true, true)).toBe(3);
    expect(nextFlapConfig(3, 165.9, true, true)).toBe(3);
    expect(nextFlapConfig(3, 166, true, true)).toBe(2);
    expect(nextFlapConfig(3, 150.1, true, true)).toBe(3);
    expect(nextFlapConfig(3, 150, true, true)).toBe(4);
    expect(nextFlapConfig(4, 155.9, true, true)).toBe(4);
    expect(nextFlapConfig(4, 156, true, true)).toBe(3);
    // Cascading through several detents in one pure step.
    expect(nextFlapConfig(0, 160, true, true)).toBe(3);
    expect(nextFlapConfig(0, 150, true, true)).toBe(4);
    expect(nextFlapConfig(4, 190, true, true)).toBe(1);
    expect(nextFlapConfig(4, 250, true, true)).toBe(0);
    // Retraction-only (take-off climb): 166/186/206, not the extension values.
    expect(nextFlapConfig(3, 165, false, true)).toBe(3);
    expect(nextFlapConfig(3, 166, false, true)).toBe(2);
    expect(nextFlapConfig(2, 186, false, true)).toBe(1);
    expect(nextFlapConfig(1, 206, false, true)).toBe(0);
    // Extension disabled before ACC ALT.
    expect(nextFlapConfig(3, 100, false, false)).toBe(3);
    // Extension-only has no hysteresis (no retraction).
    expect(nextFlapConfig(1, 206, true, false)).toBe(1);
    expect(nextFlapConfig(1, 180, true, false)).toBe(2);
    expect(nextFlapConfig(4, 100, true, false)).toBe(4);
    expect(nextFlapConfig(0, Number.NaN, true, true)).toBe(0);
  });

  it('pure PULL UP envelope: interpolates RA thresholds, hysteresis and fails safe', () => {
    expect(pullUpSinkThresholdFpm(0)).toBe(1100);
    expect(pullUpSinkThresholdFpm(100)).toBe(1200);
    expect(pullUpSinkThresholdFpm(500)).toBe(1700);
    expect(pullUpSinkThresholdFpm(1000)).toBe(2200);
    expect(pullUpSinkThresholdFpm(2500)).toBe(3000);
    expect(pullUpSinkThresholdFpm(1750)).toBeCloseTo(2600, 6);
    expect(pullUpSinkThresholdFpm(2600)).toBe(3000);
    expect(pullUpSinkThresholdFpm(Number.NaN)).toBe(Number.POSITIVE_INFINITY);

    // Normal 3° ILS (about 715 fpm at 135 kt) never triggers.
    for (const ra of [5, 10, 20, 40, 100, 500, 1000, 2500]) {
      expect(nextPullUpState(false, ra, 715)).toBe(false);
    }
    expect(nextPullUpState(false, 1000, 2200)).toBe(false); // strict >
    expect(nextPullUpState(false, 1000, 2201)).toBe(true);
    expect(nextPullUpState(false, 1000, 4000)).toBe(true);
    expect(nextPullUpState(false, 2501, 5000)).toBe(false); // outside low-altitude envelope
    expect(nextPullUpState(false, 0, 5000)).toBe(false);
    expect(nextPullUpState(false, 300, Number.NaN)).toBe(false);

    // Active warning holds until sink drops 250 fpm below the threshold.
    expect(nextPullUpState(true, 1000, 2199)).toBe(true);
    expect(nextPullUpState(true, 1000, 1951)).toBe(true);
    expect(nextPullUpState(true, 1000, 1950)).toBe(false);
    expect(nextPullUpState(true, 1000, 1949)).toBe(false);
    expect(nextPullUpState(true, 2600, 5000)).toBe(false);
    expect(nextPullUpState(true, 0, 5000)).toBe(false);
  });

  it('state machine triggers terrain_pull_up on excessive sink at low RA and clears with hysteresis', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    collect(s, rec, s.snapshot());
    const at = runTo(
      s,
      rec,
      (st) =>
        st.demo?.phaseId === 'approach' &&
        st.ls.gsMode === 'track' &&
        st.raFt !== null &&
        st.raFt <= 1300 &&
        st.raFt >= 1000,
      { dt: 0.2, maxSeconds: 2600 },
    )!;
    expect(at).not.toBeNull();
    expect(at.snap.messages.some((m) => m.id === 'pull-up')).toBe(false);
    s.drainCues();
    const cueStart = rec.cues.length;
    const raBefore = at.snap.raFt!;
    expect(raBefore).toBeGreaterThan(1000);
    expect(raBefore).toBeLessThanOrEqual(1300);
    expect(rec.cues).not.toContain('terrain_pull_up');

    // Inject an excessive sink rate; the mode logic is unchanged but the
    // warning envelope is exceeded at this low RA.
    s.setVerticalSpeedOverride(-4000);
    const warned = runTo(s, rec, (st) => st.messages.some((m) => m.id === 'pull-up'), {
      dt: 0.05,
      maxSeconds: 2,
    })!;
    expect(warned).not.toBeNull();
    const pullUp = warned.snap.messages.find((m) => m.id === 'pull-up')!;
    expect(pullUp).toEqual({ id: 'pull-up', text: 'PULL UP', tone: 'warning' });
    expect(warned.snap.messages[0]).toEqual(pullUp);
    expect(warned.snap.demo?.prompt).toContain('PULL UP');
    expect(warned.snap.verticalSpeedFpm).toBe(-4000);
    expect(warned.snap.demo?.phaseId).toBe('approach');
    expect(warned.snap.raFt!).toBeGreaterThan(1000);
    const newCues = rec.cues.slice(cueStart);
    expect(newCues).toContain('terrain_pull_up');
    expect(countCue(rec, 'terrain_pull_up')).toBe(1);
    expect(logWith(rec, 'PULL UP：RA').length).toBeGreaterThanOrEqual(1);
    expect(s.drainCues()).toEqual([]);

    // A new warning would not trigger at -2200 fpm (below the current
    // threshold) but the active warning must persist (hysteresis).
    s.setVerticalSpeedOverride(-2200);
    const held = s.tick(0.2);
    collect(s, rec, held);
    expect(held.verticalSpeedFpm).toBe(-2200);
    expect(held.messages.some((m) => m.id === 'pull-up')).toBe(true);
    expect(held.demo?.prompt).toContain('PULL UP');
    expect(countCue(rec, 'terrain_pull_up')).toBe(1);

    // Dropping to a normal G/S sink clears the envelope and the warning.
    s.setVerticalSpeedOverride(-1500);
    const cleared = s.tick(0.2);
    collect(s, rec, cleared);
    expect(cleared.verticalSpeedFpm).toBe(-1500);
    expect(cleared.messages.some((m) => m.id === 'pull-up')).toBe(false);
    expect(cleared.demo?.prompt).not.toContain('PULL UP');
    expect(logWith(rec, 'PULL UP 告警解除').length).toBeGreaterThanOrEqual(1);
    expect(countCue(rec, 'terrain_pull_up')).toBe(1);
    // No sink_rate was fabricated by the scenario; terrain_pull_up is primary.
    expect(rec.cues).not.toContain('sink_rate');

    // Clearing the override restores the simulated G/S vertical path.
    s.setVerticalSpeedOverride(null);
    const normal = s.tick(0.5);
    collect(s, rec, normal);
    expect(normal.verticalSpeedFpm).toBeLessThan(0);
    expect(normal.verticalSpeedFpm).toBeGreaterThan(-1200);
    expect(normal.messages.some((m) => m.id === 'pull-up')).toBe(false);
    expect(logWith(rec, '清除 V/S 覆盖').length).toBeGreaterThanOrEqual(1);
  });

  it('normal automatic approach never enters the PULL UP envelope (no false positive)', () => {
    const s = new A320Scenario();
    const rec = newRecorder();
    const snap = runComplete(s, rec, 1);
    expect(snap.demo?.phaseId).toBe('complete');
    expect(rec.messages.has('pull-up')).toBe(false);
    expect(rec.cues).not.toContain('terrain_pull_up');
    expect(logWith(rec, 'PULL UP').length).toBe(0);
    expect(snap.messages).toEqual([]);
  });

});
