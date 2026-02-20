import { expect, test, type Page } from '@playwright/test';
import {
  getPfdState,
  installBrowserMocks,
  startGpsStream,
  stopGpsStream,
  waitForGeoReady,
  waitForState,
} from './mocks';

/**
 * The existing LS display switch enables a synthetic 3° vertical glide path
 * in live mode: current RA vs the nominal height at the manually entered
 * airport distance.  This is a project approximation, not an ILS receiver.
 */
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
  await installBrowserMocks(page);
});

const KT_PER_MPS = 1.9438444924406;
const FEET_PER_NM = 6076.115485564304;
const TAN_3_DEG = Math.tan((3 * Math.PI) / 180);

async function setDistance(page: Page, value: string): Promise<void> {
  await page.click('[data-testid="menu-button"]');
  const input = page.locator('[data-testid="setting-distance"]');
  await input.fill(value);
  await input.press('Tab');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeHidden();
}

test('live LS switch derives a 3° glide-path deviation from RA and manual airport distance', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  await startGpsStream(page, {
    startAltitudeM: 650,
    descentMps: 3,
    speedMps: 140 / KT_PER_MPS,
    headingDeg: 90,
  });

  let state = await waitForState(
    page,
    (s) =>
      s.speedKt !== null &&
      s.speedKt > 138 &&
      s.showRa &&
      s.raFt !== null &&
      s.raFt > 1500 &&
      s.raFt < 2400 &&
      s.verticalSpeedFpm !== null &&
      s.verticalSpeedFpm < -200,
    15000,
  );
  expect(state.ls.enabled).toBe(true);
  // Default distance 7.4 NM also yields a saturated G/S once descending in
  // the RA window; switch to 2.0 NM so the aircraft is far above the 3° path.
  await setDistance(page, '2.0');
  state = await waitForState(
    page,
    (s) =>
      s.ls.distanceNm !== null &&
      Math.abs(s.ls.distanceNm - 2.0) < 0.15 &&
      s.ls.sourceAvailable &&
      s.ls.guidanceVisible &&
      s.ls.gsDeviation !== null,
    8000,
  );
  expect(state.ls.gsDeviation!).toBeGreaterThan(1.2);
  expect(state.ls.gsMode).toBe('track');
  expect(state.ls.locDeviation).toBeNull();
  expect(state.ls.locMode).toBe('off');
  // The G/S diamond moves while its yellow reference bar is fixed.  Live mode
  // also draws the lower LOC diamond at centre because there is no lateral
  // deviation source; the fixed yellow vertical index identifies the centre.
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(2);
  await expect(page.locator('#pfd-ls-pointers path').nth(0)).toHaveAttribute('d', /M358\.7/);
  await expect(page.locator('#pfd-ls-pointers path').nth(1)).toHaveAttribute('d', /M571/);
  await expect(page.locator('#pfd-ls-pointers rect').nth(0)).toHaveAttribute('x', '354.0');
  await expect(page.locator('#pfd-ls-pointers rect').nth(1)).toHaveAttribute('y', '425.1');
  await expect(page.locator('#pfd-attitude .pfd-scale-rings circle')).toHaveCount(10);
  await expect(page.locator('#pfd-nav-info')).toContainText('NM');

  // Choose the distance that puts the current RA exactly on the 3° path.
  const onPathNm = ((state.raFt! / (FEET_PER_NM * TAN_3_DEG))).toFixed(1);
  await setDistance(page, onPathNm);
  state = await waitForState(
    page,
    (s) =>
      s.ls.distanceNm !== null &&
      Math.abs(s.ls.distanceNm - Number(onPathNm)) < 0.2 &&
      s.ls.gsDeviation !== null &&
      Math.abs(s.ls.gsDeviation) < 0.45,
    8000,
  );
  expect(Math.abs(state.ls.gsDeviation!)).toBeLessThan(0.45);

  // Switching the existing LS display switch off removes pointer, scale dots
  // and the nav block; the synthetic source is no longer displayed.
  await page.click('[data-testid="menu-button"]');
  await page.locator('[data-testid="setting-ls"]').uncheck();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeHidden();
  await expect
    .poll(async () => (await getPfdState(page)).ls.guidanceVisible, { timeout: 5000 })
    .toBe(false);
  state = await getPfdState(page);
  expect(state.ls.gsDeviation).toBeNull();
  expect(state.ls.gsMode).toBe('off');
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(0);
  await expect(page.locator('#pfd-ls-scale circle')).toHaveCount(0);
  await expect(page.locator('#pfd-nav-info')).toHaveText('');

  await stopGpsStream(page);
});
