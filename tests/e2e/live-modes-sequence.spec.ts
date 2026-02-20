import { expect, test, type Page } from '@playwright/test';
import type { PfdState } from '../../src/types';
import {
  emitGps,
  getPfdState,
  installBrowserMocks,
  startOrientationStream,
  stopOrientationStream,
  waitForGeoReady,
  waitForState,
} from './mocks';

/**
 * End-to-end check of the sensor-driven A320-style presentation sequence:
 * ground -> takeoff roll -> liftoff -> THR CLB -> CLB -> SPEED/DES
 * -> touchdown reset.  Only GPS and orientation callbacks are mocked; the
 * production pipeline, mode state machine and renderer run unchanged.
 */
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
  await installBrowserMocks(page);
});

const GZ = { latitude: 23.3924, longitude: 113.2988 };
const H_PROBE_M = 250;
const FT_PER_M = 3.280839895013123;
const KT_PER_MPS = 1.944;

async function setProfile(page: Page, patch: Record<string, number>): Promise<void> {
  await page.evaluate((p) => Object.assign((window as any).__seqProfile, p), patch);
}

async function getModePhase(page: Page): Promise<string> {
  return page.evaluate(() => (window as any).__pfd.getModePhase() as string);
}

async function startControlledGps(page: Page, baseAltitudeM: number): Promise<void> {
  await page.evaluate(
    ({ base, lat, lon }) => {
      const w = window as any;
      if (w.__seqTimer) clearInterval(w.__seqTimer);
      w.__seqProfile = { altitudeM: base, verticalMps: 0, speedKt: 0 };
      w.__seqTimer = setInterval(() => {
        const p = w.__seqProfile;
        w.__test.emitGps({
          latitude: lat,
          longitude: lon,
          altitudeM: p.altitudeM,
          speedMps: p.speedKt / 1.944,
          headingDeg: 90,
        });
        p.altitudeM += p.verticalMps * 0.1;
      }, 100);
    },
    { base: baseAltitudeM, lat: GZ.latitude, lon: GZ.longitude },
  );
}

async function calibrate(page: Page): Promise<void> {
  await page.locator('[data-testid="menu-button"]').click();
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeVisible();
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
  await page.locator('#settings-drawer .drawer-panel').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeHidden();
}

test('live PFD follows ground → takeoff → THR CLB → CLB → SPEED/DES → touchdown', async ({ page }) => {
  test.setTimeout(90000);
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);

  // Derive the DEM datum at this point from one probe fix, then drive a
  // controlled vertical/speed profile.
  await emitGps(page, { ...GZ, altitudeM: H_PROBE_M, speedMps: 0, headingDeg: 90 });
  const probe = await waitForState(page, (s) => s.altitudeFt !== null && s.raFt !== null && s.raFt > 50, 8000);
  const geoidN = H_PROBE_M - probe.altitudeFt! / FT_PER_M;
  const terrainM = (probe.altitudeFt! - probe.raFt!) / FT_PER_M;
  const baseAltitudeM = geoidN + terrainM;

  await startOrientationStream(page, 0, 0, 0, 0);
  await startControlledGps(page, baseAltitudeM);
  await waitForState(page, (s) => s.speedKt === 0 && s.raFt !== null, 8000);
  await calibrate(page);

  // Pre-flight: ALT armed and 1 FD 2 only; no A/THR, no FD bar yet.
  let state = await waitForState(page, (s) => s.mode === 'live' && s.fma[1]?.[1]?.text === 'ALT', 5000);
  expect(await getModePhase(page)).toBe('ground');
  expect(state.fma.map((c) => c.map((l) => l.text))).toEqual([[], ['', 'ALT'], [], [], ['1 FD 2']]);
  expect(state.targetSpeedKt).toBe(150);
  expect(state.flightDirector).toBeNull();
  await expect(page.locator('#pfd-fd > *')).toHaveCount(0);
  // The ground target is 150 kt even though it is far off the visible tape at
  // 0 kt, so the target-bug path exists and is clipped by the speed-band clip.
  await expect(page.locator('#pfd-speed-target path')).toHaveCount(1);

  // Start the takeoff roll at a steady 40 kt ground speed.
  await setProfile(page, { speedKt: 40 });
  state = await waitForState(page, (s) => s.fma[0]?.[0]?.text === 'MAN TOGA', 5000);
  expect(await getModePhase(page)).toBe('takeoff_roll');
  expect(state.fma.map((c) => c.map((l) => l.text))).toEqual([
    ['MAN TOGA'],
    ['SRS', 'ALT'],
    ['RWY'],
    [],
    ['1 FD 2', 'A/THR'],
  ]);
  expect(state.fma[0][0].boxed).toBe(true);
  expect(state.fma[1][0].boxed).toBe(true);
  expect(state.fma[2][0].boxed).toBe(true);
  // SRS target is V2+10 (default V2=152 kt) during the takeoff phases.
  expect(state.targetSpeedKt).toBe(162);
  expect(state.flightDirector).toEqual({ pitchDeg: 12, rollDeg: 0 });
  await expect(page.locator('#pfd-fd > *')).toHaveCount(2);

  // Climb: liftoff gives HDG, SRS and MAN TOGA; A/THR stays armed.
  await setProfile(page, { verticalMps: 15, speedKt: 140 });
  state = await waitForState(page, (s) => s.fma[2]?.[0]?.text === 'HDG', 12000);
  expect(await getModePhase(page)).toBe('initial_climb');
  expect(state.fma.map((c) => c.map((l) => l.text))).toEqual([
    ['MAN TOGA'],
    ['SRS', 'ALT'],
    ['HDG'],
    [],
    ['1 FD 2', 'A/THR'],
  ]);
  expect(state.fma[2][0].boxed).toBe(true);
  expect(state.fma[4][1].color).toBe('blue');
  expect(state.flightDirector).toEqual({ pitchDeg: 15, rollDeg: 0 });
  expect(state.targetSpeedKt).toBe(162);

  // A faster climb still takes a few seconds to pass 320 ft AGL.
  await setProfile(page, { verticalMps: 30 });
  state = await waitForState(page, (s) => s.fma[0]?.[0]?.text === 'THR CLB', 12000);
  expect(await getModePhase(page)).toBe('thrust_reduction');
  expect(state.fma.map((c) => c.map((l) => l.text))).toEqual([
    ['THR CLB'],
    ['SRS', 'ALT'],
    ['HDG'],
    [],
    ['1 FD 2', 'A/THR'],
  ]);
  expect(state.fma[0][0].boxed).toBe(true);
  expect(state.fma[4][1]).toEqual({ text: 'A/THR', color: 'white', boxed: true });
  expect(state.fma[4][1].color).toBe('white');
  expect(state.flightDirector).toEqual({ pitchDeg: 15, rollDeg: 0 });
  expect(state.targetSpeedKt).toBe(162);

  // 1000 ft AGL: managed CLB replaces SRS; FD pitch reference and target change.
  state = await waitForState(page, (s) => s.fma[1]?.[0]?.text === 'CLB', 18000);
  expect(await getModePhase(page)).toBe('climb');
  expect(state.fma.map((c) => c.map((l) => l.text))).toEqual([
    ['THR CLB'],
    ['CLB', 'ALT'],
    ['HDG'],
    [],
    ['AP1', '1 FD 2', 'A/THR'],
  ]);
  expect(state.fma[1][0].boxed).toBe(true);
  expect(state.flightDirector).toEqual({ pitchDeg: 10, rollDeg: 0 });
  expect(state.targetSpeedKt).toBe(209);
  await expect(page.locator('#pfd-ra text')).toHaveAttribute('fill', '#00ff03');

  // Sustained descent moves to SPEED / DES with both new modes boxed.  The
  // first second of descent is confirmation dwell; DES then replaces CLB.
  await setProfile(page, { verticalMps: -8, speedKt: 200 });
  state = await waitForState(
    page,
    (s) => s.fma[0]?.[0]?.text === 'SPEED' && s.fma[1]?.[0]?.text === 'DES',
    15000,
  );
  expect(await getModePhase(page)).toBe('descent');
  expect(state.fma.map((c) => c.map((l) => l.text))).toEqual([
    ['SPEED'],
    ['DES'],
    ['HDG'],
    [],
    ['AP1', '1 FD 2', 'A/THR'],
  ]);
  expect(state.fma[0][0].boxed).toBe(true);
  expect(state.fma[1][0].boxed).toBe(true);
  expect(state.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
  expect(state.targetSpeedKt).toBe(209);
  await expect(page.locator('#pfd-fd > *')).toHaveCount(2);
  await expect(page.locator('#pfd-speed-target path')).toHaveCount(1);

  // Touchdown: jump to 30 ft AGL at 30 kt; after the 2 s ground dwell the
  // presentation resets to the pre-flight state.  The target returns to the
  // ground 150 kt selection, which is off-scale at 30 kt so no bug is drawn.
  await setProfile(page, { verticalMps: 0, altitudeM: baseAltitudeM + 30 / FT_PER_M, speedKt: 30 });
  await page.waitForFunction(() => ((window as any).__pfd.getModePhase() as string) === 'ground', null, {
    timeout: 10000,
  });
  state = await waitForState(page, (s) => s.fma[0].length === 0 && s.fma[1]?.[1]?.text === 'ALT', 5000);
  expect(state.targetSpeedKt).toBe(150);
  expect(state.flightDirector).toBeNull();
  expect(state.fma.map((c) => c.map((l) => l.text))).toEqual([[], ['', 'ALT'], [], [], ['1 FD 2']]);
  await expect(page.locator('#pfd-speed-target path')).toHaveCount(1);
  await expect(page.locator('#pfd-fd > *')).toHaveCount(0);
  await expect(page.locator('#pfd-ra text')).toHaveAttribute('fill', '#ffb000');

  await page.evaluate(() => clearInterval((window as any).__seqTimer));
  await stopOrientationStream(page);
});
