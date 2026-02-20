import { clamp, shortestDelta, wrap360 } from '../core/units';
import { A320_VMAX_KT } from '../a320';
import {
  formatOffAirportDistance,
  formatSelectedAltitude,
  headingLabel,
  roundRadioAltitude,
  ticksAround,
  vsiOffsetPx,
} from '../core/display';
import type { FmaColumn, FmaLine, PfdColor, PfdState } from '../types';

/**
 * The SVG geometry in this file deliberately follows the supplied 826x842
 * A320 PFD reference artwork (pfd.png / pfd-reference.png).  Keep the static
 * artwork and coordinates in sync with that reference; only the marked data
 * layers are dynamic.  PFD-internal badges such as DEMO/LIVE or data-source
 * footers are intentionally kept OUTSIDE the SVG by the application shell so
 * the panel itself keeps the reference appearance.
 */

const C: Record<PfdColor, string> = {
  white: '#ffffff',
  green: '#00ff03',
  cyan: '#00feff',
  amber: '#ffb000',
  magenta: '#ffa0ff',
  blue: '#63aaff',
  red: '#ff3a33',
};

const CX = 359;
const CY = 428.5;
const SPEED_PX_PER_KT = 5.2;
const ALT_PX_PER_FT = 0.39;
const HEADING_PX_PER_DEG = 7.9;
const SPEED_BAND_X = 98;
const SPEED_BAND_WIDTH = 16;
const SPEED_TAPE_TOP = 208.5;
const SPEED_TAPE_BOTTOM = 650;
const SPEED_BARBER_DARK = '#030309';
const SPEED_BARBER_RED = '#fd0407';
const SPEED_BARBER_AMBER = '#eb8305';
const PITCH_PX_PER_DEG = 8.4;
// Downward ticks on the 0° horizon line.  They are part of the moving horizon
// group (so they translate with pitch and rotate with roll) and sit behind the
// fixed yellow aircraft reference.  Coordinates are relative to the PFD centre.
// The value under the left bracket is normally hidden by the bracket itself,
// matching the supplied reference artwork.
const HORIZON_TICK_X = [-182.5, -104.5, -26.5, 51.5, 129.5] as const;
const HORIZON_TICK_LENGTH_PX = 9.5;
const SPEED_TOP = 208.5;
const SPEED_BOTTOM = 650;
const HEADING_CENTER_X = 358;
const PFD_FONT_STACK = '"PFD Mono", "Cascadia Mono", Consolas, monospace';
const HORIZON_BALL_RADIUS = 219.6;
const HORIZON_SKY_FILL = '#0596ff';
const HORIZON_EARTH_FILL = '#9a4710';
// The two cap-shaped sky/earth plates that hide the pitch ladder live in the
// rolling frame (they rotate with the bank) but do NOT pitch-translate.  The
// frame-by-frame reference shows the top plate covering from the rim down to
// about 0.72 R with a visible white lower edge, and the earth plate starting
// about 0.76 R below the centre with a visible white upper edge.  Both plates
// span the full ball width: their white edges are straight, rim-to-rim lines
// clipped by the circular attitude window (confirmed by the user against the
// reference; the top edge is a "一" shape, not a narrow/U-shaped cap).
const HORIZON_MASK_TOP_INNER_R = HORIZON_BALL_RADIUS * 0.72;
const HORIZON_MASK_BOTTOM_INNER_R = HORIZON_BALL_RADIUS * 0.76;
const HORIZON_MASK_TOP_HALF_WIDTH = HORIZON_BALL_RADIUS;
const HORIZON_MASK_EDGE = '#ffffff';
const HORIZON_MASK_STROKE_WIDTH = 2.8;

// White localiser / glide-slope deviation scale rings.  These are ILS
// indicators, not part of the attitude-ball artwork: the game shows them only
// with an ILS source displayed, and they disappear when LS is switched off.
const LS_SCALE_POINTS: ReadonlyArray<readonly [number, number]> = [
  [571.2, 270.5],
  [571.2, 349.5],
  [571.2, 428.5],
  [571.2, 507.5],
  [571.2, 586.5],
  [200, 687.5],
  [279, 687.5],
  [358, 687.5],
  [437, 687.5],
  [516, 687.5],
];

const esc = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function speedY(valueKt: number, centerKt: number): number {
  return CY - (valueKt - centerKt) * SPEED_PX_PER_KT;
}

function altitudeY(valueFt: number, centerFt: number): number {
  return CY - (valueFt - centerFt) * ALT_PX_PER_FT;
}

function textNode(
  x: number,
  y: number,
  text: string,
  fill = C.white,
  size = 24,
  weight = 500,
  anchor: 'start' | 'middle' | 'end' = 'start',
  extra = '',
): string {
  return `<text x="${x}" y="${y}" fill="${fill}" font-family='${PFD_FONT_STACK}' font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" ${extra}>${esc(text)}</text>`;
}

function line(x1: number, y1: number, x2: number, y2: number, stroke: string, width: number, extra = ''): string {
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${width}" ${extra}/>`;
}

// ---------------------------------------------------------------------------
// FMA — reference column positions, 30-31 px monospaced type, three rows
// ---------------------------------------------------------------------------

function normaliseFmaColumns(columns: FmaColumn[]): FmaColumn[] {
  const out: FmaColumn[] = [[], [], [], [], []];
  for (let c = 0; c < 5; c += 1) {
    const col = columns[c] ?? [];
    if (c !== 3) {
      out[c] = col.slice(0, 3).map((line) => ({ ...line }));
      continue;
    }
    // The reference artwork shows "CAT3" over "DUAL" in column 4 and does
    // not show the DH/NO DH line inside the PFD.  Split composite labels and
    // omit DH text so the reference panel stays visually faithful.  The demo
    // console and state still carry the full capability/DH information.
    const rows: FmaLine[] = [];
    for (const line of col) {
      const text = line.text.trim();
      if (!text || /^(DH\b|NO\s*DH\b)/i.test(text)) continue;
      if (/\s/.test(text)) {
        for (const word of text.split(/\s+/)) rows.push({ ...line, text: word });
      } else {
        rows.push({ ...line, text });
      }
    }
    out[c] = rows.slice(0, 2);
  }
  return out;
}

function fmaLineWeight(entry: FmaLine): number {
  if (entry.color === 'green') return 380;
  if (entry.color === 'blue') return 450;
  if (entry.color === 'cyan') return 450;
  if (entry.color === 'magenta') return 450;
  if (entry.color === 'red') return 550;
  return 500;
}

function fmaHtml(columns: FmaColumn[]): string {
  const normalized = normaliseFmaColumns(columns);
  // Reference top-left positions of the five columns; row baselines 43.5/81/119.
  const columnX: Array<[number, number, number]> = [
    [37, 37, 37],
    [231, 231, 231],
    [409.4, 409.4, 409.4],
    [577, 578, 577],
    [712.4, 704.1, 713.2],
  ];
  const columnRight = [168, 341, 530, 692, 816];
  const rowBaseline = [43.5, 81, 119];
  const baseSize = [30.5, 30.5, 30.5, 31, 31];
  const parts: string[] = [];
  for (let c = 0; c < 5; c += 1) {
    const col = normalized[c].slice(0, 3);
    col.forEach((entry, row) => {
      const value = entry.text.trim();
      if (!value) return;
      const x = columnX[c][row] ?? columnX[c][0];
      const baseline = rowBaseline[row] ?? rowBaseline[2];
      // Leave a visible gutter before the next separator; long modes (for
      // example "MAN TOGA") shrink slightly rather than touching the divider.
      const maxWidth = columnRight[c] - x - 9;
      const size = Math.max(14, Math.min(baseSize[c], Math.floor((maxWidth / (value.length * 0.6)) * 10) / 10));
      const fill = C[entry.color] ?? C.white;
      const weight = fmaLineWeight(entry);
      if (entry.boxed) {
        const width = value.length * size * 0.6 + 7;
        parts.push(
          `<rect x="${(x - 3).toFixed(1)}" y="${(baseline - size * 0.84).toFixed(1)}" width="${width.toFixed(1)}" height="${(size * 1.02).toFixed(1)}" fill="none" stroke="#ffffff" stroke-width="2"/>`,
        );
      }
      parts.push(
        textNode(x, baseline, value, fill, size, weight, 'start', entry.armed ? 'opacity="0.88"' : ''),
      );
    });
  }
  return parts.join('');
}

// ---------------------------------------------------------------------------
// Airspeed tape — reference artwork, scrolling labels in 10 kt / 20 kt steps
// ---------------------------------------------------------------------------

function speedTicksHtml(state: PfdState): string {
  if (state.speedKt === null) return '';
  const center = state.speedKt;
  const values = ticksAround(center, 46, 10).filter((value) => value >= 0);
  const parts: string[] = [];
  for (const value of values) {
    const y = speedY(value, center);
    if (y < 195 || y > 662) continue;
    parts.push(`<rect x="82.2" y="${(y - 1.5).toFixed(2)}" width="16" height="3" fill="#ffffff"/>`);
    if (Math.round(value) % 20 === 0) {
      parts.push(
        `<text x="11.3" y="${(y + 12.5).toFixed(2)}" fill="#ffffff" font-family='${PFD_FONT_STACK}' font-size="30.2" font-weight="600" letter-spacing="0.65">${esc(String(Math.round(value)))}</text>`,
      );
    }
  }
  return parts.join('');
}

function speedMarkersHtml(state: PfdState): string {
  if (state.speedKt === null) return '';
  const markers = state.speedMarkers
    .filter((marker) => marker.kind !== 'selected' && Number.isFinite(marker.valueKt))
    .map((marker) => ({ ...marker, y: speedY(marker.valueKt, state.speedKt!) }))
    .filter((marker) => marker.y >= 215 && marker.y <= 643)
    .sort((a, b) => a.y - b.y);
  if (markers.length === 0) return '';
  const labelInfo: Record<string, { text: string; color: PfdColor } | null> = {
    v1: null,
    vr: null,
    v2: null,
    vls: { text: 'VLS', color: 'amber' },
    vmax: { text: 'VMAX', color: 'red' },
    vfe: { text: 'VFE', color: 'amber' },
    f: { text: 'F', color: 'green' },
    s: { text: 'S', color: 'green' },
    greenDot: null,
    vapp: { text: 'VAPP', color: 'magenta' },
  };
  const parts: string[] = [];
  for (const marker of markers) {
    // VMAX is drawn as the dynamic red/black overspeed band, not a second
    // filled marker block on the tape.
    if (marker.kind === 'vmax') continue;
    const y = marker.y;
    const color = C[labelInfo[marker.kind]?.color ?? 'white'];
    // A320 speed-bug symbols per the 2026-12-30 reference crop:
    //   V1 = cyan short line + cyan "1" (no "V1" text),
    //   Vr = cyan hollow circle (no label),
    //   V2 = magenta hollow left-pointing triangle (no "V2" text).
    // VAPP retains its filled magenta triangle + label; the fixed yellow speed
    // index and the separate dynamic speed-trend arrow / cyan target-bug
    // layers are untouched.
    if (marker.kind === 'v1') {
      parts.push(line(100.5, y, 116.5, y, C.cyan, 2.8));
      parts.push(textNode(124, y + 8, '1', C.cyan, 25, 600, 'middle'));
    } else if (marker.kind === 'vr') {
      parts.push(
        `<circle cx="105" cy="${y.toFixed(1)}" r="5" fill="none" stroke="${C.cyan}" stroke-width="2.6"/>`,
      );
    } else if (marker.kind === 'v2') {
      parts.push(
        `<path d="M102 ${y.toFixed(1)} L118.5 ${(y - 7).toFixed(1)} L118.5 ${(y + 7).toFixed(1)} Z" fill="none" stroke="${C.magenta}" stroke-width="2.6" stroke-linejoin="miter"/>`,
      );
    } else if (marker.kind === 'vapp') {
      parts.push(`<path d="M101 ${y.toFixed(1)} L115 ${(y - 6.5).toFixed(1)} L115 ${(y + 6.5).toFixed(1)} Z" fill="${color}"/>`);
    } else if (marker.kind === 'greenDot') {
      parts.push(`<circle cx="109" cy="${y.toFixed(1)}" r="4.3" fill="none" stroke="${C.green}" stroke-width="2.6"/>`);
    } else if (marker.kind === 'vfe') {
      parts.push(`<rect x="100" y="${(y - 3).toFixed(1)}" width="16" height="6" fill="${color}"/>`);
    } else if (marker.kind === 'vls') {
      parts.push(line(100, y, 116, y, color, 3));
    } else {
      parts.push(line(100, y, 116, y, color, 2.5));
    }
  }
  const labels = markers
    .map((marker) => ({ ...marker, info: labelInfo[marker.kind] }))
    .filter((marker) => marker.kind !== 'vmax' && marker.info !== null)
    .sort((a, b) => a.y - b.y);
  // First pass: push labels downwards from their marker positions.  If that
  // would overflow the bottom of the tape, a second pass packs them upwards
  // from the bottom edge so several low markers never share one baseline.
  const labelPositions: number[] = [];
  let cursor = -Infinity;
  for (const label of labels) {
    const labelY = Math.max(label.y, cursor + 17, 215);
    labelPositions.push(labelY);
    cursor = labelY;
  }
  if (cursor > 638) {
    cursor = 638;
    for (let index = labels.length - 1; index >= 0; index -= 1) {
      const labelY = Math.max(215, Math.min(labelPositions[index], cursor));
      labelPositions[index] = labelY;
      cursor = labelY - 17;
    }
  }
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index];
    const info = label.info as { text: string; color: PfdColor };
    const labelY = labelPositions[index];
    const color = C[info.color];
    parts.push(textNode(130, labelY + 5, info.text, color, 14, 600, 'start'));
    if (Math.abs(labelY - label.y) > 1.5) parts.push(line(118, label.y, 127, labelY, color, 1.2));
  }
  return parts.join('');
}

function speedTargetHtml(state: PfdState): string {
  if (state.speedKt === null) return '';
  let target = state.targetSpeedKt;
  if (target === null) {
    const marker = state.speedMarkers.find((m) => m.kind === 'selected');
    target = marker ? marker.valueKt : null;
  }
  if (target === null || !Number.isFinite(target)) return '';
  const y = speedY(target, state.speedKt);
  // A32NX-style target bug: a small hollow cyan quad immediately to the right
  // of the tape, NOT a large triangle spanning the tape like the magenta V2
  // bug.  Left edge x≈99.4 (just outside the tape border at 98.7), tapered to
  // the left; right base at 127.3.  This keeps the target bug visually distinct
  // from the V2 marker and avoids the "two V2 triangles" overlap.
  const leftX = 99.4;
  const rightX = 127.3;
  const leftHalf = 5.6;
  const rightHalf = 15.7;
  return `<path d="M${leftX} ${(y + leftHalf).toFixed(2)} L${rightX} ${(y + rightHalf).toFixed(2)} L${rightX} ${(y - rightHalf).toFixed(2)} L${leftX} ${(y - leftHalf).toFixed(2)} Z" fill="none" stroke="${C.cyan}" stroke-width="3" stroke-linejoin="round"/>`;
}

/**
 * Yellow A320 speed-trend arrow.  It starts at the current-speed index
 * (tape centre) and points toward the predicted speed 10 s ahead; the arrow
 * length and direction follow `state.speedTrendKt` on every state update.
 * Hidden when no reliable trend is available or the trend is below 1 kt.
 */
function speedTrendHtml(state: PfdState): string {
  if (state.speedKt === null || state.speedTrendKt === null) return '';
  if (!Number.isFinite(state.speedTrendKt)) return '';
  const trend = clamp(state.speedTrendKt, -40, 40);
  if (Math.abs(trend) < 1) return '';
  const x = 80.2;
  const yTip = CY - trend * SPEED_PX_PER_KT;
  const direction = trend > 0 ? 1 : -1;
  const head = 4.2;
  const wing = 3.4;
  return (
    `<line x1="${x}" y1="${CY}" x2="${x}" y2="${yTip.toFixed(2)}" stroke="#fefe03" stroke-width="3" stroke-linecap="round"/>` +
    `<path d="M${(x - wing).toFixed(2)} ${(yTip + direction * head).toFixed(2)} L${x.toFixed(2)} ${yTip.toFixed(2)} L${(x + wing).toFixed(2)} ${(yTip + direction * head).toFixed(2)}" fill="none" stroke="#fefe03" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`
  );
}

/**
 * A red/black or amber/black barber-pole strip anchored to a defined speed.
 * `above` fills from the boundary up to the top of the speed tape (VMAX);
 * `below` fills from the boundary down to the bottom (low-speed protection).
 * Only the clipped intersection is emitted, so the band moves with the speed
 * definition and disappears when its boundary is off-scale.
 */
function barberBandHtml(boundaryY: number, direction: 'above' | 'below', color: string): string {
  const top = direction === 'above' ? SPEED_TAPE_TOP : Math.max(SPEED_TAPE_TOP, boundaryY);
  const bottom = direction === 'above' ? Math.min(SPEED_TAPE_BOTTOM, boundaryY) : SPEED_TAPE_BOTTOM;
  if (!(bottom - top > 1)) return '';
  const parts = [
    `<rect x="${SPEED_BAND_X}" y="${top.toFixed(1)}" width="${SPEED_BAND_WIDTH}" height="${(bottom - top).toFixed(1)}" fill="${SPEED_BARBER_DARK}"/>`,
  ];
  const period = 26;
  const bar = 14;
  const kStart =
    direction === 'above'
      ? Math.max(0, Math.floor((boundaryY - bar - bottom) / period) + 1)
      : Math.max(0, Math.floor((top - bar - boundaryY) / period) + 1);
  const kEnd =
    direction === 'above'
      ? Math.ceil((boundaryY - top) / period) - 1
      : Math.ceil((bottom - boundaryY) / period) - 1;
  for (let k = kStart; k <= kEnd; k += 1) {
    const blockTop = direction === 'above' ? boundaryY - k * period - bar : boundaryY + k * period;
    const blockBottom = blockTop + bar;
    const y = Math.max(blockTop, top);
    const end = Math.min(blockBottom, bottom);
    if (end - y > 0.5) {
      parts.push(
        `<rect x="${SPEED_BAND_X}" y="${y.toFixed(1)}" width="${SPEED_BAND_WIDTH}" height="${(end - y).toFixed(1)}" fill="${color}"/>`,
      );
    }
  }
  return parts.join('');
}

/**
 * A320-style speed envelope:
 * - the red/black barber pole is anchored to the defined VMAX, which is
 *   min(VMO, current flap VFE) in the A320 model: 350.1 kt clean, then
 *   230 / 200 / 185.1 / 177.1 kt as flaps 1/2/3/4 are inferred.  When the
 *   inference supplies no marker the VMO definition 350.1 kt is still shown;
 * - the amber/black low-speed protection band follows the inferred VLS when
 *   the configuration inference provides one (no static tape-end texture).
 *   VLS is 185.6 / 143.1 / 139.7 / 133.2 / 129.7 kt for configs 0..4.
 * Alpha-protection/stall-warning speeds are not available in this app, so the
 * low-speed band is anchored to VLS and extends to the tape bottom rather than
 * ending at a separately modelled VAlphaProt; this is a non-certified
 * simplification.
 */
function speedEnvelopeHtml(state: PfdState): string {
  if (state.speedKt === null) return '';
  const vmax =
    state.speedMarkers.find((marker) => marker.kind === 'vmax')?.valueKt ?? A320_VMAX_KT;
  const vls = state.speedMarkers.find((marker) => marker.kind === 'vls')?.valueKt ?? null;
  const parts: string[] = [];
  if (Number.isFinite(vmax)) {
    const y = speedY(vmax, state.speedKt);
    if (y > SPEED_TAPE_TOP) parts.push(barberBandHtml(y, 'above', SPEED_BARBER_RED));
  }
  if (vls !== null && Number.isFinite(vls)) {
    const y = speedY(vls, state.speedKt);
    if (y < SPEED_TAPE_BOTTOM) parts.push(barberBandHtml(y, 'below', SPEED_BARBER_AMBER));
  }
  return parts.join('');
}

// ---------------------------------------------------------------------------
// Attitude — fixed reference artwork plus dynamic horizon, ladder and FD
// ---------------------------------------------------------------------------

function horizonHtml(state: PfdState): string {
  if (state.pitchDeg === null || state.rollDeg === null) return '';
  const pitch = clamp(state.pitchDeg, -45, 45);
  const roll = clamp(state.rollDeg, -80, 80);
  const parts: string[] = [
    `<rect x="-700" y="-1000" width="1400" height="1000" fill="${HORIZON_SKY_FILL}"/>`,
    `<rect x="-700" y="0" width="1400" height="1000" fill="${HORIZON_EARTH_FILL}"/>`,
  ];
  for (let angle = -40; angle <= 40.001; angle += 2.5) {
    if (Math.abs(angle) < 0.01) continue;
    const y = -angle * PITCH_PX_PER_DEG;
    const abs = Math.abs(angle);
    const isTen = Math.abs(abs % 10) < 0.01;
    const isFive = Math.abs(abs % 5) < 0.01;
    const isPitchLimit = Math.abs(angle - 30) < 0.01 || Math.abs(angle + 15) < 0.01;
    if (isTen || isFive) {
      // In the game all 10-degree ladder bars have the same width (only the
      // labels mark 10/20/30/40).  5-degree lines use half that width.
      const half = isTen ? 50 : 25;
      parts.push(line(-half, y, half, y, '#ffffff', isTen ? 2.8 : 2.4));
      if (isTen) {
        // Labels sit symmetrically outside the 10-degree bar ends.
        parts.push(textNode(-86, y + 8, String(abs), '#ffffff', 28, 400, 'middle'));
        parts.push(textNode(86, y + 8, String(abs), '#ffffff', 28, 400, 'middle'));
      }
    } else {
      // 2.5-degree intermediate marks are single centred dashes in the game.
      parts.push(line(-12, y, 12, y, '#ffffff', 2));
    }
    if (isPitchLimit) {
      // Green pitch-limit "=" marks at +30° and -15°.  At -15° they sit just
      // outside the 5-degree line ends; at +30° they sit inside the ends of
      // the 10-degree line (reference coordinates ±[25..48]).
      for (const x of [-48, 25]) {
        parts.push(
          `<rect x="${x}" y="${(y - 5.2).toFixed(2)}" width="23" height="3" fill="${C.green}"/>`,
          `<rect x="${x}" y="${(y + 2.2).toFixed(2)}" width="23" height="3" fill="${C.green}"/>`,
        );
      }
    }
  }
  parts.push(line(-500, 0, 500, 0, '#ffffff', 3.3));
  for (const tickX of HORIZON_TICK_X) {
    parts.push(
      line(tickX, 0, tickX, HORIZON_TICK_LENGTH_PX, '#ffffff', 2.7, 'data-horizon-tick="true"'),
    );
  }
  const pitchPx = pitch * PITCH_PX_PER_DEG;
  // These two filled caps sit in the ROLLING frame, not the pitch frame: the
  // outer group already applies the pitch translation, so counter-translate
  // them by the same amount.  They therefore rotate with bank but stay at the
  // local top/bottom while the ladder slides behind them with pitch.  The top
  // sky cap hides ladder lines beneath the (horizon-attached) moving bank
  // pointer; the earth cap hides them beneath the RA readout.
  const topMask = `<rect class="pfd-horizon-mask" data-horizon-mask="top" x="${(-HORIZON_MASK_TOP_HALF_WIDTH).toFixed(1)}" y="${(-HORIZON_BALL_RADIUS - pitchPx).toFixed(1)}" width="${(HORIZON_MASK_TOP_HALF_WIDTH * 2).toFixed(1)}" height="${(HORIZON_BALL_RADIUS - HORIZON_MASK_TOP_INNER_R).toFixed(1)}" fill="${HORIZON_SKY_FILL}" stroke="${HORIZON_MASK_EDGE}" stroke-width="${HORIZON_MASK_STROKE_WIDTH}"/>`;
  const bottomMask = `<rect class="pfd-horizon-mask" data-horizon-mask="bottom" x="${(-HORIZON_BALL_RADIUS).toFixed(1)}" y="${(HORIZON_MASK_BOTTOM_INNER_R - pitchPx).toFixed(1)}" width="${(HORIZON_BALL_RADIUS * 2).toFixed(1)}" height="${(HORIZON_BALL_RADIUS - HORIZON_MASK_BOTTOM_INNER_R).toFixed(1)}" fill="${HORIZON_EARTH_FILL}" stroke="${HORIZON_MASK_EDGE}" stroke-width="${HORIZON_MASK_STROKE_WIDTH}"/>`;
  return `<g transform="translate(${CX} ${CY}) rotate(${(-roll).toFixed(2)}) translate(0 ${pitchPx.toFixed(2)})">${parts.join('')}${topMask}${bottomMask}</g>`;
}

function flightDirectorHtml(state: PfdState): string {
  if (state.flightDirector === null || state.pitchDeg === null || state.rollDeg === null) return '';
  const rollDelta = state.flightDirector.rollDeg - state.rollDeg;
  const pitchDelta = state.flightDirector.pitchDeg - state.pitchDeg;
  // Reference centre positions: vertical green bar at x=358 (y 326.5..531),
  // horizontal green bar at y=428.8 (x 258..459).  Bars move in the direction
  // of the flight-director command and are clipped with the attitude ball.
  const dx = clamp(rollDelta * 2.2, -80, 80);
  const dy = clamp(-pitchDelta * 3.2, -80, 80);
  const x = 358 + dx;
  const y = 428.8 + dy;
  return [
    line(x, 326.5, x, 531, C.green, 4.2, 'stroke-linecap="butt"'),
    line(258, y, 459, y, C.green, 4.2, 'stroke-linecap="butt"'),
  ].join('');
}

function raHtml(state: PfdState): string {
  if (!state.showRa || state.raFt === null) return '';
  const value = roundRadioAltitude(state.raFt);
  // Real/game PFD rule: radio altitude is green above 400 ft and amber below
  // 400 ft (e.g. 410 green, 390 amber).  Display quantization follows the
  // native three bands: >50 ft nearest 10, 10..50 nearest 5, ≤10 nearest 1.
  // Coarse-DEM provenance is carried by the pipeline's raQuality/messages and
  // the hidden diagnostics, not by the game-style FMA.
  const fill = value < 400 ? C.amber : C.green;
  const roll = state.rollDeg === null ? 0 : clamp(state.rollDeg, -80, 80);
  // The RA readout is attached to the rolling horizon ball: it tilts and shifts
  // sideways around the ball centre with bank (right bank -> text moves right
  // and rotates counter-clockwise).  It is not pitch-translated.
  return `<g transform="rotate(${(-roll).toFixed(2)} ${CX} ${CY})">${textNode(CX, 637, String(value), fill, 37, 510, 'middle')}</g>`;
}

function attitudeFlagHtml(state: PfdState): string {
  if (state.pitchDeg !== null && state.rollDeg !== null) return '';
  const reason =
    state.attitudeState === 'uncalibrated'
      ? 'UNCAL · 校准水平面'
      : state.attitudeState === 'stale'
        ? 'STALE'
        : 'NO DATA';
  return [
    `<rect x="253" y="399" width="212" height="60" rx="3" fill="#000000" opacity="0.9" stroke="${C.amber}" stroke-width="2.2"/>`,
    textNode(CX, 427, 'ATT', C.amber, 28, 600, 'middle'),
    textNode(CX, 449, reason, '#f1d18a', 14, 500, 'middle'),
  ].join('');
}

function lsPointersHtml(state: PfdState): string {
  const ls = state.ls;
  if (ls.sourceAvailable && !ls.enabled && (ls.locMode !== 'off' || ls.gsMode !== 'off')) {
    // Aerofly's A320 tutorial (and the user's step table) note an amber ILS
    // reminder when an approach is armed/captured but the LS display is off.
    return `<g class="pfd-alert-blink">${textNode(506, 612, 'ILS', C.amber, 25, 600, 'middle')}</g>`;
  }
  if (!(ls.enabled && ls.sourceAvailable && ls.guidanceVisible)) return '';
  const parts: string[] = [];
  const locDiamond = (x: number): string =>
    `<path d="M${x.toFixed(1)} 672.4 L${(x + 22).toFixed(1)} 688 L${x.toFixed(1)} 703.6 L${(x - 22).toFixed(1)} 688 Z M${x.toFixed(1)} 676.2 L${(x + 16.8).toFixed(1)} 688 L${x.toFixed(1)} 699.8 L${(x - 16.8).toFixed(1)} 688 Z" fill="${C.magenta}" fill-rule="evenodd"/>` +
    `<circle cx="${x.toFixed(1)}" cy="688" r="2.7" fill="#ffffff"/>`;
  const gsDiamond = (y: number): string =>
    `<path d="M571 ${(y - 22.2).toFixed(1)} L585.7 ${y.toFixed(1)} L571 ${(y + 22.2).toFixed(1)} L556.3 ${y.toFixed(1)} Z M571 ${(y - 17.3).toFixed(1)} L580.3 ${y.toFixed(1)} L571 ${(y + 17.3).toFixed(1)} L561.7 ${y.toFixed(1)} Z" fill="${C.magenta}" fill-rule="evenodd"/>` +
    `<circle cx="571" cy="${y.toFixed(1)}" r="2.7" fill="#ffffff"/>`;

  // Fixed yellow reference bars sit at the centre of each deviation scale.
  // Only the magenta diamonds move; in live mode there is no lateral source,
  // so the LOC diamond below the ball is deliberately kept at centre.
  const hasLoc = ls.locDeviation !== null && Number.isFinite(ls.locDeviation);
  const showLoc = hasLoc || state.mode === 'live';
  if (showLoc) {
    const x = hasLoc ? 358.7 - clamp(ls.locDeviation!, -1.5, 1.5) * 79 : 358.7;
    parts.push(`<rect x="354.0" y="667" width="8" height="42" fill="#fefe03"/>`);
    parts.push(locDiamond(x));
  }
  if (ls.gsDeviation !== null && Number.isFinite(ls.gsDeviation)) {
    parts.push(`<rect x="555" y="425.1" width="46" height="7.8" fill="#fefe03"/>`);
    const y = 429 + clamp(ls.gsDeviation, -1.5, 1.5) * 79;
    parts.push(gsDiamond(y));
  }
  return parts.join('');
}

function alertsHtml(state: PfdState): string {
  // Only the terrain alert owns the red PULL UP overlay; data-source errors
  // are shown as flags/status rows rather than as aircraft warnings.
  const warning = state.messages.find((m) => m.id === 'pull-up' || (m.tone === 'warning' && /^pull up$/i.test(m.text)));
  const caution = state.messages.find((m) => m.id === 'sink-rate' || m.id === 'sink_rate');
  if (warning) {
    return [
      `<g class="pfd-alert-blink">`,
      `<rect x="248" y="548" width="222" height="52" rx="3" fill="#050507" opacity="0.92" stroke="${C.red}" stroke-width="3"/>`,
      textNode(CX, 585, warning.text, C.red, 34, 600, 'middle'),
      `</g>`,
      // GPWS PULL UP arrow at the bottom of the attitude ball.  The compact
      // in-app PFD also keeps the red PULL UP box because this build has no
      // separate glareshield push-to-light; the arrow itself is steady, while
      // the text box flashes.
      `<path id="pfd-gpws-arrow" d="M359 586 L378 616 H340 Z" fill="none" stroke="#ff5a1e" stroke-width="4" stroke-linejoin="miter"/>`,
    ].join('');
  }
  if (caution) {
    return [
      `<g class="pfd-alert-blink">`,
      `<rect x="277" y="553" width="164" height="42" rx="3" fill="#050507" opacity="0.92" stroke="${C.amber}" stroke-width="2.4"/>`,
      textNode(CX, 581, caution.text, C.amber, 24, 600, 'middle'),
      `</g>`,
    ].join('');
  }
  return '';
}

/**
 * White non-standard-approach / thrust-lever prompts from the demo state.
 * They are deliberately transient overlays: at the supplied PFD reference
 * state (stabilised approach) none are present.  In the A320 tutorial the
 * thrust-lever prompt is a flashing white "LVR CLB"; DECELERATE / MORE DRAG
 * are steady white memo texts.  Positioned in the FMA thrust column / upper
 * attitude field so they never replace a mode or the aircraft symbol.
 */
function fmaWithPrompts(state: PfdState): string {
  const parts = [fmaHtml(state.fma)];
  const lvr = state.messages.find((message) => message.id === 'lvr-clb');
  if (lvr) {
    parts.push(`<g class="pfd-alert-blink">${textNode(37, 81.5, lvr.text || 'LVR CLB', C.white, 26, 600, 'start')}</g>`);
  }
  return parts.join('');
}

function pfdAnnunciationsHtml(state: PfdState): string {
  const memo = state.messages.find((message) => message.id === 'decelerate' || message.id === 'more-drag');
  if (!memo) return '';
  const label = memo.text || (memo.id === 'more-drag' ? 'MORE DRAG' : 'DECELERATE');
  return textNode(
    CX,
    318,
    label,
    '#ffffff',
    27,
    600,
    'middle',
    'stroke="#000000" stroke-width="5" paint-order="stroke"',
  );
}

// ---------------------------------------------------------------------------
// Altitude tape, rolling drum and reference readout frames
// ---------------------------------------------------------------------------

function altitudeTicksHtml(state: PfdState): string {
  if (state.altitudeFt === null) return '';
  const center = clamp(state.altitudeFt, 0, 99980);
  const parts: string[] = [];
  for (const value of ticksAround(center, 570, 100)) {
    if (value < 0 || value > 99980) continue;
    const y = altitudeY(value, center);
    if (y < 195 || y > 662) continue;
    parts.push(`<rect x="669.4" y="${(y - 1.5).toFixed(2)}" width="12.2" height="3" fill="#ffffff"/>`);
    if (Math.round(value) % 500 === 0) {
      const label = String(Math.round(value / 100)).padStart(3, '0');
      parts.push(
        `<path d="M602.2 ${(y - 3.7).toFixed(1)} L610.2 ${(y + 1.4).toFixed(1)} L602.2 ${(y + 6.5).toFixed(1)}" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="butt" stroke-linejoin="miter"/>`,
      );
      parts.push(
        `<text x="613" y="${(y + 13.5).toFixed(2)}" fill="#ffffff" font-family='${PFD_FONT_STACK}' font-size="30.2" font-weight="500" text-anchor="start">${label}</text>`,
      );
    }
  }
  return parts.join('');
}

// The two-digit drum is a mechanical wheel, not four independently rounded
// labels.  One 20 ft pitch of altitude moves the wheel by one row pitch; a
// hundred feet therefore advances it through five 20 ft digits (00/20/40/60/80)
// and carries into the hundred-foot main digits at the 00 crossing.  Keeping
// the fractional row position is what makes the wheel roll smoothly with GPS
// altitude instead of snapping every 20 ft.
const ALT_DRUM_CENTER_Y = 445.2;
const ALT_DRUM_ROW_STEP = 24.4;
const ALT_DRUM_CLIP_TOP = 393.2;
const ALT_DRUM_CLIP_BOTTOM = 464.8;
// Digits rise above their baseline; include a row whose baseline is just below
// the window so the top of that glyph can still appear inside the clip.
const ALT_DRUM_GLYPH_ASCENT = 18;

function altitudeDrumHtml(state: PfdState): string {
  if (state.altitudeFt === null) return '';
  const altitude = clamp(state.altitudeFt, 0, 99980);
  const phase = (altitude % 100) / 20;
  const anchor = Math.floor(phase);
  const parts: string[] = [];
  // Six candidate rows cover the window for every fractional phase; rows
  // outside the visor are omitted so only visible digits enter the DOM.
  for (let k = anchor + 3; k >= anchor - 2; k -= 1) {
    const y = ALT_DRUM_CENTER_Y - (k - phase) * ALT_DRUM_ROW_STEP;
    if (y < ALT_DRUM_CLIP_TOP || y > ALT_DRUM_CLIP_BOTTOM + ALT_DRUM_GLYPH_ASCENT) continue;
    const value = ((k * 20) % 100 + 100) % 100;
    parts.push(
      `<text x="689.7" y="${y.toFixed(2)}" fill="#00ff03" font-family='${PFD_FONT_STACK}' font-size="24.5" font-weight="400">${String(value).padStart(2, '0')}</text>`,
    );
  }
  return parts.join('');
}

const ALT_MAIN_BASELINE_Y = 441.6;
const ALT_MAIN_ROLL_WINDOW_FT = 20;

function altitudeMainHtml(state: PfdState): string {
  if (state.altitudeFt === null) {
    return textNode(642, ALT_MAIN_BASELINE_Y, '---', C.amber, 30, 500, 'middle');
  }
  // The hundreds digit(s) are also drums when a carry occurs: during the last
  // 20 ft before a digit's place boundary, the current digit rolls down and
  // the next digit rolls in from above.  For example 150 -> 151 rolls only the
  // last main digit at 15080..15100, while 999 -> 1000 rolls every digit at
  // its place boundary.  This matches the reference video's carry frames.
  const altitude = clamp(state.altitudeFt, 0, 99980);
  const main = String(Math.floor(altitude / 100));
  // A new leading digit can be rolling in/out while the integer main text still
  // has one fewer digit (e.g. 999 ft around the 1000 ft carry).  Include that
  // leading wheel during its roll window so descending 1000 -> 999 does not
  // drop the leading "1" and briefly show "0" instead of the "10 -> 9" roll.
  const nextPlace = 100 * 10 ** main.length;
  const leadingRoll = clamp(
    ((altitude % nextPlace) - (nextPlace - ALT_MAIN_ROLL_WINDOW_FT)) / ALT_MAIN_ROLL_WINDOW_FT,
    0,
    1,
  );
  const digitCount = main.length + (leadingRoll > 0 ? 1 : 0);
  const size = digitCount >= 3 ? 32 : 38;
  const startX = 683.4 - digitCount * size * 0.6;
  const places = Array.from({ length: digitCount }, (_, index) => 100 * 10 ** (digitCount - 1 - index));
  const rolls = places.map((place) =>
    clamp(((altitude % place) - (place - ALT_MAIN_ROLL_WINDOW_FT)) / ALT_MAIN_ROLL_WINDOW_FT, 0, 1),
  );
  if (rolls.every((roll) => roll <= 0)) {
    return textNode(startX, ALT_MAIN_BASELINE_Y, main, C.green, size, 450, 'start');
  }
  // During a carry render each main digit as its own wheel so only the
  // digits whose place boundary is actually being crossed move.
  const rowStep = size;
  const parts: string[] = [];
  for (let index = 0; index < digitCount; index += 1) {
    const x = startX + index * size * 0.6;
    const roll = rolls[index];
    const digit = String(Math.floor(altitude / places[index]) % 10);
    if (roll <= 0) {
      parts.push(textNode(x, ALT_MAIN_BASELINE_Y, digit, C.green, size, 450, 'start'));
      continue;
    }
    parts.push(
      textNode(x, ALT_MAIN_BASELINE_Y + roll * rowStep, digit, C.green, size, 450, 'start'),
      textNode(
        x,
        ALT_MAIN_BASELINE_Y - (1 - roll) * rowStep,
        String((Number(digit) + 1) % 10),
        C.green,
        size,
        450,
        'start',
      ),
    );
  }
  return parts.join('');
}

// Half-height of the altitude window inside which the selected-altitude
// target is drawn as a moving cyan bracket on the tape.  Keeping the target
// centre this far from the tape centre leaves room for the 34 px bracket
// half-height inside the alt window frame (y 207.5..652.8).
const ALT_TARGET_VISIBLE_HALF_RANGE = 180;

function altitudeSelectedHtml(state: PfdState): string {
  if (state.selectedAltitudeFt === null) return '';
  const text = formatSelectedAltitude(state.selectedAltitudeFt);
  const size = text.length >= 5 ? 27.5 : 31.6;
  // Without a current altitude the target can only park at the top.
  if (state.altitudeFt === null) {
    return textNode(631, 202.2, text, C.cyan, size, 460, 'start', 'letter-spacing="-0.5"');
  }
  const targetY = altitudeY(state.selectedAltitudeFt, state.altitudeFt);
  const offset = targetY - CY;
  if (offset < -ALT_TARGET_VISIBLE_HALF_RANGE) {
    return textNode(631, 202.2, text, C.cyan, size, 460, 'start', 'letter-spacing="-0.5"');
  }
  if (offset > ALT_TARGET_VISIBLE_HALF_RANGE) {
    return textNode(631, 678, text, C.cyan, size, 460, 'start', 'letter-spacing="-0.5"');
  }
  // Selected altitude is inside the visible tape: draw the moving cyan
  // bracket + cyan number (with black backing) at the target scale position.
  // This is the "altitude bug" that scrolls with the tape; it is rendered
  // before the readout frames/digits so the current-altitude window covers it
  // when the target equals the current altitude.
  const y = targetY;
  // FBW A32NX selected-altitude symbol, mapped from its altitude tape
  // (13.096 units wide at x=117.754) onto this 68 px wide tape at x=613.5.
  // It is deliberately tall and narrow and extends left of the tape/readout
  // window (x≈603), so its left side stays visible while the target is near or
  // behind the current-altitude readout — matching the A320/FBW glyph.
  const bracket = [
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
  return [
    `<rect x="613.5" y="${(y - 15.7).toFixed(1)}" width="99.4" height="31.3" fill="#000000"/>`,
    `<path d="${bracket}" fill="none" stroke="${C.cyan}" stroke-width="2.6" stroke-linejoin="miter"/>`,
    textNode(616, y + 11.6, text, C.cyan, size, 460, 'start', 'letter-spacing="-0.5"'),
  ].join('');
}

function altitudeRefHtml(state: PfdState): string {
  if (state.altitudeRefLabel === 'STD') {
    return textNode(616.5, 727.1, 'STD', C.white, 31, 500, 'start', 'letter-spacing="1.1"');
  }
  if (state.altitudeRefLabel !== 'QNH' && state.mode === 'live') {
    return [
      textNode(616.5, 727.1, 'GPS', C.white, 30.5, 500, 'start'),
      textNode(678, 727.1, 'ALT', C.cyan, 30.5, 450, 'start', 'letter-spacing="0.7"'),
    ].join('');
  }
  const value = state.altitudeRefLabel === 'QNH' ? (state.altitudeRefValue ?? '1013') : '1013';
  const longValue = value.length > 4;
  // Reference QNH artwork: O + short tail + NH (the Noto Q tail is too long)
  // followed by cyan 1013.
  return [
    textNode(616.5, 727.1, 'O', C.white, 31, 500, 'start'),
    textNode(635.1, 727.1, 'NH', C.white, 31, 500, 'start'),
    `<line x1="623.6" y1="718.8" x2="633" y2="727.8" stroke="#ffffff" stroke-width="2.3" stroke-linecap="butt"/>`,
    textNode(
      longValue ? 693 : 696,
      727.2,
      value,
      C.cyan,
      longValue ? 28 : 30.2,
      450,
      'start',
      longValue ? 'letter-spacing="0.9"' : 'letter-spacing="1.27"',
    ),
  ].join('');
}

function groundBandHtml(state: PfdState): string {
  if (state.groundBandFt === null || state.altitudeFt === null) return '';
  const y = altitudeY(state.groundBandFt, state.altitudeFt);
  if (y < 209 || y > 651) return '';
  return `<rect x="613.5" y="${(y - 3).toFixed(1)}" width="68" height="6" fill="#ff3a33"/>`;
}

function vdevHtml(state: PfdState): string {
  if (state.vdevFt === null || !Number.isFinite(state.vdevFt)) return '';
  const x = 744;
  const y = CY + clamp(state.vdevFt / 500, -1, 1) * 128;
  return [
    line(x, CY - 118, x, CY + 118, '#b8b8c0', 2),
    textNode(x, CY - 130, 'VDEV', C.magenta, 12.5, 500, 'middle'),
    ...[ -118, -59, 0, 59, 118 ].map((offset) =>
      line(x - 4, CY + offset, x + 4, CY + offset, '#d8d8df', 1.6),
    ),
    `<path d="M${x} ${(y - 8).toFixed(1)} L${(x + 7.5).toFixed(1)} ${y.toFixed(1)} L${x} ${(y + 8).toFixed(1)} L${(x - 7.5).toFixed(1)} ${y.toFixed(1)} Z" fill="${C.magenta}" stroke="#000" stroke-width="0.9"/>`,
  ].join('');
}

// ---------------------------------------------------------------------------
// Vertical speed — reference scale plus dynamic green slope / two-digit box
// ---------------------------------------------------------------------------

function vsiHtml(state: PfdState): string {
  if (state.verticalSpeedFpm === null) {
    return [
      `<rect x="789.4" y="541.5" width="36.6" height="24.6" fill="#030309"/>`,
      textNode(801, 560, '---', C.amber, 22, 450, 'middle'),
    ].join('');
  }
  const fpm = state.verticalSpeedFpm;
  const abs = Math.abs(fpm);
  const offset = vsiOffsetPx(fpm);
  // The reference derives from the FBW/A320 VSI: the numeric box and needle
  // pivot share the scale position (box centred on it), and the needle runs
  // from that point toward the yellow zero line, reaching only 5/12 of the
  // way to zero at its right end.  It therefore never crosses the zero line,
  // however small the V/S is.  At V/S = 0 it degenerates to a horizontal
  // green line, which is exactly what the reference shows.
  const yCentre = CY - offset;
  const yNearZero = CY - (offset * 5) / 12;
  // FBW excessive-V/S colouring: always amber at >=6000 fpm, and amber for
  // excessive low-altitude descents (>=2000 fpm below 2500 ft down to
  // 1000 ft; >=1200 fpm below 1000 ft).  RA validity mirrors the pipeline:
  // a null RA cannot trigger the low-altitude condition.
  const ra = state.raFt;
  const excessive =
    abs >= 6000 ||
    (fpm <= -2000 && ra !== null && ra >= 1000 && ra <= 2500) ||
    (fpm <= -1200 && ra !== null && ra <= 1000);
  const colour = excessive ? C.amber : C.green;
  const parts: string[] = [];
  parts.push(line(786.2, yCentre, 822.6, yNearZero, colour, 5.3, 'stroke-linecap="round"'));
  // The numeric readout is hidden below 200 fpm (needle only), as in the
  // reference; the box is centred on the scale position.
  if (abs >= 200) {
    parts.push(
      `<rect x="789.4" y="${(yCentre - 12.3).toFixed(1)}" width="36.6" height="24.6" fill="#030309"/>`,
    );
    parts.push(
      textNode(
        791.2,
        yCentre + 9.2,
        String(Math.min(99, Math.round(abs / 100))).padStart(2, '0'),
        colour,
        25,
        410,
        'start',
      ),
    );
  }
  return parts.join('');
}

// ---------------------------------------------------------------------------
// Heading tape, nav readout
// ---------------------------------------------------------------------------

function headingTicksHtml(state: PfdState): string {
  if (state.headingDeg === null) return '';
  const center = state.headingDeg;
  const parts: string[] = [];
  for (const value of ticksAround(center, HEADING_PX_PER_DEG > 0 ? 26 : 0, 5)) {
    const diff = shortestDelta(center, value);
    if (Math.abs(diff) > 25.5) continue;
    const x = HEADING_CENTER_X + diff * HEADING_PX_PER_DEG;
    const major = Math.round(value) % 10 === 0;
    if (major) {
      parts.push(line(x, 765.6, x, 786, '#ffffff', 3.1));
      // Allow the edge labels to be trimmed by the reference clip window just
      // like in the source image (24 at the left, 28 at the right).
      if (x >= 171 && x <= 540) {
        parts.push(textNode(x, 812.5, headingLabel(value), C.white, 26.5, 540, 'middle'));
      }
    } else {
      parts.push(line(x, 767, x, 774.8, '#ffffff', 2.7));
    }
  }
  return parts.join('');
}

function headingCourseHtml(state: PfdState): string {
  const ls = state.ls;
  if (state.headingDeg === null) return '';
  if (!(ls.enabled && ls.sourceAvailable && ls.guidanceVisible) || ls.courseDeg === null) return '';
  const diff = shortestDelta(state.headingDeg, ls.courseDeg);
  if (Math.abs(diff) > 25.5) return '';
  const x = HEADING_CENTER_X + diff * HEADING_PX_PER_DEG;
  return [
    line(x, 767, x, 821, C.magenta, 4.2, 'stroke-linecap="round"'),
    line(x - 16.5, 804.2, x + 11.5, 804.2, C.magenta, 4.5, 'stroke-linecap="round"'),
  ].join('');
}

function navInfoHtml(state: PfdState): string {
  const ls = state.ls;
  if (!lsIndicatorsVisible(ls)) return '';
  const ident = ls.ident ?? '----';
  // Longer destination labels (ICAO + runway, e.g. "ZGGG 01R") must stay left
  // of the heading tape; shrink only the ident line, leaving the rest of the
  // nav block's reference geometry unchanged.
  const identSize = ident.length > 6 ? 25 : ident.length > 4 ? 29 : 36.5;
  const parts: string[] = [
    textNode(7, 764.3, ident, C.magenta, identSize, 400, 'start'),
  ];
  const frequency = ls.frequencyMhz === null ? null : ls.frequencyMhz.toFixed(2);
  const [freqInt, freqDec] = frequency === null ? ['---', '--'] : frequency.split('.');
  const freqDotX = 5 + freqInt.length * 22.2 + 9.0;
  parts.push(textNode(5, 796, freqInt, C.magenta, 37, 430, 'start'));
  parts.push(`<circle cx="${freqDotX.toFixed(1)}" cy="793.8" r="2.15" fill="${C.magenta}"/>`);
  parts.push(textNode(freqDotX + 8.3, 796.8, freqDec, C.magenta, 25.5, 400, 'start'));

  const distance = ls.distanceNm === null ? null : formatOffAirportDistance(ls.distanceNm);
  const [distInt, distDec] = distance === null ? ['—', '—'] : distance.split('.');
  const distDotX = 2 + distInt.length * 22.5 + 7.5;
  const distDecX = distDotX + 8.7;
  parts.push(textNode(2, 828, distInt, C.magenta, 37.5, 450, 'start'));
  parts.push(`<circle cx="${distDotX.toFixed(1)}" cy="825" r="2.05" fill="${C.magenta}"/>`);
  parts.push(textNode(distDecX, 827.8, distDec, C.magenta, 25, 400, 'start'));
  const nmX = distDecX + distDec.length * 15 + 33;
  parts.push(textNode(nmX, 828, 'NM', C.cyan, 25, 400, 'start'));
  return parts.join('');
}

function lsIndicatorsVisible(ls: PfdState['ls']): boolean {
  // The LS switch controls the ILS scale rings and the nav information block.
  // With LS on they are shown even in live mode (where ident/frequency/distance
  // are manual settings and may be used as a distance estimate); with LS off
  // they disappear together with the guidance pointers and course needle.
  // Guidance pointers/course still require an actual source and guidanceVisible.
  return ls.enabled;
}

function lsScaleHtml(state: PfdState): string {
  if (!lsIndicatorsVisible(state.ls)) return '';
  return LS_SCALE_POINTS.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="4.5"/>`).join('');
}

// ---------------------------------------------------------------------------
// Static reference artwork
// ---------------------------------------------------------------------------

function buildSkeleton(): string {
  const bankTicks = [
    [-30, 353.4, 188.9, 11.2, 16.4],
    [-20, 353.5, 194.7, 11, 11.6],
    [-10, 353.5, 194.7, 11, 11.6],
    [10, 353.5, 194.7, 11, 11.6],
    [20, 353.5, 194.7, 11, 11.6],
    [30, 353.4, 188.9, 11.2, 16.4],
  ]
    .map(
      ([angle, x, y, width, height]) =>
        `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="none" stroke="#ffffff" stroke-width="2.5" transform="rotate(${angle} ${CX} ${CY})"/>`,
    )
    .join('');

  const vsiTicks: string[] = [];
  // Reference VSI scale labels and tick marks (scale: 1k→142 px, 2k→194 px, 6k→247 px)
  for (const [label, dy, width] of [
    ['6', -247, 10.3],
    ['2', -194, 10.3],
    ['1', -142, 10.3],
    ['1', 142, 10.3],
    ['2', 194, 10.3],
    ['6', 247, 10.3],
  ] as Array<[string, number, number]>) {
    const tickY = CY + dy;
    vsiTicks.push(
      `<text x="${dy < 0 ? 765.5 : 765.5}" y="${(tickY + 8.5).toFixed(1)}" fill="#ffffff" font-family='${PFD_FONT_STACK}' font-size="25" font-weight="550">${label}</text>`,
      `<rect x="780.5" y="${(tickY - 3.6 - 14.5).toFixed(1)}" width="${width}" height="7.8" rx="1.4" fill="#ffffff"/>`,
    );
  }
  for (const dy of [-190, -122, 22, 88, 164]) {
    vsiTicks.push(line(780.4, CY + dy, 790.4, CY + dy, '#ffffff', 3, 'stroke-linecap="round"'));
  }

  return `
    <svg id="pfd-svg" class="pfd-svg" viewBox="0 0 826 842" role="img" aria-labelledby="pfd-svg-title pfd-svg-desc">
      <title id="pfd-svg-title">A320 风格主飞行显示器</title>
      <desc id="pfd-svg-desc">按 826×842 参考图还原的 A320 风格 PFD：五列 FMA、空速带、姿态球、高度读数鼓、垂直速度带与航向带。实时模式只显示数据可证实的值；演示模式在页面外部标注 DEMO。</desc>
      <defs>
        <clipPath id="pfd-ball-band"><rect x="167" y="170" width="384" height="500"/></clipPath>
        <clipPath id="pfd-ball-disc"><circle cx="${CX}" cy="${CY}" r="219.6"/></clipPath>
        <clipPath id="pfd-speed-window"><rect x="8" y="208.5" width="108" height="441.5"/></clipPath>
        <clipPath id="pfd-speed-bug-clip"><rect x="97.7" y="208.5" width="45" height="441.5"/></clipPath>
        <clipPath id="pfd-alt-window"><rect x="600" y="208" width="110" height="442.5"/></clipPath>
        <clipPath id="pfd-alt-drum-window"><rect x="683.2" y="393.2" width="42.4" height="71.6"/></clipPath>
        <clipPath id="pfd-alt-main-window"><rect x="610" y="407.3" width="74" height="43.3"/></clipPath>
        <clipPath id="pfd-heading-window"><rect x="168" y="760" width="379.5" height="72"/></clipPath>
        <clipPath id="pfd-heading-ring-inner"><path d="M347.5 770.6 L351.6 776.1 L347.5 782 L343.5 776.1 Z"/></clipPath>
      </defs>

      <rect width="826" height="842" fill="#000000"/>
      <rect x="5" y="2" width="816" height="834" rx="12" fill="#030309"/>

      <!-- FMA separators (artwork coordinates from the supplied image) -->
      <g fill="#76767a">
        <rect x="169.7" y="8.5" width="2.7" height="110" rx="1.35"/>
        <rect x="342.7" y="8.5" width="2.7" height="110" rx="1.35"/>
        <rect x="531.7" y="8.5" width="2.7" height="110" rx="1.35"/>
        <rect x="694.7" y="8.5" width="2.7" height="110" rx="1.35"/>
      </g>
      <g id="pfd-fma"></g>

      <!-- Airspeed tape -->
      <g id="pfd-speed" aria-label="空速带">
        <rect x="9.7" y="208.5" width="89" height="441.5" fill="#76767a"/>
        <rect x="8" y="204.8" width="116" height="2.9" fill="#ffffff"/>
        <rect x="8" y="649.9" width="116" height="2.9" fill="#ffffff"/>
        <rect x="96.5" y="208" width="2.7" height="442.5" fill="#ffffff"/>
        <g clip-path="url(#pfd-speed-window)"><g id="pfd-speed-world"></g></g>
        <!-- Dynamic overspeed / low-speed barber bands (speed definitions). -->
        <g id="pfd-speed-barbers"></g>
        <g clip-path="url(#pfd-speed-window)"><g id="pfd-speed-trend"></g></g>
        <g id="pfd-speed-markers"></g>
        <g clip-path="url(#pfd-speed-bug-clip)"><g id="pfd-speed-target"></g></g>
        <!-- Fixed yellow speed index + horizontal slide bar (reference artwork). -->
        <rect x="71.7" y="426.8" width="33" height="3.5" fill="#fefe03"/>
        <path d="M121.9 420.3 L102.2 428.25 L121.9 436.2 Z" fill="#fefe03"/>
      </g>

      <!-- Attitude ball -->
      <g id="pfd-attitude" aria-label="姿态球">
        <g id="pfd-bank-scale" fill="none" stroke="#ffffff" stroke-width="2.6">
          ${bankTicks}
          <line x1="188" y1="258" x2="204.1" y2="274.2" stroke-width="2.5"/>
          <line x1="530" y1="258" x2="513.9" y2="274.2" stroke-width="2.5"/>
        </g>
        <!-- Fixed green bank-limit marks at the sides of the ball. -->
        <g id="pfd-bank-limits" fill="none" stroke="#00ff03" stroke-width="3.6" stroke-linecap="round">
          <line x1="155.1" y1="336.5" x2="164.8" y2="339.4"/>
          <line x1="155.1" y1="341.7" x2="164.8" y2="344.6"/>
          <line x1="561.5" y1="336.5" x2="551.8" y2="339.4"/>
          <line x1="561.5" y1="341.7" x2="551.8" y2="344.6"/>
        </g>
        <g clip-path="url(#pfd-ball-band)">
          <circle cx="${CX}" cy="${CY}" r="219.6" fill="#000000"/>
          <g clip-path="url(#pfd-ball-disc)">
            <g id="pfd-horizon"></g>
            <g id="pfd-fd"></g>
          </g>
          <path d="M167 322 A219.6 219.6 0 1 1 551 322" fill="none" stroke="#ffffff" stroke-width="2.7"/>
        </g>
        <!-- Fixed zero-bank index (inverted yellow triangle); must not rotate. -->
        <path id="pfd-bank-index" d="M344.8 188.8 H372.2 L358.5 211.2 Z" fill="none" stroke="#fefe03" stroke-width="3.1" stroke-linejoin="miter"/>
        <!-- Moving bank pointer below the fixed index; this group rotates with roll. -->
        <g id="pfd-bank-pointer"></g>

        <!-- Fixed yellow aircraft reference brackets and centre box -->
        <g id="pfd-aircraft-symbol" fill="#000000" stroke="#fefe03" stroke-width="3" stroke-linejoin="miter">
          <path d="M177.2 422.5 H255.5 V454.8 H242 V435 H177.2 Z"/>
          <path d="M540.2 422.5 H461.8 V454.8 H475.3 V435 H540.2 Z"/>
        </g>
        <rect x="351.4" y="421.8" width="14" height="14" fill="none" stroke="#fefe03" stroke-width="3"/>

        <!-- ILS deviation scale rings: controlled by the LS display switch. -->
        <g id="pfd-ls-scale" class="pfd-scale-rings" fill="none" stroke="#ffffff" stroke-width="3"></g>
        <g id="pfd-ls-pointers"></g>
        <g id="pfd-att-flag"></g>
        <g id="pfd-ra"></g>
        <g id="pfd-annunciations"></g>
        <g id="pfd-alerts"></g>
      </g>

      <!-- Altitude tape -->
      <g id="pfd-altitude" aria-label="高度带">
        <rect x="613.5" y="208" width="68" height="442.5" fill="#76767a"/>
        <g fill="#ffffff">
          <rect x="681.2" y="207.5" width="2.7" height="444"/>
          <rect x="611.5" y="204.8" width="97" height="2.9"/>
          <rect x="611.5" y="649.9" width="97" height="2.9"/>
        </g>
        <g clip-path="url(#pfd-alt-window)"><g id="pfd-alt-world"></g></g>
        <g id="pfd-ground-band"></g>
        <!-- Selected altitude target (scrolls on the tape while in range). -->
        <g id="pfd-selected-altitude"></g>

        <!-- Stepped yellow readout frames; exact reference geometry -->
        <g id="pfd-alt-frames">
          <rect x="610" y="404" width="74" height="49.8" fill="#000000"/>
          <rect x="612" y="404" width="71" height="3.3" fill="#fefe03"/>
          <rect x="612" y="450.6" width="71" height="3.2" fill="#fefe03"/>
          <rect x="680" y="390" width="49" height="3.2" fill="#fefe03"/>
          <rect x="725.6" y="390" width="3.4" height="78" fill="#fefe03"/>
          <rect x="680" y="464.8" width="49" height="3.2" fill="#fefe03"/>
          <rect x="680" y="393.2" width="3.2" height="11" fill="#fefe03"/>
          <rect x="680" y="451.2" width="3.2" height="16.8" fill="#fefe03"/>
          <rect x="683.2" y="393.2" width="42.4" height="71.6" fill="#000000"/>
        </g>
        <g clip-path="url(#pfd-alt-drum-window)"><g id="pfd-alt-drum"></g></g>
        <g clip-path="url(#pfd-alt-main-window)"><g id="pfd-alt-main"></g></g>
        <g id="pfd-alt-ref"></g>
        <g id="pfd-vdev"></g>
      </g>

      <!-- Vertical speed -->
      <g id="pfd-vsi" aria-label="垂直速度带">
        <path d="M762.5 165 H790.5 L812.5 247 V607 L790 694 H762.5 Z" fill="#76767a"/>
        <!-- zero bar and reference green/white scale artwork -->
        <g id="pfd-vsi-static">
          ${vsiTicks.join('')}
          <rect x="759.2" y="425.1" width="30.8" height="7.8" fill="#fefe03"/>
        </g>
        <g id="pfd-vsi-world"></g>
      </g>

      <!-- Heading tape -->
      <g id="pfd-heading" aria-label="航向带">
        <rect x="168" y="767" width="380" height="52" fill="#76767a"/>
        <g fill="none" stroke="#ffffff" stroke-linejoin="miter">
          <path d="M164.5 823.3 V765.6 H551.5 V823.3" stroke-width="3.6"/>
        </g>
        <g clip-path="url(#pfd-heading-window)"><g id="pfd-heading-world"></g></g>
        <g id="pfd-heading-course"></g>
        <!-- Reference green selected-heading ring with slash (fixed bug) -->
        <path d="M347.5 764.9 C350.5 768.4 356.8 772.8 356.8 776.2 C356.8 779.3 350.5 783.7 347.5 787.4 C344.5 783.7 338.2 779.3 338.2 776.2 C338.2 772.8 344.5 768.4 347.5 764.9 Z M347.5 770.6 L351.6 776.1 L347.5 782 L343.5 776.1 Z" fill="#00ff03" fill-rule="evenodd"/>
        <g clip-path="url(#pfd-heading-ring-inner)">
          <line x1="343" y1="782.8" x2="352.2" y2="770.2" stroke="#5f5f65" stroke-width="1.9"/>
        </g>
        <rect x="354" y="733.8" width="8" height="41.8" fill="#fefe03"/>
      </g>

      <g id="pfd-nav-info"></g>
    </svg>
  `;
}

/**
 * Dynamic SVG PFD.  The reference artwork is constructed once; only data
 * layers are updated.  Settings-derived text is escaped before insertion.
 */
export class PfdRenderer {
  private readonly layers = new Map<string, Element>();
  private readonly cache = new Map<string, string>();
  private readonly host: HTMLElement;

  constructor(host: HTMLElement) {
    this.host = host;
    host.innerHTML = buildSkeleton();
    for (const id of [
      'pfd-fma',
      'pfd-speed-world',
      'pfd-speed-barbers',
      'pfd-speed-trend',
      'pfd-speed-markers',
      'pfd-speed-target',
      'pfd-horizon',
      'pfd-fd',
      'pfd-bank-pointer',
      'pfd-att-flag',
      'pfd-ra',
      'pfd-annunciations',
      'pfd-alerts',
      'pfd-ls-scale',
      'pfd-ls-pointers',
      'pfd-alt-world',
      'pfd-ground-band',
      'pfd-alt-drum',
      'pfd-alt-main',
      'pfd-alt-ref',
      'pfd-selected-altitude',
      'pfd-vdev',
      'pfd-vsi-world',
      'pfd-heading-world',
      'pfd-heading-course',
      'pfd-nav-info',
    ]) {
      const element = host.querySelector(`#${id}`);
      if (element) this.layers.set(id, element);
    }
  }

  private setLayer(id: string, html: string): void {
    if (this.cache.get(id) === html) return;
    this.cache.set(id, html);
    const layer = this.layers.get(id);
    if (layer) layer.innerHTML = html;
  }

  render(state: PfdState): void {
    this.setLayer('pfd-fma', fmaWithPrompts(state));
    this.setLayer('pfd-speed-world', speedTicksHtml(state));
    this.setLayer('pfd-speed-barbers', speedEnvelopeHtml(state));
    this.setLayer('pfd-speed-trend', speedTrendHtml(state));
    this.setLayer('pfd-speed-markers', speedMarkersHtml(state));
    this.setLayer('pfd-speed-target', speedTargetHtml(state));
    this.setLayer('pfd-horizon', horizonHtml(state));
    this.setLayer('pfd-fd', flightDirectorHtml(state));
    this.setLayer(
      'pfd-bank-pointer',
      state.rollDeg !== null
        ? `<g transform="rotate(${(-clamp(state.rollDeg, -80, 80)).toFixed(2)} ${CX} ${CY})" fill="none" stroke="#fefe03" stroke-width="3.1" stroke-linejoin="miter">
             <path d="M358.5 214.3 L374 236.4 H343 Z"/>
             <path d="M343.4 242.1 H373.6 L384.6 252.7 H332.4 Z"/>
           </g>`
        : '',
    );
    this.setLayer('pfd-att-flag', attitudeFlagHtml(state));
    this.setLayer('pfd-ra', raHtml(state));
    this.setLayer('pfd-annunciations', pfdAnnunciationsHtml(state));
    this.setLayer('pfd-alerts', alertsHtml(state));
    this.setLayer('pfd-ls-scale', lsScaleHtml(state));
    this.setLayer('pfd-ls-pointers', lsPointersHtml(state));
    this.setLayer('pfd-alt-world', altitudeTicksHtml(state));
    this.setLayer('pfd-ground-band', groundBandHtml(state));
    this.setLayer('pfd-alt-drum', altitudeDrumHtml(state));
    this.setLayer('pfd-alt-main', altitudeMainHtml(state));
    this.setLayer('pfd-alt-ref', altitudeRefHtml(state));
    const altRefLayer = this.layers.get('pfd-alt-ref');
    if (altRefLayer) {
      const altRefLabel =
        state.altitudeRefLabel === 'STD'
          ? '高度基准：标准气压 STD'
          : state.altitudeRefLabel === 'QNH'
            ? `高度基准：QNH ${state.altitudeRefValue ?? '1013'}`
            : state.mode === 'live'
              ? '高度基准：GPS 海拔'
              : '高度基准：QNH 1013';
      if (altRefLayer.getAttribute('aria-label') !== altRefLabel) {
        altRefLayer.setAttribute('aria-label', altRefLabel);
      }
    }
    this.setLayer('pfd-selected-altitude', altitudeSelectedHtml(state));
    this.setLayer('pfd-vdev', vdevHtml(state));
    this.setLayer('pfd-vsi-world', vsiHtml(state));
    this.setLayer('pfd-heading-world', headingTicksHtml(state));
    this.setLayer('pfd-heading-course', headingCourseHtml(state));
    this.setLayer('pfd-nav-info', navInfoHtml(state));
    const navLayer = this.layers.get('pfd-nav-info');
    if (navLayer) {
      let navLabel = '';
      if (lsIndicatorsVisible(state.ls)) {
        navLabel = `导航信息：${state.ls.ident ?? '未设置'}，频率 ${state.ls.frequencyMhz === null ? '未设置' : `${state.ls.frequencyMhz.toFixed(2)} 兆赫`}，距离 ${state.ls.distanceNm === null ? '未设置' : `${state.ls.distanceNm.toFixed(1)} 海里`}`;
      }
      if (navLayer.getAttribute('aria-label') !== navLabel) {
        navLayer.setAttribute('aria-label', navLabel);
      }
    }
    if (this.host.dataset.mode !== state.mode) this.host.dataset.mode = state.mode;
    if (this.host.getAttribute('data-ra-quality') !== state.raQuality) {
      this.host.setAttribute('data-ra-quality', state.raQuality);
    }
  }
}
