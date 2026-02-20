import { expect, test } from '@playwright/test';
import {
  advanceDemo,
  emitGps,
  getPfdState,
  installBrowserMocks,
  setGpsProfileSpeed,
  startGpsProfileStream,
  startGpsStream,
  startOrientationStream,
  stopGpsStream,
  stopOrientationStream,
  waitForGeoReady,
  waitForState,
} from './mocks';

test.beforeEach(async ({ page }) => {
  await installBrowserMocks(page);
});

test('live GPS drives altitude, RA, GS, track and V/S, then clears stale values', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);

  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));

  await startGpsStream(page, { startAltitudeM: 220, descentMps: 2 });
  const fresh = await waitForState(
    page,
    (state) =>
      state.speedKt !== null &&
      state.speedKt > 149 &&
      state.altitudeFt !== null &&
      state.raFt !== null &&
      state.verticalSpeedFpm !== null &&
      state.verticalSpeedFpm < 0,
    20000,
  );
  expect(fresh.mode).toBe('live');
  expect(fresh.speedKt!).toBeGreaterThan(149);
  expect(fresh.speedKt!).toBeLessThan(151);
  expect(fresh.altitudeFt!).toBeGreaterThan(600);
  expect(fresh.altitudeFt!).toBeLessThan(900);
  expect(fresh.raFt!).toBeGreaterThan(300);
  expect(fresh.raFt!).toBeLessThan(2200);
  expect(fresh.raQuality).toBe('coarse');
  expect(fresh.headingSourceLabel).toBe('TRK');
  expect(fresh.headingDeg!).toBeGreaterThan(85);
  expect(fresh.headingDeg!).toBeLessThan(95);
  expect(fresh.messages.some((m) => m.id === 'ra-coarse')).toBe(true);
  expect(fresh.messages.some((m) => m.id === 'pull-up')).toBe(false);

  await expect(page.locator('#pfd-host')).toHaveAttribute('data-ra-quality', 'coarse');
  await expect(page.locator('#map-host [data-testid="map-root"]')).toHaveAttribute('data-has-position', 'true');
  await expect(page.locator('.map-heading h2')).toContainText('你的位置（离线地图）');
  const liveRa = (await page.locator('#pfd-ra').textContent())?.trim() ?? '';
  expect(liveRa).toMatch(/^\d+$/);
  expect(Number(liveRa) % 5).toBe(0);

  await stopGpsStream(page);
  await page.waitForTimeout(5700);
  const stale = await getPfdState(page);
  expect(stale.speedKt).toBeNull();
  expect(stale.altitudeFt).toBeNull();
  expect(stale.raFt).toBeNull();
  expect(stale.verticalSpeedFpm).toBeNull();
  expect(stale.messages.some((m) => m.id === 'gps-stale')).toBe(true);
  expect(stale.messages.map((m) => m.text).join(' ')).not.toContain('PULL UP');
  for (const url of requests) {
    expect(new URL(url).host).toBe('127.0.0.1:4173');
  }
});

test('live deceleration infers A320 flap configuration, speed markers and sensor-driven modes', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);

  await startGpsProfileStream(page, { startAltitudeM: 220, descentMps: 2, speedKt: 179 });
  await expect
    .poll(async () => page.evaluate(() => (window as any).__pfd.getInference()?.flapConfig), { timeout: 20000 })
    .toBe(2);
  const first = await page.evaluate(() => (window as any).__pfd.getInference());
  expect(first.active).toBe(true);
  expect(first.phase).toBe('descent');
  expect(first.speedMarkers.map((marker: { kind: string }) => marker.kind)).toEqual([
    'vls',
    'vmax',
    'vfe',
    'vapp',
  ]);
  const state = await getPfdState(page);
  const value = (kind: string) => state.speedMarkers.find((marker) => marker.kind === kind)?.valueKt;
  // 179 kt at low AGL -> inferred FLAPS 2; the speed references come from the
  // A320 model data, not from the internal demo state machine.
  expect(value('vls')).toBeCloseTo(139.7, 1);
  expect(value('vfe')).toBeCloseTo(185.1, 1);
  // VMAX is capped by the current flap VFE: FLAPS 2 -> 200 kt (not VMO 350.1).
  expect(value('vmax')).toBeCloseTo(200, 1);
  expect(value('vapp')).toBe(135);
  await expect(page.locator('#pfd-speed-markers')).toContainText(/VFE|VLS|VAPP/);
  // The red/black overspeed barber is generated from that VMAX definition,
  // not a fixed top-of-tape texture.
  await expect(page.locator('#pfd-speed-barbers rect[fill="#fd0407"]').first()).toBeAttached();

  // The sustained descent moves the sensor-inferred presentation layer to
  // SPEED / DES with a live FD and target speed.  These are heuristic modes,
  // not actual autopilot/thrust state; AP1 and HDG are inferred display labels,
  // and real AP2/CAT/LOC/G/S never appear.  (LAND / FLARE / ROLL OUT are
  // separate project inferences at low altitude.)
  const modeState = await waitForState(
    page,
    (s) => s.fma[0][0]?.text === 'SPEED' && s.fma[1][0]?.text === 'DES',
    15000,
  );
  expect(modeState.fma.map((column) => column.map((line) => line.text))).toEqual([
    ['SPEED'],
    ['DES'],
    ['HDG'],
    [],
    ['AP1', '1 FD 2', 'A/THR'],
  ]);
  expect(modeState.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
  expect(modeState.targetSpeedKt).toBe(209);
  await expect(page.locator('#pfd-fd > *')).toHaveCount(2);
  const modeFma = ((await page.locator('#pfd-fma').textContent()) ?? '').replace(/\s+/g, '');
  expect(modeFma).toContain('SPEED');
  expect(modeFma).toContain('DES');
  expect(modeFma).toContain('HDG');
  expect(modeFma).toContain('AP1');
  expect(modeFma).toContain('1FD2');
  expect(modeFma).toContain('A/THR');
  for (const forbidden of ['AP2', 'CAT3', 'LOC', 'G/S']) {
    expect(modeFma).not.toContain(forbidden);
  }

  // Decelerate on the same altitude trend; the inference steps up through the
  // 180/160/150 kt boundaries with EMA, hysteresis and dwell to FLAPS 4.
  await setGpsProfileSpeed(page, 145);
  await expect
    .poll(async () => page.evaluate(() => (window as any).__pfd.getInference()?.flapConfig), { timeout: 20000 })
    .toBe(4);
  const second = await page.evaluate(() => (window as any).__pfd.getInference());
  expect(second.speedMarkers.map((marker: { kind: string }) => marker.kind)).toEqual(['vls', 'vmax', 'vapp']);
  const after = await getPfdState(page);
  expect(after.speedMarkers.find((marker) => marker.kind === 'vls')?.valueKt).toBeCloseTo(129.7, 1);
  expect(after.speedMarkers.find((marker) => marker.kind === 'vfe')).toBeUndefined();
  expect(after.speedMarkers.find((marker) => marker.kind === 'vapp')?.valueKt).toBe(135);
  await expect(page.locator('#pfd-speed-markers')).toContainText(/VLS|VAPP/);

  // Losing GPS clears the markers and the active inferred phase.
  await stopGpsStream(page);
  await expect
    .poll(async () => (await getPfdState(page)).speedKt, { timeout: 10000, intervals: [200, 500, 1000] })
    .toBeNull();
  const stale = await getPfdState(page);
  expect(stale.speedMarkers).toEqual([]);
  const cleared = await page.evaluate(() => (window as any).__pfd.getInference());
  expect(cleared.active).toBe(false);
  expect(cleared.phase).toBe('unavailable');
  await expect(page.locator('#pfd-speed-markers')).toHaveText('');
});

test('level calibration removes a 20° mount tilt and a further 5° pitch reads as +5°', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  await startGpsStream(page, { startAltitudeM: 220, descentMps: 0 });
  await startOrientationStream(page, 0, 20, 0, 0);

  await waitForState(page, (state) => state.attitudeState === 'uncalibrated', 10000);
  await page.click('[data-testid="menu-button"]');
  await page.locator('[data-testid="calibrate-button"]').click();
  await expect
    .poll(async () => page.evaluate(() => document.getElementById('calibration-status')?.textContent ?? ''), {
      timeout: 14000,
    })
    .toContain('已校准');

  let state = await waitForState(page, (s) => s.attitudeSourceLabel === 'ATT IMU');
  expect(state.attitudeState).toBe('valid');
  expect(Math.abs(state.pitchDeg ?? 99)).toBeLessThan(0.4);
  expect(Math.abs(state.rollDeg ?? 99)).toBeLessThan(0.4);
  expect(state.headingSourceLabel).toBe('MAG');
  expect(state.headingDeg ?? 999).toBeLessThan(1);
  const stored = await page.evaluate(() => window.localStorage.getItem('a320-gps-pfd.calibration.v1'));
  expect(stored).not.toBeNull();

  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-drawer')).toBeHidden();
  await startOrientationStream(page, 0, 25, 0, 0);
  state = await waitForState(page, (s) => s.pitchDeg !== null && s.pitchDeg > 4.4, 10000);
  expect(state.pitchDeg!).toBeGreaterThan(4.4);
  expect(state.pitchDeg!).toBeLessThan(5.6);
  expect(Math.abs(state.rollDeg ?? 99)).toBeLessThan(0.5);
  expect(state.attitudeSourceLabel).toBe('ATT IMU');
  await stopOrientationStream(page);
  await stopGpsStream(page);

  // Calibration is local persistence, not telemetry.
  await page.reload();
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await expect
    .poll(async () => page.evaluate(() => (window as any).__pfd.getCalibration() !== null), { timeout: 15000 })
    .toBe(true);

  await page.click('[data-testid="menu-button"]');
  await expect(page.locator('.settings-card')).toBeVisible();
  await expect(page.locator('[data-testid="calibrate-button"]')).toHaveText('校准平面');
});

test('an upright phone (beta 90°) calibrates and reads tilt-back as nose-up', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  await startGpsStream(page, { startAltitudeM: 220, descentMps: 0 });
  await startOrientationStream(page, 0, 90, 0, 0);
  await waitForState(page, (state) => state.attitudeState === 'uncalibrated', 10000);

  await page.click('[data-testid="menu-button"]');
  await page.locator('[data-testid="calibrate-button"]').click();
  await expect
    .poll(async () => page.evaluate(() => document.getElementById('calibration-status')?.textContent ?? ''), {
      timeout: 14000,
    })
    .toContain('已校准');

  let state = await waitForState(page, (s) => s.attitudeSourceLabel === 'ATT IMU' && s.attitudeState === 'valid', 10000);
  expect(Math.abs(state.pitchDeg ?? 99)).toBeLessThan(0.6);
  expect(Math.abs(state.rollDeg ?? 99)).toBeLessThan(0.6);

  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-drawer')).toBeHidden();

  await startOrientationStream(page, 0, 100, 0, 0);
  state = await waitForState(page, (s) => s.pitchDeg !== null && s.pitchDeg > 9, 10000);
  expect(state.pitchDeg!).toBeGreaterThan(9);
  expect(state.pitchDeg!).toBeLessThan(11);
  expect(Math.abs(state.rollDeg ?? 99)).toBeLessThan(0.8);
  await stopOrientationStream(page);
  await stopGpsStream(page);
});

test('settings validate, more page, V-speeds/QNH, author, GitHub and persistence', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await page.click('[data-testid="menu-button"]');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeVisible();
  await expect(page.locator('[data-testid="author-line"]')).toContainText('by: DTKMmetro');
  await expect(page.locator('[data-testid="author-line"]')).toHaveAttribute('aria-label', '作者：DTKMmetro');

  // The dialog container itself starts focused, so opening settings on a
  // phone does not pop the soft keyboard.  Tab enters at the first field;
  // Shift+Tab from the container enters at the last main-page control.
  await expect
    .poll(async () => page.evaluate(() => document.activeElement?.classList.contains('drawer-panel')))
    .toBe(true);
  await page.keyboard.press('Shift+Tab');
  await expect.poll(async () => page.evaluate(() => document.activeElement?.id)).toBe('settings-more');
  await page.keyboard.press('Tab');
  await expect.poll(async () => page.evaluate(() => document.activeElement?.id)).toBe('setting-alt');

  // Latest layout requirement: the two main-page action buttons start at the
  // panel's left text edge, lowered onto the same row as the right-aligned author.
  const actionLayout = await page.evaluate(() => {
    const main = document.querySelector('#settings-page-main')!.getBoundingClientRect();
    const calibrate = document.querySelector('[data-testid="calibrate-button"]')!.getBoundingClientRect();
    const more = document.querySelector('[data-testid="settings-more"]')!.getBoundingClientRect();
    const author = document.querySelector('[data-testid="author-line"]')!.getBoundingClientRect();
    return {
      mainLeft: main.left,
      mainRight: main.right,
      calibrateLeft: calibrate.left,
      calibrateRight: calibrate.right,
      calibrateBottom: calibrate.bottom,
      calibrateTop: calibrate.top,
      moreLeft: more.left,
      moreTop: more.top,
      authorTop: author.top,
      authorBottom: author.bottom,
      authorRight: author.right,
    };
  });
  expect(Math.abs(actionLayout.calibrateLeft - actionLayout.mainLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(actionLayout.moreTop - actionLayout.calibrateTop)).toBeLessThanOrEqual(1);
  expect(actionLayout.moreLeft - actionLayout.calibrateRight).toBeGreaterThanOrEqual(1.5);
  expect(actionLayout.moreLeft - actionLayout.calibrateRight).toBeLessThanOrEqual(8);
  const buttonMid = (actionLayout.calibrateTop + actionLayout.calibrateBottom) / 2;
  const authorMid = (actionLayout.authorTop + actionLayout.authorBottom) / 2;
  expect(Math.abs(authorMid - buttonMid)).toBeLessThanOrEqual(1.5);
  expect(actionLayout.mainRight - actionLayout.authorRight).toBeLessThanOrEqual(6);

  const alt = page.locator('[data-testid="setting-alt"]');
  await alt.fill('12000');
  await alt.press('Tab');
  await expect.poll(async () => (await getPfdState(page)).selectedAltitudeFt).toBe(12000);

  const icao = page.locator('[data-testid="setting-icao"]');
  await icao.fill('abcd');
  await icao.press('Tab');
  await expect(icao).toHaveValue('ABCD');

  const freq = page.locator('[data-testid="setting-freq"]');
  await freq.fill('110.50');
  await freq.press('Tab');
  await expect(freq).toHaveValue('110.50');

  const distance = page.locator('[data-testid="setting-distance"]');
  await distance.fill('3.2');
  await distance.press('Tab');
  await expect(distance).toHaveValue('3.2');

  const ls = page.locator('[data-testid="setting-ls"]');
  await ls.uncheck();
  await expect.poll(async () => (await getPfdState(page)).ls.enabled).toBe(false);

  // The "更多设置" page carries V-speeds, QNH, QNH STD, GPWS and the GitHub link.
  await page.locator('[data-testid="settings-more"]').click();
  await expect(page.locator('[data-testid="setting-v1"]')).toBeVisible();
  await expect(page.locator('#settings-page-main')).toBeHidden();

  const gpws = page.locator('[data-testid="setting-gpws"]');
  await expect(gpws).toBeChecked();
  await gpws.uncheck();

  const v1 = page.locator('[data-testid="setting-v1"]');
  const vr = page.locator('[data-testid="setting-vr"]');
  const v2 = page.locator('[data-testid="setting-v2"]');
  await v1.fill('145');
  await v1.press('Tab');
  await vr.fill('152');
  await vr.press('Tab');
  await v2.fill('160');
  await v2.press('Tab');
  await expect(v1).toHaveValue('145');
  await expect(vr).toHaveValue('152');
  await expect(v2).toHaveValue('160');

  // V1/Vr/V2 ordering is enforced transactionally: an invalid V1 does not save
  // and shows an inline error under V1.
  await v1.fill('200');
  await v1.press('Tab');
  await expect(page.locator('[data-testid="err-v1Kt"]')).toContainText('V1 ≤ Vr ≤ V2');
  await v1.fill('145');
  await v1.press('Tab');
  await expect(page.locator('[data-testid="err-v1Kt"]')).toHaveText('');

  // QNH: default 1013 hPa/hPa and QNH STD on; STD leaves the pressure editable.
  const qnh = page.locator('[data-testid="setting-qnh"]');
  const qnhUnit = page.locator('[data-testid="qnh-unit-label"]');
  const qnhToggle = page.locator('[data-testid="qnh-unit-toggle"]');
  const qnhStd = page.locator('[data-testid="setting-qnh-std"]');
  await expect(qnh).toHaveValue('1013');
  await expect(qnhUnit).toHaveText('hPa');
  await expect(qnhStd).toBeChecked();
  await expect(qnh).toBeEnabled();
  await expect(qnhToggle).toBeEnabled();
  await qnh.fill('1008');
  await qnh.press('Tab');
  await expect(qnh).toHaveValue('1008');
  await expect(qnhUnit).toHaveText('hPa');
  await qnhToggle.click();
  await expect(qnhUnit).toHaveText('inHg');
  await expect(qnh).toHaveValue('29.77');
  await expect(qnhToggle).toContainText('切换单位');
  await qnhToggle.click();
  await expect(qnhUnit).toHaveText('hPa');
  await expect(qnh).toHaveValue('1008');
  // QNH STD is a stored preference and does not lock the QNH pressure field.
  await qnhStd.uncheck();
  await expect(qnhStd).not.toBeChecked();
  await expect(qnh).toBeEnabled();
  await expect(qnhToggle).toBeEnabled();
  // The live PFD altitude reference now follows QNH STD / QNH and the chosen
  // display unit. The numeric altitude source remains GPS ALT.
  await expect(page.locator('#pfd-alt-ref')).toHaveAttribute('aria-label', '高度基准：QNH 1008');
  await expect(page.locator('#pfd-alt-ref')).toContainText('1008');
  await qnhToggle.click();
  await expect(page.locator('#pfd-alt-ref')).toHaveAttribute('aria-label', '高度基准：QNH 29.77');
  await expect(page.locator('#pfd-alt-ref')).toContainText('29.77');
  await qnhToggle.click();
  await expect(page.locator('#pfd-alt-ref')).toHaveAttribute('aria-label', '高度基准：QNH 1008');
  await qnhStd.check();
  await expect(page.locator('#pfd-alt-ref')).toHaveAttribute('aria-label', '高度基准：标准气压 STD');
  await qnhStd.uncheck();

  const github = page.locator('[data-testid="github-link"]');
  await expect(github).toContainText('github');
  await expect(github).toHaveAttribute('href', 'https://github.com/DTKMmetro/GPS-A320PFD');
  await expect(github).toHaveAttribute('target', '_blank');
  await expect(github).toHaveAttribute('rel', 'noopener noreferrer');

  // "返回" applies and returns to the main page.
  await page.locator('[data-testid="settings-back"]').click();
  await expect(page.locator('[data-testid="setting-alt"]')).toBeVisible();
  await expect(page.locator('#settings-page-more')).toBeHidden();

  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-drawer')).toBeHidden();
  await expect(page.locator('#pfd-host')).toContainText('12000');
  // Live mode has no ILS source; LS off also removes the scale rings and nav block.
  await expect(page.locator('#pfd-ls-scale circle')).toHaveCount(0);
  await expect(page.locator('#pfd-nav-info')).toHaveText('');
  await expect(page.locator('#pfd-ls-pointers path')).toHaveCount(0);

  // Re-enable LS and confirm the manual config values return in the nav block
  // and the LS scale rings are shown again (live has no guidance pointers).
  await page.click('[data-testid="menu-button"]');
  await expect(page.locator('[data-testid="settings-more"]')).toBeVisible();
  await ls.check();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await getPfdState(page)).ls.enabled).toBe(true);
  const configured = await getPfdState(page);
  expect(configured.ls.ident).toBe('ABCD');
  expect(configured.ls.frequencyMhz).toBe(110.5);
  expect(configured.ls.distanceNm).toBe(3.2);
  await expect(page.locator('#pfd-nav-info')).toContainText('ABCD');
  await expect(page.locator('#pfd-nav-info')).toHaveAttribute('aria-label', /110\.50 兆赫/);
  await expect(page.locator('#pfd-nav-info')).toHaveAttribute('aria-label', /3\.2 海里/);
  await expect(page.locator('#pfd-nav-info')).toContainText('11050');
  await expect(page.locator('#pfd-nav-info')).toContainText('32');
  await expect(page.locator('#pfd-ls-scale circle')).toHaveCount(10);

  // Invalid fields show inline errors and do not overwrite the applied values.
  await page.click('[data-testid="menu-button"]');
  await alt.fill('60000');
  await alt.press('Tab');
  await expect(page.locator('[data-testid="err-selectedAltitudeFt"]')).toContainText('50000');
  expect((await getPfdState(page)).selectedAltitudeFt).toBe(12000);
  await icao.fill('ZZ');
  await icao.press('Tab');
  await expect(page.locator('[data-testid="err-destinationIcao"]')).toContainText('4 位');
  await freq.fill('50');
  await freq.press('Tab');
  await expect(page.locator('[data-testid="err-lsFrequencyMhz"]')).toContainText('108.00');
  await distance.fill('1200');
  await distance.press('Tab');
  await expect(page.locator('[data-testid="err-distanceNm"]')).toContainText('999.9');

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeHidden();

  await page.reload();
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await expect.poll(async () => (await getPfdState(page)).selectedAltitudeFt).toBe(12000);
  await page.click('[data-testid="menu-button"]');
  await expect(page.locator('[data-testid="setting-alt"]')).toHaveValue('FL120');
  await expect(page.locator('[data-testid="setting-icao"]')).toHaveValue('ABCD');
  await expect(page.locator('[data-testid="setting-freq"]')).toHaveValue('110.50');
  await expect(page.locator('[data-testid="setting-distance"]')).toHaveValue('3.2');
  await expect(page.locator('[data-testid="setting-ls"]')).toBeChecked();

  // More page values persisted across reload: V-speeds, QNH, GPWS.
  await page.locator('[data-testid="settings-more"]').click();
  await expect(page.locator('[data-testid="setting-v1"]')).toHaveValue('145');
  await expect(page.locator('[data-testid="setting-vr"]')).toHaveValue('152');
  await expect(page.locator('[data-testid="setting-v2"]')).toHaveValue('160');
  await expect(page.locator('[data-testid="setting-qnh"]')).toHaveValue('1008');
  await expect(page.locator('[data-testid="qnh-unit-label"]')).toHaveText('hPa');
  await expect(page.locator('[data-testid="setting-qnh-std"]')).not.toBeChecked();
  await expect(gpws).not.toBeChecked();

  // "恢复默认" restores all settings (including V-speeds and QNH) but keeps
  // calibration/offline cache untouched.
  await page.locator('[data-testid="reset-defaults"]').click();
  await expect(v1).toHaveValue('140');
  await expect(vr).toHaveValue('147');
  await expect(v2).toHaveValue('152');
  await expect(qnh).toHaveValue('1013');
  await expect(qnhUnit).toHaveText('hPa');
  await expect(gpws).toBeChecked();
  await expect(qnhStd).toBeChecked();
  await page.locator('[data-testid="settings-back"]').click();
  await expect(page.locator('[data-testid="setting-alt"]')).toHaveValue('FL300');
  await expect(page.locator('[data-testid="setting-icao"]')).toHaveValue('ZGGG 01R');
  await expect(page.locator('[data-testid="setting-freq"]')).toHaveValue('109.30');
  await expect(page.locator('[data-testid="setting-distance"]')).toHaveValue('0.0');
  await expect(page.locator('[data-testid="setting-ls"]')).toBeChecked();
  await expect.poll(async () => (await getPfdState(page)).selectedAltitudeFt).toBe(30000);
});

test('nearest-airport button fills airport ICAO and straight-line distance from current GPS position', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  await page.locator('[data-testid="menu-button"]').click();
  const nearest = page.locator('[data-testid="setting-nearest"]');
  const distanceInput = page.locator('[data-testid="setting-distance"]');
  await expect(distanceInput).toHaveValue('0.0');

  // No GPS fix yet: leave the field untouched and explain why.
  await nearest.click();
  await expect(page.locator('.toast-error').last()).toContainText('没有有效 GPS 定位');
  await expect(distanceInput).toHaveValue('0.0');

  // One fix 0.1 degree north of Guangzhou Baiyun (ZGGG): ~6.0 NM straight line.
  await emitGps(page, {
    latitude: 23.4924,
    longitude: 113.299,
    altitudeM: 250,
    speedMps: 0,
    headingDeg: 90,
  });
  await waitForState(
    page,
    (s) => s.mode === 'live' && s.altitudeFt !== null && s.speedKt !== null,
    8000,
  );
  await nearest.click();
  await expect(distanceInput).toHaveValue('6.0');
  await expect(page.locator('.toast-ok').last()).toContainText('ZGGG');
  await expect(page.locator('.toast-ok').last()).toContainText('6.0 NM');
  // The nearest ICAO matches the existing "ZGGG 01R" destination, so the
  // runway suffix is preserved; LS FREQ stays untouched.
  await expect(page.locator('[data-testid="setting-icao"]')).toHaveValue('ZGGG 01R');
  await expect(page.locator('[data-testid="setting-freq"]')).toHaveValue('109.30');
  await expect
    .poll(async () => (await getPfdState(page)).ls.distanceNm)
    .toBeCloseTo(6.0, 1);
  await expect
    .poll(async () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('a320-gps-pfd.settings.v1') || '{}').distanceNm),
    )
    .toBeCloseTo(6.0, 1);

  // A different nearest airport replaces the destination ICAO as well.
  await emitGps(page, {
    latitude: 22.639474,
    longitude: 113.803262, // Shenzhen Bao'an (ZGSZ)
    altitudeM: 250,
    speedMps: 0,
    headingDeg: 90,
  });
  await page.waitForTimeout(200);
  await nearest.click();
  await expect(page.locator('[data-testid="setting-icao"]')).toHaveValue('ZGSZ');
  await expect(distanceInput).toHaveValue('0.0');
  await expect(page.locator('.toast-ok').last()).toContainText('ZGSZ');
  await expect(page.locator('.toast-ok').last()).toContainText('0.0 NM');
  await expect(page.locator('[data-testid="setting-freq"]')).toHaveValue('109.30');
  await expect
    .poll(async () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('a320-gps-pfd.settings.v1') || '{}').destinationIcao),
    )
    .toBe('ZGSZ');
  await expect
    .poll(async () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('a320-gps-pfd.settings.v1') || '{}').distanceNm),
    )
    .toBeCloseTo(0.0, 1);
});

test('live distance reaching zero is persisted even inside the 5 s write throttle', async ({ page }) => {
  test.setTimeout(30000);
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  await emitGps(page, {
    latitude: 23.3924,
    longitude: 113.2988,
    altitudeM: 250,
    speedMps: 0,
    headingDeg: 90,
  });
  await waitForState(
    page,
    (s) => s.mode === 'live' && s.altitudeFt !== null && s.speedKt !== null,
    8000,
  );

  await page.locator('[data-testid="menu-button"]').click();
  const distance = page.locator('[data-testid="setting-distance"]');
  await distance.fill('0.2');
  await distance.press('Tab');
  await expect(distance).toHaveValue('0.2');
  await page.keyboard.press('Escape');

  // 600 kt covers 0.2 NM in about 1.2 s, well before the 5 s persistence
  // throttle expires.  The counter must still flush the final exact zero
  // instead of leaving the last throttled non-zero value in localStorage.
  await emitGps(page, {
    latitude: 23.3924,
    longitude: 113.2988,
    altitudeM: 250,
    speedMps: 600 / 1.943844,
    headingDeg: 90,
  });
  await expect
    .poll(async () => (await getPfdState(page)).ls.distanceNm, { timeout: 8000 })
    .toBe(0);
  await expect
    .poll(
      async () =>
        page.evaluate(() => JSON.parse(localStorage.getItem('a320-gps-pfd.settings.v1') || '{}').distanceNm),
      { timeout: 2000 },
    )
    .toBe(0);
  await expect(page.locator('[data-testid="setting-distance"]')).toHaveValue('0.0');
  await expect(page.locator('#pfd-nav-info')).toHaveAttribute('aria-label', /距离 0\.0 海里/);
});

test('takeoff V1/Vr/V2 bugs use configured V speeds, V2 drives the SRS target, and bugs hide after takeoff', async ({ page }) => {
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, JSON.stringify(value)),
    { key: 'a320-gps-pfd.settings.v1', value: { v1Kt: 144, vrKt: 151, v2Kt: 155 } },
  );
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  const GZ = { latitude: 23.3924, longitude: 113.2988 };
  const FT_PER_M = 3.280839895013123;
  await emitGps(page, { ...GZ, altitudeM: 250, speedMps: 0, headingDeg: 90 });
  const probe = await waitForState(
    page,
    (s) => s.mode === 'live' && s.altitudeFt !== null && s.raFt !== null && s.raFt > 100,
    8000,
  );
  const geoidN = 250 - probe.altitudeFt! / FT_PER_M;
  const terrainM = (probe.altitudeFt! - probe.raFt!) / FT_PER_M;
  const groundAltM = geoidN + terrainM;

  // Hold at 10 ft AGL/150 kt: the A320 live-mode presenter enters TAKEOFF_ROLL.
  await startGpsStream(page, {
    startAltitudeM: groundAltM + 10 / FT_PER_M,
    descentMps: 0,
    speedMps: 150 / 1.943844,
    headingDeg: 90,
    intervalMs: 120,
  });
  const state = await waitForState(
    page,
    (s) => s.mode === 'live' && s.speedKt !== null && Math.abs(s.speedKt - 150) < 0.2,
    15000,
  );
  await expect.poll(async () => page.evaluate(() => (window as any).__pfd.getModePhase())).toBe('takeoff_roll');
  await page.waitForTimeout(350);
  const takeoff = await getPfdState(page);
  expect(takeoff.speedKt).toBeCloseTo(150, 0);
  // The magenta V2 triangle sits at the configured V2 (155 kt) while the SRS
  // target bug shows V2 + 10 (165 kt).
  expect(takeoff.targetSpeedKt).toBe(165);
  const markers = page.locator('#pfd-speed-markers');
  const geometry = await page.evaluate(({ speedKt, cy, pxPerKt }) => {
    const speedY = (valueKt: number) => cy - (valueKt - speedKt) * pxPerKt;
    const root = document.querySelector('#pfd-speed-markers')!;
    const v1Text = [...root.querySelectorAll('text')].find((node) => node.textContent === '1');
    const v1Line = [...root.querySelectorAll('line')].find(
      (node) => node.getAttribute('stroke') === '#00feff' && Number(node.getAttribute('x2')) === 116.5,
    );
    const vrCircle = root.querySelector('circle[cx="105"][r="5"]');
    const v2Path = [...root.querySelectorAll('path')].find(
      (node) => node.getAttribute('fill') === 'none' && node.getAttribute('stroke') === '#ffa0ff',
    );
    const targetPath = document.querySelector('#pfd-speed-target path');
    const targetMatch = (targetPath?.getAttribute('d') ?? '').match(/^M99\.4 ([0-9.]+)/);
    return {
      expected: { v1: speedY(144), vr: speedY(151), v2: speedY(155), target: speedY(165) },
      v1TextX: v1Text ? Number(v1Text.getAttribute('x')) : null,
      v1TextY: v1Text ? Number(v1Text.getAttribute('y')) : null,
      v1LineY: v1Line ? Number(v1Line.getAttribute('y1')) : null,
      vrCircleY: vrCircle ? Number(vrCircle.getAttribute('cy')) : null,
      vrCircleFill: vrCircle?.getAttribute('fill') ?? null,
      v2HollowTriangleY: v2Path ? Number((v2Path.getAttribute('d') ?? '').match(/^M102 ([0-9.]+)/)?.[1]) : null,
      targetBugY: targetMatch ? Number(targetMatch[1]) - 5.6 : null,
      texts: [...root.querySelectorAll('text')].map((node) => node.textContent),
    };
  }, { speedKt: takeoff.speedKt!, cy: 428.5, pxPerKt: 5.2 });
  expect(geometry.v1TextX).toBe(124);
  expect(geometry.v1TextY).toBeCloseTo(geometry.expected.v1 + 8, 0);
  expect(geometry.v1LineY).toBeCloseTo(geometry.expected.v1, 0);
  expect(geometry.vrCircleY).toBeCloseTo(geometry.expected.vr, 0);
  expect(geometry.vrCircleFill).toBe('none');
  expect(geometry.v2HollowTriangleY).toBeCloseTo(geometry.expected.v2, 0);
  expect(geometry.targetBugY).toBeCloseTo(geometry.expected.target, 0);
  expect(geometry.texts.filter((text) => text === '1')).toHaveLength(1);
  expect(geometry.texts).not.toContain('V1');
  expect(geometry.texts).not.toContain('Vr');
  expect(geometry.texts).not.toContain('V2');

  // Leaving the takeoff phases (airborne above the live-mode acceleration
  // altitude) hides all three V bugs and the SRS target bug uses the normal
  // climb target instead.
  await stopGpsStream(page);
  await startGpsStream(page, {
    startAltitudeM: groundAltM + 1500 / FT_PER_M,
    descentMps: 0,
    speedMps: 150 / 1.943844,
    headingDeg: 90,
    intervalMs: 120,
  });
  await expect
    .poll(async () => page.evaluate(() => (window as any).__pfd.getModePhase()), { timeout: 15000 })
    .toBe('climb');
  await page.waitForTimeout(350);
  const airborne = await getPfdState(page);
  expect(airborne.targetSpeedKt).toBe(209);
  await expect(markers.locator('text').filter({ hasText: /^1$/ })).toHaveCount(0);
  await expect(markers.locator('circle[cx="105"][r="5"]')).toHaveCount(0);
  await expect(markers.locator('path[stroke="#ffa0ff"]')).toHaveCount(0);
  await stopGpsStream(page);
});

test('live speed trend arrow follows GPS acceleration and reverses when decelerating', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  await page.evaluate(() => {
    const w = window as any;
    if (w.__gpsTestTimer) clearInterval(w.__gpsTestTimer);
    const interval = 250;
    let t = 0;
    w.__gpsTestTimer = setInterval(() => {
      // +2 kt/s for 8 s, then -2 kt/s.  The estimator turns this into a
      // 10 s prediction of +20 kt / -20 kt once it has a full span.
      const speedKt = t <= 8000 ? 150 + 2 * (t / 1000) : 166 - 2 * ((t - 8000) / 1000);
      w.__test.emitGps({
        latitude: 23.3924,
        longitude: 113.2988,
        altitudeM: 220,
        speedMps: speedKt / 1.943844,
        headingDeg: 90,
      });
      t += interval;
    }, interval);
  });
  const up = await waitForState(
    page,
    (s) => s.mode === 'live' && s.speedTrendKt !== null && s.speedTrendKt > 12,
    15000,
  );
  expect(up.speedTrendKt!).toBeLessThanOrEqual(40);
  await expect(page.locator('#pfd-speed-trend line')).toHaveCount(1);
  await expect(page.locator('#pfd-speed-trend path')).toHaveCount(1);
  const upGeometry = await page.evaluate(() => {
    const line = document.querySelector('#pfd-speed-trend line')!;
    const path = document.querySelector('#pfd-speed-trend path')!;
    return {
      x1: Number(line.getAttribute('x1')),
      y1: Number(line.getAttribute('y1')),
      y2: Number(line.getAttribute('y2')),
      stroke: line.getAttribute('stroke'),
      path: path.getAttribute('d') ?? '',
    };
  });
  expect(upGeometry.x1).toBe(80.2);
  expect(upGeometry.y1).toBe(428.5);
  expect(upGeometry.stroke).toBe('#fefe03');
  expect(upGeometry.y2).toBeLessThan(428.5);
  expect(upGeometry.y2).toBeCloseTo(428.5 - up.speedTrendKt! * 5.2, 1);
  expect(upGeometry.path).toContain('L80.20 ');

  const down = await waitForState(
    page,
    (s) => s.mode === 'live' && s.speedTrendKt !== null && s.speedTrendKt < -12,
    25000,
  );
  expect(down.speedTrendKt!).toBeGreaterThanOrEqual(-40);
  const downGeometry = await page.evaluate(() => {
    const line = document.querySelector('#pfd-speed-trend line')!;
    return { y2: Number(line.getAttribute('y2')) };
  });
  expect(downGeometry.y2).toBeGreaterThan(428.5);
  expect(downGeometry.y2).toBeCloseTo(428.5 - down.speedTrendKt! * 5.2, 1);

  await stopGpsStream(page);
});

test('mobile layout has no horizontal overflow and the settings dialog traps focus and closes with Escape', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await expect(page.locator('.app-title')).toHaveText('GPS-A320PFD');
  const appIcon = page.locator('[data-testid="app-icon"]');
  await expect(appIcon).toBeVisible();
  expect(await appIcon.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(826);
  const iconBox = await appIcon.boundingBox();
  const titleBox = await page.locator('.app-title').boundingBox();
  expect(iconBox && titleBox).toBeTruthy();
  expect(iconBox!.x + iconBox!.width).toBeLessThan(titleBox!.x);
  expect(iconBox!.y + iconBox!.height / 2).toBeCloseTo(titleBox!.y + titleBox!.height / 2, 0);
  await expect(page.locator('#map-section-title')).toHaveText('你的位置（离线地图）：');
  await expect(page.locator('.app-shell')).toHaveCSS('background-color', 'rgb(0, 159, 227)');
  // Strict visible scope: none of the previously added dashboard/console
  // sections may appear in the product surface.
  for (const selector of [
    '.mode-chip',
    '.safety-strip',
    '.control-bar',
    '#demo-banner',
    '#pfd-readouts',
    '#demo-console',
    '.map-status',
    '.map-coords',
    '.map-foot',
    '.info-panel',
    '.footer',
  ]) {
    await expect(page.locator(selector)).toBeHidden();
  }
  // Map readout/attribution live at the very bottom of the app, outside the
  // map overlay; the separate recenter button is gone (double-click recenters).
  await expect(page.locator('#map-info-bottom')).toBeVisible();
  expect(await page.locator('#map-info-bottom [data-testid="map-readout"]').count()).toBe(1);
  expect(await page.locator('#map-info-bottom [data-testid="map-attribution"]').count()).toBe(1);
  expect(await page.locator('#map-host [data-testid="map-readout"]').count()).toBe(0);
  expect(await page.locator('#map-host [data-testid="map-attribution"]').count()).toBe(0);
  expect(await page.locator('[data-testid="map-recenter"]').count()).toBe(0);
  expect(
    await page.evaluate(() => document.querySelector('main.app-main')?.lastElementChild?.id ?? null),
  ).toBe('map-info-bottom');
  await expect
    .poll(async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    .toBe(true);

  await page.click('[data-testid="menu-button"]');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeVisible();
  await expect(page.locator('.settings-card')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(page.locator('.settings-card')).toHaveCSS('border-radius', '0px');
  await expect(page.locator('.ref-author')).toHaveText('by: DTKMmetro');
  await expect(page.locator('#calibrate-button')).toHaveText('校准平面');
  await expect(page.locator('#reset-defaults')).toHaveText('恢复默认');
  for (const selector of ['.settings-close', '.settings-extra', '.ref-inline', '#calibration-status']) {
    await expect(page.locator(selector)).toBeHidden();
  }
  for (let i = 0; i < 14; i += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => {
      const drawer = document.querySelector('.drawer-panel');
      return drawer !== null && drawer.contains(document.activeElement);
    });
    expect(inside).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeHidden();
  await expect.poll(async () => page.evaluate(() => document.activeElement?.id)).toBe('menu-button');

  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(300);
  await expect
    .poll(async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    .toBe(true);
  await expect(page.locator('#pfd-svg')).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(300);
  await expect
    .poll(async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    .toBe(true);
});

test('PFD artwork and approach FMA follow the supplied reference layout', async ({ page }) => {
  // The reference approach fixture needs a 5,000 ft demo target; the app's
  // user-facing default is now FL300.
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, JSON.stringify(value)),
    { key: 'a320-gps-pfd.settings.v1', value: { selectedAltitudeFt: 5000 } },
  );
  await page.goto('/?demo=1');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await expect.poll(async () => page.evaluate(() => (window as any).__pfd?.getMode() === 'demo')).toBe(true);
  // The product UI exposes no demo controls; this developer hook freezes the
  // hidden local reference source only to obtain a deterministic PFD snapshot.
  await page.evaluate(() => (window as any).__pfd.setDemoRunning(false));
  await advanceDemo(page, 345);

  const fma = await page.locator('#pfd-fma').textContent();
  for (const mode of ['SPEED', 'G/S', 'LOC', 'CAT3', 'DUAL', 'AP1+2', '1 FD 2', 'A/THR']) {
    expect(fma).toContain(mode);
  }
  // Reference artwork keeps "CAT3 / DUAL" as two rows and omits DH inside the PFD.
  expect(fma).not.toContain('DH');

  // Reference-static artwork that must never be replaced by redesigns.
  await expect(page.locator('#pfd-mode-badge')).toHaveCount(0);
  // The colored speed-protection barber bands are dynamic now; the unit
  // tests cover their geometry, here we only check the layer is mounted.
  await expect(page.locator('#pfd-speed-barbers')).toBeAttached();
  await expect(page.locator('#pfd-attitude .pfd-scale-rings circle')).toHaveCount(10);
  await expect(page.locator('#pfd-alt-frames rect')).toHaveCount(9);
  await expect(page.locator('#pfd-aircraft-symbol path')).toHaveCount(2);
  await expect(page.locator('#pfd-heading path[fill="#00ff03"]').first()).toBeAttached();
  // The moving pitch-limit "=" marks and green bank-limit ticks replace the
  // old screen-fixed green rectangles.
  await expect(page.locator('#pfd-attitude #pfd-fixed-green')).toHaveCount(0);
  await expect(page.locator('#pfd-bank-limits line')).toHaveCount(4);
  await expect(page.locator('#pfd-horizon rect[fill="#00ff03"]')).toHaveCount(8);
  // The real-PFD horizon line carries short downward ticks that move/rotate
  // with the horizon and stay behind the fixed yellow aircraft reference.
  await expect(page.locator('#pfd-horizon line[data-horizon-tick="true"]')).toHaveCount(5);
  // The upper inverted yellow triangle is the fixed zero-bank index; the lower
  // bank pointer (upright triangle + trapezoid) rotates with the horizon.
  await expect(page.locator('#pfd-bank-index')).toHaveAttribute('d', 'M344.8 188.8 H372.2 L358.5 211.2 Z');
  expect(
    await page.locator('#pfd-bank-index').evaluate((element) => Boolean(element.closest('#pfd-bank-pointer'))),
  ).toBe(false);
  await expect(page.locator('#pfd-bank-pointer > g > path')).toHaveCount(2);
  await expect(page.locator('#pfd-bank-pointer > g > path').first()).toHaveAttribute(
    'd',
    'M358.5 214.3 L374 236.4 H343 Z',
  );
  const demoRa = (await page.locator('#pfd-ra').textContent())?.trim() ?? '';
  expect(demoRa).toMatch(/^\d+$/);
  expect(Number(demoRa) % 5).toBe(0);
  await expect(page.locator('#pfd-vsi-static path')).toHaveCount(0);
  // Q is drawn as an O bowl plus a short tail to match the reference artwork.
  await expect(page.locator('#pfd-alt-ref')).toHaveAttribute('aria-label', /QNH 1013/);
  await expect(page.locator('#pfd-alt-ref')).toContainText('1013');

  // Turning LS off must hide the ILS scale rings and the lower-left nav block
  // (the amber ILS reminder remains while the approach mode is still armed).
  await page.click('[data-testid="menu-button"]');
  await page.locator('[data-testid="setting-ls"]').uncheck();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await getPfdState(page)).ls.enabled).toBe(false);
  await expect(page.locator('#pfd-attitude .pfd-scale-rings circle')).toHaveCount(0);
  await expect(page.locator('#pfd-nav-info')).toHaveText('');
  await expect(page.locator('#pfd-ls-pointers')).toContainText('ILS');
});

test('a normal browser opening the hidden fixture URL still gets the live page', async ({ page }) => {
  // Simulate a regular, non-WebDriver browser.  The developer fixture is only
  // mounted for automated reference-layout tests; product users must never
  // leave live mode by changing a query string.
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      configurable: true,
      get: () => false,
    });
  });
  await page.goto('/?demo=1');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await expect.poll(async () => page.evaluate(() => (window as any).__pfd?.getMode())).toBe('live');
  await expect(page.locator('#demo-console')).toBeHidden();
  await expect(page.locator('#demo-banner')).toBeHidden();
  await expect(page.locator('#pfd-host')).not.toContainText('CAT3');
});

test('installed PWA reloads offline with local geodata/audio caches and a live GPS PFD', async ({ page, context, request }) => {
  // The optional local satellite pack adds ~3000 precache entries.  Give a
  // real first install enough time; CI without the pack stays quick.
  test.setTimeout(240_000);

  let tileManifest: { complete?: boolean; totalTiles?: number } | null = null;
  try {
    const manifestResponse = await request.get('/map-tiles/eox2025/manifest.json');
    if (manifestResponse.ok()) tileManifest = await manifestResponse.json();
  } catch {
    // Optional local pack: without it the original PWA assertions still apply.
  }
  const hasTiles = tileManifest?.complete === true && (tileManifest.totalTiles ?? 0) > 0;

  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 12000);
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  });
  await expect
    .poll(async () => page.evaluate(() => Boolean(navigator.serviceWorker.controller)), { timeout: 20000 })
    .toBe(true);
  await page.waitForTimeout(500);

  const cached = await page.evaluate(async () => {
    const base = new URL('./', window.location.href).href;
    const paths = ['audio/gpws/500.mp3', 'data/dem-5min.bin.gz', 'data/egm96-15.bin.gz', 'icons/icon-192.png'];
    const result: Record<string, boolean> = {};
    for (const path of paths) {
      const found = await caches.match(new URL(path, base).href, { ignoreSearch: true });
      result[path] = Boolean(found);
    }
    return result;
  });
  expect(Object.values(cached).every(Boolean)).toBe(true);

  if (hasTiles) {
    const precached = await page.evaluate(async () => {
      let count = 0;
      let hasChinaTile = false;
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const entry of await cache.keys()) {
          const pathname = new URL(entry.url).pathname;
          if (pathname.includes('/map-tiles/eox2025/') && pathname.endsWith('.jpg')) {
            count += 1;
            if (pathname.endsWith('/map-tiles/eox2025/8/208/110.jpg')) hasChinaTile = true;
          }
        }
      }
      return { count, hasChinaTile };
    });
    expect(precached.count).toBe(tileManifest!.totalTiles);
    expect(precached.hasChinaTile).toBe(true);
  }

  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#pfd-svg')).toBeVisible({ timeout: 20000 });
  await waitForGeoReady(page);
  await expect(page.locator('.app-title')).toHaveText('GPS-A320PFD');
  await expect(page.locator('.info-panel')).toBeHidden();
  await expect(page.locator('#demo-console')).toBeHidden();

  // A real live fix still drives the PFD and the offline map with no network.
  await startGpsStream(page, { startAltitudeM: 230, descentMps: 0.5, speedMps: 150 / 1.943844, headingDeg: 90 });
  const state = await waitForState(
    page,
    (s) => s.mode === 'live' && s.speedKt !== null && s.speedKt > 149 && s.altitudeFt !== null,
    15000,
  );
  expect(state.raQuality).toBe('coarse');
  await expect(page.locator('#map-host [data-testid="map-root"]')).toHaveAttribute('data-has-position', 'true');
  if (hasTiles) {
    await expect(page.locator('#map-host [data-testid="map-root"]')).toHaveAttribute('data-satellite', 'active', {
      timeout: 30_000,
    });
    await expect(page.locator('#map-host [data-testid="map-satellite"]')).toBeVisible();
    await expect(page.locator('#map-info-bottom [data-testid="map-attribution"]')).toContainText(
      'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH',
    );
  }
  await stopGpsStream(page);

  for (const url of requests) {
    expect(new URL(url).host).toBe('127.0.0.1:4173');
  }
});

test.describe('optional local satellite tile pack', () => {
  // Isolate the tile-layer test from the PWA install: the SW precaches the
  // entire optional pack and would compete with these assertions.
  test.use({ serviceWorkers: 'block' });

  test('renders local EOX satellite imagery under vector outlines, with required attribution', async ({ page }) => {
    const manifestResponse = await page.request.get('/map-tiles/eox2025/manifest.json');
    test.skip(!manifestResponse.ok(), 'local satellite tile pack is not installed');
    const manifest = (await manifestResponse.json()) as { complete?: boolean };
    test.skip(manifest.complete !== true, 'local satellite tile pack is incomplete');

    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));

    await page.goto('/');
    await expect(page.locator('#pfd-svg')).toBeVisible();
    await waitForGeoReady(page);
    await startGpsStream(page, {
      startAltitudeM: 600,
      descentMps: 2,
      speedMps: 146 / 1.943844,
      headingDeg: 90,
    });
    const mapRoot = page.locator('#map-host [data-testid="map-root"]');
    await expect(mapRoot).toHaveAttribute('data-has-position', 'true');
    await expect(mapRoot).toHaveAttribute('data-satellite', 'active', { timeout: 30_000 });

    const satellite = page.locator('#map-host [data-testid="map-satellite"]');
    await expect(satellite).toBeVisible();
    await expect(page.locator('#map-host [data-testid="map-svg"]')).toBeVisible();
    await expect(page.locator('#map-host [data-testid="map-overlay-svg"]')).toBeVisible();
    await expect(page.locator('#map-host [data-testid="map-ownship"]')).toBeVisible();
    expect(await page.locator('#map-host [data-testid="map-world"] path').count()).toBeGreaterThan(0);

    const attribution = page.locator('#map-info-bottom [data-testid="map-attribution"]');
    await expect(attribution).toContainText('Natural Earth');
    await expect(attribution).toContainText(
      'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)',
    );

    // The canvas must contain real, varied pixels (not just be shown).
    const painted = await satellite.evaluate((element) => {
      const canvas = element as HTMLCanvasElement;
      const context = canvas.getContext('2d');
      if (!context) return { opaque: 0, varied: false };
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let opaque = 0;
      let first = -1;
      let varied = false;
      for (let index = 0; index < data.length; index += 4) {
        if (data[index + 3] === 0) continue;
        opaque += 1;
        const colour = (data[index] << 16) | (data[index + 1] << 8) | data[index + 2];
        if (first < 0) first = colour;
        else if (colour !== first) {
          varied = true;
          break;
        }
      }
      return { opaque, varied };
    });
    expect(painted.opaque).toBeGreaterThan(0);
    expect(painted.varied).toBe(true);

    // Layer order in the DOM: vector base, satellite canvas, vector overlay.
    const order = await page.locator('#map-host [data-testid="map-stage"]').evaluate((stage) =>
      [...stage.children].map((child) => child.getAttribute('data-testid')),
    );
    expect(order.indexOf('map-satellite')).toBeGreaterThan(order.indexOf('map-svg'));
    expect(order.indexOf('map-overlay-svg')).toBeGreaterThan(order.indexOf('map-satellite'));

    const tileRequests = requests.filter((url) => new URL(url).pathname.includes('/map-tiles/eox2025/'));
    expect(tileRequests.some((url) => new URL(url).pathname.endsWith('.jpg'))).toBe(true);
    for (const url of requests) {
      expect(new URL(url).host).toBe('127.0.0.1:4173');
    }
    await stopGpsStream(page);
  });
});

test('live low-altitude fast descent raises PULL UP using the built-in DEM without any downloadable terrain UI', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);

  // The product surface exposes no offline-terrain downloader.  The bundled
  // 5' DEM alone must feed the live AGL and the advisory PULL UP envelope.
  await startGpsStream(page, {
    startAltitudeM: 220,
    descentMps: 10,
    speedMps: 150 / 1.943844,
    headingDeg: 90,
    intervalMs: 250,
  });
  const warning = await waitForState(
    page,
    (s) =>
      s.mode === 'live' &&
      s.raQuality === 'coarse' &&
      s.messages.some((m) => m.id === 'pull-up') &&
      s.verticalSpeedFpm !== null &&
      s.verticalSpeedFpm < -1500,
    20000,
  );
  expect(warning.messages.find((m) => m.id === 'pull-up')?.text).toBe('PULL UP');
  await expect(page.locator('#pfd-alerts')).toContainText('PULL UP');
  await expect(page.locator('#pfd-gpws-arrow')).toBeVisible();
  await expect(page.locator('#pfd-gpws-arrow')).toHaveAttribute('stroke', '#ff5a1e');
  await expect(page.locator('#pfd-host')).toHaveAttribute('data-ra-quality', 'coarse');
  await expect(page.locator('.ref-inline')).toBeHidden();
  await stopGpsStream(page);
});
