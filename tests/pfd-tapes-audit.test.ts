import { describe, expect, it } from 'vitest';
import {
  VSI_SCALE,
  formatAltitudeFiveDigits,
  formatFlightLevel,
  formatFrequency,
  formatOffAirportDistance,
  formatSelectedAltitude,
  formatVsHundreds,
  headingLabel,
  roundAltitude20,
  vsiOffsetPx,
} from '../src/core/display';
import {
  A320_VAPP_KT,
  A320_VFE_NEXT_KT,
  A320_VLS_KT,
  vfeNextKt,
} from '../src/a320';
import { A320Inference } from '../src/live/a320-inference';
import { LivePfdPipeline, type AltimetrySource, type GpsFix } from '../src/live/pipeline';
import { A320Scenario } from '../src/scenario/A320Scenario';
import { DEFAULT_SETTINGS, type AppSettings } from '../src/settings';
import {
  calibrateLevel,
  type OrientationSample,
} from '../src/core/orientation';
import {
  emptyPfd,
  type FmaColumn,
  type LsDisplay,
  type PfdState,
  type SpeedMarker,
  type SpeedMarkerKind,
} from '../src/types';
import { PfdRenderer } from '../src/ui/pfd';

/*
 * Independent, supplementary audit of the A320 PFD tape/readout/FMA/LS logic.
 *
 * `src/ui/pfd.ts` exports only `PfdRenderer`; its HTML builders are private.
 * To exercise them without DOM libraries or source changes, this file drives
 * the real exported renderer with a tiny fake host (innerHTML + querySelector
 * for the layer ids).  Everything is plain Node/Vitest: no real tiles, GPS,
 * sensors, timers or network.
 *
 * Geometry constants below mirror the reference 826x842 layout in pfd.ts:
 * speed 5.2 px/kt around y=428.5, altitude 0.39 px/ft, heading 7.9 px/deg.
 */

const CY = 428.5;
const SPEED_PX_PER_KT = 5.2;
const ALT_PX_PER_FT = 0.39;
const HEADING_PX_PER_DEG = 7.9;
const HEADING_CX = 358;
const SPEED_LABEL_COLOR = '#ffb000';
const VNAV_GREEN = '#00ff03';
const MAGENTA = '#ffa0ff';
const RED = '#ff3a33';

/* -------------------------------------------------------------------------- */
/* Minimal fake DOM host (only the surface PfdRenderer touches)               */
/* -------------------------------------------------------------------------- */

class FakeLayer {
  private htmlText = '';
  writes = 0;
  readonly attrs: Record<string, string> = {};

  get innerHTML(): string {
    return this.htmlText;
  }

  set innerHTML(value: string) {
    this.htmlText = value;
    this.writes += 1;
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  querySelector(_selector: string): null {
    return null;
  }
}

class FakeHost {
  private htmlText = '';
  dataset: Record<string, string> = {};
  readonly attrs: Record<string, string> = {};
  readonly layers = new Map<string, FakeLayer>();

  get innerHTML(): string {
    return this.htmlText;
  }

  set innerHTML(value: string) {
    this.htmlText = value;
    this.layers.clear();
    for (const match of value.matchAll(/\bid="([^"]+)"/g)) {
      this.layers.set(match[1], new FakeLayer());
    }
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  querySelector(selector: string): FakeLayer | null {
    const match = /^#(.+)$/.exec(selector);
    return match ? this.layers.get(match[1]) ?? null : null;
  }
}

function mountPfd(): {
  host: FakeHost;
  renderer: PfdRenderer;
  layer: (id: string) => string;
} {
  const host = new FakeHost();
  const renderer = new PfdRenderer(host as unknown as HTMLElement);
  return {
    host,
    renderer,
    layer: (id: string): string => host.layers.get(id)?.innerHTML ?? '',
  };
}

/* -------------------------------------------------------------------------- */
/* HTML parsing helpers (the renderer returns plain strings)                  */
/* -------------------------------------------------------------------------- */

interface ParsedText {
  text: string;
  x: number;
  y: number;
  size: number;
  fill: string;
  weight: number;
  opacity: number;
  attrs: Record<string, string>;
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)="([^"]*)"/g;
  let match: RegExpExecArray | null = re.exec(raw);
  while (match !== null) {
    attrs[match[1]] = match[2];
    match = re.exec(raw);
  }
  return attrs;
}

function texts(html: string): ParsedText[] {
  const out: ParsedText[] = [];
  const re = /<text\b([^>]*)>([^<]*)<\/text>/g;
  let match: RegExpExecArray | null = re.exec(html);
  while (match !== null) {
    const attrs = parseAttrs(match[1]);
    out.push({
      text: match[2],
      x: Number(attrs.x),
      y: Number(attrs.y),
      size: Number(attrs['font-size']),
      fill: attrs.fill ?? '',
      weight: Number(attrs['font-weight']),
      opacity: attrs.opacity === undefined ? 1 : Number(attrs.opacity),
      attrs,
    });
    match = re.exec(html);
  }
  return out;
}

function lines(html: string): Array<Record<string, string>> {
  return [...html.matchAll(/<line\b([^>]*)\/>/g)].map((m) => parseAttrs(m[1]));
}

function rects(html: string): Array<Record<string, string>> {
  return [...html.matchAll(/<rect\b([^>]*)\/>/g)].map((m) => parseAttrs(m[1]));
}

function circles(html: string): Array<Record<string, string>> {
  return [...html.matchAll(/<circle\b([^>]*)\/>/g)].map((m) => parseAttrs(m[1]));
}

function paths(html: string): Array<Record<string, string>> {
  return [...html.matchAll(/<path\b([^>]*)\/>/g)].map((m) => parseAttrs(m[1]));
}

function findText(html: string, value: string): ParsedText {
  const found = texts(html).find((node) => node.text === value);
  if (!found) throw new Error(`text "${value}" not found in: ${html.slice(0, 400)}`);
  return found;
}

/* -------------------------------------------------------------------------- */
/* State builders                                                             */
/* -------------------------------------------------------------------------- */

function demoState(patch: Partial<PfdState> = {}): PfdState {
  return { ...emptyPfd('demo'), ...patch };
}

function liveState(patch: Partial<PfdState> = {}): PfdState {
  return { ...emptyPfd('live'), ...patch };
}

function lsWith(patch: Partial<LsDisplay>): LsDisplay {
  return { ...emptyPfd('demo').ls, ...patch };
}

function marker(kind: SpeedMarkerKind, valueKt: number): SpeedMarker {
  return { kind, valueKt };
}

function speedY(valueKt: number, centerKt: number): number {
  return CY - (valueKt - centerKt) * SPEED_PX_PER_KT;
}

function altitudeY(valueFt: number, centerFt: number): number {
  return CY - (valueFt - centerFt) * ALT_PX_PER_FT;
}

/* -------------------------------------------------------------------------- */
/* Scenario / pipeline helpers                                                */
/* -------------------------------------------------------------------------- */

function advanceScenario(
  scenario: A320Scenario,
  predicate: (snap: PfdState) => boolean,
  options: { dt?: number; maxSeconds?: number } = {},
): PfdState {
  const dt = options.dt ?? 1;
  const maxSeconds = options.maxSeconds ?? 2400;
  let snap = scenario.snapshot();
  let elapsed = 0;
  while (!predicate(snap) && elapsed < maxSeconds) {
    snap = scenario.tick(dt);
    elapsed += dt;
    if (snap.demo?.phaseId === 'complete' && !predicate(snap)) break;
  }
  if (!predicate(snap)) {
    throw new Error(
      `scenario did not reach predicate within ${maxSeconds}s (phase=${snap.demo?.phaseId}, step=${snap.demo?.step})`,
    );
  }
  return snap;
}

function gpsFix(overrides: Partial<GpsFix> = {}): GpsFix {
  return {
    timestampMs: 0,
    latitude: 23.3924,
    longitude: 113.2988,
    accuracyM: 5,
    ellipsoidAltM: 457.2,
    altitudeAccuracyM: 8,
    groundSpeedKt: 180,
    trackDeg: 90,
    ...overrides,
  };
}

/** Constant-terrain stub: MSL == ellipsoid height; AGL == MSL - terrainM. */
function stubGeo(terrainM = 0, source: 'base' | 'fine' = 'base'): AltimetrySource {
  return {
    altimetry(ellipsoidM: number) {
      const mslM = ellipsoidM;
      const ft = 3.280839895;
      return {
        mslM,
        mslFt: mslM * ft,
        aglM: mslM - terrainM,
        aglFt: (mslM - terrainM) * ft,
        terrainSource: source,
      };
    },
  };
}

function settingsWith(patch: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...patch };
}

function sampleOrientation(timestampMs: number, compassHeadingDeg: number): OrientationSample {
  return {
    timestampMs,
    alphaDeg: 0,
    betaDeg: 0,
    gammaDeg: 0,
    screenAngleDeg: 0,
    absolute: true,
    compassHeadingDeg,
  };
}

/* ========================================================================== */
/* 1. Speed tape and speed markers                                            */
/* ========================================================================== */

describe('speed tape — ticks, labels and speed-null handling', () => {
  it('draws a 10 kt tick ladder with labels only on 20 kt multiples, centred on the current speed', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150 }));

    // ±46 kt window -> 110..190; one tick every 10 kt, a label every 20 kt.
    const world = layer('pfd-speed-world');
    expect(rects(world)).toHaveLength(9);
    expect(texts(world).map((node) => node.text)).toEqual(['120', '140', '160', '180']);

    // Current speed sits exactly on the fixed yellow index (y=428.5).
    const tick150 = rects(world).find((rect) => Number(rect.y) === Number((CY - 1.5).toFixed(2)));
    expect(tick150).toMatchObject({ x: '82.2', width: '16', height: '3', fill: '#ffffff' });

    // Higher speeds are higher on the tape (smaller y); lower speeds lower.
    const label180 = findText(world, '180');
    const label120 = findText(world, '120');
    expect(label180.y).toBeCloseTo(speedY(180, 150) + 12.5, 2);
    expect(label120.y).toBeCloseTo(speedY(120, 150) + 12.5, 2);
    expect(label180.y).toBeLessThan(label120.y);
    expect(label180.x).toBe(11.3);
    expect(label180.size).toBeCloseTo(30.2, 3);
  });

  it('omits ticks outside the visible tape band and non-negative window', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 154 }));
    // ticks 110..200 are generated; 200 maps to y=189.3 (<195) and is dropped.
    const world = layer('pfd-speed-world');
    expect(rects(world)).toHaveLength(9);
    expect(texts(world).map((node) => node.text)).toEqual(['120', '140', '160', '180']);
    for (const rect of rects(world)) {
      expect(Number(rect.y) + 1.5).toBeGreaterThanOrEqual(195);
      expect(Number(rect.y) + 1.5).toBeLessThanOrEqual(662);
    }

    renderer.render(demoState({ speedKt: 4 }));
    const slow = layer('pfd-speed-world');
    // ticksAround(4, 46, 10) = [-40, -30, ..., 50] filtered to >= 0 -> 0..50.
    // The 50 kt tick maps to y=189.3 (<195) and is dropped, leaving 0..40.
    expect(rects(slow)).toHaveLength(5);
    expect(texts(slow).map((node) => node.text)).toEqual(['0', '20', '40']);
    expect(texts(slow).every((node) => Number(node.text) >= 0)).toBe(true);
  });

  it('renders no speed world, markers or target bug when speed is missing', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(
      demoState({
        speedKt: null,
        targetSpeedKt: 135,
        speedMarkers: [marker('selected', 150), marker('vls', 140)],
      }),
    );
    expect(layer('pfd-speed-world')).toBe('');
    expect(layer('pfd-speed-markers')).toBe('');
    expect(layer('pfd-speed-target')).toBe('');
  });
});

describe('speed markers — shapes, direction, window and labels', () => {
  it('places every marker kind at the speed-relative position with the documented shape and colour', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(
      demoState({
        speedKt: 150,
        speedMarkers: [
          marker('v1', 144),
          marker('vr', 151),
          marker('v2', 155),
          marker('vls', 130),
          marker('vfe', 170),
          marker('vmax', 350), // far outside the visible window -> omitted
          marker('f', 160),
          marker('s', 150),
          marker('greenDot', 145),
          marker('vapp', 135),
          marker('selected', 150),
        ],
      }),
    );
    const html = layer('pfd-speed-markers');

    // v1: cyan "1" + short cyan line at x=100.5..116.5 (no "V1" word).
    expect(texts(html).find((node) => node.text === '1')).toMatchObject({
      x: 124,
      y: speedY(144, 150) + 8,
      fill: '#00feff',
      size: 25,
    });
    expect(
      lines(html).some(
        (ln) =>
          Number(ln.x1) === 100.5 &&
          Number(ln.x2) === 116.5 &&
          Number(ln.y1) === Number(speedY(144, 150).toFixed(1)) &&
          ln.stroke === '#00feff' &&
          Number(ln['stroke-width']) === 2.8,
      ),
    ).toBe(true);

    // vr: cyan hollow circle (no label).
    expect(circles(html)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cx: '105',
          cy: speedY(151, 150).toFixed(1),
          r: '5',
          fill: 'none',
          stroke: '#00feff',
          'stroke-width': '2.6',
        }),
      ]),
    );

    // v2: left-pointing hollow magenta triangle; vapp keeps its filled
    // magenta triangle and label.
    expect(html).toContain(
      `M102 ${speedY(155, 150).toFixed(1)} L118.5 ${(speedY(155, 150) - 7).toFixed(1)} L118.5 ${(speedY(155, 150) + 7).toFixed(1)} Z`,
    );
    expect(html).toContain(
      `fill="none" stroke="#ffa0ff" stroke-width="2.6" stroke-linejoin="miter"`,
    );
    expect(html).toContain(
      `M101 ${speedY(135, 150).toFixed(1)} L115 ${(speedY(135, 150) - 6.5).toFixed(1)} L115 ${(speedY(135, 150) + 6.5).toFixed(1)} Z`,
    );
    expect(speedY(135, 150)).toBeGreaterThan(speedY(155, 150));

    // green dot: open green circle; VLS: amber line; VFE/VMAX: filled blocks.
    expect(circles(html)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cx: '109', cy: speedY(145, 150).toFixed(1), r: '4.3', stroke: VNAV_GREEN }),
      ]),
    );
    expect(html).toContain(
      `<line x1="100" y1="${speedY(130, 150)}" x2="116" y2="${speedY(130, 150)}" stroke="${SPEED_LABEL_COLOR}" stroke-width="3" />`,
    );
    expect(html).toContain(
      `<rect x="100" y="${(speedY(170, 150) - 3).toFixed(1)}" width="16" height="6" fill="${SPEED_LABEL_COLOR}"/>`,
    );
    // VMAX at 350 kt is ~456 px above centre -> outside 215..643, so no red block.
    expect(rects(html).some((rect) => rect.fill === RED)).toBe(false);

    // Labels: VFE, F, VLS, S, "1"-glyph and VAPP — no word labels for V1, Vr,
    // V2, green dot, VMAX(out) or selected.
    const labelTexts = texts(html).map((node) => node.text).sort();
    expect(labelTexts).toEqual(['1', 'F', 'S', 'VAPP', 'VFE', 'VLS'].sort());
    expect(texts(html).find((node) => node.text === 'VFE')).toMatchObject({ fill: SPEED_LABEL_COLOR, size: 14, x: 130 });
    expect(texts(html).find((node) => node.text === 'VAPP')).toMatchObject({ fill: MAGENTA });
    expect(texts(html).find((node) => node.text === 'VLS')).toMatchObject({ fill: SPEED_LABEL_COLOR, size: 14, x: 130 });
    expect(labelTexts).not.toContain('V1');
    expect(labelTexts).not.toContain('V2');
    // "selected" is handled by the target-bug layer, never as a tape marker.
    expect(labelTexts).not.toContain('selected');
  });

  it('keeps the marker window inclusive at y=215..643 and lets labels de-collide by 17 px', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(
      demoState({
        speedKt: 150,
        speedMarkers: [
          marker('vls', 140),
          marker('f', 185),
          marker('s', 185),
          marker('vapp', 140),
          marker('vfe', 241),
          marker('v1', 159.0384615), // y ~= 643 inclusive
        ],
      }),
    );
    const html = layer('pfd-speed-markers');
    // vfe at 241 -> y = 428.5 - 91*5.2 = -44.7, out of window; v1 at ~643 is in.
    expect(texts(html).map((node) => node.text).sort()).toEqual(['1', 'F', 'S', 'VAPP', 'VLS'].sort());
    // F and S share speed 185 -> same y; their labels must be at least 17 px apart.
    const labelF = texts(html).find((node) => node.text === 'F')!;
    const labelS = texts(html).find((node) => node.text === 'S')!;
    expect(labelS.y - labelF.y).toBeGreaterThanOrEqual(17);
  });

  // Regression: overflowing labels are packed upwards from the bottom edge so
  // they never share one baseline (previously multiple low markers collapsed
  // onto y=638).
  it('de-collides labels near the bottom edge by stacking them on separate baselines', () => {
    const { renderer, layer } = mountPfd();
    const sameY = 630;
    const value = 150 + (CY - sameY) / SPEED_PX_PER_KT; // 111.25 kt
    renderer.render(
      demoState({
        speedKt: 150,
        speedMarkers: ['vls', 'vfe', 'v1', 'v2', 'f', 's', 'vapp'].map((kind) =>
          marker(kind as SpeedMarkerKind, value),
        ),
      }),
    );
    const labelNodes = texts(layer('pfd-speed-markers')).filter((node) => node.text !== '1');
    const baselines = labelNodes.map((node) => node.y);
    // Expect every label to get its own row (>= 17 px apart, possibly stacked upwards).
    const sorted = [...baselines].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(16.99);
    }
    expect(new Set(baselines.map((y) => y.toFixed(1))).size).toBe(baselines.length);
  });
});

describe('dynamic speed envelope — VMAX and VLS barber bands', () => {
  it('draws the red/black overspeed band above VMAX and lets it move and disappear with speed', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 340, speedMarkers: [marker('vmax', 350)] }));
    const yVmax = speedY(350, 340);
    const band = layer('pfd-speed-barbers');
    const nodes = rects(band);
    expect(nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          x: '98',
          y: '208.5',
          width: '16',
          height: (yVmax - 208.5).toFixed(1),
          fill: '#030309',
        }),
        expect.objectContaining({
          x: '98',
          y: (yVmax - 14).toFixed(1),
          width: '16',
          height: '14.0',
          fill: '#fd0407',
        }),
      ]),
    );
    for (const node of nodes) {
      expect(Number(node.y)).toBeGreaterThanOrEqual(208.49);
      expect(Number(node.y) + Number(node.height)).toBeLessThanOrEqual(yVmax + 0.11);
    }
    // Move the aircraft toward VMAX: the band shrinks and moves with the
    // definition instead of staying as a fixed top-of-tape texture.
    renderer.render(demoState({ speedKt: 330, speedMarkers: [marker('vmax', 350)] }));
    const movedY = speedY(350, 330);
    expect(rects(layer('pfd-speed-barbers'))[0].height).toBe((movedY - 208.5).toFixed(1));
    // VMAX above the visible range: no overspeed band at normal speeds.
    renderer.render(demoState({ speedKt: 300, speedMarkers: [marker('vmax', 350)] }));
    expect(layer('pfd-speed-barbers')).toBe('');
  });

  it('anchors the amber/black low-speed band to VLS and removes it off-scale or without a VLS', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150, speedMarkers: [marker('vls', 130), marker('vmax', 350)] }));
    const yVls = speedY(130, 150);
    expect(yVls).toBeCloseTo(532.5, 6);
    const nodes = rects(layer('pfd-speed-barbers'));
    expect(nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          x: '98',
          y: yVls.toFixed(1),
          width: '16',
          height: (650 - yVls).toFixed(1),
          fill: '#030309',
        }),
        expect.objectContaining({
          x: '98',
          y: yVls.toFixed(1),
          width: '16',
          height: '14.0',
          fill: '#eb8305',
        }),
      ]),
    );
    expect(nodes.some((node) => node.fill === '#fd0407')).toBe(false);
    // VLS is now 70 kt below the current speed -> off the tape: no band.
    renderer.render(demoState({ speedKt: 200, speedMarkers: [marker('vls', 130), marker('vmax', 350)] }));
    expect(layer('pfd-speed-barbers')).toBe('');
    // No inference markers at all: the old fixed bottom texture must not exist.
    renderer.render(demoState({ speedKt: 150, speedMarkers: [] }));
    expect(layer('pfd-speed-barbers')).toBe('');
  });

  it('follows the inferred flap configuration: VMAX and VLS boundaries lower with each flap setting', () => {
    const { renderer, layer } = mountPfd();
    const bandTop = (vmaxKtValue: number): number => {
      renderer.render(
        demoState({ speedKt: 190, speedMarkers: [marker('vmax', vmaxKtValue), marker('vls', 139.7)] }),
      );
      const red = rects(layer('pfd-speed-barbers')).find((node) => node.fill === '#fd0407');
      return Number(red!.y);
    };
    // Flaps 1: VMAX 230 kt; flaps 2: VMAX 200 kt.  At the same 190 kt
    // airspeed, selecting the next flap lowers the red overspeed boundary.
    // Near the tape top the first red stripe is clipped to 208.5 (tape top).
    expect(bandTop(230)).toBeCloseTo(Math.max(speedY(230, 190) - 14, 208.5), 0);
    expect(bandTop(200)).toBeCloseTo(speedY(200, 190) - 14, 0);
    expect(bandTop(200)).toBeGreaterThan(bandTop(230));

    const amberTop = (vlsKtValue: number): number => {
      renderer.render(
        demoState({ speedKt: 160, speedMarkers: [marker('vls', vlsKtValue), marker('vmax', 350)] }),
      );
      const amber = rects(layer('pfd-speed-barbers')).find((node) => node.fill === '#eb8305');
      return Number(amber!.y);
    };
    // Flaps 1 (VLS 143.1) vs flaps 4 (VLS 129.7): the amber low-speed
    // boundary follows the inferred flap configuration.
    expect(amberTop(143.1)).toBeCloseTo(speedY(143.1, 160), 0);
    expect(amberTop(129.7)).toBeCloseTo(speedY(129.7, 160), 0);
    expect(amberTop(129.7)).toBeGreaterThan(amberTop(143.1));
  });
});

describe('target-speed bug — targetSpeedKt precedence and selected-marker fallback', () => {
  it('draws the cyan target bug as a narrow right-side quad at the y for targetSpeedKt', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150, targetSpeedKt: 160 }));
    const y = speedY(160, 150);
    expect(layer('pfd-speed-target')).toBe(
      `<path d="M99.4 ${(y + 5.6).toFixed(2)} L127.3 ${(y + 15.7).toFixed(2)} L127.3 ${(y - 15.7).toFixed(2)} L99.4 ${(y - 5.6).toFixed(2)} Z" fill="none" stroke="#00feff" stroke-width="3" stroke-linejoin="round"/>`,
    );
    // The left edge sits outside the tape (x=98.7) so it no longer looks like
    // a large triangle over the tape or a second V2 marker.
    expect(layer('pfd-speed-target')).not.toContain('M84 ');
    // Above centre because the target is faster than the current speed.
    expect(y).toBeLessThan(CY);
  });

  it('falls back to a "selected" marker only when targetSpeedKt is null, and prefers targetSpeedKt', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150, speedMarkers: [marker('selected', 140)] }));
    const fallbackY = speedY(140, 150);
    expect(layer('pfd-speed-target')).toContain(`M99.4 ${(fallbackY + 5.6).toFixed(2)}`);
    // The selected marker must not be drawn as an edge marker/label.
    expect(layer('pfd-speed-markers')).toBe('');

    renderer.render(
      demoState({ speedKt: 150, targetSpeedKt: 160, speedMarkers: [marker('selected', 140)] }),
    );
    const explicitY = speedY(160, 150);
    expect(layer('pfd-speed-target')).toContain(`M99.4 ${(explicitY + 5.6).toFixed(2)}`);
    expect(layer('pfd-speed-target')).not.toContain(`M99.4 ${(fallbackY + 5.6).toFixed(2)}`);
  });

  it('draws no target bug for non-finite targets', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150, targetSpeedKt: Number.NaN }));
    expect(layer('pfd-speed-target')).toBe('');
  });

  // The target triangle moves with targetSpeedKt, so it must be clipped to the
  // whole visible tape rather than to the 60 px window around the current
  // speed that previously hid targets more than about 6 kt away.
  it('clips the target bug to the full visible tape so distant targets remain visible', () => {
    const { renderer, host, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150, targetSpeedKt: 160 }));
    const clip = rects(host.innerHTML).find((rect) => rect.x === '97.7' && rect.y === '208.5')!;
    expect(clip).toMatchObject({ x: '97.7', y: '208.5', width: '45', height: '441.5' });
    const y = speedY(160, 150);
    expect(y - 14.9).toBeGreaterThan(208.5);
    expect(y + 16.8).toBeLessThan(650);
    expect(layer('pfd-speed-target')).toContain(`M99.4 ${(y + 5.6).toFixed(2)}`);
  });
});

describe('speed trend arrow — length and direction follow the 10 s predicted speed change', () => {
  it('draws an upward yellow arrow for acceleration and a downward arrow for deceleration', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150, speedTrendKt: 20 }));
    const upY = CY - 20 * 5.2;
    const up = layer('pfd-speed-trend');
    expect(up).toContain(
      `<line x1="80.2" y1="${CY}" x2="80.2" y2="${upY.toFixed(2)}" stroke="#fefe03" stroke-width="3" stroke-linecap="round"/>`,
    );
    // Acceleration points up; the arrowhead wings sit below the tip.
    expect(up).toContain(`M76.80 ${(upY + 4.2).toFixed(2)} L80.20 ${upY.toFixed(2)} L83.60 ${(upY + 4.2).toFixed(2)}`);

    renderer.render(demoState({ speedKt: 150, speedTrendKt: -15 }));
    const downY = CY + 15 * 5.2;
    const down = layer('pfd-speed-trend');
    expect(down).toContain(
      `<line x1="80.2" y1="${CY}" x2="80.2" y2="${downY.toFixed(2)}" stroke="#fefe03" stroke-width="3" stroke-linecap="round"/>`,
    );
    // Deceleration points down; the arrowhead wings sit above the tip.
    expect(down).toContain(`M76.80 ${(downY - 4.2).toFixed(2)} L80.20 ${downY.toFixed(2)} L83.60 ${(downY - 4.2).toFixed(2)}`);

    // A larger acceleration lengthens the arrow (linear 10 s prediction),
    // and the displayed length is clamped to ±40 kt.
    renderer.render(demoState({ speedKt: 150, speedTrendKt: 30 }));
    const longer = layer('pfd-speed-trend');
    expect(longer).toContain(`x2="80.2" y2="${(CY - 30 * 5.2).toFixed(2)}"`);
    renderer.render(demoState({ speedKt: 150, speedTrendKt: 80 }));
    expect(layer('pfd-speed-trend')).toContain(`x2="80.2" y2="${(CY - 40 * 5.2).toFixed(2)}"`);
  });

  it('hides the arrow when the trend is unavailable, below 1 kt, or speed is missing', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ speedKt: 150 }));
    expect(layer('pfd-speed-trend')).toBe('');
    renderer.render(demoState({ speedKt: 150, speedTrendKt: 0.8 }));
    expect(layer('pfd-speed-trend')).toBe('');
    renderer.render(demoState({ speedKt: null, speedTrendKt: 20 }));
    expect(layer('pfd-speed-trend')).toBe('');
    renderer.render(demoState({ speedKt: 150, speedTrendKt: Number.NaN }));
    expect(layer('pfd-speed-trend')).toBe('');
  });
});

/* ========================================================================== */
/* 2. Altitude readout, drum, tape and selected altitude                      */
/* ========================================================================== */

describe('altitude helpers — 20 ft rounding, five-digit window and selected altitude', () => {
  it('rounds to 20 ft at the documented boundaries and clamps the five-digit display to 0..99980', () => {
    expect(roundAltitude20(3729)).toBe(3720);
    expect(roundAltitude20(3730)).toBe(3740);
    expect(roundAltitude20(9)).toBe(0);
    expect(roundAltitude20(10)).toBe(20);
    expect(roundAltitude20(99989)).toBe(99980);
    expect(roundAltitude20(99990)).toBe(100000); // raw rounding is not clamped

    expect(formatAltitudeFiveDigits(99980)).toBe('99980');
    expect(formatAltitudeFiveDigits(99989)).toBe('99980');
    expect(formatAltitudeFiveDigits(99990)).toBe('99980'); // window saturation
    expect(formatAltitudeFiveDigits(120000)).toBe('99980');
    expect(formatAltitudeFiveDigits(-1)).toBe('00000');
    expect(formatAltitudeFiveDigits(-40)).toBe('00000');
    expect(formatAltitudeFiveDigits(0)).toBe('00000');
    expect(formatAltitudeFiveDigits(3720)).toHaveLength(5);
  });

  it('rounds selected altitude to 100 ft, clamps 0..50000 and exposes the flight-level helper', () => {
    expect(formatSelectedAltitude(12345)).toBe('12300');
    expect(formatSelectedAltitude(12350)).toBe('12400');
    expect(formatSelectedAltitude(49949)).toBe('49900');
    expect(formatSelectedAltitude(49950)).toBe('50000');
    expect(formatSelectedAltitude(999999)).toBe('50000');
    expect(formatSelectedAltitude(-1)).toBe('0');
    expect(formatFlightLevel(30000)).toBe('FL300');
    expect(formatFlightLevel(10000)).toBe('FL100');
    expect(formatFlightLevel(9999)).toBe('FL100');
    expect(formatFlightLevel(-500)).toBe('FL000');
  });
});

describe('altitude tape — 100 ft ticks, 500 ft labels, main digits and rolling drum', () => {
  it('draws 100 ft ticks with three-digit labels every 500 ft at the reference coordinates', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 3729 }));
    const world = layer('pfd-alt-world');

    // ticksAround(3729, 570, 100) -> 3200..4200, all inside y=195..662.
    expect(rects(world)).toHaveLength(11);
    expect(texts(world).map((node) => node.text)).toEqual(['035', '040']);
    const label035 = findText(world, '035');
    expect(label035.y).toBeCloseTo(altitudeY(3500, 3729) + 13.5, 2);
    expect(label035.x).toBe(613);
    expect(label035.size).toBeCloseTo(30.2, 3);
    const label040 = findText(world, '040');
    expect(label040.y).toBeCloseTo(altitudeY(4000, 3729) + 13.5, 2);
    // 3700 is not a multiple of 500 -> tick only.
    expect(rects(world).some((rect) => Number(rect.y) === Number((altitudeY(3700, 3729) - 1.5).toFixed(2)))).toBe(true);
    // Higher altitude is higher on screen.
    expect(label040.y).toBeLessThan(label035.y);
  });

  it('shows main digits and a continuously positioned drum (3729 -> 37 | 60 40 20 00)', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 3729 }));

    const main = layer('pfd-alt-main');
    const mainNode = findText(main, '37');
    expect(mainNode.y).toBeCloseTo(441.6, 6);
    // main.length = 2 -> size 38, startX = 683.4 - 2*38*0.6 = 637.8.
    expect(mainNode.x).toBeCloseTo(683.4 - 2 * 38 * 0.6, 5);
    expect(mainNode.size).toBe(38);
    expect(mainNode.fill).toBe(VNAV_GREEN);
    expect(mainNode.weight).toBe(450);

    const drum = layer('pfd-alt-drum');
    const drumRows = texts(drum);
    expect(drumRows.map((node) => node.text)).toEqual(['60', '40', '20', '00']);
    // 3729 ft is 1.45 rows past the 3720 ft position.  The two-digit wheel has
    // moved 0.45 * 24.4 px down from its integer-row anchors instead of
    // snapping to the 20 ft-rounded 20 value.
    const expectedY = [407.38, 431.78, 456.18, 480.58];
    expect(drumRows).toHaveLength(expectedY.length);
    expectedY.forEach((y, index) => expect(drumRows[index].y).toBeCloseTo(y, 2));
    // The wheel values wrap through 00/20/40/60/80; above-centre digits are
    // larger and below-centre digits smaller, as on a mechanical meter drum.
    expect(drumRows.every((node) => node.fill === VNAV_GREEN && node.size === 24.5)).toBe(true);
  });

  it('rolls the drum smoothly between 20 ft positions and carries into main at 100 ft', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 29 }));
    const at29 = texts(layer('pfd-alt-drum'));
    expect(at29.map((node) => node.text)).toEqual(['60', '40', '20', '00']);
    expect(findText(layer('pfd-alt-main'), '0').size).toBe(38);

    renderer.render(demoState({ altitudeFt: 30 }));
    const at30 = texts(layer('pfd-alt-drum'));
    // One foot of altitude moves every row by 24.4 / 20 = 1.22 px.  No digit
    // jumps to the centre at the old 20 ft rounding boundary.
    expect(at30.map((node) => node.text)).toEqual(['60', '40', '20', '00']);
    for (let i = 0; i < at30.length; i += 1) {
      expect(at30[i].y).toBeCloseTo(at29[i].y + 1.22, 2);
    }
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['0']);

    // Between 35 and 40 ft the wheel rolls far enough that 80 enters the top
    // while 00 leaves the bottom, but the main digits do not change yet.
    renderer.render(demoState({ altitudeFt: 35 }));
    expect(texts(layer('pfd-alt-drum')).map((node) => node.text)).toEqual(['60', '40', '20']);
    renderer.render(demoState({ altitudeFt: 40 }));
    expect(texts(layer('pfd-alt-drum')).map((node) => node.text)).toEqual(['80', '60', '40', '20']);
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['0']);

    // The main digit is a drum too: 80..100 ft rolls 0 out below and 1 in
    // from above.  At 90 ft both are visible inside the readout window.
    renderer.render(demoState({ altitudeFt: 90 }));
    const main90 = texts(layer('pfd-alt-main'));
    expect(main90.map((node) => node.text)).toEqual(['0', '1']);
    expect(main90[0].y).toBeCloseTo(441.6 + 19, 2);
    expect(main90[1].y).toBeCloseTo(441.6 - 19, 2);
    expect(main90.every((node) => node.size === 38)).toBe(true);

    // At the 100 ft carry the drum arrives at its exact 00 position (rolled
    // 1.22 px from 99 ft) while the main drum is almost through 0 -> 1.
    renderer.render(demoState({ altitudeFt: 99 }));
    const at99 = texts(layer('pfd-alt-drum'));
    expect(at99.map((node) => node.text)).toEqual(['40', '20', '00', '80']);
    const main99 = texts(layer('pfd-alt-main'));
    expect(main99.map((node) => node.text)).toEqual(['0', '1']);
    expect(main99[0].y).toBeCloseTo(441.6 + 0.95 * 38, 2);
    expect(main99[1].y).toBeCloseTo(441.6 - 0.05 * 38, 2);
    renderer.render(demoState({ altitudeFt: 100 }));
    const at100 = texts(layer('pfd-alt-drum'));
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['1']);
    expect(findText(layer('pfd-alt-main'), '1').size).toBe(38);
    expect(at100.map((node) => node.text)).toEqual(['40', '20', '00', '80']);
    for (let i = 0; i < at100.length; i += 1) {
      expect(at100[i].y).toBeCloseTo(at99[i].y + 1.22, 2);
    }
  });

  it('rolls only the main digit whose carry boundary is crossed (15090 -> 15100)', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 15090 }));
    const rolling = texts(layer('pfd-alt-main'));
    // "15" stay still; the hundreds digit rolls 0 -> 1 over 15080..15100.
    expect(rolling.map((node) => node.text)).toEqual(['1', '5', '0', '1']);
    expect(rolling[0].x).toBeCloseTo(625.8, 2);
    expect(rolling[1].x).toBeCloseTo(625.8 + 32 * 0.6, 2);
    expect(rolling[0].y).toBeCloseTo(441.6, 2);
    expect(rolling[1].y).toBeCloseTo(441.6, 2);
    expect(rolling[2].x).toBeCloseTo(625.8 + 2 * 32 * 0.6, 2);
    expect(rolling[2].y).toBeCloseTo(441.6 + 16, 2);
    expect(rolling[3].x).toBeCloseTo(625.8 + 2 * 32 * 0.6, 2);
    expect(rolling[3].y).toBeCloseTo(441.6 - 16, 2);

    renderer.render(demoState({ altitudeFt: 15100 }));
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['151']);
  });

  it('keeps the new leading digit on the main drum across the 1000 and 10000 ft carries', () => {
    const { renderer, layer } = mountPfd();
    // Descending through 1000 -> 999 -> 980: the leading 1 must not disappear
    // and leave a transient lone "0".  At 999 ft both the thousands and
    // hundreds wheels are rolling (10 -> 9): the near-centre next digits are
    // "1" (x=637.8) and "0" (x=660.6), both at y=441.6 - 0.05*38.
    renderer.render(demoState({ altitudeFt: 1000 }));
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['10']);
    renderer.render(demoState({ altitudeFt: 999 }));
    const at999 = texts(layer('pfd-alt-main'));
    expect(at999.map((node) => node.text)).toEqual(['0', '1', '9', '0']);
    expect(at999[0].x).toBeCloseTo(637.8, 2);
    expect(at999[1].x).toBeCloseTo(637.8, 2);
    expect(at999[1].y).toBeCloseTo(441.6 - 0.05 * 38, 2);
    expect(at999[2].x).toBeCloseTo(660.6, 2);
    expect(at999[3].x).toBeCloseTo(660.6, 2);
    expect(at999[3].y).toBeCloseTo(441.6 - 0.05 * 38, 2);
    expect(at999.every((node) => node.size === 38)).toBe(true);
    renderer.render(demoState({ altitudeFt: 980 }));
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['9']);

    // Same carry at 10000 -> 9999 with the three-digit 32 px layout.
    renderer.render(demoState({ altitudeFt: 10000 }));
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['100']);
    renderer.render(demoState({ altitudeFt: 9999 }));
    const at9999 = texts(layer('pfd-alt-main'));
    expect(at9999.map((node) => node.text)).toEqual(['0', '1', '9', '0', '9', '0']);
    expect(at9999.every((node) => node.size === 32)).toBe(true);
    expect(at9999[0].x).toBeCloseTo(625.8, 2);
    expect(at9999[1].x).toBeCloseTo(625.8, 2);
    expect(at9999[1].y).toBeCloseTo(441.6 - 0.05 * 32, 2);
    expect(at9999[3].y).toBeCloseTo(441.6 - 0.05 * 32, 2);
    expect(at9999[5].y).toBeCloseTo(441.6 - 0.05 * 32, 2);
  });

  it('saturates main and drum at 0 and 99980 for out-of-window altitudes', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 99990 }));
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['999']);
    expect(findText(layer('pfd-alt-main'), '999').size).toBe(32);
    // 99990 -> clamped to 99980 -> units 80 -> [(80+40)%100, (80+20)%100, 80, (80+80)%100]
    expect(texts(layer('pfd-alt-drum')).map((node) => node.text)).toEqual(['20', '00', '80', '60']);

    renderer.render(demoState({ altitudeFt: 120000 }));
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['999']);
    expect(texts(layer('pfd-alt-drum')).map((node) => node.text)).toEqual(['20', '00', '80', '60']);

    renderer.render(demoState({ altitudeFt: -40 }));
    expect(findText(layer('pfd-alt-main'), '0').size).toBe(38);
    expect(texts(layer('pfd-alt-drum')).map((node) => node.text)).toEqual(['40', '20', '00', '80']);
  });

  it('shows the amber --- main flag with no tape/drum when altitude is missing, keeping selected altitude', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: null, selectedAltitudeFt: 5000 }));
    expect(layer('pfd-alt-world')).toBe('');
    expect(layer('pfd-alt-drum')).toBe('');
    const main = layer('pfd-alt-main');
    expect(texts(main)).toHaveLength(1);
    expect(texts(main)[0]).toMatchObject({ text: '---', x: 642, y: 441.6, fill: '#ffb000', size: 30 });
    expect(findText(layer('pfd-selected-altitude'), '5000')).toMatchObject({ x: 631, y: 202.2, size: 31.6 });
  });

  it('renders selected altitude with 4- and 5-digit sizes, and omits it when null', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ selectedAltitudeFt: 12345 }));
    const five = findText(layer('pfd-selected-altitude'), '12300');
    expect(five).toMatchObject({ x: 631, y: 202.2, size: 27.5, fill: '#00feff' });

    renderer.render(demoState({ selectedAltitudeFt: 5000 }));
    expect(findText(layer('pfd-selected-altitude'), '5000').size).toBe(31.6);

    renderer.render(demoState({ selectedAltitudeFt: 50049 }));
    expect(texts(layer('pfd-selected-altitude')).map((node) => node.text)).toEqual(['50000']);

    renderer.render(demoState({ selectedAltitudeFt: null }));
    expect(layer('pfd-selected-altitude')).toBe('');
  });

  it('scrolls the selected-altitude cyan bracket on the tape while in range and parks it above/below otherwise', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 5240, selectedAltitudeFt: 5000 }));
    const inRange = layer('pfd-selected-altitude');
    const targetY = CY + 240 * 0.39; // 240 ft below the aircraft
    expect(findText(inRange, '5000')).toMatchObject({
      x: 616,
      y: Number((targetY + 11.6).toFixed(1)),
      size: 31.6,
      fill: '#00feff',
    });
    expect(rects(inRange)).toEqual([
      expect.objectContaining({
        x: '613.5',
        y: (targetY - 15.7).toFixed(1),
        width: '99.4',
        height: '31.3',
        fill: '#000000',
      }),
    ]);
    const bracket = paths(inRange);
    expect(bracket).toHaveLength(1);
    expect(bracket[0]).toMatchObject({ fill: 'none', stroke: '#00feff', 'stroke-width': '2.6' });
    const expectedBracket = (y: number) =>
      [
        `M639.65 ${(y + 15.57).toFixed(2)}`,
        `V${(y + 49.49).toFixed(2)}`,
        'H603.04',
        `V${(y + 5.13).toFixed(2)}`,
        `L613.5 ${(y - 0.08).toFixed(2)}`,
        `M638.65 ${(y - 15.74).toFixed(2)}`,
        `V${(y - 49.66).toFixed(2)}`,
        'H603.04',
        `V${(y - 5.30).toFixed(2)}`,
        `L613.5 ${(y - 0.08).toFixed(2)}`,
      ].join(' ');
    expect(bracket[0].d).toBe(expectedBracket(targetY));
    // The FBW/A320 target bracket extends left of the readout window (x=610):
    // its long left edge stays visible when selected altitude is near current.
    expect(Number(bracket[0].d.match(/H([0-9.]+)/)![1])).toBeLessThan(610);

    // The target scrolls with the altitude tape: rising 100 ft moves it up by
    // 39 px, still in range.
    renderer.render(demoState({ altitudeFt: 5140, selectedAltitudeFt: 5000 }));
    const movedY = CY + 140 * 0.39;
    expect(findText(layer('pfd-selected-altitude'), '5000').y).toBeCloseTo(movedY + 11.6, 1);
    expect(paths(layer('pfd-selected-altitude'))[0].d).toBe(expectedBracket(movedY));

    // Far above the current altitude the target parks at the top; far below
    // it parks under the tape.
    renderer.render(demoState({ altitudeFt: 3000, selectedAltitudeFt: 5000 }));
    expect(findText(layer('pfd-selected-altitude'), '5000')).toMatchObject({ x: 631, y: 202.2 });
    expect(paths(layer('pfd-selected-altitude'))).toHaveLength(0);
    expect(rects(layer('pfd-selected-altitude'))).toHaveLength(0);

    renderer.render(demoState({ altitudeFt: 9000, selectedAltitudeFt: 5000 }));
    expect(findText(layer('pfd-selected-altitude'), '5000')).toMatchObject({ x: 631, y: 678 });
    expect(paths(layer('pfd-selected-altitude'))).toHaveLength(0);

    // Five-digit target: 27.5 px font inside the same FBW backing/bracket.
    renderer.render(demoState({ altitudeFt: 12345, selectedAltitudeFt: 12300 }));
    const five = findText(layer('pfd-selected-altitude'), '12300');
    expect(five).toMatchObject({
      x: 616,
      size: 27.5,
      fill: '#00feff',
    });
    expect(five.y).toBeCloseTo(CY + 45 * 0.39 + 11.6, 2);
    expect(rects(layer('pfd-selected-altitude'))[0].width).toBe('99.4');
  });

  // Regression: altitude ticks now clamp the centre to 0..99980 and skip
  // out-of-range tick marks, so negative labels cannot become "0-5".
  it('keeps negative altitude tick labels well-formed (no "0-5" label)', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: -400 }));
    const labelTexts = texts(layer('pfd-alt-world')).map((node) => node.text);
    // The -500 ft tick is inside the tape window at altitude -400 ft.
    expect(labelTexts.length).toBeGreaterThan(0);
    expect(labelTexts.some((label) => /^-?0?5$/.test(label) || label === '000')).toBe(true);
    for (const label of labelTexts) expect(label).toMatch(/^\d{3}$/);
  });

  // Regression: the same range clamp prevents four-character labels
  // ("1000", "1005") at the top of the five-digit window.
  it('keeps altitude tick labels three digits at the top of the five-digit window', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 99980 }));
    const labelTexts = texts(layer('pfd-alt-world')).map((node) => node.text);
    // Ticks up to 100500 ft are visible around a 99980 ft centre.
    expect(labelTexts.length).toBeGreaterThan(0);
    for (const label of labelTexts) expect(label).toMatch(/^\d{3}$/);
  });
});

describe('altitude reference label and ground band', () => {
  it('shows the state QNH value or STD in live mode and falls back to GPS / ALT only without a reference', () => {
    const { renderer, host, layer } = mountPfd();
    renderer.render(
      liveState({ altitudeRefLabel: 'QNH', altitudeRefValue: '1013', altitudeFt: 12345 }),
    );
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['O', 'NH', '1013']);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：QNH 1013');

    renderer.render(
      liveState({ altitudeRefLabel: 'QNH', altitudeRefValue: '29.92', altitudeFt: 12345 }),
    );
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['O', 'NH', '29.92']);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：QNH 29.92');

    renderer.render(liveState({ altitudeRefLabel: 'STD', altitudeFt: 12345 }));
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['STD']);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：标准气压 STD');

    renderer.render(liveState({ altitudeRefLabel: 'GPS', altitudeFt: 12345 }));
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['GPS', 'ALT']);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：GPS 海拔');
  });

  it('shows STD in demo mode and the composed QNH 1013 artwork otherwise', () => {
    const { renderer, host, layer } = mountPfd();
    renderer.render(demoState({ altitudeRefLabel: 'STD' }));
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['STD']);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：标准气压 STD');

    renderer.render(demoState({ altitudeRefLabel: 'QNH' }));
    const qnh = layer('pfd-alt-ref');
    expect(texts(qnh).map((node) => node.text)).toEqual(['O', 'NH', '1013']);
    expect(lines(qnh).some((ln) => ln.x1 === '623.6' && ln.y2 === '727.8')).toBe(true);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：QNH 1013');
  });

  it('draws the red ground band at its altitude-tape position and hides it outside the window', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ altitudeFt: 1100, groundBandFt: 1000 }));
    expect(layer('pfd-ground-band')).toBe(
      `<rect x="613.5" y="${(altitudeY(1000, 1100) - 3).toFixed(1)}" width="68" height="6" fill="${RED}"/>`,
    );

    renderer.render(demoState({ altitudeFt: 5000, groundBandFt: 1000 }));
    expect(layer('pfd-ground-band')).toBe('');

    renderer.render(demoState({ altitudeFt: 1000, groundBandFt: null }));
    expect(layer('pfd-ground-band')).toBe('');
  });
});

/* ========================================================================== */
/* 3. Vertical speed                                                          */
/* ========================================================================== */

describe('VSI helpers — piecewise scale, clamping and formatting', () => {
  it('matches the documented piecewise scale, interpolates linearly and mirrors/clamps symmetrically', () => {
    expect(VSI_SCALE).toEqual([
      { fpm: 0, offsetPx: 0 },
      { fpm: 1000, offsetPx: 142 },
      { fpm: 2000, offsetPx: 194 },
      { fpm: 6000, offsetPx: 247 },
    ]);
    expect(vsiOffsetPx(0)).toBe(0);
    expect(vsiOffsetPx(1000)).toBe(142);
    expect(vsiOffsetPx(2000)).toBe(194);
    expect(vsiOffsetPx(6000)).toBe(247);
    expect(vsiOffsetPx(500)).toBeCloseTo(71, 10);
    expect(vsiOffsetPx(1500)).toBeCloseTo(168, 10);
    expect(vsiOffsetPx(4000)).toBeCloseTo(220.5, 10);
    expect(vsiOffsetPx(-500)).toBeCloseTo(-71, 10);
    expect(vsiOffsetPx(-2000)).toBe(-194);
    expect(vsiOffsetPx(6001)).toBe(247);
    expect(vsiOffsetPx(99999)).toBe(247);
    expect(vsiOffsetPx(-99999)).toBe(-247);
    expect(vsiOffsetPx(+Infinity)).toBe(0);
    expect(vsiOffsetPx(Number.NaN)).toBe(0);
    let previous = 0;
    for (let fpm = 0; fpm <= 6000; fpm += 100) {
      const offset = vsiOffsetPx(fpm);
      expect(offset).toBeGreaterThanOrEqual(previous);
      expect(offset).toBeLessThanOrEqual(247);
      previous = offset;
    }
  });

  it('formats the two-digit hundreds with sign and space-padding at the documented values', () => {
    expect(formatVsHundreds(0)).toBe(' 00');
    expect(formatVsHundreds(-0)).toBe(' 00');
    expect(formatVsHundreds(49)).toBe(' 00');
    expect(formatVsHundreds(-49)).toBe(' 00');
    expect(formatVsHundreds(50)).toBe('+01');
    expect(formatVsHundreds(100)).toBe('+01');
    expect(formatVsHundreds(900)).toBe('+09');
    expect(formatVsHundreds(-800)).toBe('−08');
    expect(formatVsHundreds(6000)).toBe('+60');
    expect(formatVsHundreds(-6000)).toBe('−60');
    expect(formatVsHundreds(9900)).toBe('+60'); // clamped to ±6000
    expect(formatVsHundreds(-9900)).toBe('−60');
    expect(formatVsHundreds(Number.NaN)).toBe(' NaN');
  });

  // Regression: rounding is symmetric around zero after rounding magnitude and
  // reapplying the sign.
  it('rounds negative half-hundreds symmetrically (−150 -> −02)', () => {
    expect(formatVsHundreds(150)).toBe('+02');
    expect(formatVsHundreds(-150)).toBe('−02');
    expect(formatVsHundreds(-50)).toBe('−01');
  });
});

describe('VSI rendering — null flag, green slope, digits and scale clamp', () => {
  it('shows an amber --- when vertical speed is missing and draws no slope', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ verticalSpeedFpm: null }));
    const html = layer('pfd-vsi-world');
    expect(texts(html)).toHaveLength(1);
    expect(texts(html)[0]).toMatchObject({ text: '---', x: 801, y: 560, fill: '#ffb000', size: 22 });
    expect(lines(html)).toHaveLength(0);
  });

  it('points the needle from the scale value toward zero without crossing it (climb and descent)', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ verticalSpeedFpm: 800 }));
    const climb = layer('pfd-vsi-world');
    const yClimb = CY - vsiOffsetPx(800);
    expect(texts(climb)).toHaveLength(1);
    expect(texts(climb)[0].text).toBe('08');
    expect(texts(climb)[0].fill).toBe(VNAV_GREEN);
    expect(texts(climb)[0].x).toBe(791.2);
    // The value box is centred on the scale position, not hanging below it.
    expect(texts(climb)[0].y).toBeCloseTo(yClimb + 9.2, 1);
    expect(rects(climb)).toEqual([
      expect.objectContaining({
        x: '789.4',
        y: (yClimb - 12.3).toFixed(1),
        width: '36.6',
        height: '24.6',
      }),
    ]);
    const climbLine = lines(climb).find((ln) => ln.stroke === VNAV_GREEN)!;
    expect(Number(climbLine.x1)).toBeCloseTo(786.2, 2);
    expect(Number(climbLine.y1)).toBeCloseTo(yClimb, 1);
    expect(Number(climbLine.x2)).toBeCloseTo(822.6, 2);
    // Right end reaches only 5/12 of the way from zero back to the box, so the
    // needle never crosses the yellow zero line for small climb rates.
    expect(Number(climbLine.y2)).toBeCloseTo(CY - (5 / 12) * vsiOffsetPx(800), 1);
    expect(Number(climbLine.y2)).toBeLessThan(CY);

    renderer.render(demoState({ verticalSpeedFpm: -800 }));
    const descend = layer('pfd-vsi-world');
    const yDesc = CY - vsiOffsetPx(-800);
    expect(texts(descend)[0].text).toBe('08'); // magnitude only, no sign glyph
    expect(texts(descend)[0].y).toBeCloseTo(yDesc + 9.2, 1);
    const descLine = lines(descend).find((ln) => ln.stroke === VNAV_GREEN)!;
    expect(Number(descLine.y1)).toBeCloseTo(yDesc, 1);
    expect(Number(descLine.y2)).toBeCloseTo(CY - (5 / 12) * vsiOffsetPx(-800), 1);
    expect(Number(descLine.y2)).toBeGreaterThan(CY);
  });

  it('pegs the needle at ±6000 fpm while the digits show the raw rounded value and turn amber', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ verticalSpeedFpm: 6000 }));
    const at6000 = layer('pfd-vsi-world');
    expect(texts(at6000)[0].text).toBe('60');
    expect(texts(at6000)[0].fill).toBe('#ffb000');
    expect(texts(at6000)[0].y).toBeCloseTo(CY - 247 + 9.2, 1);
    expect(lines(at6000)[0].stroke).toBe('#ffb000');
    expect(Number(lines(at6000)[0].y2)).toBeCloseTo(CY - (5 / 12) * 247, 1);

    renderer.render(demoState({ verticalSpeedFpm: 9000 }));
    const at9000 = layer('pfd-vsi-world');
    // Scale is pegged at the same y as 6000; the numeric box shows 90 (cap 99, not 60).
    expect(texts(at9000)[0].y).toBeCloseTo(texts(at6000)[0].y, 5);
    expect(texts(at9000)[0].text).toBe('90');

    renderer.render(demoState({ verticalSpeedFpm: -9000 }));
    const below = layer('pfd-vsi-world');
    expect(texts(below)[0].text).toBe('90');
    expect(texts(below)[0].fill).toBe('#ffb000');
    expect(texts(below)[0].y).toBeCloseTo(CY + 247 + 9.2, 1);
  });

  it('draws only the needle for |V/S| < 200 fpm; at zero it is a horizontal green line', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ verticalSpeedFpm: 49 }));
    const slow = layer('pfd-vsi-world');
    expect(texts(slow)).toHaveLength(0);
    expect(rects(slow)).toHaveLength(0);
    expect(lines(slow)).toHaveLength(1);
    expect(lines(slow)[0].stroke).toBe(VNAV_GREEN);

    renderer.render(demoState({ verticalSpeedFpm: 0 }));
    const zero = layer('pfd-vsi-world');
    expect(texts(zero)).toHaveLength(0);
    expect(lines(zero)).toHaveLength(1);
    const zeroLine = lines(zero)[0];
    expect(Number(zeroLine.y1)).toBeCloseTo(CY, 2);
    expect(Number(zeroLine.y2)).toBeCloseTo(CY, 2);
    expect(Number(zeroLine.x1)).toBeCloseTo(786.2, 2);
    expect(Number(zeroLine.x2)).toBeCloseTo(822.6, 2);

    // 199 fpm still hides the readout; 200 fpm shows it again.
    renderer.render(demoState({ verticalSpeedFpm: 199 }));
    expect(texts(layer('pfd-vsi-world'))).toHaveLength(0);
    renderer.render(demoState({ verticalSpeedFpm: 200 }));
    expect(texts(layer('pfd-vsi-world'))).toHaveLength(1);
    expect(texts(layer('pfd-vsi-world'))[0].text).toBe('02');
  });

  it('turns amber for excessive low-altitude descents using the chosen RA, while climbs stay green', () => {
    const { renderer, layer } = mountPfd();
    // Not excessive without RA (or with an out-of-band RA).
    renderer.render(demoState({ verticalSpeedFpm: -1500, raFt: null }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe(VNAV_GREEN);
    expect(lines(layer('pfd-vsi-world'))[0].stroke).toBe(VNAV_GREEN);
    renderer.render(demoState({ verticalSpeedFpm: -1500, raFt: 3000 }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe(VNAV_GREEN);
    // Below 1000 ft: >= -1200 fpm turns both readout and needle amber.
    renderer.render(demoState({ verticalSpeedFpm: -1100, raFt: 500 }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe(VNAV_GREEN);
    renderer.render(demoState({ verticalSpeedFpm: -1300, raFt: 500 }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe('#ffb000');
    expect(lines(layer('pfd-vsi-world'))[0].stroke).toBe('#ffb000');
    // 1000..2500 ft: >= -2000 fpm turns amber.
    renderer.render(demoState({ verticalSpeedFpm: -1900, raFt: 2000 }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe(VNAV_GREEN);
    renderer.render(demoState({ verticalSpeedFpm: -2100, raFt: 2000 }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe('#ffb000');
    // The same descent above 2500 ft stays green; a climb at the same RA stays green.
    renderer.render(demoState({ verticalSpeedFpm: -2100, raFt: 3000 }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe(VNAV_GREEN);
    renderer.render(demoState({ verticalSpeedFpm: 1500, raFt: 500 }));
    expect(texts(layer('pfd-vsi-world'))[0].fill).toBe(VNAV_GREEN);
  });
});

/* ========================================================================== */
/* 4. Heading tape and course pointer                                         */
/* ========================================================================== */

describe('heading helpers and heading tape — 10-degree labels, wrapping and TRK semantics', () => {
  it('formats two-digit labels on 10-degree steps with 360 -> 36 and robust negative/wrapped inputs', () => {
    const cases: Array<[number, string]> = [
      [0, '00'],
      [9.99, '00'],
      [10, '01'],
      [240, '24'],
      [350, '35'],
      [359.9, '35'],
      [360, '36'],
      [365, '36'],
      [370, '01'],
      [720, '00'],
      [-10, '35'],
      [-0.1, '35'],
      [-360, '00'],
      [1000, '28'],
    ];
    for (const [degrees, expected] of cases) expect(headingLabel(degrees)).toBe(expected);
  });

  it('draws 5-degree ticks across the heading window and labels every 10 degrees', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ headingDeg: 0 }));
    const world = layer('pfd-heading-world');
    // -25..25 step 5 -> 11 ticks; majors at -20/-10/0/10/20 with wrapped labels.
    expect(lines(world)).toHaveLength(11);
    expect(texts(world).map((node) => node.text)).toEqual(['34', '35', '00', '01', '02']);
    for (const [value, label] of [
      [-20, '34'],
      [-10, '35'],
      [0, '00'],
      [10, '01'],
      [20, '02'],
    ] as Array<[number, string]>) {
      const node = findText(world, label);
      expect(node.x).toBeCloseTo(HEADING_CX + value * HEADING_PX_PER_DEG, 5);
      expect(node.y).toBeCloseTo(812.5, 6);
      expect(node.size).toBeCloseTo(26.5, 3);
    }
    // Major tick: y 765.6..786; minor tick: y 767..774.8.
    const major = lines(world).find((ln) => Number(ln.y1) === 765.6)!;
    const minor = lines(world).find((ln) => Number(ln.y1) === 767)!;
    expect(major).toMatchObject({ x1: '200', y2: '786', 'stroke-width': '3.1' });
    expect(minor).toMatchObject({ y2: '774.8', 'stroke-width': '2.7' });
  });

  it('rolls the heading tape around north and shows the reference 24..28 labels near 263 degrees', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ headingDeg: 263 }));
    const world = layer('pfd-heading-world');
    expect(texts(world).map((node) => node.text)).toEqual(['24', '25', '26', '27', '28']);
    // The 260-degree tick is 3 degrees left of the 263-degree centre.
    expect(findText(world, '26').x).toBeCloseTo(HEADING_CX + (260 - 263) * 7.9, 5);
    expect(lines(world)).toHaveLength(10); // 240..285 step 5

    // 355 -> ticks 330..380 around the wrap; labels 34, 35, [36], 01.
    renderer.render(demoState({ headingDeg: 355 }));
    const wrapped = layer('pfd-heading-world');
    expect(texts(wrapped).map((node) => node.text)).toEqual(['34', '35', '36', '01']);
    // 370 = 10 degrees -> "01" at x = 358 + 15*7.9.
    expect(findText(wrapped, '01').x).toBeCloseTo(HEADING_CX + 15 * HEADING_PX_PER_DEG, 5);
  });

  // Regression: pass the unwrapped tick value to headingLabel so the explicit
  // 36 -> "36" branch is reachable at the north crossing.
  it('labels the 360-degree tick as 36 when the tape crosses north', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ headingDeg: 355 }));
    const world = layer('pfd-heading-world');
    // The 360 tick is at x = 358 + 5*7.9 = 397.5 and must read "36".
    const north = texts(world).find((node) => Math.abs(node.x - (HEADING_CX + 5 * HEADING_PX_PER_DEG)) < 0.01);
    expect(north?.text).toBe('36');
    expect(texts(world).map((node) => node.text)).toEqual(['34', '35', '36', '01']);
  });

  it('draws nothing for a null heading', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ headingDeg: null }));
    expect(layer('pfd-heading-world')).toBe('');
    expect(layer('pfd-heading-course')).toBe('');
  });
});

describe('course pointer — LS gating, wrap-around and geometry', () => {
  const baseLs = lsWith({
    enabled: true,
    sourceAvailable: true,
    guidanceVisible: true,
    courseDeg: 261,
    locMode: 'track',
    gsMode: 'track',
  });

  it('draws the magenta course pointer at shortestDelta(heading, course) when LS guidance is visible', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ headingDeg: 263, ls: baseLs }));
    const html = layer('pfd-heading-course');
    const x = HEADING_CX + (261 - 263) * HEADING_PX_PER_DEG;
    expect(html).toContain(`<line x1="${x}" y1="767" x2="${x}" y2="821" stroke="${MAGENTA}" stroke-width="4.2"`);
    expect(html).toContain(`<line x1="${x - 16.5}" y1="804.2" x2="${x + 11.5}" y2="804.2"`);

    // Across north: heading 359, course 1 -> +2 degrees (right of centre).
    renderer.render(demoState({ headingDeg: 359, ls: { ...baseLs, courseDeg: 1 } }));
    const wrapped = layer('pfd-heading-course');
    const wrappedX = HEADING_CX + 2 * HEADING_PX_PER_DEG;
    expect(wrapped).toContain(`<line x1="${wrappedX}" y1="767"`);
    expect(wrappedX).toBeGreaterThan(HEADING_CX);
  });

  it('hides the course pointer when LS is off, has no source/guidance, has no course, or is off-scale', () => {
    const { renderer, layer } = mountPfd();
    const variants: Array<Partial<PfdState>> = [
      { headingDeg: 263, ls: { ...baseLs, enabled: false } },
      { headingDeg: 263, ls: { ...baseLs, sourceAvailable: false } },
      { headingDeg: 263, ls: { ...baseLs, guidanceVisible: false } },
      { headingDeg: 263, ls: { ...baseLs, courseDeg: null } },
      { headingDeg: 263, ls: { ...baseLs, courseDeg: 300 } }, // 37 deg away -> > 25.5 deg window
    ];
    for (const variant of variants) {
      renderer.render(demoState(variant));
      expect(layer('pfd-heading-course')).toBe('');
    }
    // Boundary: exactly 25.5 degrees is rendered; 25.6 is not.
    renderer.render(demoState({ headingDeg: 100, ls: { ...baseLs, courseDeg: 125.5 } }));
    expect(layer('pfd-heading-course')).not.toBe('');
    renderer.render(demoState({ headingDeg: 100, ls: { ...baseLs, courseDeg: 125.6 } }));
    expect(layer('pfd-heading-course')).toBe('');
  });
});

/* ========================================================================== */
/* 5. FMA, LS pointers, nav block and alerts in the renderer                  */
/* ========================================================================== */

describe('FMA — five columns, three rows, widths, colours and escaping', () => {
  it('renders the reference five-column / three-row layout at the documented x positions and baselines', () => {
    const { renderer, layer } = mountPfd();
    const fma: FmaColumn[] = [
      [{ text: 'MAN TOGA', color: 'white', boxed: true }],
      [
        { text: 'SRS', color: 'green' },
        { text: 'CLB', color: 'blue', armed: true },
        { text: 'ALT', color: 'blue', armed: true },
      ],
      [{ text: 'NAV', color: 'green' }],
      [
        { text: 'CAT3 DUAL', color: 'white' },
        { text: 'DH 100', color: 'white' },
      ],
      [
        { text: 'AP1+2', color: 'white' },
        { text: '1 FD 2', color: 'white' },
        { text: 'A/THR', color: 'blue', armed: true },
      ],
    ];
    renderer.render(demoState({ fma }));
    const html = layer('pfd-fma');
    // Column 3 is split into CAT3 / DUAL; DH is deliberately not shown on the PFD.
    expect(texts(html).map((node) => node.text)).toEqual([
      'MAN TOGA',
      'SRS',
      'CLB',
      'ALT',
      'NAV',
      'CAT3',
      'DUAL',
      'AP1+2',
      '1 FD 2',
      'A/THR',
    ]);
    expect(html).not.toContain('DH');

    const manToga = findText(html, 'MAN TOGA');
    expect(manToga).toMatchObject({ x: 37, y: 43.5, size: 25.4, weight: 500, fill: '#ffffff' });
    expect(findText(html, 'SRS')).toMatchObject({ x: 231, y: 43.5, size: 30.5, weight: 380, fill: VNAV_GREEN });
    expect(findText(html, 'CLB')).toMatchObject({ x: 231, y: 81, size: 30.5, weight: 450, fill: '#63aaff' });
    expect(findText(html, 'CLB').opacity).toBe(0.88);
    expect(findText(html, 'ALT')).toMatchObject({ x: 231, y: 119, fill: '#63aaff' });
    expect(findText(html, 'ALT').opacity).toBe(0.88);
    expect(findText(html, 'NAV')).toMatchObject({ x: 409.4, y: 43.5, fill: VNAV_GREEN });
    expect(findText(html, 'CAT3')).toMatchObject({ x: 577, y: 43.5, size: 31 });
    expect(findText(html, 'DUAL')).toMatchObject({ x: 578, y: 81, size: 31 });
    expect(findText(html, 'AP1+2')).toMatchObject({ x: 712.4, y: 43.5, size: 31 });
    expect(findText(html, '1 FD 2')).toMatchObject({ x: 704.1, y: 81, size: 28.5 });
    expect(findText(html, 'A/THR')).toMatchObject({ x: 713.2, y: 119, size: 31 });
    expect(findText(html, 'A/THR').opacity).toBe(0.88);

    // White engagement box around MAN TOGA.
    // Box attributes are emitted with toFixed(1): x-3, baseline-size*0.84,
    // length*size*0.6+7 and size*1.02 respectively.
    const box = rects(html).find((rect) => rect.stroke === '#ffffff')!;
    expect(Number(box.x)).toBeCloseTo(34, 5);
    expect(Number(box.y)).toBeCloseTo(Number((43.5 - 25.4 * 0.84).toFixed(1)), 5);
    expect(Number(box.width)).toBeCloseTo(Number((8 * 25.4 * 0.6 + 7).toFixed(1)), 5);
    expect(Number(box.height)).toBeCloseTo(Number((25.4 * 1.02).toFixed(1)), 5);
  });

  it('normalises malformed input: pads to 5 columns, caps at 3 rows, ignores extra columns', () => {
    const { renderer, layer } = mountPfd();
    const fma = [
      [
        { text: 'ROW1', color: 'white' },
        { text: 'ROW2', color: 'white' },
        { text: 'ROW3', color: 'white' },
        { text: 'ROW4', color: 'white' },
      ],
      [],
      [],
      [{ text: 'CAT3 SINGLE', color: 'white' }],
      [],
      [{ text: 'EXTRA', color: 'white' }],
    ] as unknown as FmaColumn[];
    renderer.render(demoState({ fma }));
    const html = layer('pfd-fma');
    expect(texts(html).map((node) => node.text)).toEqual(['ROW1', 'ROW2', 'ROW3', 'CAT3', 'SINGLE']);
    expect(html).not.toContain('ROW4');
    expect(html).not.toContain('EXTRA');
  });

  it('keeps every realistic FMA mode string inside its column by shrinking the font (never truncating)', () => {
    const columnRight = [168, 341, 530, 692, 816];
    const realistic: Record<number, string[]> = {
      0: ['MAN TOGA', 'MAN FLX 68', 'THR CLB', 'THR IDLE', 'SPEED', 'MACH'],
      1: ['SRS', 'CLB', 'ALT*', 'ALT', 'ALT CRZ', 'DES', 'G/S', 'G/S*', 'LAND', 'FLARE'],
      2: ['RWY', 'NAV', 'LOC*', 'LOC', 'ROLL OUT'],
      4: ['AP1', 'AP2', 'AP1+2', '1 FD 2', 'A/THR'],
    };
    const { renderer, layer } = mountPfd();
    for (const [columnKey, values] of Object.entries(realistic)) {
      const column = Number(columnKey);
      for (const value of values) {
        const fma: FmaColumn[] = [[], [], [], [], []];
        fma[column] = [{ text: value, color: 'white' }];
        renderer.render(demoState({ fma }));
        const node = findText(layer('pfd-fma'), value);
        expect(node.size).toBeGreaterThanOrEqual(14);
        expect(node.size).toBeLessThanOrEqual(31);
        const estimatedWidth = value.length * node.size * 0.6;
        expect(node.x + estimatedWidth).toBeLessThanOrEqual(columnRight[column] + 0.05);
      }
    }
  });

  it('floors unknown long FMA text at 14 px without truncation (documented limitation, not used by demo modes)', () => {
    const { renderer, layer } = mountPfd();
    const longText = 'ABCDEFGHIJKLMNOPQRSTUVWX'; // 24 chars, far longer than any mode in the state machine
    renderer.render(demoState({ fma: [[{ text: longText, color: 'white' }]] }));
    const node = findText(layer('pfd-fma'), longText);
    expect(node.size).toBe(14);
    const estimatedWidth = longText.length * node.size * 0.6;
    expect(node.x + estimatedWidth).toBeGreaterThan(168); // spills past column 0 instead of eliding
  });

  it('escapes mode text and draws the LVR CLB prompt on the thrust column second row', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(
      demoState({
        fma: [[{ text: 'A&B<C>"D', color: 'white' }]],
        messages: [],
      }),
    );
    expect(layer('pfd-fma')).toContain('A&amp;B&lt;C&gt;&quot;D');
    expect(layer('pfd-fma')).not.toContain('<C>');

    renderer.render(
      demoState({
        fma: [[{ text: 'THR CLB', color: 'green' }], [], [], [], []],
        messages: [{ id: 'lvr-clb', text: 'L<VR>&', tone: 'info' }],
      }),
    );
    const fma = layer('pfd-fma');
    expect(fma).toContain('<g class="pfd-alert-blink">');
    const prompt = findText(fma, 'L&lt;VR&gt;&amp;');
    expect(prompt).toMatchObject({ x: 37, y: 81.5, size: 26, fill: '#ffffff', weight: 600 });
    expect(findText(fma, 'THR CLB')).toMatchObject({ x: 37, y: 43.5 });
  });
});

describe('FMA prompts, memos and alert boxes', () => {
  it('renders DECELERATE / MORE DRAG memos with fallback text and respects message order', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(
      demoState({ messages: [{ id: 'decelerate', text: '', tone: 'caution' }] }),
    );
    let memo = layer('pfd-annunciations');
    expect(texts(memo)[0]).toMatchObject({ text: 'DECELERATE', x: 359, y: 318, size: 27, fill: '#ffffff', weight: 600 });
    expect(memo).toContain('paint-order="stroke"');

    renderer.render(demoState({ messages: [{ id: 'more-drag', text: '', tone: 'caution' }] }));
    memo = layer('pfd-annunciations');
    expect(texts(memo)[0].text).toBe('MORE DRAG');

    renderer.render(
      demoState({
        messages: [
          { id: 'more-drag', text: 'CUSTOM MEMO', tone: 'caution' },
          { id: 'decelerate', text: '', tone: 'caution' },
        ],
      }),
    );
    expect(texts(layer('pfd-annunciations'))[0].text).toBe('CUSTOM MEMO');

    renderer.render(demoState({ messages: [] }));
    expect(layer('pfd-annunciations')).toBe('');
  });

  it('renders the red PULL UP box and amber sink-rate box with warning priority', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ messages: [{ id: 'pull-up', text: 'PULL UP', tone: 'warning' }] }));
    const warning = layer('pfd-alerts');
    expect(warning).toContain('<g class="pfd-alert-blink">');
    expect(rects(warning)).toEqual([
      expect.objectContaining({ x: '248', y: '548', width: '222', height: '52', stroke: RED, 'stroke-width': '3' }),
    ]);
    expect(texts(warning)[0]).toMatchObject({ text: 'PULL UP', x: 359, y: 585, size: 34, fill: RED, weight: 600 });

    renderer.render(
      demoState({
        messages: [
          { id: 'sink-rate', text: 'SINK RATE', tone: 'caution' },
          { id: 'other-warning', text: 'pull up', tone: 'warning' },
        ],
      }),
    );
    const mixed = layer('pfd-alerts');
    // A tone=warning "pull up" message also counts as the terrain warning and wins over the caution.
    expect(texts(mixed)[0]).toMatchObject({ text: 'pull up', fill: RED });

    renderer.render(demoState({ messages: [{ id: 'sink-rate', text: 'SINK RATE', tone: 'caution' }] }));
    const caution = layer('pfd-alerts');
    expect(rects(caution)[0]).toMatchObject({ x: '277', y: '553', width: '164', height: '42', stroke: SPEED_LABEL_COLOR });
    expect(texts(caution)[0]).toMatchObject({ text: 'SINK RATE', x: 359, y: 581, size: 24, fill: SPEED_LABEL_COLOR });

    // Other warnings/cautions do not own the PFD alert boxes.
    renderer.render(demoState({ messages: [{ id: 'stall', text: 'STALL', tone: 'warning' }] }));
    expect(layer('pfd-alerts')).toBe('');
  });
});

describe('LS display — gated scales, guidance gating, pointer direction and nav block', () => {
  const guidance = lsWith({
    enabled: true,
    sourceAvailable: true,
    guidanceVisible: true,
    locDeviation: 0,
    gsDeviation: 0,
    courseDeg: 261,
    locMode: 'track',
    gsMode: 'track',
  });

  it('shows the ten white scale rings and nav block when LS is enabled and hides them when LS is off', () => {
    const { renderer, host, layer } = mountPfd();
    renderer.render(
      demoState({
        ls: lsWith({ enabled: false, sourceAvailable: false, guidanceVisible: false, locMode: 'off', gsMode: 'off' }),
      }),
    );
    const skeleton = host.innerHTML;
    expect(skeleton).toContain('class="pfd-scale-rings"');
    // LS off: no rings, no nav block, no pointers.
    expect(layer('pfd-ls-scale')).toBe('');
    expect(layer('pfd-nav-info')).toBe('');
    expect(host.layers.get('pfd-nav-info')?.attrs['aria-label']).toBe('');
    expect(layer('pfd-ls-pointers')).toBe('');
    expect(layer('pfd-heading-course')).toBe('');

    // LS enabled but no source (live mode case): the manual scale rings/nav
    // block are visible, while guidance pointers still require a source.
    renderer.render(
      demoState({
        ls: lsWith({ enabled: true, sourceAvailable: false, guidanceVisible: false, locMode: 'off', gsMode: 'off' }),
      }),
    );
    const liveScale = layer('pfd-ls-scale');
    expect(circles(liveScale).filter((circle) => circle.r === '4.5')).toHaveLength(10);
    expect(layer('pfd-nav-info')).not.toBe('');
    expect(layer('pfd-ls-pointers')).toBe('');

    // LS enabled with a source: rings and nav block appear even before
    // guidanceVisible; pointers still depend on guidanceVisible.
    renderer.render(
      demoState({
        ls: lsWith({ enabled: true, sourceAvailable: true, guidanceVisible: false, locMode: 'armed', gsMode: 'armed' }),
      }),
    );
    const scale = layer('pfd-ls-scale');
    expect(circles(scale).filter((circle) => circle.r === '4.5')).toHaveLength(10);
    expect(scale).toContain('<circle cx="571.2" cy="270.5" r="4.5"/>');
    expect(scale).toContain('<circle cx="571.2" cy="586.5" r="4.5"/>');
    expect(scale).toContain('<circle cx="200" cy="687.5" r="4.5"/>');
    expect(scale).toContain('<circle cx="516" cy="687.5" r="4.5"/>');
    expect(layer('pfd-nav-info')).not.toBe('');
    expect(layer('pfd-ls-pointers')).toBe('');
    expect(layer('pfd-heading-course')).toBe('');
  });

  it('draws loc and glide-slope diamonds + yellow bars at zero deviation with the documented geometry', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ headingDeg: 263, ls: guidance }));
    const html = layer('pfd-ls-pointers');
    expect(paths(html)).toHaveLength(2);
    expect(html).toContain('M358.7 672.4 L380.7 688 L358.7 703.6 L336.7 688 Z');
    expect(html).toContain('fill="#ffa0ff" fill-rule="evenodd"');
    expect(html).toContain('<rect x="354.0" y="667" width="8" height="42" fill="#fefe03"/>');
    // GS y is emitted with toFixed(1), hence 429.0 rather than 429.
    expect(html).toContain('M571 406.8 L585.7 429.0 L571 451.2 L556.3 429.0 Z');
    expect(html).toContain('<rect x="555" y="425.1" width="46" height="7.8" fill="#fefe03"/>');
  });

  it('moves diamonds in the fly-to direction with ±1.5 full-scale clamp', () => {
    const { renderer, layer } = mountPfd();
    // Positive localiser deviation = aircraft right of course -> diamond moves LEFT.
    renderer.render(demoState({ ls: { ...guidance, locDeviation: 0.5, gsDeviation: null } }));
    let html = layer('pfd-ls-pointers');
    const xRight = 358.7 - 0.5 * 79;
    expect(html).toContain(`M${xRight.toFixed(1)} 672.4`);
    expect(xRight).toBeLessThan(358.7);
    expect(paths(html)).toHaveLength(1);
    expect(html).not.toContain('M571 406.8');

    renderer.render(demoState({ ls: { ...guidance, locDeviation: -0.5, gsDeviation: null } }));
    html = layer('pfd-ls-pointers');
    expect(html).toContain(`M${(358.7 + 0.5 * 79).toFixed(1)} 672.4`);

    // Positive GS deviation = aircraft above path -> diamond moves DOWN (below centre 429).
    renderer.render(demoState({ ls: { ...guidance, locDeviation: null, gsDeviation: 0.5 } }));
    html = layer('pfd-ls-pointers');
    const yAbovePath = 429 + 0.5 * 79;
    expect(html).toContain(`M571 ${(yAbovePath - 22.2).toFixed(1)} L585.7 ${yAbovePath} L571 ${(yAbovePath + 22.2).toFixed(1)}`);
    expect(yAbovePath).toBeGreaterThan(429);

    renderer.render(demoState({ ls: { ...guidance, locDeviation: 10, gsDeviation: -10 } }));
    html = layer('pfd-ls-pointers');
    expect(html).toContain(`M${(358.7 - 1.5 * 79).toFixed(1)} 672.4`);
    expect(html).toContain(`M571 ${(429 - 1.5 * 79 - 22.2).toFixed(1)}`);

    // Documented normalised full-scale ±1 maps onto the first white ring dots
    // (loc x=279/437, GS y=508/350) and inverts to the fly-to direction.
    renderer.render(demoState({ ls: { ...guidance, locDeviation: 1, gsDeviation: -1 } }));
    html = layer('pfd-ls-pointers');
    expect(html).toContain('M279.7 672.4');
    expect(html).toContain(`M571 ${(429 - 79 - 22.2).toFixed(1)}`);
  });

  it('keeps the yellow reference bars fixed while diamonds move, and centres the live LOC diamond', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(demoState({ ls: { ...guidance, locDeviation: 0.8, gsDeviation: -0.6 } }));
    let html = layer('pfd-ls-pointers');
    expect(paths(html)).toHaveLength(2);
    // Both yellow references stay at the scale centres regardless of deviation.
    expect(html).toContain('<rect x="354.0" y="667" width="8" height="42" fill="#fefe03"/>');
    expect(html).toContain('<rect x="555" y="425.1" width="46" height="7.8" fill="#fefe03"/>');
    const movedLocX = 358.7 - 0.8 * 79;
    const movedGsY = 429 - 0.6 * 79;
    expect(html).toContain(`M${movedLocX.toFixed(1)} 672.4`);
    expect(html).toContain(`M571 ${(movedGsY - 22.2).toFixed(1)}`);
    expect(html).not.toContain('M358.7 672.4');
    // The magenta diamonds carry a small white centre dot.
    expect(circles(html).filter((c) => c.r === '2.7')).toHaveLength(2);

    // Live mode has no lateral deviation source; its LOC diamond and yellow
    // centre bar are deliberately drawn at the centre even when all raw
    // deviations are null.  The G/S diamond is absent when its value is null.
    renderer.render(
      liveState({
        ls: lsWith({
          enabled: true,
          sourceAvailable: true,
          guidanceVisible: true,
          locDeviation: null,
          gsDeviation: null,
          locMode: 'off',
          gsMode: 'off',
        }),
      }),
    );
    html = layer('pfd-ls-pointers');
    expect(paths(html)).toHaveLength(1);
    expect(html).toContain('M358.7 672.4');
    expect(html).toContain('<rect x="354.0" y="667" width="8" height="42" fill="#fefe03"/>');
    expect(circles(html).filter((c) => c.r === '2.7')).toHaveLength(1);
  });

  it('hides pointers when guidance is not visible, but shows the amber ILS reminder when LS is off with an armed/captured approach', () => {
    const { renderer, layer } = mountPfd();
    // LS disabled + approach armed/captured -> amber ILS reminder only.
    renderer.render(
      demoState({
        ls: { ...guidance, enabled: false, guidanceVisible: false, locMode: 'armed', gsMode: 'armed', locDeviation: 0.55, gsDeviation: 0.45 },
      }),
    );
    const reminder = layer('pfd-ls-pointers');
    expect(reminder).toContain('<g class="pfd-alert-blink">');
    expect(texts(reminder)).toEqual([expect.objectContaining({ text: 'ILS', fill: '#ffb000' })]);
    expect(reminder).not.toContain('<path');
    expect(reminder).not.toContain('<rect');

    // LS disabled but no approach mode selected -> nothing.
    renderer.render(demoState({ ls: { ...guidance, enabled: false, locMode: 'off', gsMode: 'off' } }));
    expect(layer('pfd-ls-pointers')).toBe('');

    // LS enabled but no source / guidance -> nothing, even with raw deviations present.
    for (const patch of [
      { sourceAvailable: false, guidanceVisible: false },
      { sourceAvailable: true, guidanceVisible: false },
    ]) {
      renderer.render(demoState({ ls: { ...guidance, ...patch, locDeviation: 0.4, gsDeviation: 0.4 } }));
      expect(layer('pfd-ls-pointers')).toBe('');
    }

    // LS enabled + guidance visible but both deviations null -> no diamonds/yellow bars.
    renderer.render(demoState({ ls: { ...guidance, locDeviation: null, gsDeviation: null } }));
    expect(layer('pfd-ls-pointers')).toBe('');

    // A crafted navigation source with locMode off + LS disabled must not flash ILS.
    renderer.render(
      demoState({ ls: { ...guidance, enabled: false, locMode: 'off', gsMode: 'track' } }),
    );
    expect(texts(layer('pfd-ls-pointers')).map((node) => node.text)).toEqual(['ILS']);
  });

  it('renders the navigation block (ident / frequency / distance) and its aria-label when LS pointers are off but the source is available', () => {
    const { renderer, host, layer } = mountPfd();
    renderer.render(
      demoState({
        headingDeg: 263,
        ls: lsWith({
          enabled: true,
          sourceAvailable: false,
          guidanceVisible: false,
          ident: 'IMNW',
          frequencyMhz: 108.7,
          distanceNm: 7.4,
        }),
      }),
    );
    const nav = layer('pfd-nav-info');
    expect(texts(nav).map((node) => node.text)).toEqual(['IMNW', '108', '70', '7', '4', 'NM']);
    expect(findText(nav, 'IMNW')).toMatchObject({ x: 7, y: 764.3, fill: MAGENTA, size: 36.5 });
    expect(findText(nav, '108')).toMatchObject({ x: 5, y: 796, fill: MAGENTA, size: 37 });
    const freqDot = circles(nav).find((circle) => circle.cy === '793.8')!;
    expect(Number(freqDot.cx)).toBeCloseTo(5 + 3 * 22.2 + 9, 5);
    expect(findText(nav, '70')).toMatchObject({ x: 5 + 3 * 22.2 + 9 + 8.3, y: 796.8, size: 25.5 });
    const distDot = circles(nav).find((circle) => circle.cy === '825')!;
    expect(Number(distDot.cx)).toBeCloseTo(2 + 1 * 22.5 + 7.5, 5);
    expect(findText(nav, '7')).toMatchObject({ x: 2, y: 828, size: 37.5 });
    expect(findText(nav, 'NM')).toMatchObject({ x: 2 + 1 * 22.5 + 7.5 + 8.7 + 15 + 33, y: 828, fill: '#00feff', size: 25 });
    expect(host.layers.get('pfd-nav-info')?.attrs['aria-label']).toBe(
      '导航信息：IMNW，频率 108.70 兆赫，距离 7.4 海里',
    );
  });

  it('falls back to dashes for a missing nav source when LS is enabled with an available source', () => {
    const { renderer, host, layer } = mountPfd();
    renderer.render(demoState({ ls: lsWith({ enabled: true, sourceAvailable: false, guidanceVisible: false }) }));
    const nav = layer('pfd-nav-info');
    expect(texts(nav).map((node) => node.text)).toEqual(['----', '---', '--', '—', '—', 'NM']);
    // Units are only spoken when the value is set.
    expect(host.layers.get('pfd-nav-info')?.attrs['aria-label']).toBe(
      '导航信息：未设置，频率 未设置，距离 未设置',
    );
  });

  it('formats frequency and distance helpers used by the nav block', () => {
    expect(formatFrequency(108.7)).toBe('108.70');
    expect(formatFrequency(Number.NaN)).toBe('---.--');
    expect(formatOffAirportDistance(7.4)).toBe('7.4');
    expect(formatOffAirportDistance(0)).toBe('0.0');
    expect(formatOffAirportDistance(999.96)).toBe('1000.0');
    expect(formatOffAirportDistance(null)).toBe('---');
    expect(formatOffAirportDistance(Number.NaN)).toBe('---');
  });
});

/* ========================================================================== */
/* 6. Scenario (demo) integration through the real renderer                   */
/* ========================================================================== */

describe('demo scenario through PfdRenderer', () => {
  it('renders the initial taxi snapshot according to the reference layout', () => {
    const scenario = new A320Scenario({ selectedAltitudeFt: 5000 });
    const snap = scenario.snapshot();
    expect(snap.mode).toBe('demo');
    expect(snap.altitudeFt).toBe(1000);
    expect(snap.raFt).toBe(0);
    expect(snap.raQuality).toBe('sim');

    const { renderer, host, layer } = mountPfd();
    renderer.render(snap);
    expect(host.dataset.mode).toBe('demo');
    expect(host.attrs['data-ra-quality']).toBe('sim');

    // FMA: CLB/ALT and NAV are blue armed; no thrust mode yet; 1 FD 2 + armed A/THR.
    const fma = layer('pfd-fma');
    expect(texts(fma).map((node) => node.text)).toEqual(['CLB', 'ALT', 'NAV', '1 FD 2', 'A/THR']);
    expect(findText(fma, 'CLB')).toMatchObject({ x: 231, y: 43.5, fill: '#63aaff', opacity: 0.88 });
    expect(findText(fma, 'ALT')).toMatchObject({ x: 231, y: 81, fill: '#63aaff' });
    expect(findText(fma, 'NAV')).toMatchObject({ x: 409.4, y: 43.5, fill: '#63aaff' });
    expect(findText(fma, '1 FD 2').fill).toBe('#ffffff');
    expect(findText(fma, 'A/THR').fill).toBe('#63aaff');

    // Altitude 1000 ft: main "10", drum 40/20/00/80, selected 5000, QNH 1013.
    expect(texts(layer('pfd-alt-main')).map((node) => node.text)).toEqual(['10']);
    expect(texts(layer('pfd-alt-drum')).map((node) => node.text)).toEqual(['40', '20', '00', '80']);
    expect(texts(layer('pfd-selected-altitude')).map((node) => node.text)).toEqual(['5000']);
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['O', 'NH', '1013']);
    // Ground band at airport elevation (1000 ft) sits on the centre line.
    expect(layer('pfd-ground-band')).toContain(`y="${(CY - 3).toFixed(1)}"`);
    // RA 0 is below the 400 ft threshold, so it is amber in demo mode too.
    expect(texts(layer('pfd-ra'))[0]).toMatchObject({ text: '0', fill: '#ffb000' });

    // Speed 0: the three V-speed markers (144/151/155 kt) are far off-window; target bug absent.
    expect(texts(layer('pfd-speed-world')).map((node) => node.text)).toEqual(['0', '20', '40']);
    expect(layer('pfd-speed-markers')).toBe('');
    expect(layer('pfd-speed-target')).toBe('');
  });

  it('de-collides the real F/S + VFE NEXT labels when flaps 2 puts S and VFE at the same 185 kt', () => {
    const scenario = new A320Scenario({ selectedAltitudeFt: 5000 });
    const snap = advanceScenario(
      scenario,
      (s) => {
        const sMarker = s.speedMarkers.find((m) => m.kind === 's');
        const vfeMarker = s.speedMarkers.find((m) => m.kind === 'vfe');
        return (
          s.demo?.flapConfig === 2 &&
          sMarker !== undefined &&
          vfeMarker !== undefined &&
          Math.abs(sMarker.valueKt - vfeMarker.valueKt) < 0.05 &&
          s.speedKt !== null &&
          s.speedKt > 175 &&
          s.speedKt < 200
        );
      },
      { dt: 0.5, maxSeconds: 1600 },
    );
    expect(snap.speedMarkers.find((m) => m.kind === 's')?.valueKt).toBe(185);
    expect(snap.speedMarkers.find((m) => m.kind === 'vfe')?.valueKt).toBe(185);

    const { renderer, layer } = mountPfd();
    renderer.render(snap);
    const html = layer('pfd-speed-markers');
    const labelS = texts(html).find((node) => node.text === 'S')!;
    const labelVfe = texts(html).find((node) => node.text === 'VFE')!;
    expect(labelS).toBeDefined();
    expect(labelVfe).toBeDefined();
    expect(labelVfe.y - labelS.y).toBeGreaterThanOrEqual(17);
    // The leader line for the pushed-down VFE label starts at the raw (unrounded)
    // S/VFE tape y and ends at labelY = labelVfe.y - 5.
    const leader = lines(html).find((ln) => ln.x1 === '118' && ln.x2 === '127');
    expect(leader).toBeDefined();
    expect(Number(leader!.y1)).toBeCloseTo(speedY(185, snap.speedKt!), 6);
    expect(Number(leader!.y2)).toBeCloseTo(labelVfe.y - 5, 6);
  });

  it('shows LS deviation pointers and the CAT3/DUAL FMA when the demo approach is armed with LS on', () => {
    const scenario = new A320Scenario({ selectedAltitudeFt: 5000, lsEnabled: true });
    const snap = advanceScenario(
      scenario,
      (s) =>
        s.ls.sourceAvailable &&
        s.ls.locMode === 'armed' &&
        s.ls.gsMode === 'armed' &&
        s.ls.guidanceVisible &&
        s.ls.locDeviation !== null &&
        s.ls.gsDeviation !== null,
      { dt: 0.5, maxSeconds: 1200 },
    );
    expect(snap.ls.locMode).toBe('armed');
    expect(snap.ls.locDeviation).toBeCloseTo(0.55, 5);
    expect(snap.ls.gsDeviation).toBeCloseTo(0.45, 5);
    expect(snap.ls.catLabel).toBe('CAT3 DUAL');
    expect(snap.ls.dhFt).toBe(100);
    expect(snap.ls.courseDeg).toBe(261);

    const { renderer, host, layer } = mountPfd();
    renderer.render(snap);
    // FMA shows the armed blue LOC/G/S and split CAT3/DUAL, never the DH line on the PFD.
    const fmaTexts = texts(layer('pfd-fma')).map((node) => node.text);
    expect(fmaTexts).toEqual(expect.arrayContaining(['DES', 'G/S', 'NAV', 'LOC', 'CAT3', 'DUAL']));
    expect(fmaTexts).not.toContain('DH 100');
    expect(fmaTexts).not.toContain('DH');
    const locArmed = texts(layer('pfd-fma')).find((node) => node.text === 'LOC')!;
    const gsArmed = texts(layer('pfd-fma')).find((node) => node.text === 'G/S')!;
    expect(locArmed.fill).toBe('#63aaff');
    expect(gsArmed.fill).toBe('#63aaff');

    // Two magenta diamonds + two yellow bars; course pointer visible with LS enabled.
    const pointers = layer('pfd-ls-pointers');
    expect(paths(pointers)).toHaveLength(2);
    expect(pointers.match(/fill="#fefe03"/g) ?? []).toHaveLength(2);
    expect(layer('pfd-heading-course')).not.toBe('');
    expect(host.innerHTML).toContain('class="pfd-scale-rings"');
  });

  it('with LS off hides scales and nav block and replaces pointers with the amber ILS reminder', () => {
    const scenario = new A320Scenario({ selectedAltitudeFt: 5000, lsEnabled: false });
    const snap = advanceScenario(
      scenario,
      (s) => s.ls.sourceAvailable && s.ls.locMode === 'armed' && s.ls.gsMode === 'armed',
      { dt: 0.5, maxSeconds: 1200 },
    );
    expect(snap.ls.enabled).toBe(false);
    expect(snap.ls.guidanceVisible).toBe(false);
    expect(snap.ls.locDeviation).not.toBeNull(); // state keeps the raw guidance source

    const { renderer, host, layer } = mountPfd();
    renderer.render(snap);
    const pointers = layer('pfd-ls-pointers');
    expect(texts(pointers)).toEqual([expect.objectContaining({ text: 'ILS', fill: '#ffb000' })]);
    expect(paths(pointers)).toHaveLength(0);
    expect(rects(pointers)).toHaveLength(0);
    expect(layer('pfd-heading-course')).toBe('');
    // Demo modes keep running even with the LS layer off.
    const fmaTexts = texts(layer('pfd-fma')).map((node) => node.text);
    expect(fmaTexts).toEqual(expect.arrayContaining(['LOC', 'G/S', 'CAT3', 'DUAL']));
    // LS off hides the scales and nav block; the container remains empty.
    const skeleton = host.innerHTML;
    expect(skeleton).toContain('class="pfd-scale-rings"');
    expect(layer('pfd-ls-scale')).toBe('');
    expect(circles(layer('pfd-ls-scale'))).toHaveLength(0);
    expect(layer('pfd-nav-info')).toBe('');
    expect(host.layers.get('pfd-nav-info')?.attrs['aria-label']).toBe('');
  });

  it('renders FULL-flap approach markers without VFE and with VLS/VAPP labels near the tape centre', () => {
    const scenario = new A320Scenario({ selectedAltitudeFt: 5000 });
    const snap = advanceScenario(
      scenario,
      (s) => {
        const kinds = s.speedMarkers.map((m) => m.kind);
        return (
          s.demo?.flapConfig === 4 &&
          s.speedKt !== null &&
          s.speedKt >= 132 &&
          s.speedKt <= 165 &&
          kinds.includes('vapp') &&
          !kinds.includes('vfe')
        );
      },
      { dt: 0.5, maxSeconds: 1400 },
    );
    const kinds = snap.speedMarkers.map((m) => m.kind);
    expect(kinds).toEqual(['vls', 'vmax', 'vapp']);
    expect(snap.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBe(127);
    // FULL flaps: VMAX is capped by the current flap VFE (177.1 kt), not VMO.
    expect(snap.speedMarkers.find((m) => m.kind === 'vmax')?.valueKt).toBe(177.1);
    expect(snap.speedMarkers.find((m) => m.kind === 'vapp')?.valueKt).toBe(135);
    expect(snap.targetSpeedKt).not.toBeNull();

    const { renderer, layer } = mountPfd();
    renderer.render(snap);
    const markerTexts = texts(layer('pfd-speed-markers')).map((node) => node.text);
    // VAPP/VLS are inside the visible marker window for 132..165 kt; VMAX (350 kt) is not.
    expect(markerTexts.sort()).toEqual(['VAPP', 'VLS']);
    const vapp = findText(layer('pfd-speed-markers'), 'VAPP');
    expect(vapp.x).toBe(130);
    expect(vapp.fill).toBe(MAGENTA);
    expect(layer('pfd-speed-markers')).not.toContain('VFE');
  });
});

/* ========================================================================== */
/* 7. Live/demo boundary — source-labelled FMA, no fabricated modes or ILS   */
/* ========================================================================== */

describe('live pipeline → PFD state → renderer: sensor-inferred FMA, FD and LS safety boundary', () => {
  const ALLOWED_LIVE_FMA: Record<number, string[]> = {
    0: ['', 'MAN TOGA', 'THR CLB', 'SPEED', 'GPS LOST', 'GPS ---'],
    1: ['', 'SRS', 'CLB', 'DES', 'ALT*', 'ALT CRZ', 'ALT', 'LAND', 'FLARE', 'GS ---'],
    2: ['', 'RWY', 'RWY TRK', 'HDG', 'ROLL OUT', 'HDG ---'],
    3: ['', 'ALT ---'],
    4: ['AP1', '1 FD 2', 'A/THR', 'RA ---'],
  };

  function assertLiveBoundary(state: PfdState): void {
    expect(state.mode).toBe('live');
    expect(state.fma).toHaveLength(5);
    for (let column = 0; column < 5; column += 1) {
      expect(state.fma[column].map((line) => line.text).every((text) => ALLOWED_LIVE_FMA[column].includes(text))).toBe(
        true,
      );
    }
    if (state.groundSpeedKt !== null) {
      expect(state.flightDirector).not.toBeNull();
      expect(state.flightDirector?.rollDeg).toBe(0);
      expect([0, 2.5, 10, 12, 15]).toContain(state.flightDirector?.pitchDeg);
      expect([150, 209]).toContain(state.targetSpeedKt);
    } else {
      expect(state.flightDirector).toBeNull();
      expect(state.targetSpeedKt).toBeNull();
    }
    expect(state.vdevFt).toBeNull();
    for (const m of state.speedMarkers) {
      expect(['vls', 'vmax', 'vfe', 'vapp']).toContain(m.kind);
    }
    expect(state.ls.sourceAvailable).toBe(false);
    expect(state.ls.guidanceVisible).toBe(false);
    expect(state.ls.locMode).toBe('off');
    expect(state.ls.gsMode).toBe('off');
    expect(state.ls.locDeviation).toBeNull();
    expect(state.ls.gsDeviation).toBeNull();
    expect(state.ls.courseDeg).toBeNull();
    expect(state.ls.catLabel).toBeNull();
    expect(state.ls.dhFt).toBeNull();
  }

  it('shows sensor-inferred SPEED/ALT* with FD and target while inference is active, without inventing AP/CAT/LOC/G/S', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'base'));
    pipeline.setSettings(settingsWith({ lsEnabled: true, selectedAltitudeFt: 12000 }));
    const aglM = 1500 / 3.280839895; // 1500 ft AGL
    for (let t = 0; t <= 6500; t += 500) {
      pipeline.pushGps(gpsFix({ timestampMs: t, ellipsoidAltM: aglM, groundSpeedKt: 180, trackDeg: 90 }));
      pipeline.snapshot(t);
    }
    const state = pipeline.snapshot(6500);
    assertLiveBoundary(state);
    // Inference is active at 180 kt / 1500 ft AGL and contributes only VLS/VFE/VMAX/VAPP markers.
    expect(pipeline.getInferenceState().active).toBe(true);
    expect(pipeline.getInferenceState().flapConfig).toBe(2);
    expect(state.speedMarkers.map((m) => m.kind)).toEqual(['vls', 'vmax', 'vfe', 'vapp']);
    expect(state.speedMarkers.find((m) => m.kind === 'vls')?.valueKt).toBeCloseTo(A320_VLS_KT[2], 5);
    expect(state.speedMarkers.find((m) => m.kind === 'vfe')?.valueKt).toBeCloseTo(A320_VFE_NEXT_KT[2], 5);
    expect(state.speedMarkers.find((m) => m.kind === 'vapp')?.valueKt).toBe(A320_VAPP_KT);
    // FLAPS 2 inferred: VMAX = min(VMO, VFE current configuration) = 200 kt.
    expect(state.speedMarkers.find((m) => m.kind === 'vmax')?.valueKt).toBeCloseTo(200, 5);
    // 1500 ft AGL at constant altitude levels off for 2.5 s (once the V/S
    // regression has a full 2.5 s span), so the presentation layer enters
    // SPEED / ALT*.  It is not tied to the 12 000 ft selected altitude here.
    expect(state.fma.map((column) => column.map((line) => line.text))).toEqual([
      ['SPEED'],
      ['ALT*'],
      ['HDG'],
      [],
      ['AP1', '1 FD 2', 'A/THR'],
    ]);
    expect(state.flightDirector).toEqual({ pitchDeg: 2.5, rollDeg: 0 });
    expect(state.targetSpeedKt).toBe(209);
    expect(state.headingSourceLabel).toBe('TRK');
    expect(state.headingDeg).toBe(90);
    expect(state.altitudeRefLabel).toBe('STD');
    expect(state.altitudeRefValue).toBeNull();
    expect(state.showRa).toBe(true);
    expect(state.raQuality).toBe('coarse');
    // Height remains GPS/DEM MSL in feet (1500 ft here); QNH/STD changes the
    // displayed altimeter reference, not the numeric source.
    expect(state.altitudeFt).toBeCloseTo(1500, 2);
    expect(state.altitudeSourceLabel).toBe('GPS ALT');
    expect(state.speedSourceLabel).toBe('GS GPS');
    expect(state.verticalSpeedSourceLabel).toBe('V/S GPS');
    expect(state.verticalSpeedFpm).toBeCloseTo(0, 5);

    // Render: live FMA carries the inferred modes; LS/course layers stay empty
    // even though the user's LS setting is on; the default reference is STD.
    const { renderer, host, layer } = mountPfd();
    renderer.render(state);
    expect(host.dataset.mode).toBe('live');
    expect(host.attrs['data-ra-quality']).toBe('coarse');
    expect(texts(layer('pfd-fma')).map((node) => node.text)).toEqual([
      'SPEED',
      'ALT*',
      'HDG',
      'AP1',
      '1 FD 2',
      'A/THR',
    ]);
    expect(layer('pfd-ls-pointers')).toBe('');
    expect(layer('pfd-heading-course')).toBe('');
    expect(layer('pfd-vdev')).toBe('');
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['STD']);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：标准气压 STD');
    // Live mode has no guidance source, but LS is enabled: the manual nav
    // block and LS scale rings are visible; guidance pointers stay empty.
    expect(circles(layer('pfd-ls-scale')).filter((circle) => circle.r === '4.5')).toHaveLength(10);
    expect(texts(layer('pfd-nav-info')).map((node) => node.text)).toEqual(['ZGGG 01R', '109', '30', '0', '0', 'NM']);
    expect(layer('pfd-ls-pointers')).toBe('');
    // Speed tape labels come from the inferred markers; VFE next-config at 180 kt is 185.1.
    expect(layer('pfd-speed-markers')).toContain('VFE');
    expect(layer('pfd-speed-target')).not.toBe('');
    expect(layer('pfd-speed-target')).toContain('<path');
    expect(layer('pfd-speed-target')).toContain('#00feff');
    expect(layer('pfd-fma')).toContain('SPEED');
    expect(layer('pfd-fma')).toContain('ALT*');
    expect(layer('pfd-fma')).toContain('1 FD 2');
    expect(layer('pfd-fma')).toContain('A/THR');
    expect(layer('pfd-fma')).not.toContain('RA COARSE');
    // No demo prompt or memo leaks into live state.
    expect(layer('pfd-annunciations')).toBe('');
    expect(layer('pfd-alerts')).toBe('');

    // Turning STD off exposes the formatted QNH (in the selected unit) while
    // the numeric altitude stays the GPS/DEM MSL value.
    pipeline.setSettings(settingsWith({ qnhStd: false, qnhHpa: 1000, qnhUnit: 'inhg' }));
    const qnhState = pipeline.snapshot(6500);
    expect(qnhState.altitudeRefLabel).toBe('QNH');
    expect(qnhState.altitudeRefValue).toBe('29.53');
    expect(qnhState.altitudeFt).toBeCloseTo(1500, 2);
    expect(qnhState.altitudeSourceLabel).toBe('GPS ALT');
    renderer.render(qnhState);
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['O', 'NH', '29.53']);
    expect(host.layers.get('pfd-alt-ref')?.attrs['aria-label']).toBe('高度基准：QNH 29.53');
  });

  it('clears all live numbers and shows amber source flags after GPS loss, without freezing the last frame', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'base'));
    pipeline.setSettings(settingsWith({ lsEnabled: true }));
    const aglM = 1500 / 3.280839895;
    for (let t = 0; t <= 4000; t += 500) {
      pipeline.pushGps(gpsFix({ timestampMs: t, ellipsoidAltM: aglM, groundSpeedKt: 180, trackDeg: 90 }));
      pipeline.snapshot(t);
    }
    const live = pipeline.snapshot(4000);
    expect(live.speedKt).toBe(180);

    const stale = pipeline.snapshot(9001); // > GPS_STALE_MS (5000) after t=4000
    assertLiveBoundary(stale);
    expect(stale.speedKt).toBeNull();
    expect(stale.groundSpeedKt).toBeNull();
    expect(stale.altitudeFt).toBeNull();
    expect(stale.raFt).toBeNull();
    expect(stale.verticalSpeedFpm).toBeNull();
    expect(stale.headingDeg).toBeNull();
    expect(stale.trackDeg).toBeNull();
    expect(stale.showRa).toBe(false);
    expect(stale.speedMarkers).toEqual([]);
    expect(stale.fma.map((column) => column.map((line) => line.text))).toEqual([
      ['GPS LOST'],
      ['GS ---'],
      ['HDG ---'],
      ['ALT ---'],
      ['RA ---'],
    ]);
    for (const column of stale.fma) for (const line of column) expect(line.color).toBe('amber');

    const { renderer, layer } = mountPfd();
    renderer.render(stale);
    // "ALT ---" in column index 3 is likewise normalised into "ALT" / "---".
    expect(texts(layer('pfd-fma')).map((node) => node.text)).toEqual([
      'GPS LOST',
      'GS ---',
      'HDG ---',
      'ALT',
      '---',
      'RA ---',
    ]);
    expect(layer('pfd-speed-world')).toBe('');
    expect(layer('pfd-speed-markers')).toBe('');
    expect(layer('pfd-alt-world')).toBe('');
    expect(layer('pfd-alt-drum')).toBe('');
    expect(texts(layer('pfd-alt-main'))[0]).toMatchObject({ text: '---', fill: '#ffb000' });
    expect(texts(layer('pfd-vsi-world'))[0]).toMatchObject({ text: '---', fill: '#ffb000' });
    expect(layer('pfd-heading-world')).toBe('');
    expect(layer('pfd-ra')).toBe('');
    expect(layer('pfd-ls-pointers')).toBe('');
  });

  it('uses TRK when no magnetic heading exists, MAG only while a calibrated sensor heading is fresh, then returns to TRK', () => {
    const pipeline = new LivePfdPipeline();
    pipeline.setGeo(stubGeo(0, 'base'));
    pipeline.setSettings(settingsWith({ lsEnabled: true }));

    // Calibrate on a level, north-pointing pose (compass heading 90 deg).
    const samples = [0, 100, 200].map((t) => sampleOrientation(t, 90));
    const calibration = calibrateLevel(samples, 200);
    expect(calibration).not.toBeNull();
    pipeline.setCalibration(calibration);
    const sensor = sampleOrientation(4000, 90);
    pipeline.pushOrientation(sensor);

    const aglM = 1500 / 3.280839895;
    pipeline.pushGps(gpsFix({ timestampMs: 4000, ellipsoidAltM: aglM, groundSpeedKt: 160, trackDeg: 45 }));

    // Same GPS sample, before any orientation has been pushed: fallback to TRK 45.
    const beforeSensor = pipeline.snapshot(4000);
    assertLiveBoundary(beforeSensor);
    // (The orientation was already pushed above; build the fallback case with a fresh pipeline.)
    const fallbackPipeline = new LivePfdPipeline();
    fallbackPipeline.setGeo(stubGeo(0, 'base'));
    fallbackPipeline.pushGps(gpsFix({ timestampMs: 0, ellipsoidAltM: aglM, groundSpeedKt: 160, trackDeg: 45 }));
    const fallback = fallbackPipeline.snapshot(0);
    assertLiveBoundary(fallback);
    expect(fallback.headingSourceLabel).toBe('TRK');
    expect(fallback.headingDeg).toBe(45);
    expect(fallback.trackDeg).toBe(45);
    expect(fallback.fma[2].map((line) => line.text)).toEqual(['HDG']);

    // With a fresh calibrated orientation carrying compass heading 90, MAG wins over TRK 45.
    const withMag = pipeline.snapshot(4000);
    assertLiveBoundary(withMag);
    expect(withMag.headingSourceLabel).toBe('MAG');
    expect(withMag.headingDeg).toBeCloseTo(90, 5);
    expect(withMag.trackDeg).toBe(45);
    expect(withMag.fma[2].map((line) => line.text)).toEqual(['HDG']);

    // 3 s after the last orientation sample the sensor is stale (ORIENTATION_STALE_MS=3000):
    // the heading falls back to TRK rather than keeping MAG.
    const afterStale = pipeline.snapshot(7001);
    assertLiveBoundary(afterStale);
    expect(afterStale.headingSourceLabel).toBe('TRK');
    expect(afterStale.headingDeg).toBe(45);
    expect(afterStale.fma[2].map((line) => line.text)).toEqual(['HDG']);

    // GPS loss after that removes heading entirely: HDG --- in amber, never MAG/TRK.
    const noGps = pipeline.snapshot(9500);
    assertLiveBoundary(noGps);
    expect(noGps.headingSourceLabel).toBe('HDG');
    expect(noGps.fma[2].map((line) => line.text)).toEqual(['HDG ---']);
  });

  it('renders stale missing-data columns amber and current inferred modes exactly', () => {
    const { renderer, layer } = mountPfd();
    renderer.render(
      liveState({
        fma: [
          [{ text: 'GPS ---', color: 'amber' }],
          [{ text: 'GS ---', color: 'amber' }],
          [{ text: 'HDG ---', color: 'amber' }],
          [{ text: 'ALT ---', color: 'amber' }],
          [{ text: 'RA ---', color: 'amber' }],
        ],
      }),
    );
    const empty = layer('pfd-fma');
    // Column index 3 splits "ALT ---" into two stacked rows.
    expect(texts(empty).map((node) => node.text)).toEqual(['GPS ---', 'GS ---', 'HDG ---', 'ALT', '---', 'RA ---']);
    for (const node of texts(empty)) expect(node.fill).toBe('#ffb000');

    const magState = {
      ...liveState(),
      headingDeg: 90,
      headingSourceLabel: 'MAG',
      fma: [
        [{ text: 'SPEED', color: 'green' as const, boxed: true }],
        [{ text: 'ALT*', color: 'green' as const, boxed: true }],
        [{ text: 'HDG', color: 'green' as const }],
        [],
        [
          { text: 'AP1', color: 'white' as const },
          { text: '1 FD 2', color: 'white' as const },
          { text: 'A/THR', color: 'white' as const },
        ],
      ] satisfies FmaColumn[],
    };
    renderer.render(magState);
    expect(texts(layer('pfd-fma')).map((node) => node.text)).toEqual([
      'SPEED',
      'ALT*',
      'HDG',
      'AP1',
      '1 FD 2',
      'A/THR',
    ]);
  });

  it('propagates the vertical-speed regression sign into the VSI geometry (climb above centre, descent below)', () => {
    const run = (direction: 1 | -1): PfdState => {
      const pipeline = new LivePfdPipeline();
      pipeline.setGeo(stubGeo(0, 'base'));
      const startM = 500;
      for (let i = 0; i <= 6; i += 1) {
        // 1 m per 0.5 s = ±2 m/s = ±393.7 fpm.
        pipeline.pushGps(
          gpsFix({
            timestampMs: i * 500,
            ellipsoidAltM: startM + direction * i,
            groundSpeedKt: 150,
            trackDeg: 90,
          }),
        );
      }
      return pipeline.snapshot(3000);
    };

    const climbing = run(1);
    expect(climbing.verticalSpeedFpm).toBeGreaterThan(350);
    expect(climbing.verticalSpeedFpm).toBeCloseTo(393.7, 1);
    const descending = run(-1);
    expect(descending.verticalSpeedFpm).toBeLessThan(-350);
    expect(descending.verticalSpeedFpm).toBeCloseTo(-393.7, 1);

    const { renderer, layer } = mountPfd();
    renderer.render(climbing);
    const up = layer('pfd-vsi-world');
    expect(texts(up)[0].text).toBe('04');
    expect(Number(texts(up)[0].y)).toBeLessThan(CY);

    renderer.render(descending);
    const down = layer('pfd-vsi-world');
    expect(texts(down)[0].text).toBe('04'); // sign is carried by position, not a minus glyph
    expect(Number(texts(down)[0].y)).toBeGreaterThan(CY);
  });

  it('inference never emits demo-only markers, target speed, messages or FMA modes', () => {
    const inference = new A320Inference();
    let state = inference.snapshot();
    expect(state.active).toBe(false);
    expect(state.speedMarkers).toEqual([]);
    for (let t = 0; t <= 6000; t += 500) {
      state = inference.update({
        nowMs: t,
        gpsFresh: true,
        groundSpeedKt: 140,
        aglFt: 1200,
        verticalSpeedFpm: -800,
      });
    }
    expect(state.active).toBe(true);
    expect(state.approach).toBe(true);
    expect(state.flapConfig).toBe(4);
    expect(state.speedMarkers.map((m) => m.kind)).toEqual(['vls', 'vmax', 'vapp']);
    expect(vfeNextKt(4)).toBeNull();
    expect(state.speedMarkers.some((m) => ['v1', 'vr', 'v2', 'f', 's', 'greenDot', 'selected'].includes(m.kind))).toBe(false);
    // On the ground / above the AGL window / without fresh data, markers disappear entirely.
    const ground = inference.update({ nowMs: 6500, gpsFresh: true, groundSpeedKt: 20, aglFt: 0, verticalSpeedFpm: 0 });
    expect(ground.active).toBe(false);
    expect(ground.speedMarkers).toEqual([]);
    const high = inference.update({ nowMs: 7500, gpsFresh: true, groundSpeedKt: 140, aglFt: 12000, verticalSpeedFpm: 0 });
    expect(high.active).toBe(false);
    expect(high.speedMarkers).toEqual([]);
    const lost = inference.update({ nowMs: 8000, gpsFresh: false, groundSpeedKt: null, aglFt: null, verticalSpeedFpm: null });
    expect(lost.speedMarkers).toEqual([]);
  });
});

/* ========================================================================== */
/* 8. Renderer cache / mode attributes                                        */
/* ========================================================================== */

describe('PfdRenderer caching and host attributes', () => {
  it('writes each layer once per distinct state and updates host mode / RA quality attributes', () => {
    const { renderer, host, layer } = mountPfd();
    const first = demoState({ altitudeFt: 5000, speedKt: 150, raQuality: 'fine' });
    renderer.render(first);
    const writesAfterFirst = new Map([...host.layers.entries()].map(([id, el]) => [id, el.writes]));
    expect(host.dataset.mode).toBe('demo');
    expect(host.attrs['data-ra-quality']).toBe('fine');
    expect(layer('pfd-alt-main')).toContain('>50<');

    renderer.render({ ...first });
    for (const [id, el] of host.layers.entries()) {
      expect(el.writes).toBe(writesAfterFirst.get(id));
    }

    renderer.render({ ...first, speedKt: 200, raQuality: 'coarse', mode: 'demo' });
    expect(host.layers.get('pfd-speed-world')!.writes).toBe((writesAfterFirst.get('pfd-speed-world') ?? 0) + 1);
    expect(host.attrs['data-ra-quality']).toBe('coarse');

    renderer.render({ ...first, mode: 'live', raQuality: 'coarse' });
    expect(host.dataset.mode).toBe('live');
    expect(texts(layer('pfd-alt-ref')).map((node) => node.text)).toEqual(['GPS', 'ALT']);
  });
});
