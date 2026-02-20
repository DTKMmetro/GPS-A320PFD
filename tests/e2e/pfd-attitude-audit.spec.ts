import { expect, test, type Page } from '@playwright/test';
import { roundRadioAltitude } from '../../src/core/display';
import {
  advanceDemo,
  getPfdState,
  installBrowserMocks,
  startOrientationStream,
  waitForGeoReady,
  waitForState,
} from './mocks';

/**
 * Independent, dynamic audit of the attitude / horizon / bank / radio-altitude
 * instrument logic of the production build.  Everything here drives the real
 * application (`?demo=1` fixture or the real live pipeline with mocked browser
 * sensor callbacks) and inspects the rendered SVG, not just source code.
 *
 * Service workers are blocked so the ~3000 optional offline satellite tiles are
 * never precached during these tests; every request stays on 127.0.0.1:4173.
 */
test.use({ serviceWorkers: 'block' });

const SVG_VIEWBOX = { width: 826, height: 842 } as const;
const ATTITUDE = {
  cx: 359,
  cy: 428.5,
  pitchPxPerDeg: 8.4,
  ballRadius: 219.6,
} as const;
const CALIBRATION_KEY = 'a320-gps-pfd.calibration.v1';
const METRES_TO_FEET = 3.280839895013123;

/**
 * Exactly what the UI calibration flow persists for a device held level with
 * zero heading: identity qRef and base yaw 0.  `sanitizeCalibration()` accepts
 * this shape, so later tests can start from a calibrated live page without
 * repeating the 4 s stationary burst.  The UI calibration flow itself is
 * exercised for real in the first browser test below.
 */
const LEVEL_CALIBRATION = {
  version: 1,
  qRef: [0, 0, 0, 1],
  baseYawDeg: 0,
  calibratedAtMs: 1_700_000_000_000,
  sampleCount: 12,
  screenAngleDeg: 0,
};

interface RootPoint {
  x: number;
  y: number;
}

interface AttitudeGeometry {
  horizonTransform: string | null;
  horizonAngle: number;
  horizonLeft: RootPoint;
  horizonRight: RootPoint;
  tenDegreeBar: { left: RootPoint; right: RootPoint } | null;
  tenDegreeLabels: RootPoint[];
  pointerTransform: string | null;
  pointerAngle: number | null;
  pointerTip: RootPoint | null;
  indexTransform: string | null;
  indexCtm: { a: number; b: number; c: number; d: number; e: number; f: number };
  indexBox: { x: number; y: number; width: number; height: number };
  indexInsidePointer: boolean;
  indexParentId: string | null;
  aircraftCtm: { a: number; b: number; c: number; d: number; e: number; f: number };
  aircraftBox: { x: number; y: number; width: number; height: number };
  scaleTransform: string | null;
  scaleCtm: { a: number; b: number; c: number; d: number; e: number; f: number };
  scaleBox: { x: number; y: number; width: number; height: number };
  scaleChildren: number;
  raTransformAncestors: Array<{ id: string; tag: string; transform: string | null }>;
  raText: { text: string; fill: string; box: { x: number; y: number; width: number; height: number } } | null;
  raAngle: number | null;
  raAnchor: RootPoint | null;
  raInsideHorizon: boolean;
  raInsidePointer: boolean;
  maskTopBox: { x: number; y: number; width: number; height: number } | null;
  maskBottomBox: { x: number; y: number; width: number; height: number } | null;
  maskTopAngle: number | null;
  maskBottomAngle: number | null;
}

async function seedLevelCalibration(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, value }) => {
      window.localStorage.setItem(key, JSON.stringify(value));
    },
    { key: CALIBRATION_KEY, value: LEVEL_CALIBRATION },
  );
}

async function openLive(page: Page, options: { calibrated?: boolean } = {}): Promise<void> {
  if (options.calibrated !== false) await seedLevelCalibration(page);
  await page.goto('/');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await waitForGeoReady(page);
}

/**
 * Controllable static GPS stream.  Same browser-callback double as
 * `startGpsStream()` in mocks.ts, but the altitude can be changed between
 * samples so the RA rounding / gating boundaries can be hit exactly.
 */
async function startAuditGps(page: Page, altitudeM: number, intervalMs = 80): Promise<void> {
  await page.evaluate(
    ({ altitudeM: initial, intervalMs: interval }) => {
      const w = window as any;
      if (w.__gpsTestTimer) clearInterval(w.__gpsTestTimer);
      w.__auditGps = { altitudeM: initial };
      w.__gpsTestTimer = setInterval(() => {
        w.__test.emitGps({
          latitude: 23.3924,
          longitude: 113.2988,
          altitudeM: w.__auditGps.altitudeM,
          speedMps: 0,
          headingDeg: 90,
        });
      }, interval);
    },
    { altitudeM, intervalMs },
  );
}

async function setAuditGpsAltitude(page: Page, altitudeM: number): Promise<void> {
  await page.evaluate((altitude) => {
    (window as any).__auditGps.altitudeM = altitude;
  }, altitudeM);
}

/**
 * Drive the real orientation source with beta = pitch and gamma = roll.
 * With the level (identity) calibration used here the quaternion math in
 * src/core/orientation.ts maps beta 1:1 to pitch and gamma 1:1 to roll
 * (positive gamma = right side down = right bank; alpha is replaced by 0 by
 * BrowserOrientationSource).
 */
async function setAttitude(page: Page, pitchDeg: number, rollDeg: number): Promise<void> {
  await startOrientationStream(page, 0, pitchDeg, rollDeg, 0);
  await waitForState(
    page,
    (state) =>
      state.attitudeSourceLabel === 'ATT IMU' &&
      state.pitchDeg !== null &&
      state.rollDeg !== null &&
      Math.abs(state.pitchDeg - pitchDeg) < 0.45 &&
      Math.abs(state.rollDeg - rollDeg) < 0.45,
    10000,
  );
}

async function attitudeGeometry(page: Page): Promise<AttitudeGeometry> {
  return page.evaluate(({ cx, cy }) => {
    const svg = document.querySelector('#pfd-svg') as SVGSVGElement;
    const rootInv = svg.getScreenCTM()!.inverse();
    const toRoot = (el: Element, x: number, y: number) => {
      const m = rootInv.multiply((el as SVGGraphicsElement).getScreenCTM()!);
      const p = svg.createSVGPoint();
      p.x = x;
      p.y = y;
      const q = p.matrixTransform(m);
      return { x: q.x, y: q.y };
    };
    const rectOf = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const ctmOf = (el: Element) => {
      const m = (el as SVGGraphicsElement).getScreenCTM()!;
      return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
    };
    const angleOf = (el: Element) => {
      const m = (el as SVGGraphicsElement).getScreenCTM()!;
      return (Math.atan2(m.b, m.a) * 180) / Math.PI;
    };
    const horizonInner = document.querySelector('#pfd-horizon > g')!;
    const horizonLine = document.querySelector('#pfd-horizon > g > line[x1="-500"]')!;
    const tenLine = [...document.querySelectorAll('#pfd-horizon line')].find(
      (el) => el.getAttribute('x1') === '-50' && el.getAttribute('y1') === '-84',
    );
    const tenLabels = [...document.querySelectorAll('#pfd-horizon text')].filter(
      (el) => el.textContent === '10',
    );
    const pointerInner = document.querySelector('#pfd-bank-pointer > g');
    const pointerPath = pointerInner?.querySelector('path') ?? null;
    const index = document.querySelector('#pfd-bank-index')!;
    const aircraft = document.querySelector('#pfd-aircraft-symbol')!;
    const scale = document.querySelector('#pfd-bank-scale')!;
    const ra = document.querySelector('#pfd-ra')!;
    const raText = ra.querySelector('text');
    const raAnchorX = Number(raText?.getAttribute('x') ?? 0);
    const raAnchorY = Number(raText?.getAttribute('y') ?? 0);
    const maskTop = document.querySelector('#pfd-horizon [data-horizon-mask="top"]');
    const maskBottom = document.querySelector('#pfd-horizon [data-horizon-mask="bottom"]');
    const raAncestors: Array<{ id: string; tag: string; transform: string | null }> = [];
    let node: Element | null = ra;
    while (node) {
      raAncestors.push({
        id: node.id,
        tag: node.tagName,
        transform: node.getAttribute('transform'),
      });
      node = node.parentElement;
    }
    return {
      horizonTransform: horizonInner.getAttribute('transform'),
      horizonAngle: angleOf(horizonInner),
      horizonLeft: toRoot(horizonLine, -500, 0),
      horizonRight: toRoot(horizonLine, 500, 0),
      tenDegreeBar: tenLine
        ? { left: toRoot(tenLine, -50, -84), right: toRoot(tenLine, 50, -84) }
        : null,
      tenDegreeLabels: tenLabels.map((el) =>
        toRoot(el, Number(el.getAttribute('x')), Number(el.getAttribute('y'))),
      ),
      pointerTransform: pointerInner?.getAttribute('transform') ?? null,
      pointerAngle: pointerInner ? angleOf(pointerInner) : null,
      pointerTip: pointerPath ? toRoot(pointerPath, 358.5, 214.3) : null,
      indexTransform: index.getAttribute('transform'),
      indexCtm: ctmOf(index),
      indexBox: rectOf(index),
      indexInsidePointer: Boolean(index.closest('#pfd-bank-pointer')),
      indexParentId: index.parentElement?.id ?? null,
      aircraftCtm: ctmOf(aircraft),
      aircraftBox: rectOf(aircraft),
      scaleTransform: scale.getAttribute('transform'),
      scaleCtm: ctmOf(scale),
      scaleBox: rectOf(scale),
      scaleChildren: scale.children.length,
      raTransformAncestors: raAncestors,
      raText: raText
        ? { text: raText.textContent ?? '', fill: getComputedStyle(raText).fill, box: rectOf(raText) }
        : null,
      raAngle: raText ? angleOf(raText) : null,
      raAnchor: raText ? toRoot(raText, raAnchorX, raAnchorY) : null,
      raInsideHorizon: Boolean(ra.closest('#pfd-horizon')),
      raInsidePointer: Boolean(ra.closest('#pfd-bank-pointer')),
      maskTopBox: maskTop ? rectOf(maskTop) : null,
      maskBottomBox: maskBottom ? rectOf(maskBottom) : null,
      maskTopAngle: maskTop ? angleOf(maskTop) : null,
      maskBottomAngle: maskBottom ? angleOf(maskBottom) : null,
    };
  }, { cx: ATTITUDE.cx, cy: ATTITUDE.cy });
}

/**
 * Sample the production SVG at exact user-space points.  The SVG is rendered
 * to an off-screen canvas in the page itself (inline XMLSerializer -> Blob ->
 * Image -> canvas).  With `mode: 'unclipped'` a clone is serialized after
 * removing all clip-path attributes: this is a control proving that the
 * sampled point really lies on the tick/ladder stroke that the ball clip hides.
 */
async function samplePixels(
  page: Page,
  points: RootPoint[],
  mode: 'real' | 'unclipped' | 'unmasked',
): Promise<number[][]> {
  return page.evaluate(
    async ({ points: pts, mode: sampleMode }) => {
      const source = document.querySelector('#pfd-svg')!;
      const svg = sampleMode === 'real' ? source : (source.cloneNode(true) as SVGSVGElement);
      if (sampleMode === 'unclipped') {
        svg.querySelectorAll('[clip-path]').forEach((el) => el.removeAttribute('clip-path'));
      }
      if (sampleMode === 'unmasked') {
        svg.querySelectorAll('[data-horizon-mask]').forEach((el) => el.remove());
      }
      const xml = new XMLSerializer().serializeToString(svg);
      const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 826;
        canvas.height = 842;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, 826, 842);
        return pts.map(({ x, y }) => Array.from(ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data));
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    { points, mode },
  );
}

function isBright(rgba: number[]): boolean {
  return Math.min(rgba[0], rgba[1], rgba[2]) >= 180;
}

function isDark(rgba: number[]): boolean {
  return Math.max(rgba[0], rgba[1], rgba[2]) <= 40;
}

function expectSameBox(
  actual: { x: number; y: number; width: number; height: number },
  expected: { x: number; y: number; width: number; height: number },
): void {
  expect(actual.x).toBeCloseTo(expected.x, 2);
  expect(actual.y).toBeCloseTo(expected.y, 2);
  expect(actual.width).toBeCloseTo(expected.width, 2);
  expect(actual.height).toBeCloseTo(expected.height, 2);
}

function expectSameCtm(
  actual: { a: number; b: number; c: number; d: number; e: number; f: number },
  expected: { a: number; b: number; c: number; d: number; e: number; f: number },
): void {
  expect(actual.a).toBeCloseTo(expected.a, 4);
  expect(actual.b).toBeCloseTo(expected.b, 4);
  expect(actual.c).toBeCloseTo(expected.c, 4);
  expect(actual.d).toBeCloseTo(expected.d, 4);
  expect(actual.e).toBeCloseTo(expected.e, 2);
  expect(actual.f).toBeCloseTo(expected.f, 2);
}

test.beforeEach(async ({ page }) => {
  await installBrowserMocks(page);
});

test('roundRadioAltitude uses the native 10/5/1 ft bands and clamps at zero', () => {
  const cases: Array<[number, number]> = [
    [-100, 0],
    [-0.1, 0],
    [-0, 0],
    [0, 0],
    [0.49, 0],
    [0.5, 1],
    [1.2, 1],
    [2.4, 2],
    [2.5, 3],
    [2.6, 3],
    [4.9, 5],
    [5, 5],
    [7.4, 7],
    [7.5, 8],
    [7.6, 8],
    [9.4, 9],
    [9.5, 10],
    [10, 10],
    [10.1, 10],
    [12.4, 10],
    [12.5, 15],
    [12.6, 15],
    [17.5, 20],
    [47.4, 45],
    [47.5, 50],
    [49.9, 50],
    [50, 50],
    [50.1, 50],
    [54.9, 50],
    [55, 60],
    [1867.4, 1870],
    [1867.5, 1870],
    [1870, 1870],
    [1874.9, 1870],
    [1875, 1880],
    [2499.6, 2500],
    [2500, 2500],
  ];
  for (const [input, expected] of cases) {
    expect(roundRadioAltitude(input), `roundRadioAltitude(${input})`).toBe(expected);
  }
  // Non-finite input must never leak NaN/Infinity into the green RA text.
  expect(roundRadioAltitude(Number.NaN)).toBe(0);
  expect(roundRadioAltitude(Number.POSITIVE_INFINITY)).toBe(0);
  expect(roundRadioAltitude(Number.NEGATIVE_INFINITY)).toBe(0);
});

test('UI level calibration yields identity attitude and pitch-up moves the horizon down with its ladder', async ({ page }) => {
  await openLive(page, { calibrated: false });
  await startAuditGps(page, 250);
  await startOrientationStream(page, 0, 0, 0, 0);
  await waitForState(page, (state) => state.attitudeState === 'uncalibrated', 10000);

  await page.click('[data-testid="menu-button"]');
  await page.locator('[data-testid="calibrate-button"]').click();
  await expect
    .poll(async () => page.evaluate(() => document.getElementById('calibration-status')?.textContent ?? ''), {
      timeout: 14000,
    })
    .toContain('已校准');
  // The mobile layout hides the X button (the drawer closes via Escape/backdrop).
  // Focus loss from the busy calibrate button means Escape must be dispatched
  // with focus back inside the dialog first.  This is only test setup, not the
  // subject of this audit.
  await page.locator('.drawer-panel').press('Escape');
  await expect(page.locator('[data-testid="settings-drawer"]')).toBeHidden();

  const level = await waitForState(
    page,
    (state) =>
      state.attitudeState === 'valid' &&
      state.attitudeSourceLabel === 'ATT IMU' &&
      Math.abs(state.pitchDeg ?? 99) < 0.3 &&
      Math.abs(state.rollDeg ?? 99) < 0.3,
    10000,
  );
  expect(level.headingSourceLabel).toBe('MAG');
  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null'), CALIBRATION_KEY);
  expect(stored?.version).toBe(1);
  expect(stored?.qRef).toEqual([0, 0, 0, 1]);
  expect(stored?.baseYawDeg).toBeCloseTo(0, 5);

  const levelGeom = await attitudeGeometry(page);
  expect(levelGeom.horizonLeft.y).toBeCloseTo(ATTITUDE.cy, 2);
  expect(levelGeom.horizonRight.y).toBeCloseTo(ATTITUDE.cy, 2);
  expect(levelGeom.tenDegreeBar).not.toBeNull();
  expect(levelGeom.tenDegreeBar!.left.y).toBeCloseTo(ATTITUDE.cy - 84, 2);
  expect(levelGeom.tenDegreeBar!.right.y).toBeCloseTo(ATTITUDE.cy - 84, 2);
  expect(levelGeom.tenDegreeBar!.left.x).toBeCloseTo(ATTITUDE.cx - 50, 2);
  expect(levelGeom.tenDegreeBar!.right.x).toBeCloseTo(ATTITUDE.cx + 50, 2);

  // Nose up: the horizon moves DOWN in screen (SVG y grows) by pitch*8.4 px.
  await setAttitude(page, 10, 0);
  const pitchUpState = await getPfdState(page);
  expect(pitchUpState.pitchDeg).toBeCloseTo(10, 1);
  const upGeom = await attitudeGeometry(page);
  expect(upGeom.horizonTransform).toContain('translate(0 84.00)');
  expect(upGeom.horizonLeft.y).toBeCloseTo(ATTITUDE.cy + 84, 1);
  expect(upGeom.horizonRight.y).toBeCloseTo(ATTITUDE.cy + 84, 1);
  expect(upGeom.horizonLeft.y - levelGeom.horizonLeft.y).toBeCloseTo(84, 1);
  expect(upGeom.horizonRight.y - levelGeom.horizonRight.y).toBeCloseTo(84, 1);
  // The +10° ladder bar is now aligned with the fixed centre: the pitch-up
  // markings come down into view from above, as on a real attitude indicator.
  expect(upGeom.tenDegreeBar!.left.y).toBeCloseTo(ATTITUDE.cy, 2);
  expect(upGeom.tenDegreeBar!.right.y).toBeCloseTo(ATTITUDE.cy, 2);
  // The ±10° ladder lines each carry their mirrored pair of "10" labels, so
  // four labels travel with the ladder: the +10° pair now sits at centre+8 and
  // the -10° pair 20° lower, having come down by the same 84 px.
  expect(upGeom.tenDegreeLabels).toHaveLength(4);
  const labelsNearCentre = upGeom.tenDegreeLabels.filter(
    (label) => Math.abs(label.y - (ATTITUDE.cy + 8)) < 0.5,
  );
  const labelsLower = upGeom.tenDegreeLabels.filter(
    (label) => Math.abs(label.y - (ATTITUDE.cy + 8 + 168)) < 0.5,
  );
  expect(labelsNearCentre).toHaveLength(2);
  expect(labelsLower).toHaveLength(2);
  for (const label of [...labelsNearCentre, ...labelsLower]) {
    expect([ATTITUDE.cx - 86, ATTITUDE.cx + 86]).toContain(label.x);
  }

  // Fixed aircraft reference brackets / centre box stay glued to the cockpit:
  // they are not part of the moving pitch ladder.
  expectSameBox(upGeom.aircraftBox, levelGeom.aircraftBox);
  expectSameCtm(upGeom.aircraftCtm, levelGeom.aircraftCtm);
  expectSameBox(upGeom.indexBox, levelGeom.indexBox);
  expectSameCtm(upGeom.scaleCtm, levelGeom.scaleCtm);

  // Nose down: the horizon moves UP by the same amount.
  await setAttitude(page, -10, 0);
  const downState = await getPfdState(page);
  expect(downState.pitchDeg).toBeCloseTo(-10, 1);
  const downGeom = await attitudeGeometry(page);
  expect(downGeom.horizonLeft.y).toBeCloseTo(ATTITUDE.cy - 84, 1);
  expect(downGeom.horizonRight.y).toBeCloseTo(ATTITUDE.cy - 84, 1);
  expect(levelGeom.horizonLeft.y - downGeom.horizonLeft.y).toBeCloseTo(84, 1);
  expectSameBox(downGeom.aircraftBox, levelGeom.aircraftBox);
});

test('right bank rotates the horizon and lower bank pointer counter-clockwise while fixed references stay put', async ({ page }) => {
  await openLive(page);
  await startAuditGps(page, 250);
  await startOrientationStream(page, 0, 0, 0, 0);
  await waitForState(
    page,
    (state) =>
      state.attitudeSourceLabel === 'ATT IMU' &&
      Math.abs(state.pitchDeg ?? 99) < 0.3 &&
      Math.abs(state.rollDeg ?? 99) < 0.3 &&
      state.showRa === true &&
      state.raFt !== null,
    10000,
  );
  const level = await attitudeGeometry(page);
  expect(level.horizonAngle).toBeCloseTo(0, 2);
  expect(level.pointerAngle).toBeCloseTo(0, 2);
  expect(level.pointerTip!.x).toBeCloseTo(358.5, 1);
  expect(level.pointerTip!.y).toBeCloseTo(214.3, 1);
  expect(level.indexTransform).toBeNull();
  expect(level.indexInsidePointer).toBe(false);
  expect(level.indexParentId).toBe('pfd-attitude');
  expect(level.scaleTransform).toBeNull();
  expect(level.scaleChildren).toBe(8); // 6 tick rects + two 45° lines
  expect(level.scaleBox.width).toBeGreaterThan(100);
  // Level: masks and RA are upright; RA sits at the bottom of the ball.
  expect(level.maskTopBox).not.toBeNull();
  expect(level.maskBottomBox).not.toBeNull();
  expect(level.maskTopAngle).toBeCloseTo(0, 2);
  expect(level.maskBottomAngle).toBeCloseTo(0, 2);
  expect(level.raAngle).toBeCloseTo(0, 2);
  expect(level.raAnchor!.x).toBeCloseTo(ATTITUDE.cx, 1);
  expect(level.raAnchor!.y).toBeCloseTo(637, 1);

  // Positive gamma = right side down = right bank (+20° roll).
  await setAttitude(page, 0, 20);
  const rightState = await getPfdState(page);
  expect(rightState.rollDeg).toBeCloseTo(20, 1);
  expect(rightState.pitchDeg).toBeCloseTo(0, 1);
  const right = await attitudeGeometry(page);
  // Horizon group: rotate(-roll), i.e. -20° in SVG (counter-clockwise), so its
  // right end rises above its left end relative to the fixed aircraft symbol.
  expect(right.horizonTransform).toContain('rotate(-20.00)');
  expect(right.horizonAngle).toBeCloseTo(-20, 1);
  expect(right.horizonRight.y).toBeLessThan(right.horizonLeft.y);
  expect(right.horizonLeft.y - right.horizonRight.y).toBeCloseTo(1000 * Math.sin((20 * Math.PI) / 180), 1);
  // The moving bank pointer is attached to the horizon ball: it rotates in the
  // SAME direction as the horizon (rotate(-roll)), so for a right bank it moves
  // left along the fixed white scale while the fixed inverted zero-bank index
  // stays where it was.  This was verified frame-by-frame against the
  // 2026-12-29 cockpit reference segment (left bank = pointer right, right bank
  // = pointer left).
  expect(right.pointerTransform).toContain('rotate(-20.00 359 428.5)');
  expect(right.pointerAngle).toBeCloseTo(-20, 1);
  expect(right.pointerTip!.x).toBeLessThan(level.pointerTip!.x - 60);
  // The pointer tip rides a circle of radius ~214.2 px around the ball centre:
  // moving sideways off the top also lowers it slightly in screen space, so
  // compare against the exact rotated tip rather than the level y.
  const tipAt = (rollDeg: number) => {
    const rad = (rollDeg * Math.PI) / 180;
    const dx = 358.5 - ATTITUDE.cx;
    const dy = 214.3 - ATTITUDE.cy;
    return {
      x: ATTITUDE.cx + dx * Math.cos(rad) - dy * Math.sin(rad),
      y: ATTITUDE.cy + dx * Math.sin(rad) + dy * Math.cos(rad),
    };
  };
  const rightTip = tipAt(-20);
  expect(right.pointerTip!.x).toBeCloseTo(rightTip.x, 0);
  expect(right.pointerTip!.y).toBeCloseTo(rightTip.y, 0);
  expect(right.pointerTip!.y).toBeGreaterThan(level.pointerTip!.y);
  expect(right.indexTransform).toBeNull();
  expect(right.indexInsidePointer).toBe(false);
  expectSameCtm(right.indexCtm, level.indexCtm);
  expectSameBox(right.indexBox, level.indexBox);
  expectSameCtm(right.scaleCtm, level.scaleCtm);
  expectSameBox(right.scaleBox, level.scaleBox);
  expectSameCtm(right.aircraftCtm, level.aircraftCtm);
  expectSameBox(right.aircraftBox, level.aircraftBox);
  // Both masks are attached to the rolling ball; the RA readout is too (its
  // anchor swings to the right and the text rotates counter-clockwise for a
  // right bank).  The top cap rotates left with the same -roll angle.
  expect(right.maskTopAngle).toBeCloseTo(-20, 1);
  expect(right.maskBottomAngle).toBeCloseTo(-20, 1);
  expect(right.maskTopBox!.x).toBeLessThan(level.maskTopBox!.x - 10);
  expect(right.raAngle).toBeCloseTo(-20, 1);
  const raAt = (rollDeg: number) => {
    const rad = (rollDeg * Math.PI) / 180;
    const d = 637 - ATTITUDE.cy;
    return { x: ATTITUDE.cx + d * Math.sin(rad), y: ATTITUDE.cy + d * Math.cos(rad) };
  };
  const raRight = raAt(rightState.rollDeg!);
  expect(right.raAnchor!.x).toBeCloseTo(raRight.x, 0);
  expect(right.raAnchor!.y).toBeCloseTo(raRight.y, 0);
  expect(right.raAnchor!.x).toBeGreaterThan(ATTITUDE.cx + 60);

  // Left bank mirrors the geometry in the other direction.
  await setAttitude(page, 0, -20);
  const leftState = await getPfdState(page);
  expect(leftState.rollDeg).toBeCloseTo(-20, 1);
  const left = await attitudeGeometry(page);
  expect(left.horizonTransform).toContain('rotate(20.00)');
  expect(left.horizonAngle).toBeCloseTo(20, 1);
  expect(left.horizonRight.y).toBeGreaterThan(left.horizonLeft.y);
  expect(left.pointerTransform).toContain('rotate(20.00 359 428.5)');
  expect(left.pointerAngle).toBeCloseTo(20, 1);
  expect(left.pointerTip!.x).toBeGreaterThan(level.pointerTip!.x + 60);
  const leftTip = tipAt(20);
  expect(left.pointerTip!.x).toBeCloseTo(leftTip.x, 0);
  expect(left.pointerTip!.y).toBeCloseTo(leftTip.y, 0);
  expect(left.pointerTip!.y).toBeGreaterThan(level.pointerTip!.y);
  expectSameCtm(left.indexCtm, level.indexCtm);
  expectSameBox(left.indexBox, level.indexBox);
  expectSameBox(left.aircraftBox, level.aircraftBox);
  expect(left.maskTopAngle).toBeCloseTo(20, 1);
  expect(left.maskBottomAngle).toBeCloseTo(20, 1);
  expect(left.maskTopBox!.x).toBeGreaterThan(level.maskTopBox!.x + 10);
  expect(left.raAngle).toBeCloseTo(20, 1);
  const raLeft = raAt(leftState.rollDeg!);
  expect(left.raAnchor!.x).toBeCloseTo(raLeft.x, 0);
  expect(left.raAnchor!.y).toBeCloseTo(raLeft.y, 0);
  expect(left.raAnchor!.x).toBeLessThan(ATTITUDE.cx - 60);
});

test('horizon uses the symmetric 2.5/5/10/20° ladder, five downward ticks and clips them to the ball', async ({ page }) => {
  await openLive(page);
  await startAuditGps(page, 250);
  await startOrientationStream(page, 0, 0, 0, 0);
  await waitForState(page, (state) => state.attitudeSourceLabel === 'ATT IMU' && Math.abs(state.rollDeg ?? 99) < 0.3, 10000);

  const structure = await page.evaluate(() => {
    const svg = document.querySelector('#pfd-svg') as SVGSVGElement;
    const rootInv = svg.getScreenCTM()!.inverse();
    const toRoot = (el: Element, x: number, y: number) => {
      const m = rootInv.multiply((el as SVGGraphicsElement).getScreenCTM()!);
      const p = svg.createSVGPoint();
      p.x = x;
      p.y = y;
      const q = p.matrixTransform(m);
      return { x: q.x, y: q.y };
    };
    const layer = document.querySelector('#pfd-horizon > g')!;
    const lines = [...layer.querySelectorAll('line')].map((el) => {
      const x1 = Number(el.getAttribute('x1'));
      const y1 = Number(el.getAttribute('y1'));
      const x2 = Number(el.getAttribute('x2'));
      const y2 = Number(el.getAttribute('y2'));
      return {
        x1,
        y1,
        x2,
        y2,
        stroke: el.getAttribute('stroke'),
        width: Number(el.getAttribute('stroke-width')),
        tick: el.getAttribute('data-horizon-tick') === 'true',
        root1: toRoot(el, x1, y1),
        root2: toRoot(el, x2, y2),
      };
    });
    const texts = [...layer.querySelectorAll('text')].map((el) => {
      const x = Number(el.getAttribute('x'));
      const y = Number(el.getAttribute('y'));
      return {
        text: el.textContent ?? '',
        x,
        y,
        fill: el.getAttribute('fill'),
        size: Number(el.getAttribute('font-size')),
        weight: Number(el.getAttribute('font-weight')),
        anchor: el.getAttribute('text-anchor'),
        root: toRoot(el, x, y),
      };
    });
    // Sky/ground rectangles are huge; the small green pitch-limit bars are
    // counted separately below.
    const rects = [...layer.querySelectorAll('rect')]
      .filter((el) => !el.hasAttribute('data-horizon-mask') && Number(el.getAttribute('width')) > 100)
      .map((el) => ({
        x: Number(el.getAttribute('x')),
        y: Number(el.getAttribute('y')),
        width: Number(el.getAttribute('width')),
        height: Number(el.getAttribute('height')),
        fill: el.getAttribute('fill'),
      }));
    const maskEls = [...layer.querySelectorAll('[data-horizon-mask]')];
    const masks = maskEls.map((el) => ({
      kind: el.getAttribute('data-horizon-mask'),
      x: Number(el.getAttribute('x')),
      y: Number(el.getAttribute('y')),
      width: Number(el.getAttribute('width')),
      height: Number(el.getAttribute('height')),
      fill: el.getAttribute('fill'),
      stroke: el.getAttribute('stroke'),
      strokeWidth: Number(el.getAttribute('stroke-width')),
      clipAttr: el.closest('[clip-path]')?.getAttribute('clip-path') ?? null,
    }));
    const layerNodes = [...layer.querySelectorAll('*')];
    const lastLadderNode = Math.max(
      ...layerNodes
        .filter((el) => el.tagName === 'line' || el.tagName === 'text')
        .map((el) => layerNodes.indexOf(el)),
    );
    const masksAfterLadder = maskEls.every((el) => layerNodes.indexOf(el) > lastLadderNode);
    const horizon = document.getElementById('pfd-horizon')!;
    const discClip = horizon.closest('[clip-path]')!;
    const bandClip = discClip.parentElement!;
    const attitude = document.getElementById('pfd-attitude')!;
    const all = [...attitude.querySelectorAll('*')];
    const aircraft = document.getElementById('pfd-aircraft-symbol')!;
    const index = document.getElementById('pfd-bank-index')!;
    const pointer = document.getElementById('pfd-bank-pointer')!;
    const discCircle = document.querySelector('#pfd-ball-disc circle')!;
    const bandRect = document.querySelector('#pfd-ball-band rect')!;
    const chain: string[] = [];
    let n: Element | null = horizon;
    while (n && n.id !== 'pfd-svg') {
      chain.push(
        `${n.id ? `#${n.id}` : n.tagName}${n.getAttribute('clip-path') ? `[${n.getAttribute('clip-path')}]` : ''}`,
      );
      n = n.parentElement;
    }
    return {
      lines,
      texts,
      rects,
      masks,
      masksAfterLadder,
      discClipAttr: discClip.getAttribute('clip-path'),
      discClipComputed: getComputedStyle(discClip).clipPath,
      bandClipAttr: bandClip.getAttribute('clip-path'),
      bandClipComputed: getComputedStyle(bandClip).clipPath,
      discDef: {
        cx: Number(discCircle.getAttribute('cx')),
        cy: Number(discCircle.getAttribute('cy')),
        r: Number(discCircle.getAttribute('r')),
      },
      bandDef: {
        x: Number(bandRect.getAttribute('x')),
        y: Number(bandRect.getAttribute('y')),
        width: Number(bandRect.getAttribute('width')),
        height: Number(bandRect.getAttribute('height')),
      },
      chain,
      aircraftClip: aircraft.closest('[clip-path]')?.getAttribute('clip-path') ?? null,
      aircraftAfterHorizon: all.indexOf(horizon) < all.indexOf(aircraft),
      fixedGreenGroups: document.querySelectorAll('#pfd-fixed-green').length,
      bankLimitLines: document.querySelectorAll('#pfd-bank-limits line').length,
      greenLimitRects: layer.querySelectorAll('rect[fill="#00ff03"]').length,
      indexClip: index.closest('[clip-path]')?.getAttribute('clip-path') ?? null,
      pointerClip: pointer.closest('[clip-path]')?.getAttribute('clip-path') ?? null,
      indexBeforeAircraft: all.indexOf(index) < all.indexOf(aircraft),
      pointerBeforeAircraft: all.indexOf(pointer) < all.indexOf(aircraft),
    };
  });

  // Sky over ground, both far larger than the ball so clipping shapes the ball.
  expect(structure.rects).toHaveLength(2);
  expect(structure.rects[0]).toEqual({ x: -700, y: -1000, width: 1400, height: 1000, fill: '#0596ff' });
  expect(structure.rects[1]).toEqual({ x: -700, y: 0, width: 1400, height: 1000, fill: '#9a4710' });
  // Two sky/earth-coloured caps with white edges sit in the rolling frame and
  // paint over the ladder (top 0.72R..R, earth 0.76R..R).  Both are full-width
  // plates: their straight white edges run rim-to-rim and are clipped by the
  // circular attitude window ("一" shape, confirmed against the reference).
  expect(structure.masks).toHaveLength(2);
  expect(structure.masks.find((mask) => mask.kind === 'top')).toEqual({
    kind: 'top',
    x: -219.6,
    y: -219.6,
    width: 439.2,
    height: 61.5,
    fill: '#0596ff',
    stroke: '#ffffff',
    strokeWidth: 2.8,
    clipAttr: 'url(#pfd-ball-disc)',
  });
  expect(structure.masks.find((mask) => mask.kind === 'bottom')).toEqual({
    kind: 'bottom',
    x: -219.6,
    y: 166.9,
    width: 439.2,
    height: 52.7,
    fill: '#9a4710',
    stroke: '#ffffff',
    strokeWidth: 2.8,
    clipAttr: 'url(#pfd-ball-disc)',
  });
  expect(structure.masksAfterLadder).toBe(true);

  // ---- pitch ladder ------------------------------------------------------
  expect(structure.lines).toHaveLength(38); // 32 ladder + 1 horizon + 5 ticks
  const ticks = structure.lines.filter((line) => line.tick);
  const centerLine = structure.lines.filter((line) => line.x1 === -500 && line.x2 === 500);
  const ladder = structure.lines.filter((line) => !line.tick && !(line.x1 === -500 && line.x2 === 500));
  expect(ticks).toHaveLength(5);
  expect(centerLine).toHaveLength(1);
  expect(ladder).toHaveLength(32);

  // Centre horizon line: white, 3.3 px, exactly on the fixed aircraft centre.
  expect(centerLine[0].y1).toBe(0);
  expect(centerLine[0].y2).toBe(0);
  expect(centerLine[0].stroke).toBe('#ffffff');
  expect(centerLine[0].width).toBe(3.3);
  expect(centerLine[0].root1.y).toBeCloseTo(ATTITUDE.cy, 2);
  expect(centerLine[0].root2.y).toBeCloseTo(ATTITUDE.cy, 2);

  // Five short downward ticks on the 0° line, drawn as part of the moving
  // horizon group so pitch/roll carry them along.
  expect(ticks.map((line) => line.x1)).toEqual([-182.5, -104.5, -26.5, 51.5, 129.5]);
  for (const tick of ticks) {
    expect(tick.y1).toBe(0);
    expect(tick.y2).toBe(9.5);
    expect(tick.x1).toBe(tick.x2);
    expect(tick.stroke).toBe('#ffffff');
    expect(tick.width).toBe(2.7);
    expect(tick.root1.x).toBeCloseTo(ATTITUDE.cx + tick.x1, 2);
    expect(tick.root1.y).toBeCloseTo(ATTITUDE.cy, 2);
    expect(tick.root2.y).toBeCloseTo(ATTITUDE.cy + 9.5, 2);
  }

  // Every ladder line is horizontal and mirror-symmetric about the centre.
  for (const line of ladder) {
    expect(line.y1, 'ladder lines must be horizontal').toBe(line.y2);
    expect(line.stroke).toBe('#ffffff');
    // Every ladder bar is centred and therefore self-mirroring.
    const hasMirror = ladder.some(
      (other) =>
        Math.abs(other.y1 - line.y1) < 1e-9 &&
        Math.abs(other.x1 + line.x2) < 1e-9 &&
        Math.abs(other.x2 + line.x1) < 1e-9,
    );
    expect(hasMirror, `mirror partner for ladder line at y=${line.y1} x=[${line.x1}, ${line.x2}]`).toBe(true);
  }
  const ABS_ANGLES = [2.5, 5, 7.5, 10, 12.5, 15, 17.5, 20, 22.5, 25, 27.5, 30, 32.5, 35, 37.5, 40];
  const linesAtY = new Map<number, typeof ladder>();
  for (const line of ladder) {
    const key = Math.round(line.y1 * 10) / 10;
    const group = linesAtY.get(key) ?? [];
    group.push(line);
    linesAtY.set(key, group);
  }
  for (const absAngle of ABS_ANGLES) {
    const y = absAngle * ATTITUDE.pitchPxPerDeg;
    for (const sign of [1, -1]) {
      const group = linesAtY.get(Math.round(sign * y * 10) / 10) ?? [];
      expect(group.length, `ladder lines at ${sign * absAngle}°`).toBeGreaterThan(0);
      expect(group).toHaveLength(1);
      const bar = group[0];
      if (absAngle % 10 === 0) {
        // In the game all 10° main bars (10/20/30/40) have the same width.
        expect(bar.x1).toBe(-50);
        expect(bar.x2).toBe(50);
        expect(Math.abs(bar.x2 - bar.x1)).toBe(100);
      } else if (Number.isInteger(absAngle / 5)) {
        // 5/15/25/35°: one medium bar, half-width 25.  At -15° the green "="
        // marks sit outside these ends rather than widening the white bar.
        expect(bar.x1).toBe(-25);
        expect(bar.x2).toBe(25);
        expect(Math.abs(bar.x2 - bar.x1)).toBe(50);
      } else {
        // Remaining 2.5° steps: a single short centred dash.
        expect(bar.x1).toBe(-12);
        expect(bar.x2).toBe(12);
        expect(Math.abs(bar.x2 - bar.x1)).toBe(24);
      }
    }
  }
  // "Ladder direction": positive pitch lines sit above the horizon (negative
  // local SVG y); negative pitch lines sit below it (positive local y).
  expect(linesAtY.get(-84)).toHaveLength(1); // +10° above horizon
  expect(linesAtY.get(84)).toHaveLength(1); // -10° below horizon
  expect(linesAtY.get(-336)).toHaveLength(1); // +40° above
  expect(linesAtY.get(336)).toHaveLength(1); // -40° below

  // White labels: 10/20/30/40 on both sides of both the positive and negative
  // ladder lines, at x = centre ± 86 and baseline 8 px below the line.
  expect(structure.texts).toHaveLength(16);
  for (const value of [10, 20, 30, 40]) {
    const matches = structure.texts.filter((entry) => entry.text === String(value));
    expect(matches).toHaveLength(4);
    for (const sign of [1, -1]) {
      const pair = matches.filter((entry) => Math.sign(entry.y - sign * value * ATTITUDE.pitchPxPerDeg - 8) === 0);
      expect(pair, `labels for ${sign * value}°`).toHaveLength(2);
      expect(pair.map((entry) => entry.root.x).sort((a, b) => a - b)).toEqual([
        ATTITUDE.cx - 86,
        ATTITUDE.cx + 86,
      ]);
      for (const entry of pair) {
        expect(entry.y).toBeCloseTo(sign * value * ATTITUDE.pitchPxPerDeg + 8, 4);
        expect(entry.root.y).toBeCloseTo(ATTITUDE.cy + sign * value * ATTITUDE.pitchPxPerDeg + 8, 2);
        expect(entry.fill).toBe('#ffffff');
        expect(entry.size).toBe(28);
        expect(entry.anchor).toBe('middle');
      }
    }
  }

  // ---- clipping and layering --------------------------------------------
  expect(structure.discClipAttr).toBe('url(#pfd-ball-disc)');
  expect(structure.discClipComputed).toContain('pfd-ball-disc');
  expect(structure.bandClipAttr).toBe('url(#pfd-ball-band)');
  expect(structure.bandClipComputed).toContain('pfd-ball-band');
  expect(structure.discDef).toEqual({ cx: 359, cy: 428.5, r: 219.6 });
  expect(structure.bandDef).toEqual({ x: 167, y: 170, width: 384, height: 500 });
  expect(structure.chain).toEqual([
    '#pfd-horizon',
    'g[url(#pfd-ball-disc)]',
    'g[url(#pfd-ball-band)]',
    '#pfd-attitude',
  ]);
  // Fixed references are outside every clip and painted after the horizon
  // clip group, so the moving ladder/ticks can never be mixed into them.
  expect(structure.aircraftClip).toBeNull();
  expect(structure.indexClip).toBeNull();
  expect(structure.pointerClip).toBeNull();
  expect(structure.fixedGreenGroups).toBe(0);
  expect(structure.bankLimitLines).toBe(4);
  // +30° and -15° each carry two green "=" bars per side inside the ball clip.
  expect(structure.greenLimitRects).toBe(8);
  expect(structure.aircraftAfterHorizon).toBe(true);
  expect(structure.indexBeforeAircraft).toBe(true);
  expect(structure.pointerBeforeAircraft).toBe(true);

  // ---- pixel proof that ticks/ladder draw inside the ball and are clipped -
  const neutral = await attitudeGeometry(page);
  expect(neutral.raInsideHorizon).toBe(false);
  const skyGround = await samplePixels(
    page,
    [
      { x: ATTITUDE.cx, y: 300 },
      { x: ATTITUDE.cx, y: 560 },
      { x: ATTITUDE.cx + 51.5, y: ATTITUDE.cy + 5 },
      // The live inferred FD now draws its vertical bar through the centre,
      // so sample the +10° bar 30 px off-centre (still well inside its ±50 span).
      { x: ATTITUDE.cx + 30, y: ATTITUDE.cy - 84 },
    ],
    'real',
  );
  expect(skyGround[0].slice(0, 3)).toEqual([5, 150, 255]); // sky blue #0596ff
  expect(skyGround[1].slice(0, 3)).toEqual([154, 71, 16]); // ground brown #9a4710
  expect(isBright(skyGround[2]), 'the 51.5 px downward tick must be visible inside the ball').toBe(true);
  expect(isBright(skyGround[3]), 'the +10° ladder bar must be visible off-centre inside the ball').toBe(true);

  // Roll 45°: the -40° bar centre is far outside the ball but still in an
  // otherwise empty dark area of the panel.  In the real render the ball clip
  // hides it (dark pixel); removing clip-path from a serialized clone proves
  // the point really lies on the stroke that the clip hides.
  await setAttitude(page, 0, 45);
  const rolled = await page.evaluate(() => {
    const svg = document.querySelector('#pfd-svg') as SVGSVGElement;
    const rootInv = svg.getScreenCTM()!.inverse();
    const el = [...document.querySelectorAll('#pfd-horizon line')].find(
      (line) => line.getAttribute('x1') === '-50' && line.getAttribute('y1') === '336',
    )!;
    const m = rootInv.multiply((el as SVGGraphicsElement).getScreenCTM()!);
    const p = svg.createSVGPoint();
    p.x = 0;
    p.y = 336;
    const q = p.matrixTransform(m);
    return { x: q.x, y: q.y };
  });
  const barPixels = await samplePixels(page, [rolled], 'real');
  const barControl = await samplePixels(page, [rolled], 'unclipped');
  expect(isDark(barPixels[0]), '-40° ladder bar must not leak outside the ball at roll 45°').toBe(true);
  expect(isBright(barControl[0]), 'control: unclipped -40° bar passes through the sampled point').toBe(true);

  // Pitch 30° + roll 45°: both the first downward tick and the 0° horizon
  // line have left the ball.  They must be dark in the real render and bright
  // in the unclipped control.
  await setAttitude(page, 30, 45);
  const outside = await page.evaluate(() => {
    const svg = document.querySelector('#pfd-svg') as SVGSVGElement;
    const rootInv = svg.getScreenCTM()!.inverse();
    const toRoot = (el: Element, x: number, y: number) => {
      const m = rootInv.multiply((el as SVGGraphicsElement).getScreenCTM()!);
      const p = svg.createSVGPoint();
      p.x = x;
      p.y = y;
      const q = p.matrixTransform(m);
      return { x: q.x, y: q.y };
    };
    const tick = document.querySelector('#pfd-horizon line[data-horizon-tick="true"]')!;
    const horizon = document.querySelector('#pfd-horizon > g > line[x1="-500"]')!;
    return {
      tick: toRoot(tick, -182.5, 5),
      horizon: toRoot(horizon, 0, 0),
    };
  });
  const tickReal = await samplePixels(page, [outside.tick], 'real');
  const tickControl = await samplePixels(page, [outside.tick], 'unclipped');
  const horizonReal = await samplePixels(page, [outside.horizon], 'real');
  const horizonControl = await samplePixels(page, [outside.horizon], 'unclipped');
  expect(isDark(tickReal[0]), 'short downward tick must not leak outside the ball').toBe(true);
  expect(isBright(tickControl[0]), 'control: unclipped short tick passes through the sampled point').toBe(true);
  expect(isDark(horizonReal[0]), 'horizon line must not leak outside the ball').toBe(true);
  expect(isBright(horizonControl[0]), 'control: unclipped horizon passes through the sampled point').toBe(true);
  // Sanity: both points are genuinely outside the disc.
  for (const point of [rolled, outside.tick, outside.horizon]) {
    const dx = point.x - ATTITUDE.cx;
    const dy = point.y - ATTITUDE.cy;
    expect(Math.hypot(dx, dy)).toBeGreaterThan(ATTITUDE.ballRadius);
  }
});

test('top and bottom horizon masks hide the ladder and roll with the ball; RA tilts with roll about the ball centre', async ({ page }) => {
  await openLive(page);
  // High enough that RA is gated off while the mask pixels are sampled, so
  // no RA glyph can be mistaken for ladder/background at the sample points.
  await startAuditGps(page, 2600);
  await startOrientationStream(page, 0, 0, 0, 0);
  await waitForState(
    page,
    (state) =>
      state.attitudeSourceLabel === 'ATT IMU' &&
      Math.abs(state.pitchDeg ?? 99) < 0.3 &&
      Math.abs(state.rollDeg ?? 99) < 0.3,
    10000,
  );
  const level = await attitudeGeometry(page);
  expect(level.maskTopBox).not.toBeNull();
  expect(level.maskBottomBox).not.toBeNull();
  expect(level.raAngle).toBeNull(); // RA gated off above 2500 ft

  // Pitch-only changes: the two caps must NOT pitch-translate (their screen
  // boxes and angles stay identical) while the horizon and ladder move.
  await setAttitude(page, 12, 0);
  const up = await attitudeGeometry(page);
  expectSameBox(up.maskTopBox!, level.maskTopBox!);
  expectSameBox(up.maskBottomBox!, level.maskBottomBox!);
  expect(up.maskTopAngle).toBeCloseTo(0, 2);
  expect(up.maskBottomAngle).toBeCloseTo(0, 2);
  expect(up.horizonLeft.y - level.horizonLeft.y).toBeCloseTo(12 * ATTITUDE.pitchPxPerDeg, 1);
  // At +12° pitch the -10° bar lands at root y = CY + 12*8.4 + 84, inside the
  // earth cap.  The rendered pixel is earth brown; removing the masks reveals
  // the white bar underneath (proving the cap, not the ball clip, hides it).
  const bottomPoint = { x: ATTITUDE.cx + 20, y: ATTITUDE.cy + 12 * ATTITUDE.pitchPxPerDeg + 84 };
  const bottomReal = await samplePixels(page, [bottomPoint], 'real');
  const bottomNoMask = await samplePixels(page, [bottomPoint], 'unmasked');
  expect(bottomReal[0].slice(0, 3)).toEqual([154, 71, 16]); // #9a4710
  expect(isBright(bottomNoMask[0])).toBe(true);
  // Control: the -5° bar at y = CY + 12*8.4 + 42 is still above the cap and
  // remains visible in the real render.
  const visibleAboveCap = await samplePixels(
    page,
    [{ x: ATTITUDE.cx + 15, y: ATTITUDE.cy + 12 * ATTITUDE.pitchPxPerDeg + 42 }],
    'real',
  );
  expect(isBright(visibleAboveCap[0])).toBe(true);

  await setAttitude(page, -14, 0);
  const down = await attitudeGeometry(page);
  expectSameBox(down.maskTopBox!, level.maskTopBox!);
  expectSameBox(down.maskBottomBox!, level.maskBottomBox!);
  // At -14° pitch the +10° bar is at root y = CY - 14*8.4 - 84 = CY - 201.6,
  // inside the sky cap.  The real pixel is sky blue; without the mask the
  // white bar is visible.
  const topPoint = { x: ATTITUDE.cx + 20, y: ATTITUDE.cy - 14 * ATTITUDE.pitchPxPerDeg - 84 };
  const topReal = await samplePixels(page, [topPoint], 'real');
  const topNoMask = await samplePixels(page, [topPoint], 'unmasked');
  expect(topReal[0].slice(0, 3)).toEqual([5, 150, 255]); // #0596ff
  expect(isBright(topNoMask[0])).toBe(true);
  // Control: the +2.5° dash at y = CY - 14*8.4 - 21 is above the cap and
  // stays visible.
  const visibleBelowCap = await samplePixels(
    page,
    [{ x: ATTITUDE.cx + 8, y: ATTITUDE.cy - 14 * ATTITUDE.pitchPxPerDeg - 21 }],
    'real',
  );
  expect(isBright(visibleBelowCap[0])).toBe(true);

  // Bring RA back on screen and verify it rotates with the ball but ignores
  // pitch.  The RA layer must be painted after the horizon so the earth cap
  // cannot cover it.
  await setAttitude(page, 0, 0);
  await setAuditGpsAltitude(page, 250);
  await waitForState(page, (state) => state.showRa && state.raFt !== null, 10000);
  const base = await attitudeGeometry(page);
  expect(base.raText).not.toBeNull();
  expect(base.raAngle).toBeCloseTo(0, 2);
  expect(base.raAnchor!.x).toBeCloseTo(ATTITUDE.cx, 1);
  expect(base.raAnchor!.y).toBeCloseTo(637, 1);
  const raAfterHorizon = await page.locator('#pfd-ra').evaluate((el) => {
    const horizon = document.getElementById('pfd-horizon')!;
    return Boolean(horizon.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  expect(raAfterHorizon).toBe(true);

  await setAttitude(page, 12, 0);
  const raised = await attitudeGeometry(page);
  // The RA value can refine as terrain samples settle; pitch must not move the
  // already-rendered glyph.  Compare its box when the reading is unchanged,
  // and always verify its anchor/angle and unchanged text layer.
  expect(raised.raAngle).toBeCloseTo(base.raAngle!, 2);
  if (raised.raText!.text === base.raText!.text) {
    expectSameBox(raised.raText!.box, base.raText!.box);
  }
  expect(raised.raAnchor!.x).toBeCloseTo(base.raAnchor!.x, 2);
  expect(raised.raAnchor!.y).toBeCloseTo(base.raAnchor!.y, 2);
  expect(raised.raAnchor!.y).toBeCloseTo(637, 1); // not pitch-translated

  // Right bank +20°: masks and RA rotate counter-clockwise with the horizon;
  // the RA anchor orbits the ball centre to the right.
  await setAttitude(page, 0, 20);
  const rightState = await getPfdState(page);
  const right = await attitudeGeometry(page);
  expect(right.maskTopAngle).toBeCloseTo(-20, 1);
  expect(right.maskBottomAngle).toBeCloseTo(-20, 1);
  expect(right.raAngle).toBeCloseTo(-rightState.rollDeg!, 1);
  const orbit = (rollDeg: number) => {
    const rad = (rollDeg * Math.PI) / 180;
    const d = 637 - ATTITUDE.cy;
    return { x: ATTITUDE.cx + d * Math.sin(rad), y: ATTITUDE.cy + d * Math.cos(rad) };
  };
  const rightOrbit = orbit(rightState.rollDeg!);
  expect(right.raAnchor!.x).toBeCloseTo(rightOrbit.x, 0);
  expect(right.raAnchor!.y).toBeCloseTo(rightOrbit.y, 0);
  expect(right.raAnchor!.x).toBeGreaterThan(ATTITUDE.cx + 60);
  // Left bank mirrors it.
  await setAttitude(page, 0, -20);
  const leftState = await getPfdState(page);
  const left = await attitudeGeometry(page);
  expect(left.maskTopAngle).toBeCloseTo(20, 1);
  expect(left.maskBottomAngle).toBeCloseTo(20, 1);
  expect(left.raAngle).toBeCloseTo(-leftState.rollDeg!, 1);
  const leftOrbit = orbit(leftState.rollDeg!);
  expect(left.raAnchor!.x).toBeCloseTo(leftOrbit.x, 0);
  expect(left.raAnchor!.y).toBeCloseTo(leftOrbit.y, 0);
  expect(left.raAnchor!.x).toBeLessThan(ATTITUDE.cx - 60);
});

test('live coarse RA follows native 10/5/1 ft rounding and the 400 ft color rule, is gated at 2500 ft, clamps at zero, ignores pitch and tilts with roll', async ({ page }) => {
  await openLive(page);
  await startAuditGps(page, 250);
  await startOrientationStream(page, 0, 0, 0, 0);
  const initial = await waitForState(
    page,
    (state) =>
      state.attitudeSourceLabel === 'ATT IMU' &&
      state.attitudeState === 'valid' &&
      state.raFt !== null &&
      state.showRa &&
      state.raQuality === 'coarse',
    15000,
  );
  expect(initial.attitudeSourceLabel).toBe('ATT IMU');
  expect(initial.raQuality).toBe('coarse');
  expect(initial.messages.some((message) => message.id === 'ra-coarse')).toBe(true);
  const baseAltitudeM = 250;
  const baseRaFt = initial.raFt!;
  // At this fixed position AGL(ft) is linear in GPS ellipsoid altitude:
  // altFor(target) lands on the requested raw RA value exactly (floating
  // point round-off only), so the native rounding boundaries can be tested
  // precisely.
  const altitudeForRa = (targetFt: number): number =>
    baseAltitudeM + (targetFt - baseRaFt) / METRES_TO_FEET;

  interface RaCase {
    targetFt: number;
    /** Independent expected DOM text; null means the RA layer must be empty. */
    display: string | null;
    /** Expected getState().raFt, null when the pipeline invalidates RA. */
    rawFt: number | null;
  }
  const cases: RaCase[] = [
    { targetFt: 1000, display: '1000', rawFt: 1000 },
    { targetFt: 500, display: '500', rawFt: 500 },
    { targetFt: 100, display: '100', rawFt: 100 },
    // Above-the-limit boundary: 2499.6 is visible and rounds up to "2500";
    // 2500.4 is outside the 2500 ft gate and clears the RA layer.
    { targetFt: 2499.6, display: '2500', rawFt: 2499.6 },
    { targetFt: 2500.4, display: null, rawFt: null },
    // Descending through and below 10 ft.
    { targetFt: 12.6, display: '15', rawFt: 12.6 },
    { targetFt: 12.4, display: '10', rawFt: 12.4 },
    { targetFt: 7.6, display: '8', rawFt: 7.6 },
    { targetFt: 7.4, display: '7', rawFt: 7.4 },
    { targetFt: 5.0, display: '5', rawFt: 5.0 },
    { targetFt: 2.6, display: '3', rawFt: 2.6 },
    { targetFt: 2.4, display: '2', rawFt: 2.4 },
    { targetFt: 1.0, display: '1', rawFt: 1.0 },
    { targetFt: 0.0, display: '0', rawFt: 0.0 },
    // Small negative AGL is clamped to zero by the pipeline; a persistent
    // < -50 ft error invalidates RA and flags the datum problem instead.
    { targetFt: -3.0, display: '0', rawFt: 0.0 },
    { targetFt: -60.0, display: null, rawFt: null },
  ];

  for (const testCase of cases) {
    await setAuditGpsAltitude(page, altitudeForRa(testCase.targetFt));
    if (testCase.rawFt === null) {
      await waitForState(page, (state) => state.showRa === false && state.raFt === null, 10000);
    } else {
      await waitForState(
        page,
        (state) =>
          state.showRa === true &&
          state.raFt !== null &&
          Math.abs(state.raFt - testCase.rawFt!) < 0.2,
        10000,
      );
    }
    const state = await getPfdState(page);
    const label = `RA target ${testCase.targetFt} ft`;
    if (testCase.rawFt === null) {
      expect(state.raFt, label).toBeNull();
      expect(state.showRa, label).toBe(false);
      await expect(page.locator('#pfd-ra'), label).toHaveText('');
      if (testCase.targetFt < -50) {
        expect(state.messages.some((message) => message.id === 'ra-invalid'), label).toBe(true);
      }
      continue;
    }
    expect(state.raFt, label).toBeCloseTo(testCase.rawFt, 1);
    expect(state.showRa, label).toBe(true);
    // The displayed number is the native three-band quantization of the raw
    // state value and also exercises the 1 ft band at low altitude.
    const expectedFromState = String(roundRadioAltitude(state.raFt!));
    expect(expectedFromState, label).toBe(testCase.display);
    await expect(page.locator('#pfd-ra'), label).toHaveText(expectedFromState);
    const displayed = (await page.locator('#pfd-ra').textContent())?.trim() ?? '';
    // Game/real-PFD rule: RA is amber below 400 ft and green at/above 400 ft.
    // Coarse-DEM provenance is carried by raQuality and the ra-coarse message.
    expect(state.raQuality, label).toBe('coarse');
    expect(await page.locator('#pfd-host').getAttribute('data-ra-quality')).toBe('coarse');
    const fill = await page.locator('#pfd-ra text').evaluate((el) => getComputedStyle(el).fill);
    expect(fill, `${label}: RA color follows the 400 ft threshold`).toBe(
      Number(displayed) < 400 ? 'rgb(255, 176, 0)' : 'rgb(0, 255, 3)',
    );
  }

  // ---- RA is attached to the rolling ball: pitch-invariant, roll-tilted ---
  await setAuditGpsAltitude(page, altitudeForRa(500));
  await waitForState(page, (state) => state.showRa && state.raFt !== null && Math.abs(state.raFt - 500) < 0.2, 10000);
  const beforeState = await getPfdState(page);
  const before = await attitudeGeometry(page);
  expect(before.raInsideHorizon).toBe(false);
  expect(before.raInsidePointer).toBe(false);
  // At level the RA is wrapped in a zero-angle rolling group.
  await expect(page.locator('#pfd-ra > g')).toHaveAttribute(
    'transform',
    /^rotate\(-?0\.00 359 428\.5\)$/,
  );
  expect(before.raAngle).toBeCloseTo(0, 2);
  expect(before.raText).not.toBeNull();
  expect(before.raText!.text).toBe('500');

  // Pitch alone must not translate the RA readout.
  await setAttitude(page, 12, 0);
  const pitched = await attitudeGeometry(page);
  expect(pitched.raText!.text).toBe(before.raText!.text);
  expect(pitched.raAngle).toBeCloseTo(0, 2);
  expectSameBox(pitched.raText!.box, before.raText!.box);

  await setAttitude(page, 12, 20);
  const afterState = await getPfdState(page);
  const after = await attitudeGeometry(page);
  expect(afterState.pitchDeg).toBeCloseTo(12, 1);
  expect(afterState.rollDeg).toBeCloseTo(20, 1);
  expect(afterState.raFt).toBeCloseTo(beforeState.raFt!, 1);
  expect(afterState.showRa).toBe(true);
  expect(after.raInsideHorizon).toBe(false);
  expect(after.raInsidePointer).toBe(false);
  expect(after.raText!.text).toBe(before.raText!.text);
  expect(after.raText!.fill).toBe(before.raText!.fill);
  expect(after.raAngle).toBeCloseTo(-afterState.rollDeg!, 1);
  const rad = (afterState.rollDeg! * Math.PI) / 180;
  const d = 637 - ATTITUDE.cy;
  expect(after.raAnchor!.x).toBeCloseTo(ATTITUDE.cx + d * Math.sin(rad), 0);
  expect(after.raAnchor!.y).toBeCloseTo(ATTITUDE.cy + d * Math.cos(rad), 0);
  expect(after.raAnchor!.x).toBeGreaterThan(ATTITUDE.cx + 60);
  // The horizon itself did move (sanity check that attitude really changed).
  expect(Math.abs(after.horizonAngle)).toBeGreaterThan(15);
  expect(after.horizonLeft.y).toBeGreaterThan(before.horizonLeft.y + 50);

  // The displayed RA also stays quantized at the final sample.
  expect(after.raText!.text).toBe(String(roundRadioAltitude(afterState.raFt!)));
});

test('demo mode RA uses the same native 10/5/1 ft rounding and 400 ft color rule', async ({ page }) => {
  await page.goto('/?demo=1');
  await expect(page.locator('#pfd-svg')).toBeVisible();
  await expect
    .poll(async () => page.evaluate(() => (window as any).__pfd?.getMode() === 'demo'), { timeout: 10000 })
    .toBe(true);
  // Freeze the hidden fixture so the snapshot below is deterministic.
  await page.evaluate(() => (window as any).__pfd.setDemoRunning(false));

  const initial = await getPfdState(page);
  expect(initial.mode).toBe('demo');
  expect(initial.raQuality).toBe('sim');
  expect(await page.locator('#pfd-host').getAttribute('data-ra-quality')).toBe('sim');
  if (initial.showRa && initial.raFt !== null) {
    const expected = String(roundRadioAltitude(initial.raFt));
    await expect(page.locator('#pfd-ra')).toHaveText(expected);
    const fill = await page.locator('#pfd-ra text').evaluate((el) => getComputedStyle(el).fill);
    expect(fill).toBe(Number(expected) < 400 ? 'rgb(255, 176, 0)' : 'rgb(0, 255, 3)');
  }

  // Advance 90 s of deterministic demo flight (airborne climb, positive RA)
  // and check the color follows the same 400 ft threshold while remaining
  // native-quantized.  (60 s is still the takeoff roll with RA = 0.)
  await advanceDemo(page, 90);
  const climb = await waitForState(page, (state) => state.showRa && state.raFt !== null && state.raFt > 0, 15000);
  expect(climb.mode).toBe('demo');
  expect(climb.raQuality).toBe('sim');
  expect(climb.showRa).toBe(true);
  const expected = String(roundRadioAltitude(climb.raFt!));
  await expect(page.locator('#pfd-ra')).toHaveText(expected);
  const fill = await page.locator('#pfd-ra text').evaluate((el) => getComputedStyle(el).fill);
  expect(fill).toBe(Number(expected) < 400 ? 'rgb(255, 176, 0)' : 'rgb(0, 255, 3)');
  // The demo horizon follows its simulated pitch (non-zero during the climb)
  // while RA stays in its fixed location below the ball.
  expect(climb.pitchDeg).not.toBe(0);
  const geom = await attitudeGeometry(page);
  expect(geom.raInsideHorizon).toBe(false);
  expect(geom.raTransformAncestors.filter((entry) => entry.transform !== null)).toEqual([]);
  expect(geom.raText!.text).toBe(expected);
  // Build sanity: the audit never left the production SVG geometry.
  const svgViewBox = await page.locator('#pfd-svg').getAttribute('viewBox');
  expect(svgViewBox).toBe(`0 0 ${SVG_VIEWBOX.width} ${SVG_VIEWBOX.height}`);
});
