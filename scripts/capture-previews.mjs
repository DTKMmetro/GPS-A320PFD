/**
 * Generate the committed README screenshots from the production preview.
 *
 *   npm run build && npm run preview      (one terminal)
 *   npm run screenshots                   (another terminal)
 *
 * The product has no visible demo controls.  These previews therefore use
 * the real page and pipeline with browser Geolocation replaced by a synthetic
 * stream (injected in headless Edge); the screenshot data is NOT a real flight
 * and NOT a satellite/real GPS reading.  Service workers are blocked so a
 * stale PWA cache can never leak into the documentation images.
 */
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const BASE = process.env.PWA_PREVIEW_URL || 'http://127.0.0.1:4173';
const channel = process.env.PWA_E2E_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined);
const outDir = 'screenshots';
mkdirSync(outDir, { recursive: true });

try {
  const response = await fetch(`${BASE}/`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
} catch {
  console.error(`Preview server is not reachable at ${BASE}. Run "npm run build" and "npm run preview" first.`);
  process.exit(1);
}

/**
 * Emit a synthetic GPS stream through a fake Geolocation API.  The app's real
 * BrowserGpsSource, GeoModel, LivePfdPipeline and SVG renderer still run.
 */
const GPS_PREVIEW = () => {
  const w = window;
  let onPosition = null;
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: {
      watchPosition(success, error) {
        onPosition = success;
        return 2718;
      },
      clearWatch() {},
      getCurrentPosition(success, error) {
        onPosition = success;
      },
    },
  });
  w.__previewGps = {
    emit(values) {
      onPosition?.({
        coords: {
          latitude: values.latitude,
          longitude: values.longitude,
          accuracy: 5,
          altitude: values.altitudeM,
          altitudeAccuracy: 8,
          speed: values.speedMps,
          heading: values.headingDeg,
        },
        timestamp: Date.now(),
      });
    },
  };
};

async function openLive(browser, viewport, deviceScaleFactor = 1) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor,
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  await page.addInitScript(GPS_PREVIEW);
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#pfd-svg');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="geo-status"]')?.textContent?.includes('基础地学数据已就绪'),
    undefined,
    { timeout: 30000 },
  );

  // Start at a plausible en-route altitude over the Guangzhou area, keeping
  // RA below the 2500 ft display limit so the PFD shows every live layer.
  await page.evaluate(() => {
    let tick = 0;
    const intervalMs = 250;
    window.__previewTimer = window.setInterval(() => {
      const altitudeM = 600 - tick * (2 * intervalMs) / 1000;
      window.__previewGps.emit({
        latitude: 23.3924,
        longitude: 113.2988,
        altitudeM,
        // 146 kt is safely below the 150 kt FLAPS 4 threshold, so the preview
        // shows the model-derived VLS/VAPP speed references after confirmation.
        speedMps: 146 / 1.943844,
        headingDeg: 90,
      });
      tick += 1;
    }, intervalMs);
  });
  await page.waitForFunction(
    () => {
      const state = window.__pfd.getState();
      const inference = window.__pfd.getInference?.();
      return (
        state.mode === 'live' &&
        state.speedKt !== null &&
        state.speedKt > 140 &&
        state.altitudeFt !== null &&
        state.raFt !== null &&
        state.verticalSpeedFpm !== null &&
        state.verticalSpeedFpm < -100 &&
        inference?.active === true &&
        inference.flapConfig === 4 &&
        state.speedMarkers.length >= 3
      );
    },
    undefined,
    { timeout: 30000 },
  );

  // Wait for the offline satellite basemap to paint its first frame.  If the
  // optional local tile pack is absent the map reports "unavailable" and the
  // screenshots are still produced from the vector fallback.
  await page.waitForFunction(
    () => {
      const state = document.querySelector('[data-testid="map-root"]')?.getAttribute('data-satellite');
      return state === 'active' || state === 'unavailable' || state === 'disabled';
    },
    undefined,
    { timeout: 30000 },
  );
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(300);
  await page.evaluate(() => window.scrollTo(0, 0));
  return { context, page };
}

const browser = await chromium.launch({ channel, headless: true });

try {
  {
    const { context, page } = await openLive(browser, { width: 1280, height: 1040 });
    await page.screenshot({ path: `${outDir}/app-live-desktop.png`, fullPage: true });
    await context.close();
  }

  {
    const { context, page } = await openLive(browser, { width: 1180, height: 1000 }, 2);
    await page.locator('#pfd-host').screenshot({ path: `${outDir}/pfd-live-closeup.png` });
    await context.close();
  }

  {
    const { context, page } = await openLive(browser, { width: 390, height: 844 });
    await page.screenshot({ path: `${outDir}/app-live-mobile.png`, fullPage: true });
    await page.click('[data-testid="menu-button"]');
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${outDir}/settings-drawer-mobile.png` });
    await page.locator('[data-testid="settings-more"]').click();
    await page.locator('[data-testid="setting-v1"]').waitFor({ state: 'visible' });
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${outDir}/settings-more-mobile.png` });
    await context.close();
  }
} finally {
  await browser.close();
}

console.log(
  `Screenshots written to ${outDir}/ (real UI + synthetic GPS preview stream; not real flight data).`,
);
