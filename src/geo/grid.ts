/**
 * Generic binary-grid decoding and bilinear sampling.
 *
 * Both shipped grids are gzip-compressed arrays of little-endian int16 values
 * in row-major order (row 0 = northernmost row).  Sampling wraps longitude
 * across the antimeridian/prime-meridian seams and clamps latitude to the
 * first/last grid row.  Invalid coordinates return null (never 0).
 */

import { gunzipSync } from 'fflate';
import type { GridMeta } from './types';
import { isFiniteLatitude, positiveModulo, wrapLongitude } from './tile-math';

export class GeoDataError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GeoDataError';
  }
}

const LITTLE_ENDIAN_HOST = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Gunzip a shipped `.bin.gz` payload.  Throws GeoDataError with a clear message. */
export function gunzipGridData(meta: Pick<GridMeta, 'file'>, gz: Uint8Array): Uint8Array {
  try {
    return gunzipSync(gz);
  } catch (error) {
    throw new GeoDataError(`cannot gunzip ${meta.file}: ${(error as Error).message}`, { cause: error });
  }
}

/** Interpret raw little-endian int16 bytes as an Int16Array. */
export function decodeInt16LE(raw: Uint8Array): Int16Array {
  if (raw.byteLength % 2 !== 0) {
    throw new GeoDataError(`int16 grid payload has odd byte length ${raw.byteLength}`);
  }
  if (LITTLE_ENDIAN_HOST && raw.byteOffset % 2 === 0) {
    return new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
  }
  // Copy to an aligned buffer on big-endian hosts or unaligned views.
  const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const view = new DataView(copy);
  const out = new Int16Array(raw.byteLength / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** Validate the geometric metadata needed for sampling. */
export function validateGridMeta(meta: GridMeta, label = 'grid'): void {
  if (!meta || typeof meta !== 'object') throw new GeoDataError(`${label}: missing metadata`);
  for (const key of ['rows', 'cols', 'periodCols'] as const) {
    if (!Number.isInteger(meta[key]) || meta[key] <= 0) {
      throw new GeoDataError(`${label}: ${key} must be a positive integer`);
    }
  }
  if (meta.periodCols > meta.cols) {
    throw new GeoDataError(`${label}: periodCols (${meta.periodCols}) cannot exceed cols (${meta.cols})`);
  }
  for (const key of ['scale', 'latRow0', 'latStep', 'lonCol0', 'lonStep', 'latRow0'] as const) {
    if (typeof meta[key] !== 'number' || !Number.isFinite(meta[key])) {
      throw new GeoDataError(`${label}: ${key} must be a finite number`);
    }
  }
  if (meta.scale <= 0) throw new GeoDataError(`${label}: scale must be positive`);
  if (meta.latStep >= 0) throw new GeoDataError(`${label}: latStep must be negative (row 0 is north)`);
  if (meta.lonStep <= 0) throw new GeoDataError(`${label}: lonStep must be positive (columns run east)`);
  if (meta.dtype !== 'int16' || meta.endianness !== 'little') {
    throw new GeoDataError(`${label}: unsupported encoding ${String(meta.dtype)}/${String(meta.endianness)}`);
  }
  if (meta.rows * meta.cols * 2 !== meta.rawBytes) {
    throw new GeoDataError(
      `${label}: metadata rawBytes ${meta.rawBytes} != rows*cols*2 (${meta.rows * meta.cols * 2})`,
    );
  }
}

/**
 * A decoded grid of int16 samples plus the geometry needed to interpolate it.
 * Use GeoModel for geoid/DEM semantics; this class is the pure interpolation
 * core and is exported for tests and advanced callers.
 */
export class BinaryGrid {
  readonly meta: GridMeta;
  readonly values: Int16Array;

  constructor(meta: GridMeta, values: Int16Array) {
    validateGridMeta(meta);
    if (values.length !== meta.rows * meta.cols) {
      throw new GeoDataError(
        `grid "${meta.id}": expected ${meta.rows * meta.cols} values, got ${values.length}`,
      );
    }
    this.meta = meta;
    this.values = values;
  }

  /**
   * Decode + validate.  `payload` is normally the `.bin.gz` file contents, but
   * static servers may serve a .gz file with `Content-Encoding: gzip`, in which
   * case the browser transparently decompresses it and hands us the raw int16
   * bytes instead.  Both forms are accepted: bytes whose length equals
   * `meta.rawBytes` are treated as already-decoded raw grid data, anything
   * else is gunzipped.
   */
  static fromGzip(meta: GridMeta, payload: Uint8Array): BinaryGrid {
    const raw = payload.byteLength === meta.rawBytes ? payload : gunzipGridData(meta, payload);
    if (raw.byteLength !== meta.rawBytes) {
      throw new GeoDataError(
        `grid "${meta.id}": gunzipped ${raw.byteLength} bytes, expected ${meta.rawBytes}`,
      );
    }
    return new BinaryGrid(meta, decodeInt16LE(raw));
  }

  /** Read a stored int16 sample by row/column index (no bounds wrapping). */
  rawValue(row: number, col: number): number {
    return this.values[row * this.meta.cols + col];
  }

  /**
   * Bilinear sample in physical units (metres).
   *
   * - NaN / non-finite / latitude outside [-90, 90] -> null.
   * - Longitude is wrapped every 360 degrees (any finite longitude accepted).
   * - Latitude outside the grid's node range is clamped to the nearest row
   *   (for the base DEM this means |lat| > 89.9583 deg uses the top/bottom
   *   row; for the geoid rows exist up to +/-90).
   */
  sample(lat: number, lon: number): number | null {
    if (!isFiniteLatitude(lat) || !Number.isFinite(lon)) return null;
    const { rows, cols, latRow0, latStep, lonCol0, lonStep, periodCols, scale } = this.meta;
    const rowF = (lat - latRow0) / latStep;
    const clampedRow = rowF < 0 ? 0 : rowF > rows - 1 ? rows - 1 : rowF;
    const r0 = Math.floor(clampedRow);
    const r1 = Math.min(r0 + 1, rows - 1);
    const fr = clampedRow - r0;

    const colF = (wrapLongitude(lon) - lonCol0) / lonStep;
    const period = positiveModulo(colF, periodCols);
    const c0 = Math.floor(period) % periodCols;
    const c1 = (c0 + 1) % periodCols;
    const fc = period - Math.floor(period);
    // For node grids periodCols = cols - 1; the wrapped index c1 = 0 equals the
    // duplicated last node (col periodCols), so using c1 directly is correct.
    const i1 = c1 % cols;

    const v00 = this.values[r0 * cols + c0];
    const v01 = this.values[r0 * cols + i1];
    const v10 = this.values[r1 * cols + c0];
    const v11 = this.values[r1 * cols + i1];
    const value = (v00 * (1 - fc) + v01 * fc) * (1 - fr) + (v10 * (1 - fc) + v11 * fc) * fr;
    return value * scale;
  }
}
