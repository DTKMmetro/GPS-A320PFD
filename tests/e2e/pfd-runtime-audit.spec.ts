import { expect, test, type Page } from '@playwright/test';
import type { PfdState } from '../../src/types';
import { roundRadioAltitude } from '../../src/core/display';
import {
  advanceDemo,
  emitGps,
  getPfdState,
  installBrowserMocks,
  startGpsStream,
  startOrientationStream,
  stopGpsStream,
  stopOrientationStream,
  waitForGeoReady,
  waitForState,
} from './mocks';

/**
 * Independent runtime audit for the live/demo data chain.  Everything here
 * runs against the production preview build with the real application code:
 * BrowserGpsSource, BrowserOrientationSource, GeoModel, LivePfdPipeline,
 * A320Inference and PfdRenderer.  Only browser sensor entry points are
 * replaced (via tests/e2e/mocks.ts, plus a few local, explicitly named
 * helpers below for streams whose profile has to change mid-flight).
 */
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  await installBrowserMocks(page);
});

const GZ = { latitude: 23.3924, longitude: 113.2988 };
const FT_PER_M = 3.280839895013123;
const KT_PER_MPS = 1.9438444924406;
const H_PROBE_M = 250;

/** At GZ, H=250 m ellipsoid gives about 865 ft MSL / 790 ft AGL. */
async function bootLive(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
}

/**
 * Read the real GeoModel result for one fix and derive the ellipsoid height
 * that would put the aircraft at a requested AGL in feet at this location.
 * The preview's geodata is deterministic; reloadFresh() is used afterwards
 * whenever a test needs the V/S regression to start without the probe fix.
 */
async function probeAltimetry(
  page: Page,
): Promise<{ geoidN: number; terrainM: number; toH: (aglFt: number) => number }> {
  await emitGps(page, { ...GZ, altitudeM: H_PROBE_M, speedMps: 0, headingDeg: 90 });
  const state = await waitForState(
    page,
    (s) => s.mode === 'live' && s.altitudeFt !== null && s.raFt !== null && s.raFt > 100,
    8000,
  );
  const geoidN = H_PROBE_M - state.altitudeFt! / FT_PER_M;
  const terrainM = (state.altitudeFt! - state.raFt!) / FT_PER_M;
  return {
    geoidN,
    terrainM,
    toH: (aglFt: number) => geoidN + terrainM + aglFt / FT_PER_M,
  };
}

async function reloadFresh(page: Page): Promise<void> {
  await page.reload();
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
}

type Inference = {
  phase: string;
  flapConfig: number;
  active: boolean;
  approach: boolean;
  speedMarkers: Array<{ kind: string; valueKt: number }>;
  smoothedSpeedKt: number | null;
};

async function getInference(page: Page): Promise<Inference> {
  return page.evaluate(() => (window as any).__pfd.getInference() as Inference);
}

async function waitForInference(
  page: Page,
  predicate: (state: Inference) => boolean,
  timeout = 15000,
): Promise<Inference> {
  const deadline = Date.now() + timeout;
  let last: Inference | null = null;
  while (Date.now() < deadline) {
    last = await getInference(page);
    if (predicate(last)) return last;
    await page.waitForTimeout(100);
  }
  throw new Error(`inference condition not met within ${timeout} ms; last=${JSON.stringify(last)}`);
}

/**
 * Run the visible calibration flow.  GPS and orientation streams must already
 * be running so the live pipeline stays fresh for the whole sampling window.
 */
async function calibrateAtCurrentPose(page: Page): Promise<void> {
  await page.click('[data-testid="menu-button"]');
  await page.locator('[data-testid="calibrate-button"]').click();
  await expect
    .poll(async () => page.evaluate(() => document.getElementById('calibration-status')?.textContent ?? ''), {
      timeout: 15000,
    })
    .toContain('已校准');
  await waitForState(
    page,
    (s) => s.attitudeSourceLabel === 'ATT IMU' && s.attitudeState === 'valid' && s.pitchDeg !== null,
    6000,
  );
  // The calibrate button is disabled while sampling, which can move keyboard
  // focus away from the drawer in Chromium; focus the dialog explicitly, as
  // openDrawer() does, before sending Escape.
  await page.locator('#settings-drawer .drawer-panel').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeHidden();
}

/** Read state and the RA layer atomically: both change in the same frame. */
async function readStateAndRa(page: Page): Promise<{ state: PfdState; raText: string }> {
  return page.evaluate(() => ({
    state: (window as any).__pfd.getState() as PfdState,
    raText: (document.getElementById('pfd-ra')?.textContent ?? '').trim(),
  }));
}

function assertLiveFmaLabels(state: PfdState): void {
  // Column-specific vocabulary of the sensor-inferred presentation contract.
  // In particular, heading source (MAG/TRK) is reported in headingSourceLabel
  // and on the heading tape, no longer as a live FMA label.
  const allowed = [
    /^(|MAN TOGA|THR CLB|SPEED|GPS LOST|GPS ---)$/,
    /^(|SRS|CLB|DES|ALT\*|ALT CRZ|ALT|LAND|FLARE|GS ---)$/,
    /^(|RWY|HDG|ROLL OUT|HDG ---)$/,
    /^(|ALT ---)$/,
    /^(AP1|1 FD 2|A\/THR|RA ---)$/,
  ];
  expect(state.mode).toBe('live');
  expect(state.fma).toHaveLength(5);
  for (const [index, column] of state.fma.entries()) {
    for (const line of column) {
      expect(line.text, `unexpected live FMA label "${line.text}" in column ${index}`).toMatch(allowed[index]);
    }
  }
}

function parseHorizon(transform: string | null): { dy: number; rotate: number } {
  const match =
    /translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+)\) translate\(([-\d.]+) ([-\d.]+)\)/.exec(
      transform ?? '',
    );
  if (!match) throw new Error(`unexpected horizon transform: ${String(transform)}`);
  return { dy: Number(match[5]), rotate: Number(match[3]) };
}

function parseBankPointer(transform: string | null): number {
  const match = /rotate\(([-\d.]+) /.exec(transform ?? '');
  if (!match) throw new Error(`unexpected bank-pointer transform: ${String(transform)}`);
  return Number(match[1]);
}

async function startRelativeOnlyOrientation(
  page: Page,
  alpha: number,
  beta: number,
  gamma: number,
): Promise<void> {
  await page.evaluate(
    (pose) => {
      const w = window as any;
      if (w.__auditRelTimer) clearInterval(w.__auditRelTimer);
      w.__auditRelPose = pose;
      w.__auditRelTimer = setInterval(() => {
        const p = w.__auditRelPose;
        const event = new Event('deviceorientation', { bubbles: true });
        Object.assign(event, {
          alpha: p.alpha,
          beta: p.beta,
          gamma: p.gamma,
          absolute: false,
        });
        window.dispatchEvent(event);
      }, 35);
    },
    { alpha, beta, gamma },
  );
}

async function stopRelativeOnlyOrientation(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    if (w.__auditRelTimer) clearInterval(w.__auditRelTimer);
    w.__auditRelTimer = null;
  });
}

/**
 * A GPS stream whose descent rate can be changed without an altitude jump.
 * Used for the PULL UP recovery test (mocks.ts keeps its profile immutable).
 */
async function startMutableGpsStream(
  page: Page,
  options: {
    startAltitudeM: number;
    descentMps: number;
    speedMps: number;
    headingDeg: number;
    intervalMs: number;
  },
): Promise<void> {
  await page.evaluate((o) => {
    const w = window as any;
    if (w.__auditGpsTimer) clearInterval(w.__auditGpsTimer);
    w.__auditGpsState = { altitudeM: o.startAltitudeM, descentMps: o.descentMps };
    w.__auditGpsTimer = setInterval(() => {
      const profile = w.__auditGpsState;
      w.__test.emitGps({
        latitude: 23.3924,
        longitude: 113.2988,
        altitudeM: profile.altitudeM,
        speedMps: o.speedMps,
        headingDeg: o.headingDeg,
      });
      profile.altitudeM -= (profile.descentMps * o.intervalMs) / 1000;
    }, o.intervalMs);
  }, options);
}

async function setMutableDescent(page: Page, descentMps: number): Promise<void> {
  await page.evaluate((rate) => {
    const w = window as any;
    if (w.__auditGpsState) w.__auditGpsState.descentMps = rate;
  }, descentMps);
}

async function stopMutableGpsStream(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    if (w.__auditGpsTimer) clearInterval(w.__auditGpsTimer);
    w.__auditGpsTimer = null;
  });
}

/** Emulate a background/foreground transition the way main.ts observes it. */
async function setDocumentHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

// ---------------------------------------------------------------------------
// 1. Calibrated attitude: physical tilt -> state -> PFD geometry
// ---------------------------------------------------------------------------
test('calibrated pitch/roll/heading signs drive the PFD horizon, bank pointer and heading tape', async ({
  page,
}) => {
  await bootLive(page);
  await startGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 0,
    speedMps: 80 / KT_PER_MPS,
    headingDeg: 90,
  });
  await startOrientationStream(page, 30, 20, 10, 0);

  await waitForState(page, (s) => s.attitudeState === 'uncalibrated', 6000);
  await expect(page.locator('#pfd-horizon > g')).toHaveCount(0);
  await expect(page.locator('#pfd-att-flag')).toContainText('UNCAL');

  await calibrateAtCurrentPose(page);
  let state = await waitForState(
    page,
    (s) => s.attitudeSourceLabel === 'ATT IMU' && s.attitudeState === 'valid' && s.pitchDeg !== null,
  );
  expect(Math.abs(state.pitchDeg ?? 99)).toBeLessThan(0.4);
  expect(Math.abs(state.rollDeg ?? 99)).toBeLessThan(0.4);
  expect(Math.abs((state.headingDeg ?? 999) - 0)).toBeLessThan(0.5);
  expect(state.headingSourceLabel).toBe('MAG');
  assertLiveFmaLabels(state);
  await expect(page.locator('#pfd-att-flag')).toHaveText('');
  await expect(page.locator('#pfd-horizon > g')).toHaveCount(1);

  const raText = ((await page.locator('#pfd-ra').textContent()) ?? '').trim();
  const raBox = await page.locator('#pfd-ra').boundingBox();
  expect(raText).toMatch(/^\d+$/);
  expect(raBox).not.toBeNull();

  // Raise the nose 5 degrees from the calibrated pose: pitch is positive and
  // the horizon group moves DOWN (+y), not up.
  await startOrientationStream(page, 30, 25, 10, 0);
  state = await waitForState(page, (s) => s.pitchDeg !== null && s.pitchDeg > 4.4 && s.pitchDeg < 5.6, 6000);
  expect(Math.abs(state.rollDeg ?? 9)).toBeLessThan(0.6);
  expect(state.headingSourceLabel).toBe('MAG');
  let horizon = parseHorizon(await page.locator('#pfd-horizon > g').getAttribute('transform'));
  expect(horizon.dy).toBeGreaterThan(40);
  expect(horizon.dy).toBeCloseTo(state.pitchDeg! * 8.4, 0);
  let bank = parseBankPointer(await page.locator('#pfd-bank-pointer > g').getAttribute('transform'));
  expect(bank).toBeCloseTo(-state.rollDeg!, 1);

  // Right bank: roll positive, horizon and its attached bank pointer both
  // rotate counter-clockwise (negative SVG angle).  The bank pointer therefore
  // moves left for a right bank, as in the 2026-12-29 reference segment.
  await startOrientationStream(page, 30, 20, 20, 0);
  state = await waitForState(page, (s) => s.rollDeg !== null && s.rollDeg > 8.5, 6000);
  expect(state.rollDeg!).toBeLessThan(10.5);
  expect(Math.abs(state.pitchDeg ?? 9)).toBeLessThan(1);
  horizon = parseHorizon(await page.locator('#pfd-horizon > g').getAttribute('transform'));
  bank = parseBankPointer(await page.locator('#pfd-bank-pointer > g').getAttribute('transform'));
  expect(horizon.rotate).toBeLessThan(-8);
  expect(horizon.rotate).toBeCloseTo(-state.rollDeg!, 1);
  expect(bank).toBeLessThan(-8);
  expect(bank).toBeCloseTo(-state.rollDeg!, 1);

  // Left bank: all signs invert.
  await startOrientationStream(page, 30, 20, 0, 0);
  state = await waitForState(page, (s) => s.rollDeg !== null && s.rollDeg < -8.5, 6000);
  expect(state.rollDeg!).toBeGreaterThan(-10.5);
  horizon = parseHorizon(await page.locator('#pfd-horizon > g').getAttribute('transform'));
  bank = parseBankPointer(await page.locator('#pfd-bank-pointer > g').getAttribute('transform'));
  expect(horizon.rotate).toBeGreaterThan(8);
  expect(horizon.rotate).toBeCloseTo(-state.rollDeg!, 1);
  expect(bank).toBeGreaterThan(8);
  expect(bank).toBeCloseTo(-state.rollDeg!, 1);

  // RA is attached to the rolling horizon ball: with the left-bank pose above
  // it rotates by -roll (positive SVG angle) about the ball centre and its
  // bottom anchor swings left.  Pitch alone must not move it at all.
  await expect(page.locator('#pfd-ra')).toHaveText(raText);
  const raBoxAfter = await page.locator('#pfd-ra').boundingBox();
  expect(raBoxAfter).not.toBeNull();
  const raGroupTransform = await page.locator('#pfd-ra > g').getAttribute('transform');
  const raAngleMatch = /^rotate\(([-\d.]+) 359 428\.5\)$/.exec(raGroupTransform ?? '');
  expect(raAngleMatch, `unexpected RA transform ${String(raGroupTransform)}`).not.toBeNull();
  expect(Number(raAngleMatch![1])).toBeCloseTo(-state.rollDeg!, 1);
  expect(raBoxAfter!.x).toBeLessThan(raBox!.x - 5);
  // Return to the calibrated zero-bank pose: the RA box returns to its
  // original screen position.
  await startOrientationStream(page, 30, 20, 10, 0);
  state = await waitForState(
    page,
    (s) => s.rollDeg !== null && Math.abs(s.rollDeg) < 0.5 && Math.abs(s.pitchDeg ?? 99) < 0.5,
    6000,
  );
  const raBoxLevelAgain = await page.locator('#pfd-ra').boundingBox();
  expect(raBoxLevelAgain).not.toBeNull();
  expect(Math.abs(raBoxLevelAgain!.x - raBox!.x)).toBeLessThan(0.1);
  expect(Math.abs(raBoxLevelAgain!.y - raBox!.y)).toBeLessThan(0.1);
  // Pitch alone (~20°) with zero bank: the RA box must stay at the same level
  // position, proving it is not pitch-translated.
  await startOrientationStream(page, 30, 40, 10, 0);
  state = await waitForState(
    page,
    (s) => s.rollDeg !== null && Math.abs(s.rollDeg) < 0.6 && (s.pitchDeg ?? 0) > 19,
    6000,
  );
  const raBoxPitchOnly = await page.locator('#pfd-ra').boundingBox();
  expect(raBoxPitchOnly).not.toBeNull();
  expect(Math.abs(raBoxPitchOnly!.x - raBox!.x)).toBeLessThan(0.1);
  expect(Math.abs(raBoxPitchOnly!.y - raBox!.y)).toBeLessThan(0.1);

  // Heading: MAG stays the source label, wraps correctly and the heading tape
  // shows the matching centre region (33x for 330, 02x for 020).
  await startOrientationStream(page, 30, 20, 10, 330);
  state = await waitForState(
    page,
    (s) => s.headingSourceLabel === 'MAG' && s.headingDeg !== null && Math.abs(s.headingDeg - 330) < 0.6,
    6000,
  );
  expect(state.fma[2].map((line) => line.text)).toEqual(['HDG']);
  await expect(page.locator('#pfd-heading-world')).toContainText('33');
  await startOrientationStream(page, 30, 20, 10, 20);
  state = await waitForState(page, (s) => s.headingDeg !== null && Math.abs(s.headingDeg - 20) < 0.6, 6000);
  expect(state.headingSourceLabel).toBe('MAG');
  await expect(page.locator('#pfd-heading-world')).toContainText('02');
  await expect(page.locator('#pfd-heading-world')).not.toContainText('33');
  assertLiveFmaLabels(state);

  await stopOrientationStream(page);
  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 2. Heading source: absolute cache expiry while relative samples stay live
// ---------------------------------------------------------------------------
test('absolute magnetic heading falls back to GPS TRK after 5 s of relative-only orientation events', async ({
  page,
}) => {
  await bootLive(page);
  await startGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 0,
    speedMps: 80 / KT_PER_MPS,
    headingDeg: 90,
  });
  await startOrientationStream(page, 0, 20, 0, 0);
  await waitForState(page, (s) => s.attitudeState === 'uncalibrated', 6000);
  await calibrateAtCurrentPose(page);
  let state = await waitForState(
    page,
    (s) => s.attitudeSourceLabel === 'ATT IMU' && s.headingSourceLabel === 'MAG',
  );
  expect(Math.abs((state.headingDeg ?? 999) - 0)).toBeLessThan(0.5);
  await expect(page.locator('#pfd-heading-world')).toContainText('00');
  await expect(page.locator('#pfd-fma')).not.toContainText('MAG');

  await stopOrientationStream(page);
  const switchedAt = Date.now();
  await startRelativeOnlyOrientation(page, 0, 22, 0);
  state = await waitForState(
    page,
    (s) => s.attitudeSourceLabel === 'ATT IMU' && s.pitchDeg !== null && s.pitchDeg > 1.4 && s.pitchDeg < 2.6,
    4000,
  );
  // Early in the 5 s absolute-heading cache window the heading is still MAG.
  await page.waitForTimeout(900);
  state = await getPfdState(page);
  expect(state.headingSourceLabel).toBe('MAG');
  expect(Math.abs((state.headingDeg ?? 999) - 0)).toBeLessThan(0.5);
  expect(state.attitudeSourceLabel).toBe('ATT IMU');
  expect(state.pitchDeg!).toBeGreaterThan(1.4);

  state = await waitForState(
    page,
    (s) =>
      s.headingSourceLabel === 'TRK' &&
      s.headingDeg !== null &&
      Math.abs(s.headingDeg - 90) < 0.5,
    8000,
  );
  const elapsedMs = Date.now() - switchedAt;
  expect(elapsedMs).toBeGreaterThanOrEqual(4200);
  expect(elapsedMs).toBeLessThan(7500);
  expect(state.attitudeSourceLabel).toBe('ATT IMU');
  expect(state.attitudeState).toBe('valid');
  expect(state.pitchDeg!).toBeGreaterThan(1.4);
  expect(state.pitchDeg!).toBeLessThan(2.6);
  expect(state.fma[2].map((line) => line.text)).toEqual(['HDG']);
  await expect(page.locator('#pfd-heading-world')).toContainText('09');
  await expect(page.locator('#pfd-heading-world')).not.toContainText('00');
  assertLiveFmaLabels(state);

  await stopRelativeOnlyOrientation(page);
  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 3. Orientation loss -> GPS EST -> full stale flags -> recovery
// ---------------------------------------------------------------------------
test('orientation staleness degrades to labelled GPS estimate, and with GPS loss to STALE flags, then recovers', async ({
  page,
}) => {
  await bootLive(page);
  await startGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 2,
    speedMps: 80 / KT_PER_MPS,
    headingDeg: 90,
  });
  await startOrientationStream(page, 0, 20, 0, 0);
  await waitForState(page, (s) => s.attitudeState === 'uncalibrated', 6000);
  await calibrateAtCurrentPose(page);
  let state = await waitForState(
    page,
    (s) => s.attitudeSourceLabel === 'ATT IMU' && s.attitudeState === 'valid' && s.pitchDeg !== null,
  );
  expect(Math.abs(state.pitchDeg ?? 9)).toBeLessThan(0.4);
  expect(state.headingSourceLabel).toBe('MAG');

  await stopOrientationStream(page);
  state = await waitForState(page, (s) => s.attitudeSourceLabel === 'GPS EST', 8000);
  expect(state.attitudeState).toBe('valid');
  expect(state.pitchDeg).not.toBeNull();
  expect(state.pitchDeg!).toBeLessThan(-1.5);
  expect(state.pitchDeg!).toBeGreaterThan(-4.5);
  expect(Math.abs(state.rollDeg ?? 9)).toBeLessThan(0.6);
  expect(state.headingSourceLabel).toBe('TRK');
  expect(Math.abs((state.headingDeg ?? 999) - 90)).toBeLessThan(0.8);
  expect(state.messages.some((m) => m.id === 'att-gps-est')).toBe(true);
  expect(state.fma[2].map((line) => line.text)).toEqual(['HDG']);
  const gpsHorizon = parseHorizon(await page.locator('#pfd-horizon > g').getAttribute('transform'));
  expect(gpsHorizon.dy).toBeLessThan(-10);
  expect(gpsHorizon.dy).toBeCloseTo(state.pitchDeg! * 8.4, 0);
  await expect(page.locator('#pfd-att-flag')).toHaveText('');
  assertLiveFmaLabels(state);

  await stopGpsStream(page);
  state = await waitForState(
    page,
    (s) => s.speedKt === null && s.attitudeState === 'stale' && s.messages.some((m) => m.id === 'gps-stale'),
    12000,
  );
  expect(state.altitudeFt).toBeNull();
  expect(state.raFt).toBeNull();
  expect(state.verticalSpeedFpm).toBeNull();
  expect(state.headingDeg).toBeNull();
  expect(state.pitchDeg).toBeNull();
  expect(state.rollDeg).toBeNull();
  expect(state.messages.some((m) => m.id === 'att-gps-est')).toBe(false);
  expect(state.fma.map((column) => column.map((line) => line.text))).toEqual([
    ['GPS LOST'],
    ['GS ---'],
    ['HDG ---'],
    ['ALT ---'],
    ['RA ---'],
  ]);
  await expect(page.locator('#pfd-att-flag')).toContainText('STALE');
  await expect(page.locator('#pfd-horizon')).toHaveText('');
  await expect(page.locator('#pfd-ra')).toHaveText('');
  await expect(page.locator('#pfd-heading-world')).toHaveText('');
  await expect(page.locator('#pfd-speed-world')).toHaveText('');
  await expect(page.locator('#pfd-vsi-world')).toContainText('---');
  await expect(page.locator('#pfd-fma')).toContainText('GPS LOST');

  // Reacquiring both sensors restores calibrated IMU attitude and live values.
  await startGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 2,
    speedMps: 80 / KT_PER_MPS,
    headingDeg: 90,
  });
  await startOrientationStream(page, 0, 20, 0, 0);
  state = await waitForState(
    page,
    (s) =>
      s.attitudeSourceLabel === 'ATT IMU' &&
      s.attitudeState === 'valid' &&
      s.speedKt !== null &&
      s.altitudeFt !== null &&
      s.headingSourceLabel === 'MAG',
    10000,
  );
  expect(Math.abs(state.pitchDeg ?? 9)).toBeLessThan(0.4);
  expect(Math.abs(state.rollDeg ?? 9)).toBeLessThan(0.4);
  expect(Math.abs((state.headingDeg ?? 999) - 0)).toBeLessThan(0.5);
  expect(state.messages.some((m) => m.id === 'gps-stale')).toBe(false);
  await expect(page.locator('#pfd-att-flag')).toHaveText('');
  await expect(page.locator('#pfd-horizon > g')).toHaveCount(1);
  assertLiveFmaLabels(state);

  await stopOrientationStream(page);
  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 4. GPS loss with a healthy calibrated IMU
// ---------------------------------------------------------------------------
test('GPS loss clears speed, altitude, RA and V/S but keeps calibrated IMU attitude and magnetic heading', async ({
  page,
}) => {
  await bootLive(page);
  await startGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 0,
    speedMps: 150 / KT_PER_MPS,
    headingDeg: 90,
  });
  await startOrientationStream(page, 0, 20, 0, 120);
  await waitForState(page, (s) => s.attitudeState === 'uncalibrated', 6000);
  await calibrateAtCurrentPose(page);
  let state = await waitForState(
    page,
    (s) =>
      s.attitudeSourceLabel === 'ATT IMU' &&
      s.attitudeState === 'valid' &&
      s.headingSourceLabel === 'MAG' &&
      s.speedKt !== null &&
      s.raFt !== null,
  );
  expect(Math.abs((state.headingDeg ?? 999) - 120)).toBeLessThan(0.7);
  expect(state.fma[2].map((line) => line.text)).toEqual(['HDG']);
  await expect(page.locator('#pfd-heading-world')).toContainText('12');

  await stopGpsStream(page);
  state = await waitForState(
    page,
    (s) =>
      s.speedKt === null &&
      s.altitudeFt === null &&
      s.raFt === null &&
      s.verticalSpeedFpm === null &&
      s.headingSourceLabel === 'MAG' &&
      s.messages.some((m) => m.id === 'gps-stale'),
    12000,
  );
  expect(state.attitudeSourceLabel).toBe('ATT IMU');
  expect(state.attitudeState).toBe('valid');
  expect(Math.abs(state.pitchDeg ?? 9)).toBeLessThan(0.5);
  expect(Math.abs(state.rollDeg ?? 9)).toBeLessThan(0.5);
  expect(Math.abs((state.headingDeg ?? 999) - 120)).toBeLessThan(0.8);
  expect(state.messages.some((m) => m.id === 'att-gps-est')).toBe(false);
  expect(state.speedMarkers).toEqual([]);
  expect(state.fma.map((column) => column.map((line) => line.text))).toEqual([
    ['GPS LOST'],
    ['GS ---'],
    ['HDG ---'],
    ['ALT ---'],
    ['RA ---'],
  ]);
  await expect(page.locator('#pfd-speed-world')).toHaveText('');
  await expect(page.locator('#pfd-ra')).toHaveText('');
  // With no valid speed there are no speed bugs at all, including the
  // user-configured V1/Vr/V2.
  await expect(page.locator('#pfd-speed-markers')).toHaveText('');
  await expect(page.locator('#pfd-vsi-world')).toContainText('---');
  await expect(page.locator('#pfd-heading-world')).toContainText('12');
  await expect(page.locator('#pfd-horizon > g')).toHaveCount(1);
  await expect(page.locator('#pfd-bank-pointer > g')).toHaveCount(1);
  await expect(page.locator('#pfd-att-flag')).toHaveText('');
  await expect(page.locator('#pfd-alerts')).toHaveText('');
  assertLiveFmaLabels(state);

  await startGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 0,
    speedMps: 150 / KT_PER_MPS,
    headingDeg: 90,
  });
  state = await waitForState(
    page,
    (s) =>
      s.speedKt !== null &&
      s.speedKt > 149 &&
      s.altitudeFt !== null &&
      s.headingSourceLabel === 'MAG' &&
      s.flightDirector !== null &&
      s.fma[0][0]?.text !== 'GPS LOST',
    10000,
  );
  expect(state.attitudeSourceLabel).toBe('ATT IMU');
  expect(state.attitudeState).toBe('valid');
  expect(Math.abs((state.headingDeg ?? 999) - 120)).toBeLessThan(0.8);
  await expect(page.locator('#pfd-att-flag')).toHaveText('');
  await expect(page.locator('#pfd-horizon > g')).toHaveCount(1);
  assertLiveFmaLabels(state);

  await stopOrientationStream(page);
  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 5. Native RA 10/5/1 ft quantisation and 2500 ft gate, sample by sample
// ---------------------------------------------------------------------------
test('live RA DOM equals the native three-band rounding of unrounded state.raFt across the 2500 ft gate and clamp boundaries', async ({
  page,
}) => {
  await bootLive(page);
  const alt = await probeAltimetry(page);
  const cases: Array<{ aglFt: number; visible: boolean; displayed: string | null }> = [
    { aglFt: 2499.3, visible: true, displayed: '2500' },
    { aglFt: 2500.6, visible: false, displayed: null },
    { aglFt: 3000, visible: false, displayed: null },
    { aglFt: 1872.4, visible: true, displayed: '1870' },
    { aglFt: 1872.6, visible: true, displayed: '1870' },
    { aglFt: 1874.9, visible: true, displayed: '1870' },
    { aglFt: 1875.1, visible: true, displayed: '1880' },
    { aglFt: 1002.6, visible: true, displayed: '1000' },
    { aglFt: 1000.1, visible: true, displayed: '1000' },
    { aglFt: 502.4, visible: true, displayed: '500' },
    { aglFt: 497.6, visible: true, displayed: '500' },
    { aglFt: 100.1, visible: true, displayed: '100' },
    { aglFt: 97.4, visible: true, displayed: '100' },
    { aglFt: 50.2, visible: true, displayed: '50' },
    { aglFt: 47.4, visible: true, displayed: '45' },
    { aglFt: 10.1, visible: true, displayed: '10' },
    { aglFt: 7.6, visible: true, displayed: '8' },
    { aglFt: 2.6, visible: true, displayed: '3' },
    { aglFt: 2.4, visible: true, displayed: '2' },
    { aglFt: 0.2, visible: true, displayed: '0' },
    { aglFt: -0.2, visible: true, displayed: '0' },
    { aglFt: -49.0, visible: true, displayed: '0' },
    { aglFt: -60.0, visible: false, displayed: null },
  ];

  for (const item of cases) {
    const altitudeM = alt.toH(item.aglFt);
    await emitGps(page, { ...GZ, altitudeM, speedMps: 5, headingDeg: 90 });
    const expectedAltFt = (altitudeM - alt.geoidN) * FT_PER_M;
    await waitForState(
      page,
      (s) => s.mode === 'live' && s.altitudeFt !== null && Math.abs(s.altitudeFt - expectedAltFt) < 0.05,
      4000,
    );
    const { state, raText: dom } = await readStateAndRa(page);
    await expect(page.locator('#pfd-host')).toHaveAttribute('data-ra-quality', 'coarse');

    if (item.visible) {
      // The internal value is NOT rounded to the display bands (except for
      // sub-zero noise that the pipeline clamps before exposing raFt).
      if (item.aglFt >= 0) {
        expect(state.raFt).not.toBeNull();
        expect(Math.abs(state.raFt! - item.aglFt)).toBeLessThan(0.15);
      } else {
        expect(state.raFt).toBe(0);
      }
      expect(state.showRa).toBe(true);
      expect(state.raQuality).toBe('coarse');
      expect(dom, `RA text at AGL ${item.aglFt}`).toBe(item.displayed);
      expect(Number(dom)).toBe(roundRadioAltitude(state.raFt!));
      await expect(page.locator('#pfd-ra text')).toHaveAttribute(
        'fill',
        Number(dom) < 400 ? '#ffb000' : '#00ff03',
      );
      expect(state.messages.some((m) => m.id === 'ra-coarse')).toBe(true);
      expect(state.messages.some((m) => m.id === 'ra-invalid')).toBe(false);
    } else {
      expect(state.raFt).toBeNull();
      expect(state.showRa).toBe(false);
      expect(state.raQuality).toBe('coarse');
      await expect(page.locator('#pfd-ra')).toHaveText('');
      await expect(page.locator('#pfd-ra text')).toHaveCount(0);
      // The RA layer is hidden above the gate; the game-style FMA is
      // independent of this raw-RA display gate.
      if (item.aglFt < -50) {
        expect(state.messages.some((m) => m.id === 'ra-invalid')).toBe(true);
      } else {
        expect(state.messages.some((m) => m.id === 'ra-invalid')).toBe(false);
      }
    }
    assertLiveFmaLabels(state);
  }
});

// ---------------------------------------------------------------------------
// 6. RA hidden above 2500 ft, but raw AGL still drives inference; crossing
//    below 2500 restores RA/VAPP and switches the fifth FMA column
// ---------------------------------------------------------------------------
test('above 2500 ft AGL RA is hidden while inference uses raw AGL; crossing below restores RA and adds VAPP', async ({
  page,
}) => {
  await bootLive(page);
  const alt = await probeAltimetry(page);
  await reloadFresh(page);
  await startGpsStream(page, {
    startAltitudeM: alt.toH(2800),
    descentMps: 10,
    speedMps: 179 / KT_PER_MPS,
    headingDeg: 90,
  });

  let inference = await waitForInference(page, (i) => i.active && i.flapConfig === 2, 15000);
  expect(inference.phase).toBe('descent');
  expect(inference.approach).toBe(false);
  let state = await getPfdState(page);
  expect(state.raFt).toBeNull();
  expect(state.showRa).toBe(false);
  expect(state.raQuality).toBe('coarse');
  // The presentation layer infers SPEED / DES from the sustained descent.
  state = await waitForState(
    page,
    (s) => s.fma[0][0]?.text === 'SPEED' && s.fma[1][0]?.text === 'DES',
    8000,
  );
  expect(state.fma.map((column) => column.map((line) => line.text))).toEqual([
    ['SPEED'],
    ['DES'],
    ['HDG'],
    [],
    ['AP1', '1 FD 2', 'A/THR'],
  ]);
  expect(state.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
  expect(inference.speedMarkers.map((m) => m.kind)).toEqual(['vls', 'vmax', 'vfe']);
  expect(inference.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBeCloseTo(139.7, 1);
  expect(inference.speedMarkers.find((m) => m.kind === 'vfe')?.valueKt).toBeCloseTo(185.1, 1);
  expect(inference.speedMarkers.find((m) => m.kind === 'vapp')).toBeUndefined();
  expect(state.speedMarkers).toEqual(inference.speedMarkers);
  expect(state.targetSpeedKt).toBe(209);
  await expect(page.locator('#pfd-ra')).toHaveText('');
  await expect(page.locator('#pfd-speed-markers')).toContainText('VLS');
  await expect(page.locator('#pfd-speed-markers')).toContainText('VFE');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VAPP');
  await expect(page.locator('#pfd-fma')).not.toContainText('RA COARSE');
  await expect(page.locator('#pfd-fma')).toContainText('SPEED');
  await expect(page.locator('#pfd-fma')).toContainText('DES');
  assertLiveFmaLabels(state);

  state = await waitForState(
    page,
    (s) => s.showRa === true && s.raFt !== null && s.raFt <= 2500 && s.raQuality === 'coarse',
    15000,
  );
  const atGate = await readStateAndRa(page);
  state = atGate.state;
  inference = await getInference(page);
  expect(inference.active).toBe(true);
  expect(inference.approach).toBe(true);
  expect(inference.speedMarkers.map((m) => m.kind)).toEqual(['vls', 'vmax', 'vfe', 'vapp']);
  expect(inference.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBeCloseTo(139.7, 1);
  expect(inference.speedMarkers.find((m) => m.kind === 'vfe')?.valueKt).toBeCloseTo(185.1, 1);
  expect(inference.speedMarkers.find((m) => m.kind === 'vapp')?.valueKt).toBe(135);
  expect(state.speedMarkers.map((m) => m.kind)).toEqual(['vls', 'vmax', 'vfe', 'vapp']);
  expect(state.raFt!).toBeGreaterThan(0);
  const raText = atGate.raText;
  // The renderer uses the native three-band rule (10 ft above 50 ft), not a
  // simple 5 ft rounding; use the same exported display function here.
  expect(raText).toBe(String(roundRadioAltitude(state.raFt!)));
  await expect(page.locator('#pfd-ra text')).toHaveAttribute(
    'fill',
    Number(raText) < 400 ? '#ffb000' : '#00ff03',
  );
  // At 179 kt the 135 kt VAPP bug sits at y ~= 657, below the visible tape
  // window (which ends at 643), so the state carries it but the SVG clips it.
  await expect(page.locator('#pfd-speed-markers')).toContainText('VLS');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VAPP');
  expect(state.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
  expect(state.messages.some((m) => m.id === 'ra-coarse')).toBe(true);
  expect(state.messages.some((m) => m.id === 'pull-up')).toBe(false);
  expect(state.speedKt!).toBeGreaterThan(178);
  expect(state.speedKt!).toBeLessThan(180);
  expect(state.targetSpeedKt).toBe(209);
  assertLiveFmaLabels(state);

  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 7. Inference AGL ceiling (10000 ft) and ground gating (AGL <= 50 ft)
// ---------------------------------------------------------------------------
test('inference markers disappear above 10000 ft AGL and on ground, and appear again inside the airborne window', async ({
  page,
}) => {
  await bootLive(page);
  const alt = await probeAltimetry(page);
  await reloadFresh(page);
  await startGpsStream(page, {
    startAltitudeM: alt.toH(12000),
    descentMps: 100,
    speedMps: 179 / KT_PER_MPS,
    headingDeg: 90,
  });

  // First descent estimate is available around 2.6 s, still above 10000 ft.
  let inference = await waitForInference(page, (i) => i.phase === 'descent', 8000);
  expect(inference.active).toBe(false);
  expect(inference.flapConfig).toBe(0);
  expect(inference.speedMarkers).toEqual([]);
  let state = await getPfdState(page);
  expect(state.showRa).toBe(false);
  expect(state.raFt).toBeNull();
  expect(state.speedKt!).toBeGreaterThan(178);
  expect(state.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
  // Cruise/descent phase: V1/Vr are takeoff-only bugs and are not shown.
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('1');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VLS');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VFE');
  await expect(page.locator('#pfd-fma')).not.toContainText('VLS');
  assertLiveFmaLabels(state);

  // Descending through 10000 ft AGL re-enables the inference.
  inference = await waitForInference(page, (i) => i.active === true, 10000);
  expect(['climb', 'level', 'descent']).toContain(inference.phase);
  expect(inference.phase).not.toBe('ground');
  inference = await waitForInference(page, (i) => i.active && i.flapConfig === 2, 6000);
  expect(inference.speedMarkers.map((m) => m.kind)).toEqual(['vls', 'vmax', 'vfe']);
  expect(inference.approach).toBe(false);
  state = await getPfdState(page);
  expect(state.showRa).toBe(false);
  expect(state.raFt).toBeNull();
  await expect(page.locator('#pfd-speed-markers')).toContainText('VLS');
  await expect(page.locator('#pfd-speed-markers')).toContainText('VFE');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VAPP');
  await expect(page.locator('#pfd-ra')).toHaveText('');

  // Start a fresh stream at 20 ft AGL, still at high ground speed: only the
  // AGL branch can call this "ground".  RA must be visible while markers clear.
  await startGpsStream(page, {
    startAltitudeM: alt.toH(20),
    descentMps: 0,
    speedMps: 150 / KT_PER_MPS,
    headingDeg: 90,
  });
  state = await waitForState(page, (s) => s.showRa === true && s.raFt !== null && s.raFt <= 50, 6000);
  inference = await waitForInference(page, (i) => i.phase === 'ground' && i.active === false, 5000);
  expect(inference.flapConfig).toBe(0);
  expect(inference.speedMarkers).toEqual([]);
  expect(state.raFt!).toBeGreaterThan(15);
  expect(state.raFt!).toBeLessThan(25);
  // The inferred VLS/VFE markers are gone.  The configured takeoff bugs are
  // gated by the live-mode phase (not by the inference phase) and may already
  // be hidden here if the previous descent left the mode in landing/rollout,
  // so this check intentionally asserts only the inference-related markers.
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VLS');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VFE');
  await expect(page.locator('#pfd-ra')).toContainText('20');
  await expect(page.locator('#pfd-ra text')).toHaveAttribute('fill', '#ffb000'); // RA ~20 ft
  state = await getPfdState(page);
  expect(state.fma[4].map((line) => line.text)).toEqual(['AP1', '1 FD 2', 'A/THR']);
  expect(state.speedKt!).toBeGreaterThan(148);
  assertLiveFmaLabels(state);

  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 8. Background reset and 2 s GPS reacquisition confirmation for inference
// ---------------------------------------------------------------------------
test('background clears inferred markers while configured V-speed bugs remain, and reacquisition needs fresh 2 s confirmation', async ({
  page,
}) => {
  await bootLive(page);
  const alt = await probeAltimetry(page);
  await reloadFresh(page);
  await startGpsStream(page, {
    startAltitudeM: alt.toH(800),
    descentMps: 2,
    speedMps: 179 / KT_PER_MPS,
    headingDeg: 90,
  });
  await waitForInference(page, (i) => i.active && i.flapConfig === 2, 15000);
  await expect(page.locator('#pfd-speed-markers')).toContainText('VLS');

  await setDocumentHidden(page, true);
  await waitForInference(page, (i) => i.active === false && i.speedMarkers.length === 0, 1800);
  // Only the inferred VLS/VFE/VAPP markers are cleared.  This test is in
  // flight, so the takeoff-only V1/Vr bugs are already hidden.
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('1');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VLS');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VFE');

  // Stay hidden longer than the GPS freshness window, as a real backgrounded
  // page would, so the pipeline is genuinely stale when the page returns.
  await stopGpsStream(page);
  await page.waitForTimeout(5600);
  let state = await getPfdState(page);
  expect(state.speedKt).toBeNull();
  expect(state.messages.some((m) => m.id === 'gps-stale')).toBe(true);
  expect(state.speedMarkers).toEqual([]);

  await setDocumentHidden(page, false);
  const reacquiredAt = Date.now();
  await startGpsStream(page, {
    startAltitudeM: alt.toH(850),
    descentMps: 2,
    speedMps: 179 / KT_PER_MPS,
    headingDeg: 90,
  });
  await page.waitForTimeout(1100);
  state = await getPfdState(page);
  // Raw GPS values return immediately ...
  expect(state.speedKt).not.toBeNull();
  expect(state.altitudeFt).not.toBeNull();
  // ... but inferred markers must wait for the 2 s fresh confirmation.  The
  // takeoff-only V1/Vr bugs do not return at this airborne altitude, and V2
  // is not a tape bug on the A320 (it drives the SRS target speed).
  expect(state.speedMarkers).toEqual([]);
  let inference = await getInference(page);
  expect(inference.active).toBe(false);
  expect(inference.phase).toBe('unavailable');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('1');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VLS');
  await expect(page.locator('#pfd-speed-markers')).not.toContainText('VFE');

  inference = await waitForInference(page, (i) => i.active === true && i.speedMarkers.length > 0, 6000);
  const confirmMs = Date.now() - reacquiredAt;
  expect(confirmMs).toBeGreaterThanOrEqual(1900);
  expect(confirmMs).toBeLessThan(6000);
  await expect(page.locator('#pfd-speed-markers')).toContainText('VLS');
  state = await getPfdState(page);
  expect(state.speedKt).not.toBeNull();
  assertLiveFmaLabels(state);

  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 9. PULL UP: coarse DEM trigger, red overlay, audio request, recovery clear
// ---------------------------------------------------------------------------
test('low-altitude fast descent raises PULL UP with coarse DEM, requests terrain audio, and clears after recovery', async ({
  page,
}) => {
  await bootLive(page);
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));

  // One probe fix at 250 m ellipsoid (~790 ft AGL at GZ).  The stream below
  // starts from the same altitude, so the V/S regression has no step change.
  await emitGps(page, { ...GZ, altitudeM: H_PROBE_M, speedMps: 0, headingDeg: 90 });
  let state = await waitForState(page, (s) => s.altitudeFt !== null && s.raFt !== null, 8000);
  expect(state.raQuality).toBe('coarse');

  // Audio needs a user gesture.  Click the PFD itself, as a user would.
  await page.locator('#pfd-svg').click();
  await expect
    .poll(async () => (await page.locator('#audio-state-note').textContent()) ?? '', { timeout: 6000 })
    .toContain('音频已解锁');

  await startMutableGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 20, // ~-3937 fpm
    speedMps: 150 / KT_PER_MPS,
    headingDeg: 90,
    intervalMs: 250,
  });
  state = await waitForState(
    page,
    (s) =>
      s.mode === 'live' &&
      s.raQuality === 'coarse' &&
      s.showRa === true &&
      s.raFt !== null &&
      s.raFt < 1000 &&
      s.messages.some((m) => m.id === 'pull-up'),
    12000,
  );
  const warning = state.messages.find((m) => m.id === 'pull-up');
  expect(warning?.text).toBe('PULL UP');
  expect(warning?.tone).toBe('warning');
  expect(state.verticalSpeedFpm!).toBeLessThan(-2000);
  await expect(page.locator('#pfd-alerts')).toContainText('PULL UP');
  await expect(page.locator('#pfd-alerts rect')).toHaveAttribute('stroke', '#ff3a33');
  await expect(page.locator('#pfd-gpws-arrow')).toBeVisible();
  await expect(page.locator('#pfd-gpws-arrow')).toHaveAttribute('stroke', '#ff5a1e');
  await expect(page.locator('#pfd-ra text')).toHaveAttribute('fill', '#ffb000'); // low-altitude warning case
  await expect(page.locator('#pfd-host')).toHaveAttribute('data-ra-quality', 'coarse');
  expect(state.raFt!).toBeGreaterThan(0);
  assertLiveFmaLabels(state);
  await expect
    .poll(
      () => requests.filter((url) => new URL(url).pathname.endsWith('/audio/gpws/terrain-terrain-pull-up.mp3')).length,
      { timeout: 8000 },
    )
    .toBeGreaterThan(0);

  // Ease into a gentle climb without an altitude step; PULL UP must clear once
  // the RA/V-S envelope exits, not merely when the audio ends.
  await setMutableDescent(page, -0.5);
  state = await waitForState(
    page,
    (s) =>
      s.mode === 'live' &&
      !s.messages.some((m) => m.id === 'pull-up') &&
      !s.messages.some((m) => m.id === 'sink-rate'),
    15000,
  );
  await expect(page.locator('#pfd-alerts')).toHaveText('');
  await expect(page.locator('#pfd-gpws-arrow')).toHaveCount(0);
  expect(state.showRa).toBe(true);
  expect(state.raFt).not.toBeNull();
  expect(state.raQuality).toBe('coarse');
  await expect(page.locator('#pfd-host')).toHaveAttribute('data-ra-quality', 'coarse');
  assertLiveFmaLabels(state);

  await stopMutableGpsStream(page);
});

// ---------------------------------------------------------------------------
// 10. Demo fixture: real simulated FD/LS/RA, isolated from injected live data
// ---------------------------------------------------------------------------
test('internal demo fixture shows simulated FD, LS and green RA and stays isolated from live GPS injection and exit', async ({
  page,
}) => {
  // The demo's approach fixture runs at a 5,000 ft target; the app's
  // user-facing default is now FL300.
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, JSON.stringify(value)),
    { key: 'a320-gps-pfd.settings.v1', value: { selectedAltitudeFt: 5000 } },
  );
  await page.goto('/?demo=1');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await expect.poll(async () => page.evaluate(() => (window as any).__pfd.getMode())).toBe('demo');

  await page.evaluate(() => (window as any).__pfd.setDemoRunning(false));
  await advanceDemo(page, 300);
  let state = await waitForState(page, (s) => s.mode === 'demo' && s.demo?.phaseId === 'approach', 5000);
  expect(state.demo).toBeDefined();
  expect(state.flightDirector).not.toBeNull();
  expect(state.ls.sourceAvailable).toBe(true);
  expect(state.ls.guidanceVisible).toBe(true);
  await expect(page.locator('#pfd-fd > *')).toHaveCount(2);
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(2);
  await expect(page.locator('#pfd-fma')).toContainText('G/S');
  await expect(page.locator('#pfd-fma')).toContainText('LOC');

  await advanceDemo(page, 45);
  state = await waitForState(page, (s) => s.mode === 'demo' && s.showRa === true && s.raFt !== null, 5000);
  expect(state.raQuality).toBe('sim');
  expect(state.ls.guidanceVisible).toBe(true);
  await expect(page.locator('#pfd-fd > *')).toHaveCount(2);
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(2);
  const demoRaText = ((await page.locator('#pfd-ra').textContent()) ?? '').trim();
  expect(demoRaText).toMatch(/^\d+$/);
  expect(Number(demoRaText) % 5).toBe(0);
  await expect(page.locator('#pfd-ra text')).toHaveAttribute(
    'fill',
    Number(demoRaText) < 400 ? '#ffb000' : '#00ff03',
  );
  await expect(page.locator('#pfd-host')).toHaveAttribute('data-ra-quality', 'sim');
  const demoSpeed = state.speedKt;
  const demoHeading = state.headingDeg;
  expect(demoSpeed).not.toBeNull();
  expect(demoHeading).not.toBeNull();

  // Inject live-shaped GPS callbacks while the fixture is mounted.  The PFD
  // must keep showing the scenario snapshot, not the live pipeline.
  await emitGps(page, {
    latitude: GZ.latitude,
    longitude: GZ.longitude,
    altitudeM: 120,
    speedMps: 5,
    headingDeg: 200,
  });
  await page.waitForTimeout(700);
  state = await getPfdState(page);
  expect(state.mode).toBe('demo');
  expect(state.speedKt).toBeCloseTo(demoSpeed!, 5);
  expect(state.headingDeg).toBeCloseTo(demoHeading!, 5);
  await expect(page.locator('#pfd-fd > *')).toHaveCount(2);
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(2);
  expect(await page.evaluate(() => (window as any).__pfd.getMode())).toBe('demo');

  // Leave the fixture (its banner is CSS-hidden, so invoke the real handler).
  await page.evaluate(() => {
    const button = document.getElementById('demo-exit') as HTMLButtonElement | null;
    button?.click();
  });
  state = await waitForState(page, (s) => s.mode === 'live' && s.demo === undefined, 5000);
  expect(state.flightDirector).toBeNull();
  expect(state.targetSpeedKt).toBe(150);
  expect(state.vdevFt).toBeNull();
  expect(state.ls.sourceAvailable).toBe(false);
  expect(state.ls.guidanceVisible).toBe(false);
  await expect(page.locator('#pfd-fd > *')).toHaveCount(0);
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(0);
  await expect(page.locator('#pfd-host')).not.toContainText('CAT3');
  // The GPS fix injected during demo is a normal live source after exit: raw
  // values and sensor-inferred modes drive the PFD again, never demo modes.
  expect(state.speedKt).not.toBeNull();
  expect(state.speedKt!).toBeGreaterThan(9);
  expect(state.speedKt!).toBeLessThan(11);
  expect(state.altitudeFt).not.toBeNull();
  expect(state.headingSourceLabel).toBe('TRK');
  assertLiveFmaLabels(state);
});

// ---------------------------------------------------------------------------
// 11. Map/PFD isolation: map controls and position updates must not redraw the
//     dynamic PFD layers or disturb a calibrated attitude.
// ---------------------------------------------------------------------------
test('map zoom/recenter and GPS position updates do not re-render dynamic PFD layers or disturb calibrated attitude', async ({
  page,
}) => {
  await bootLive(page);
  await startGpsStream(page, {
    startAltitudeM: H_PROBE_M,
    descentMps: 0,
    speedMps: 250 / KT_PER_MPS,
    headingDeg: 90,
  });
  await startOrientationStream(page, 0, 20, 0, 0);
  await waitForState(page, (s) => s.attitudeState === 'uncalibrated', 6000);
  await calibrateAtCurrentPose(page);
  await waitForInference(page, (i) => i.active, 6000);
  // Let the constant-altitude stream finish its level-off transition first:
  // this test is about stability under map/GPS-position updates, not about a
  // legitimate flight-mode transition rewriting the FD layer.
  await page.waitForFunction(
    () => ((window as any).__pfd.getModePhase() as string) === 'altitude',
    null,
    { timeout: 10000 },
  );
  await expect(page.locator('#map-host [data-testid="map-root"]')).toHaveAttribute('data-has-position', 'true');
  const before = await getPfdState(page);
  const horizonBefore = await page.locator('#pfd-horizon > g').getAttribute('transform');
  expect(before.attitudeSourceLabel).toBe('ATT IMU');
  expect(before.attitudeState).toBe('valid');

  await page.evaluate(() => {
    const w = window as any;
    const ids = [
      'pfd-svg',
      'pfd-horizon',
      'pfd-attitude',
      'pfd-bank-pointer',
      'pfd-ra',
      'pfd-speed-markers',
      'pfd-att-flag',
      'pfd-fd',
      'pfd-ls-pointers',
    ];
    w.__auditNodeRefs = {};
    for (const id of ids) w.__auditNodeRefs[id] = document.getElementById(id);
    w.__auditPfdMutations = 0;
    const observer = new MutationObserver((records) => {
      w.__auditPfdMutations += records.length;
    });
    for (const id of ['pfd-horizon', 'pfd-fd', 'pfd-ls-pointers', 'pfd-speed-markers', 'pfd-att-flag']) {
      const node = document.getElementById(id);
      if (!node) throw new Error(`missing PFD layer ${id}`);
      observer.observe(node, { childList: true, subtree: true, characterData: true, attributes: true });
    }
    w.__auditPfdObserver = observer;
  });
  await page.waitForTimeout(350);
  expect(await page.evaluate(() => (window as any).__auditPfdMutations)).toBe(0);

  // Real map controls (auto-scrolls the map into view).
  await page.locator('[data-testid="zoom-in"]').click();
  await page.locator('[data-testid="zoom-out"]').click();
  await page.locator('[data-testid="map-stage"]').dblclick({ position: { x: 120, y: 120 } });
  // Touch devices have no mouse dblclick guarantee: drag off follow, then send
  // two synthetic touch taps to the map; the custom double-tap path must
  // recenter and restore following.
  const mapStage = page.locator('[data-testid="map-stage"]');
  const stageBox = await mapStage.boundingBox();
  expect(stageBox).not.toBeNull();
  const dragX = stageBox!.x + stageBox!.width / 2;
  const dragY = stageBox!.y + stageBox!.height / 2;
  await page.mouse.move(dragX, dragY);
  await page.mouse.down();
  await page.mouse.move(dragX + 36, dragY + 18, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('[data-testid="map-root"]')).toHaveAttribute('data-following', 'false');
  await page.evaluate(async () => {
    const stage = document.querySelector('[data-testid="map-stage"]')!;
    const rect = stage.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const tap = (pointerId: number) => {
      stage.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId,
          pointerType: 'touch',
          button: 0,
          buttons: 1,
          clientX: x,
          clientY: y,
        }),
      );
      stage.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerId,
          pointerType: 'touch',
          button: 0,
          buttons: 0,
          clientX: x,
          clientY: y,
        }),
      );
    };
    tap(70);
    await new Promise((resolve) => setTimeout(resolve, 90));
    tap(71);
  });
  await expect(page.locator('[data-testid="map-root"]')).toHaveAttribute('data-following', 'true');

  // A real position update moves the map while the calibrated attitude stays
  // independent from GPS-derived motion.
  await emitGps(page, {
    ...GZ,
    latitude: GZ.latitude + 0.003,
    longitude: GZ.longitude + 0.004,
    altitudeM: H_PROBE_M,
    speedMps: 250 / KT_PER_MPS,
    headingDeg: 90,
  });
  await page.waitForTimeout(700);

  const mutations = await page.evaluate(() => (window as any).__auditPfdMutations);
  expect(mutations, 'dynamic PFD layers must not be rewritten by map/GPS position updates').toBe(0);
  const sameNodes = await page.evaluate(() => {
    const w = window as any;
    return Object.entries(w.__auditNodeRefs).every(([id, node]) => document.getElementById(id) === node);
  });
  expect(sameNodes).toBe(true);
  const after = await getPfdState(page);
  expect(Math.abs((after.pitchDeg ?? 9) - (before.pitchDeg ?? 0))).toBeLessThan(0.01);
  expect(Math.abs((after.rollDeg ?? 9) - (before.rollDeg ?? 0))).toBeLessThan(0.01);
  expect(Math.abs((after.headingDeg ?? 999) - (before.headingDeg ?? 0))).toBeLessThan(0.01);
  expect(after.headingSourceLabel).toBe('MAG');
  expect(after.attitudeSourceLabel).toBe('ATT IMU');
  expect(after.attitudeState).toBe('valid');
  expect(await page.locator('#pfd-horizon > g').getAttribute('transform')).toBe(horizonBefore);
  await expect(page.locator('#pfd-horizon > g')).toHaveCount(1);
  await expect(page.locator('#pfd-att-flag')).toHaveText('');
  await expect(page.locator('#pfd-fd > *')).toHaveCount(2);
  expect(after.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(0);
  await expect(page.locator('#map-host [data-testid="map-root"]')).toHaveAttribute('data-has-position', 'true');
  assertLiveFmaLabels(after);

  await page.evaluate(() => {
    const w = window as any;
    w.__auditPfdObserver?.disconnect();
  });
  await stopOrientationStream(page);
  await stopGpsStream(page);
});

// ---------------------------------------------------------------------------
// 12. Regression: iOS webkitCompassHeading in landscape must add the screen
// angle only once (source keeps the device-top heading, core rotates it).
// ---------------------------------------------------------------------------
test('iOS webkitCompassHeading in landscape adds the screen angle exactly once', async ({ page }) => {
  await page.addInitScript(() => {
    // Simulate an iOS-style WebKit compass event on a 90-degree landscape
    // display.  Only the browser API entry points are replaced.
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { angle: 90, type: 'landscape-primary', addEventListener() {}, removeEventListener() {} },
    });
  });
  await bootLive(page);
  await startOrientationStream(page, 0, 0, 0, 123);
  await waitForState(page, (s) => s.attitudeState === 'uncalibrated', 6000);
  await calibrateAtCurrentPose(page);
  const state = await waitForState(
    page,
    (s) => s.attitudeSourceLabel === 'ATT IMU' && s.attitudeState === 'valid' && s.headingDeg !== null,
    6000,
  );
  expect(state.headingSourceLabel).toBe('MAG');
  // Contract: compassHeadingDeg is the magnetic heading of the display top.
  // webkitCompassHeading 123 is the device-top heading; the source converts it
  // to display-top through the single core rotation (+90 = 213).
  expect(state.headingDeg!).toBeCloseTo((123 + 90) % 360, 0);
});
