import { clamp, roundTo, wrap360 } from './units';

/** A320-style height readout is displayed in 20 ft increments. */
export function roundAltitude20(altitudeFt: number): number {
  return roundTo(altitudeFt, 20);
}

/**
 * A320/Aerofly radio-altitude display quantization (native display_a320_pfd):
 *   > 50 ft:      nearest 10 ft
 *   10 < RA ≤ 50: nearest 5 ft
 *   ≤ 10 ft:      nearest 1 ft
 * The value is never displayed below zero.  Alerts and AGL calculations
 * continue to use the unrounded radio altitude.
 */
export function roundRadioAltitude(radioAltitudeFt: number): number {
  if (!Number.isFinite(radioAltitudeFt)) return 0;
  const ra = Math.max(0, radioAltitudeFt);
  if (ra > 50) return 10 * Math.trunc(ra * 0.1 + 0.5);
  if (ra > 10) return 5 * Math.trunc(ra * 0.2 + 0.5);
  return Math.trunc(ra + 0.5);
}

/**
 * @deprecated Historic name from the earlier 5 ft-only approximation.  It now
 * delegates to the native three-band `roundRadioAltitude` rule.
 */
export function roundRadioAltitude5(radioAltitudeFt: number): number {
  return roundRadioAltitude(radioAltitudeFt);
}

/** Fixed five digit height window, e.g. 3720 -> "03720". */
export function formatAltitudeFiveDigits(altitudeFt: number): string {
  const rounded = Math.max(0, Math.min(99980, roundAltitude20(altitudeFt)));
  return String(Math.round(rounded)).padStart(5, '0');
}

/** Selected altitude (FCU) is normally shown without artificial leading zeroes. */
export function formatSelectedAltitude(altitudeFt: number): string {
  return String(Math.max(0, Math.min(50000, Math.round(roundTo(altitudeFt, 100)))));
}

/** Standard-pressure altitude window: 30000 ft -> "FL300". */
export function formatFlightLevel(altitudeFt: number): string {
  const level = Math.max(0, Math.round(altitudeFt / 100));
  return `FL${String(level).padStart(3, '0')}`;
}

/** Heading labels in the supplied reference use two digits (240 -> "24"). */
export function headingLabel(degrees: number): string {
  const tick = Math.floor(degrees / 10 + 1e-9);
  if (tick === 36) return '36';
  const normalized = ((tick % 36) + 36) % 36;
  return String(normalized).padStart(2, '0');
}

/** Values at multiples of step around a centre, inclusive. */
export function ticksAround(center: number, halfSpan: number, step: number): number[] {
  if (!Number.isFinite(center) || !Number.isFinite(halfSpan) || step <= 0) return [];
  const first = Math.ceil((center - halfSpan) / step) * step;
  const last = Math.floor((center + halfSpan) / step) * step;
  const values: number[] = [];
  const count = Math.min(2000, Math.floor((last - first) / step) + 1);
  for (let i = 0; i < count; i += 1) values.push(first + i * step);
  return values;
}

export interface VerticalSpeedScalePoint {
  fpm: number;
  offsetPx: number;
}

/**
 * Piecewise scale used by the V/S display.  Offsets are in SVG pixels for the
 * 826x842 PFD layout; +fpm is above centre (negative screen offset).
 */
export const VSI_SCALE: VerticalSpeedScalePoint[] = [
  { fpm: 0, offsetPx: 0 },
  { fpm: 1000, offsetPx: 142 },
  { fpm: 2000, offsetPx: 194 },
  { fpm: 6000, offsetPx: 247 },
];

export function vsiOffsetPx(fpm: number): number {
  if (!Number.isFinite(fpm)) return 0;
  const sign = Math.sign(fpm);
  const magnitude = Math.min(6000, Math.abs(fpm));
  for (let i = 1; i < VSI_SCALE.length; i += 1) {
    const a = VSI_SCALE[i - 1];
    const b = VSI_SCALE[i];
    if (magnitude <= b.fpm) {
      const t = (magnitude - a.fpm) / (b.fpm - a.fpm);
      return sign * (a.offsetPx + t * (b.offsetPx - a.offsetPx));
    }
  }
  return sign * VSI_SCALE[VSI_SCALE.length - 1].offsetPx;
}

export function formatVsHundreds(fpm: number): string {
  // Round the magnitude symmetrically: -150 fpm and +150 fpm both round to
  // two hundreds (avoid Math.round's asymmetric handling of negative halves).
  const clipped = clamp(fpm, -6000, 6000);
  const hundreds = Math.sign(clipped) * Math.round(Math.abs(clipped) / 100);
  const sign = hundreds > 0 ? '+' : hundreds < 0 ? '−' : ' ';
  return `${sign}${String(Math.abs(hundreds)).padStart(2, '0')}`;
}

/** Map a value to an SVG y within a fixed band, clamped to the visible range. */
export function valueToBandY(
  value: number,
  centerValue: number,
  pxPerUnit: number,
  centerY: number,
  halfHeight: number,
): number {
  return clamp(centerY - (value - centerValue) * pxPerUnit, centerY - halfHeight, centerY + halfHeight);
}

export function isWithin(value: number, center: number, halfSpan: number): boolean {
  return Math.abs(value - center) <= halfSpan + 1e-9;
}

export function formatFrequency(mhz: number): string {
  return Number.isFinite(mhz) ? mhz.toFixed(2) : '---.--';
}

export function formatOffAirportDistance(nm: number | null): string {
  if (nm === null || !Number.isFinite(nm)) return '---';
  return nm.toFixed(1);
}

/** z⁠ero-pads a non-negative integer for monospaced UI readouts. */
export function fixedDigits(value: number, width: number): string {
  const rounded = Math.max(0, Math.round(value));
  return String(rounded).padStart(width, '0');
}
