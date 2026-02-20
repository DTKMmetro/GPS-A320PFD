/**
 * Minimal dependency-free PNG decoder for Terrarium elevation tiles.
 *
 * Supports non-interlaced 8-bit PNG with colour types 0 (grey), 2 (RGB),
 * 3 (palette + optional tRNS), 4 (grey+alpha) and 6 (RGBA) — the formats
 * served by Mapzen / AWS Terrain Tiles.  It uses fflate's synchronous inflate
 * and works in both browsers and Node, so tile decoding needs no Canvas.
 */

import { unzlibSync } from 'fflate';
import { terrariumValue } from './tile-math';

export class PngDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngDecodeError';
  }
}

export interface DecodedRgbaPng {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row-major top to bottom. */
  data: Uint8Array;
}

export interface DecodedTerrariumTile {
  width: number;
  height: number;
  /** Elevations in metres, row-major north to south, negative values clamped to 0. */
  elevations: Float32Array;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_PIXELS = 4096 * 4096;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 as used by PNG chunks (exported for tests / tooling). */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
  );
}

function readChunkType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode a PNG file to 8-bit RGBA.  Throws PngDecodeError for corrupt data or
 * unsupported variants (16-bit, interlaced, non-8-bit).
 */
export function decodePngToRgba(bytes: Uint8Array): DecodedRgbaPng {
  if (bytes.length < 8 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) {
    throw new PngDecodeError('not a PNG file (bad signature)');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let sawIhdr = false;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let offset = 8;
  let sawIend = false;
  while (offset + 8 <= bytes.length) {
    const length = readU32(bytes, offset);
    const type = readChunkType(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new PngDecodeError(`truncated PNG chunk "${type}"`);
    }
    if (type === 'IHDR') {
      if (length !== 13) throw new PngDecodeError('invalid IHDR length');
      width = readU32(bytes, dataStart);
      height = readU32(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (compression !== 0 || filter !== 0) {
        throw new PngDecodeError('unsupported PNG compression/filter method');
      }
      if (interlace !== 0) throw new PngDecodeError('interlaced PNG is not supported');
      if (width <= 0 || height <= 0 || width * height > MAX_PIXELS) {
        throw new PngDecodeError(`invalid or oversized PNG dimensions ${width}x${height}`);
      }
      sawIhdr = true;
    } else if (type === 'PLTE') {
      if (length === 0 || length % 3 !== 0 || length > 256 * 3) {
        throw new PngDecodeError('invalid PLTE chunk');
      }
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      transparency = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }
  if (!sawIhdr) throw new PngDecodeError('PNG has no IHDR chunk');
  if (!sawIend) throw new PngDecodeError('PNG is missing IEND (truncated file)');
  if (bitDepth !== 8) throw new PngDecodeError(`unsupported PNG bit depth ${bitDepth} (only 8-bit)`);

  let channels: number;
  switch (colorType) {
    case 0:
      channels = 1;
      break;
    case 2:
      channels = 3;
      break;
    case 3:
      channels = 1;
      if (!palette) throw new PngDecodeError('palette PNG is missing PLTE');
      break;
    case 4:
      channels = 2;
      break;
    case 6:
      channels = 4;
      break;
    default:
      throw new PngDecodeError(`unsupported PNG colour type ${colorType}`);
  }
  if (idatParts.length === 0) throw new PngDecodeError('PNG has no IDAT data');

  let total = 0;
  for (const part of idatParts) total += part.length;
  const compressed = new Uint8Array(total);
  let cursor = 0;
  for (const part of idatParts) {
    compressed.set(part, cursor);
    cursor += part.length;
  }
  let inflated: Uint8Array;
  try {
    // PNG IDAT is a zlib stream (RFC 1950), not a raw DEFLATE stream.
    inflated = unzlibSync(compressed);
  } catch (error) {
    throw new PngDecodeError(`PNG IDAT inflate failed: ${(error as Error).message}`);
  }
  const stride = width * channels;
  const bpp = channels; // bit depth 8: one byte per sample
  if (inflated.length !== height * (stride + 1)) {
    throw new PngDecodeError(
      `PNG pixel data has length ${inflated.length}, expected ${height * (stride + 1)}`,
    );
  }

  // Undo scanline filters.
  const pixels = new Uint8Array(height * stride);
  let source = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[source++];
    const rowStart = y * stride;
    const prevRow = rowStart - stride;
    for (let i = 0; i < stride; i++) {
      const raw = inflated[source++];
      const a = i >= bpp ? pixels[rowStart + i - bpp] : 0;
      const b = y > 0 ? pixels[prevRow + i] : 0;
      const c = i >= bpp && y > 0 ? pixels[prevRow + i - bpp] : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + a;
          break;
        case 2:
          value = raw + b;
          break;
        case 3:
          value = raw + ((a + b) >> 1);
          break;
        case 4:
          value = raw + paethPredictor(a, b, c);
          break;
        default:
          throw new PngDecodeError(`invalid PNG filter type ${filter} on row ${y}`);
      }
      pixels[rowStart + i] = value & 0xff;
    }
  }

  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  const paletteEntries = palette ? palette.length / 3 : 0;
  for (let p = 0, s = 0, d = 0; p < width * height; p++, s += channels, d += 4) {
    switch (colorType) {
      case 0: {
        const grey = pixels[s];
        rgba[d] = grey;
        rgba[d + 1] = grey;
        rgba[d + 2] = grey;
        rgba[d + 3] = 255;
        break;
      }
      case 2:
        rgba[d] = pixels[s];
        rgba[d + 1] = pixels[s + 1];
        rgba[d + 2] = pixels[s + 2];
        rgba[d + 3] = 255;
        break;
      case 3: {
        const index = pixels[s];
        if (index >= paletteEntries || !palette) {
          throw new PngDecodeError(`PNG palette index ${index} out of range`);
        }
        rgba[d] = palette[index * 3];
        rgba[d + 1] = palette[index * 3 + 1];
        rgba[d + 2] = palette[index * 3 + 2];
        rgba[d + 3] = transparency && index < transparency.length ? transparency[index] : 255;
        break;
      }
      case 4:
        rgba[d] = pixels[s];
        rgba[d + 1] = pixels[s];
        rgba[d + 2] = pixels[s];
        rgba[d + 3] = pixels[s + 1];
        break;
      default: // 6
        rgba[d] = pixels[s];
        rgba[d + 1] = pixels[s + 1];
        rgba[d + 2] = pixels[s + 2];
        rgba[d + 3] = pixels[s + 3];
        break;
    }
  }
  return { width, height, data: rgba };
}

/**
 * Decode a Terrarium PNG into elevation metres.
 * height = (R * 256 + G + B / 256) - 32768; negatives are clamped to 0.
 */
export function decodeTerrariumPng(bytes: Uint8Array): DecodedTerrariumTile {
  const { width, height, data } = decodePngToRgba(bytes);
  const elevations = new Float32Array(width * height);
  for (let i = 0, o = 0; i < elevations.length; i++, o += 4) {
    const value = terrariumValue(data[o], data[o + 1], data[o + 2]);
    elevations[i] = value > 0 ? value : 0;
  }
  return { width, height, elevations };
}
