import { expect, test, type Page } from '@playwright/test';
import type { PfdState } from '../../src/types';
import {
  emitGps,
  getPfdState,
  installBrowserMocks,
  waitForGeoReady,
  waitForState,
} from './mocks';

/**
 * The live FMA now infers the landing presentation sequence
 * SPEED/ALT* → LAND → FLARE → ROLL OUT from low-altitude descent and
 * touchdown.  This is a non-certified appearance approximation, not a real
 * automatic landing.  The stream below is a steady 800 fpm approach at
 * 137 kt; it should not raise the old low-altitude SINK RATE caution.
 */
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
  await installBrowserMocks(page);
});

const LAT = 23.3924;
const LON = 113.2988;
const FT_PER_M = 3.280839895013123;

async function getModePhase(page: Page): Promise<string> {
  return page.evaluate(() => (window as any).__pfd.getModePhase() as string);
}

function texts(state: PfdState): string[][] {
  return state.fma.map((column) => column.map((line) => line.text));
}

test('steady 800 fpm approach shows LAND, FLARE and ROLL OUT without a false SINK RATE', async ({ page }) => {
  test.setTimeout(90000);
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);

  // Derive the ellipsoid altitude of AGL 0 at this DEM point from one probe.
  await emitGps(page, { latitude: LAT, longitude: LON, altitudeM: 250, speedMps: 0, headingDeg: 90 });
  const probe = await waitForState(page, (s) => s.altitudeFt !== null && s.raFt !== null && s.raFt > 50, 8000);
  const baseM = 250 - probe.raFt! / FT_PER_M;
  const startAltM = baseM + 450 / FT_PER_M;

  await page.evaluate(
    ({ lat, lon, base, start, speedKt, descMps }) => {
      const w = window as any;
      if (w.__landingTimer) clearInterval(w.__landingTimer);
      w.__landingProfile = { altM: start, speedKt, descMps, base };
      w.__landingTimer = setInterval(() => {
        const p = w.__landingProfile;
        w.__test.emitGps({
          latitude: lat,
          longitude: lon,
          altitudeM: p.altM,
          speedMps: p.speedKt / 1.943844,
          headingDeg: 90,
        });
        p.altM = Math.max(p.base, p.altM + p.descMps * 0.1);
      }, 100);
    },
    {
      lat: LAT,
      lon: LON,
      base: baseM,
      start: startAltM,
      speedKt: 137,
      descMps: -800 / 196.85039370078738,
    },
  );

  // 400 ft AGL while descending: LAND replaces ALT* below the threshold.
  let state = await waitForState(page, (s) => s.fma[1]?.[0]?.text === 'LAND', 20000);
  expect(await getModePhase(page)).toBe('landing');
  expect(texts(state)).toEqual([['SPEED'], ['LAND'], ['HDG'], [], ['AP1', '1 FD 2', 'A/THR']]);
  expect(state.fma[1][0]).toMatchObject({ color: 'green', boxed: true });
  expect(state.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
  expect(state.raFt!).toBeLessThanOrEqual(400.2);
  expect(state.raFt!).toBeGreaterThan(380);
  await expect(page.locator('#pfd-fma')).toContainText('LAND');

  // 50 ft AGL: FLARE.  The steady 800 fpm approach must not trigger the old
  // RA<100 ft / -800 fpm SINK RATE caution here.
  state = await waitForState(page, (s) => s.fma[1]?.[0]?.text === 'FLARE', 45000);
  expect(await getModePhase(page)).toBe('flare');
  expect(texts(state)).toEqual([['SPEED'], ['FLARE'], ['HDG'], [], ['AP1', '1 FD 2', 'A/THR']]);
  expect(state.fma[1][0]).toMatchObject({ color: 'green', boxed: true });
  expect(state.raFt!).toBeLessThanOrEqual(50);
  expect(state.messages.some((m) => m.id === 'sink-rate' || m.id === 'pull-up')).toBe(false);
  await expect(page.locator('#pfd-fma')).toContainText('FLARE');
  await expect(page.locator('#pfd-alerts')).not.toContainText('SINK RATE');
  await expect(page.locator('#pfd-alerts')).not.toContainText('PULL UP');

  // Touchdown (~1 ft AGL): vertical/thrust columns clear, ROLL OUT is lateral,
  // A/THR, FD and the target bug are gone.
  state = await waitForState(page, (s) => s.fma[2]?.[0]?.text === 'ROLL OUT', 12000);
  expect(await getModePhase(page)).toBe('rollout');
  expect(texts(state)).toEqual([[], [], ['ROLL OUT'], [], ['1 FD 2']]);
  expect(state.fma[2][0]).toMatchObject({ color: 'green', boxed: true });
  expect(state.flightDirector).toBeNull();
  expect(state.targetSpeedKt).toBeNull();
  expect(state.messages.some((m) => m.id === 'sink-rate' || m.id === 'pull-up')).toBe(false);
  await expect(page.locator('#pfd-fma')).toContainText('ROLL OUT');
  await expect(page.locator('#pfd-fma')).not.toContainText('A/THR');

  // Decelerate below 40 kt on the ground: the existing 2 s dwell resets to
  // the ground FMA (ALT / 1 FD 2).
  await page.evaluate(() => {
    const w = window as any;
    w.__landingProfile.altM = w.__landingProfile.base;
    w.__landingProfile.descMps = 0;
    w.__landingProfile.speedKt = 30;
  });
  state = await waitForState(
    page,
    (s) => s.fma[1]?.[1]?.text === 'ALT' && s.fma[4]?.[0]?.text === '1 FD 2',
    10000,
  );
  expect(await getModePhase(page)).toBe('ground');
  expect(texts(state)).toEqual([[], ['', 'ALT'], [], [], ['1 FD 2']]);
  expect(state.flightDirector).toBeNull();
  expect(state.targetSpeedKt).toBe(150);

  await page.evaluate(() => {
    const w = window as any;
    if (w.__landingTimer) clearInterval(w.__landingTimer);
    w.__landingTimer = null;
  });
  expect((await getPfdState(page)).mode).toBe('live');
});
