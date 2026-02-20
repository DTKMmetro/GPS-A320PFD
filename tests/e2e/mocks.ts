import { expect, type Page } from '@playwright/test';
import type { PfdState } from '../../src/types';

export interface MockGpsValues {
  latitude: number;
  longitude: number;
  altitudeM: number;
  speedMps: number | null;
  headingDeg: number | null;
  accuracyM?: number;
  altitudeAccuracyM?: number;
}

/**
 * Install deterministic browser API doubles before navigation.  The app still
 * uses its real BrowserGpsSource/BrowserOrientationSource adapters and real
 * pipeline; only the browser callbacks are replaced.
 */
export async function installBrowserMocks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as any;
    let onPosition: ((position: any) => void) | null = null;
    let onError: ((error: any) => void) | null = null;
    const fakeGeolocation = {
      watchPosition(success: (position: any) => void, error: (error: any) => void) {
        onPosition = success;
        onError = error;
        return 2718;
      },
      clearWatch() {},
      getCurrentPosition(success: (position: any) => void, error: (error: any) => void) {
        onPosition = success;
        onError = error;
      },
    };
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: fakeGeolocation });

    w.__test = {
      emitGps(values: MockGpsValues) {
        onPosition?.({
          coords: {
            latitude: values.latitude,
            longitude: values.longitude,
            accuracy: values.accuracyM ?? 5,
            altitude: values.altitudeM,
            altitudeAccuracy: values.altitudeAccuracyM ?? 8,
            speed: values.speedMps,
            heading: values.headingDeg,
          },
          timestamp: Date.now(),
        });
      },
      failGps(code = 1, message = 'mock failure') {
        onError?.({ code, message, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
      },
      emitOrientation(alpha: number | null, beta: number | null, gamma: number | null, compass: number | null = null) {
        for (const type of ['deviceorientationabsolute', 'deviceorientation']) {
          const event = new Event(type, { bubbles: true });
          Object.assign(event, {
            alpha,
            beta,
            gamma,
            absolute: true,
            ...(compass !== null ? { webkitCompassHeading: compass } : {}),
          });
          window.dispatchEvent(event);
        }
      },
    };
  });
}

export async function emitGps(page: Page, values: MockGpsValues): Promise<void> {
  await page.evaluate((v) => (window as any).__test.emitGps(v), values);
}

export async function emitOrientation(
  page: Page,
  alpha: number | null,
  beta: number | null,
  gamma: number | null,
  compass: number | null = null,
): Promise<void> {
  await page.evaluate(
    ({ a, b, g, c }) => (window as any).__test.emitOrientation(a, b, g, c),
    { a: alpha, b: beta, g: gamma, c: compass },
  );
}

export async function getPfdState(page: Page): Promise<PfdState> {
  return page.evaluate(() => (window as any).__pfd.getState() as PfdState);
}

export async function advanceDemo(page: Page, seconds: number): Promise<void> {
  await page.evaluate((s) => (window as any).__pfd.advanceDemo(s), seconds);
}

export async function waitForGeoReady(page: Page): Promise<void> {
  await expect
    .poll(async () => page.locator('[data-testid="geo-status"]').textContent(), { timeout: 30000 })
    .toContain('基础地学数据已就绪');
}

export async function waitForState(
  page: Page,
  predicate: (state: PfdState) => boolean,
  timeout = 15000,
): Promise<PfdState> {
  let latest: PfdState | null = null;
  await expect
    .poll(async () => {
      latest = await getPfdState(page);
      return predicate(latest);
    }, { timeout })
    .toBe(true);
  return latest!;
}

/** Start a GPS stream inside the page; returns a stop function for convenience. */
export async function startGpsStream(
  page: Page,
  options: { startAltitudeM?: number; descentMps?: number; speedMps?: number; headingDeg?: number; intervalMs?: number } = {},
): Promise<void> {
  await page.evaluate((opts) => {
    const w = window as any;
    if (w.__gpsTestTimer) clearInterval(w.__gpsTestTimer);
    let tick = 0;
    const interval = opts.intervalMs ?? 250;
    w.__gpsTestTimer = setInterval(() => {
      const altitude = (opts.startAltitudeM ?? 220) - tick * ((opts.descentMps ?? 2) * interval) / 1000;
      w.__test.emitGps({
        latitude: 23.3924,
        longitude: 113.2988,
        altitudeM: altitude,
        speedMps: opts.speedMps ?? 150 / 1.943844,
        headingDeg: opts.headingDeg ?? 90,
      });
      tick += 1;
    }, interval);
  }, options);
}

export async function stopGpsStream(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    if (w.__gpsTestTimer) clearInterval(w.__gpsTestTimer);
    w.__gpsTestTimer = null;
  });
}

/**
 * Start a continuous GPS stream whose ground speed can later be changed with
 * `setGpsProfileSpeed()` without resetting the altitude profile.  Used by the
 * A320 live-inference E2E test so V/S stays representative across a decel.
 */
export async function startGpsProfileStream(
  page: Page,
  options: { startAltitudeM: number; descentMps: number; speedKt: number; intervalMs?: number },
): Promise<void> {
  await page.evaluate((opts) => {
    const w = window as any;
    if (w.__gpsTestTimer) clearInterval(w.__gpsTestTimer);
    const interval = opts.intervalMs ?? 250;
    w.__gpsProfile = { speedKt: opts.speedKt, descentMps: opts.descentMps };
    let tick = 0;
    w.__gpsTestTimer = setInterval(() => {
      const profile = w.__gpsProfile;
      const altitudeM = opts.startAltitudeM - tick * (profile.descentMps * interval) / 1000;
      w.__test.emitGps({
        latitude: 23.3924,
        longitude: 113.2988,
        altitudeM,
        speedMps: profile.speedKt / 1.943844,
        headingDeg: 90,
      });
      tick += 1;
    }, interval);
  }, options);
}

export async function setGpsProfileSpeed(page: Page, speedKt: number): Promise<void> {
  await page.evaluate((speed) => {
    const w = window as any;
    if (w.__gpsProfile) w.__gpsProfile.speedKt = speed;
  }, speedKt);
}

export async function startOrientationStream(
  page: Page,
  alpha: number,
  beta: number,
  gamma: number,
  compass: number | null = null,
): Promise<void> {
  await page.evaluate(
    ({ a, b, g, c }) => {
      const w = window as any;
      if (w.__orientationTestTimer) clearInterval(w.__orientationTestTimer);
      w.__orientationTestTimer = setInterval(() => {
        w.__test.emitOrientation(a, b, g, c);
      }, 35);
    },
    { a: alpha, b: beta, g: gamma, c: compass },
  );
}

export async function stopOrientationStream(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    if (w.__orientationTestTimer) clearInterval(w.__orientationTestTimer);
    w.__orientationTestTimer = null;
  });
}
