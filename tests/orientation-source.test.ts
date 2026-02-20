import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attitudeFromCalibration,
  calibrateLevel,
  headingFromQuaternion,
  quatFromOrientationSample,
  type OrientationSample,
} from '../src/core/orientation';
import { wrap360 } from '../src/core/units';
import {
  ABSOLUTE_HEADING_MAX_AGE_MS,
  BrowserOrientationSource,
  ORIENTATION_ABSOLUTE_EVENT,
  ORIENTATION_RELATIVE_EVENT,
  collectOrientationBurst,
} from '../src/live/browser-sources';

type OrientationListener = (event: DeviceOrientationEvent) => void;

/**
 * Minimal window/event-target double.  It deliberately does not use jsdom:
 * the source only needs addEventListener/removeEventListener, and the burst
 * helper needs setInterval/clearInterval.  Timer methods proxy to globalThis
 * so Vitest's fake timers can drive them deterministically.
 */
class FakeWindow {
  DeviceOrientationEvent = function DeviceOrientationEvent(): void {};
  ondeviceorientationabsolute: ((event: Event) => unknown) | null = null;
  orientation = 0;
  private readonly listeners = new Map<string, Set<OrientationListener>>();

  addEventListener(type: string, listener: unknown): void {
    if (typeof listener !== 'function') return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set<OrientationListener>();
      this.listeners.set(type, set);
    }
    set.add(listener as OrientationListener);
  }

  removeEventListener(type: string, listener: unknown): void {
    if (typeof listener === 'function') {
      this.listeners.get(type)?.delete(listener as OrientationListener);
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  emit(type: string, patch: Record<string, unknown>): void {
    const event = { type, ...patch } as unknown as DeviceOrientationEvent;
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  emitRelative(patch: Record<string, unknown> = {}): void {
    this.emit(ORIENTATION_RELATIVE_EVENT, {
      alpha: 0,
      beta: 20,
      gamma: 0,
      absolute: false,
      ...patch,
    });
  }

  emitAbsolute(patch: Record<string, unknown> = {}): void {
    this.emit(ORIENTATION_ABSOLUTE_EVENT, {
      alpha: 45,
      beta: 20,
      gamma: 0,
      absolute: true,
      ...patch,
    });
  }

  setInterval(handler: () => void, timeout?: number): unknown {
    return globalThis.setInterval(handler, timeout);
  }

  clearInterval(id: unknown): void {
    globalThis.clearInterval(id as never);
  }
}

let fakeWindow: FakeWindow;
let fakeScreen: { orientation: { angle: number } };
let nowMs = 1_000_000;
let originalWindowDescriptor: PropertyDescriptor | undefined;
let originalScreenDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  originalScreenDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'screen');
  fakeWindow = new FakeWindow();
  fakeScreen = { orientation: { angle: 0 } };
  Object.defineProperty(globalThis, 'window', {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'screen', {
    value: fakeScreen,
    configurable: true,
    writable: true,
  });
  vi.useFakeTimers();
  nowMs = 1_000_000;
  vi.setSystemTime(nowMs);
});

afterEach(() => {
  vi.useRealTimers();
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    delete (globalThis as unknown as Record<string, unknown>).window;
  }
  if (originalScreenDescriptor) {
    Object.defineProperty(globalThis, 'screen', originalScreenDescriptor);
  } else {
    delete (globalThis as unknown as Record<string, unknown>).screen;
  }
});

function advanceClock(ms: number): void {
  nowMs += ms;
  vi.setSystemTime(nowMs);
}

function setClock(ms: number): void {
  nowMs = ms;
  vi.setSystemTime(nowMs);
}

function setScreenAngle(angle: number): void {
  fakeScreen.orientation.angle = angle;
  fakeWindow.orientation = 0;
}

function startSource(): { source: BrowserOrientationSource; samples: OrientationSample[] } {
  const source = new BrowserOrientationSource();
  const samples: OrientationSample[] = [];
  source.start();
  source.subscribe((sample) => samples.push(sample));
  return { source, samples };
}

function absoluteDisplayHeading(
  alpha: number,
  beta: number,
  gamma: number,
  screenAngle: number,
): number {
  const q = quatFromOrientationSample({
    timestampMs: 0,
    alphaDeg: alpha,
    betaDeg: beta,
    gammaDeg: gamma,
    screenAngleDeg: screenAngle,
    absolute: true,
  });
  expect(q).not.toBeNull();
  return headingFromQuaternion(q!);
}

/** Shortest angular error in degrees, tolerant of the 0/360 wrap. */
function headingError(actual: number | null | undefined, expected: number): number {
  expect(actual).not.toBeNull();
  expect(actual).not.toBeUndefined();
  if (actual === null || actual === undefined) return Number.POSITIVE_INFINITY;
  return Math.abs(((((actual - expected + 540) % 360) + 360) % 360) - 180);
}

describe('BrowserOrientationSource — two-stream gravity samples', () => {
  it('listens to both event types and emits one alpha=0 / absolute=false main sample per event', () => {
    const { source, samples } = startSource();
    expect(source.supported).toBe(true);
    expect(source.eventName).toBe('deviceorientation');
    expect(fakeWindow.listenerCount(ORIENTATION_RELATIVE_EVENT)).toBe(1);
    expect(fakeWindow.listenerCount(ORIENTATION_ABSOLUTE_EVENT)).toBe(1);

    fakeWindow.emitRelative({ alpha: 0, beta: 21, gamma: -3 });
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      alphaDeg: 0,
      betaDeg: 21,
      gammaDeg: -3,
      screenAngleDeg: 0,
      absolute: false,
      compassHeadingDeg: null,
    });

    // Raw absolute yaw (123°) and even another yaw later must never enter the
    // main sample quaternion; it only updates the heading cache.
    advanceClock(100);
    fakeWindow.emitAbsolute({ alpha: 123, beta: 22, gamma: 4 });
    expect(samples).toHaveLength(2);
    expect(samples[1]).toMatchObject({
      alphaDeg: 0,
      betaDeg: 22,
      gammaDeg: 4,
      absolute: false,
    });
    expect(samples[1].timestampMs).toBe(nowMs);
    expect(samples[1].compassHeadingDeg).not.toBeNull();

    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 23, gamma: 5 });
    expect(samples).toHaveLength(3);
    expect(samples[2]).toMatchObject({ alphaDeg: 0, betaDeg: 23, gammaDeg: 5, absolute: false });
    expect(samples[2].compassHeadingDeg).not.toBeNull();
    expect(source.latest).toBe(samples[2]);
    expect(source.latest?.timestampMs).toBe(nowMs);
  });

  it('puts the absolute/relative union on the main stream once both are firing (~6 Hz + ~1 Hz)', () => {
    const { source, samples } = startSource();
    let lastRelativeTimestamp = -1;
    let lastAbsoluteTimestamp = -1;
    for (let i = 0; i < 6; i += 1) {
      advanceClock(100);
      fakeWindow.emitRelative({ alpha: 0, beta: 20 + i, gamma: 0 });
      lastRelativeTimestamp = nowMs;
      if (i % 2 === 1) {
        advanceClock(50);
        fakeWindow.emitAbsolute({ alpha: 120, beta: 20 + i, gamma: 0 });
        lastAbsoluteTimestamp = nowMs;
      }
    }
    // 6 relative + 3 absolute events => 9 main samples, ordered by timestamp.
    expect(samples).toHaveLength(9);
    for (let i = 1; i < samples.length; i += 1) {
      expect(samples[i].timestampMs).toBeGreaterThanOrEqual(samples[i - 1].timestampMs);
    }
    expect(samples.some((sample) => sample.timestampMs === lastRelativeTimestamp)).toBe(true);
    expect(samples.some((sample) => sample.timestampMs === lastAbsoluteTimestamp)).toBe(true);
    expect(source.latest).toBe(samples[samples.length - 1]);
    expect(samples.every((sample) => sample.alphaDeg === 0 && sample.absolute === false)).toBe(true);
  });

  it('keeps pure-gravity pitch/roll identical to the full-alpha core reference (yaw never mixed in)', () => {
    setScreenAngle(90);
    const { source, samples } = startSource();
    for (let i = 0; i < 3; i += 1) {
      advanceClock(100);
      fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    }
    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 25, gamma: -7 });
    const gravityCal = calibrateLevel(samples.slice(0, 3), nowMs);
    expect(gravityCal).not.toBeNull();
    const gravityAttitude = attitudeFromCalibration(gravityCal!, source.latest!)!;

    // Existing core reference with full raw alpha held constant (same pose,
    // same screen angle).  Pitch/roll must match the forced-alpha=0 samples.
    const rawAlpha = 35;
    const fullCalibrationSamples: OrientationSample[] = Array.from({ length: 3 }, (_, i) => ({
      timestampMs: i * 100,
      alphaDeg: rawAlpha,
      betaDeg: 20,
      gammaDeg: 0,
      screenAngleDeg: 90,
      absolute: true,
    }));
    const fullCalibration = calibrateLevel(fullCalibrationSamples, nowMs);
    expect(fullCalibration).not.toBeNull();
    const fullCurrent: OrientationSample = {
      timestampMs: nowMs,
      alphaDeg: rawAlpha,
      betaDeg: 25,
      gammaDeg: -7,
      screenAngleDeg: 90,
      absolute: true,
    };
    const fullAttitude = attitudeFromCalibration(fullCalibration!, fullCurrent)!;
    expect(Math.abs(gravityAttitude.pitchDeg - fullAttitude.pitchDeg)).toBeLessThan(1e-9);
    expect(Math.abs(gravityAttitude.rollDeg - fullAttitude.rollDeg)).toBeLessThan(1e-9);
    expect(source.latest!.alphaDeg).toBe(0);
    expect(source.latest!.absolute).toBe(false);
  });
});

describe('BrowserOrientationSource — compass heading and calibration', () => {
  it('attaches the display heading corrected for screen angle so calibrated heading equals the absolute heading', () => {
    setScreenAngle(90);
    const { source, samples } = startSource();
    for (let i = 0; i < 3; i += 1) {
      advanceClock(100);
      fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    }
    advanceClock(100);
    fakeWindow.emitAbsolute({ alpha: 30, beta: 20, gamma: 0 });
    const expectedHeading = absoluteDisplayHeading(30, 20, 0, 90);
    const absoluteMain = samples[3];
    expect(absoluteMain.alphaDeg).toBe(0);
    expect(absoluteMain.absolute).toBe(false);
    expect(absoluteMain.screenAngleDeg).toBe(90);
    // attitudeFromQuaternion adds screenAngleDeg (90) to compassHeadingDeg;
    // the source must pre-subtract it to avoid a double screen rotation.
    expect(headingError(absoluteMain.compassHeadingDeg, wrap360(expectedHeading - 90))).toBeLessThan(
      1e-9,
    );

    const calibration = calibrateLevel(samples.slice(0, 3), nowMs);
    expect(calibration).not.toBeNull();
    const absoluteAttitude = attitudeFromCalibration(calibration!, absoluteMain)!;
    expect(absoluteAttitude.pitchDeg).toBeCloseTo(0, 8);
    expect(absoluteAttitude.rollDeg).toBeCloseTo(0, 8);
    expect(headingError(absoluteAttitude.headingDeg, expectedHeading)).toBeLessThan(1e-6);

    // The next relative sample (same low-rate absolute cache still fresh) gets
    // the same magnetic heading; pitch/roll still come from its relative tilt.
    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    const relativeMain = samples[4];
    expect(headingError(relativeMain.compassHeadingDeg, wrap360(expectedHeading - 90))).toBeLessThan(
      1e-9,
    );
    const relativeAttitude = attitudeFromCalibration(calibration!, relativeMain)!;
    expect(headingError(relativeAttitude.headingDeg, expectedHeading)).toBeLessThan(1e-6);
    expect(source.latest).toBe(relativeMain);
  });

  it('works with only relative events (no magnetic heading) and calibrates pitch/roll', () => {
    const { source, samples } = startSource();
    for (let i = 0; i < 4; i += 1) {
      advanceClock(100);
      fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    }
    expect(samples).toHaveLength(4);
    for (const sample of samples) {
      expect(sample.alphaDeg).toBe(0);
      expect(sample.absolute).toBe(false);
      expect(sample.compassHeadingDeg).toBeNull();
    }
    const calibration = calibrateLevel(samples, nowMs);
    expect(calibration).not.toBeNull();
    const attitude = attitudeFromCalibration(calibration!, samples[3])!;
    expect(attitude.pitchDeg).toBeCloseTo(0, 8);
    expect(attitude.rollDeg).toBeCloseTo(0, 8);
    expect(attitude.headingDeg).toBeNull();
    expect(source.latest).toBe(samples[3]);
  });

  it('works with only absolute events: each event is a main sample, uses pure-gravity tilt and gets a heading', () => {
    const { source, samples } = startSource();
    const rawAlphas = [30, 60, 200, 330];
    for (const alpha of rawAlphas) {
      advanceClock(100);
      fakeWindow.emitAbsolute({ alpha, beta: 20, gamma: 0 });
    }
    expect(samples).toHaveLength(4);
    for (const sample of samples) {
      expect(sample.alphaDeg).toBe(0);
      expect(sample.absolute).toBe(false);
      expect(sample.compassHeadingDeg).not.toBeNull();
    }
    // Each absolute event refreshes the heading from its own full alpha.
    for (let i = 0; i < rawAlphas.length; i += 1) {
      const expected = absoluteDisplayHeading(rawAlphas[i], 20, 0, 0);
      expect(headingError(samples[i].compassHeadingDeg, expected)).toBeLessThan(1e-9);
    }
    // Calibration from the first three forced-alpha=0 samples; the fourth
    // sample's raw alpha differs, but pitch/roll must remain level because
    // yaw never enters the quaternion.
    const calibration = calibrateLevel(samples.slice(0, 3), nowMs);
    expect(calibration).not.toBeNull();
    const attitude = attitudeFromCalibration(calibration!, samples[3])!;
    expect(attitude.pitchDeg).toBeCloseTo(0, 8);
    expect(attitude.rollDeg).toBeCloseTo(0, 8);
    expect(headingError(attitude.headingDeg, absoluteDisplayHeading(330, 20, 0, 0))).toBeLessThan(
      1e-6,
    );
    expect(source.latest).toBe(samples[3]);
  });

  it('uses the cached absolute heading only while fresh (<=5 s) and nulls it after expiry', () => {
    const { source, samples } = startSource();
    for (let i = 0; i < 3; i += 1) {
      advanceClock(100);
      fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    }
    advanceClock(100);
    const absoluteAt = nowMs;
    fakeWindow.emitAbsolute({ alpha: 60, beta: 20, gamma: 0 });
    const absoluteSample = samples[3];
    const expected = absoluteDisplayHeading(60, 20, 0, 0);
    expect(headingError(absoluteSample.compassHeadingDeg, expected)).toBeLessThan(1e-9);
    const calibration = calibrateLevel(samples.slice(0, 3), nowMs);
    expect(calibration).not.toBeNull();

    advanceClock(1000);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    expect(samples[4].compassHeadingDeg).not.toBeNull();

    // Exactly at the 5 s limit the heading is still fresh.
    setClock(absoluteAt + ABSOLUTE_HEADING_MAX_AGE_MS);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    expect(samples[5].compassHeadingDeg).not.toBeNull();
    expect(headingError(samples[5].compassHeadingDeg, expected)).toBeLessThan(1e-9);

    // One millisecond later it is stale: no compass heading is copied, and the
    // attitude heading falls back to null (pipeline would then use GPS track).
    setClock(absoluteAt + ABSOLUTE_HEADING_MAX_AGE_MS + 1);
    fakeWindow.emitRelative({ alpha: 0, beta: 21, gamma: 0 });
    const stale = samples[6];
    expect(stale.compassHeadingDeg).toBeNull();
    expect(stale.absolute).toBe(false);
    expect(stale.timestampMs).toBe(nowMs);
    const staleAttitude = attitudeFromCalibration(calibration!, stale)!;
    expect(staleAttitude.headingDeg).toBeNull();
    expect(source.latest).toBe(stale);

    // A new absolute event immediately restores the heading.
    advanceClock(100);
    fakeWindow.emitAbsolute({ alpha: 150, beta: 20, gamma: 0 });
    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    expect(samples[samples.length - 1].compassHeadingDeg).not.toBeNull();
  });

  it('keeps webkitCompassHeading as the device-top reference so the core adds the screen angle once', () => {
    setScreenAngle(90);
    const { samples } = startSource();
    advanceClock(100);
    fakeWindow.emitRelative({
      alpha: 45,
      beta: 20,
      gamma: 0,
      webkitCompassHeading: 123,
      absolute: true,
    });
    const sample = samples[0];
    expect(sample.alphaDeg).toBe(0);
    expect(sample.absolute).toBe(false);
    // compassHeadingDeg is the device-top reference; attitudeFromQuaternion
    // adds the current screen angle once (123 + 90 = 213 display-top heading).
    expect(sample.compassHeadingDeg).toBe(wrap360(123));
    expect(
      attitudeFromCalibration(
        { version: 1, qRef: [0, 0, 0, 1], baseYawDeg: 0, sampleCount: 8, calibratedAtMs: 0, screenAngleDeg: 90 },
        sample,
      )?.headingDeg,
    ).toBeCloseTo(wrap360(123 + 90), 6);
  });

  it('uses the new 3-sample calibration minimum and rejects fewer samples', () => {
    const { source, samples } = startSource();
    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    expect(calibrateLevel(samples, nowMs)).toBeNull();
    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    const calibration = calibrateLevel(samples, nowMs);
    expect(calibration).not.toBeNull();
    expect(calibration!.sampleCount).toBe(3);
    const attitude = attitudeFromCalibration(calibration!, source.latest!)!;
    expect(attitude.pitchDeg).toBeCloseTo(0, 8);
    expect(attitude.rollDeg).toBeCloseTo(0, 8);
  });

  it('stop() removes both listeners and ignores later events', () => {
    const { source, samples } = startSource();
    advanceClock(100);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    expect(samples).toHaveLength(1);
    source.stop();
    expect(fakeWindow.listenerCount(ORIENTATION_RELATIVE_EVENT)).toBe(0);
    expect(fakeWindow.listenerCount(ORIENTATION_ABSOLUTE_EVENT)).toBe(0);
    expect(source.latest).toBeNull();
    fakeWindow.emitRelative({ alpha: 0, beta: 30, gamma: 0 });
    fakeWindow.emitAbsolute({ alpha: 30, beta: 30, gamma: 0 });
    expect(samples).toHaveLength(1);
    expect(source.latest).toBeNull();
  });
});

describe('collectOrientationBurst — compatible, union-stream sampling', () => {
  it('collects enough high-rate samples using the old positional signature', async () => {
    const { source } = startSource();
    const burst = collectOrientationBurst(source, 1200, 40);
    for (let i = 0; i < 8; i += 1) {
      fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
      await vi.advanceTimersByTimeAsync(160);
    }
    const collected = await burst;
    expect(collected.length).toBeGreaterThanOrEqual(3);
    expect(collected.length).toBeLessThanOrEqual(8);
    for (const sample of collected) {
      expect(sample.alphaDeg).toBe(0);
      expect(sample.absolute).toBe(false);
    }
  });

  it('extends beyond the sparse base window until minSamples arrive', async () => {
    const { source } = startSource();
    let resolved = false;
    const burst = collectOrientationBurst(source, {
      durationMs: 400,
      intervalMs: 40,
      minSamples: 3,
      maxDurationMs: 2000,
    });
    void burst.then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(resolved).toBe(false); // base window passed with zero samples; extension is active

    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    await vi.advanceTimersByTimeAsync(300);
    expect(resolved).toBe(false); // 1 sample

    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    await vi.advanceTimersByTimeAsync(300);
    expect(resolved).toBe(false); // 2 samples

    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    await vi.advanceTimersByTimeAsync(160);
    const collected = await burst;
    expect(collected).toHaveLength(3);
    expect(collected.every((sample) => sample.alphaDeg === 0)).toBe(true);
  });

  it('calibrates successfully from a sparse union stream within the extended window', async () => {
    const { source } = startSource();
    const burst = collectOrientationBurst(source, { durationMs: 600, minSamples: 3 });
    // Sparse events: one relative at 0 ms, absolute at 300 ms, relative at 900 ms.
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    await vi.advanceTimersByTimeAsync(300);
    fakeWindow.emitAbsolute({ alpha: 90, beta: 20, gamma: 0 });
    await vi.advanceTimersByTimeAsync(600);
    fakeWindow.emitRelative({ alpha: 0, beta: 20, gamma: 0 });
    await vi.advanceTimersByTimeAsync(200);
    const collected = await burst;
    expect(collected.length).toBeGreaterThanOrEqual(3);
    const calibration = calibrateLevel(collected, nowMs);
    expect(calibration).not.toBeNull();
  });
});
