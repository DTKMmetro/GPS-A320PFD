/**
 * Offline geodata tests: real shipped data in public/data, GeoModel math,
 * binary grid interpolation, PNG decoding, tile math and the fine terrain pack.
 *
 * Node built-ins are loaded dynamically with @ts-ignore because the project
 * intentionally does not depend on @types/node.  No test touches the network:
 * the fine-pack tests inject a fake fetch and generated Terrarium PNGs.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { gunzipSync, gzipSync, zlibSync } from 'fflate';
import {
  BinaryGrid,
  DEFAULT_FINE_ZOOM,
  DEFAULT_TILE_URL_TEMPLATE,
  FEET_PER_METRE,
  FinePackError,
  FineTerrainPack,
  GeoDataError,
  GeoModel,
  IndexedDbTileStorage,
  MemoryTileStorage,
  PngDecodeError,
  createMemoryFinePack,
  crc32,
  decodeInt16LE,
  decodePngToRgba,
  decodeTerrariumPng,
  defaultDataBaseUrl,
  gunzipGridData,
  loadGeoModel,
  lonLatToTile,
  lonLatToWorldPixel,
  openFineTerrainPack,
  positiveModulo,
  sampleFineTileMap,
  terrariumPixelSizeM,
  terrariumValue,
  tileBoundsDeg,
  tileKey,
  tilesForRegion,
  wrapLongitude,
  type DecodedTerrariumTile,
  type DownloadProgress,
  type FineFetch,
  type FineTerrainSample,
  type GeodataManifest,
  type GridMeta,
  type TerrariumTile,
  type TileCoord,
  type TileStorage,
} from '../src/geo';
// @ts-ignore -- Node built-ins are available in Vitest; @types/node is intentionally not installed.
import { readFileSync } from 'node:fs';
// @ts-ignore
import { fileURLToPath } from 'node:url';
// @ts-ignore
import { dirname, resolve } from 'node:path';
// @ts-ignore
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Node helpers
// ---------------------------------------------------------------------------

function dataDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../public/data');
}

function readDataFile(name: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(dataDir(), name)));
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function localDataFetch(): FineFetch {
  const allowed = new Set(['geodata-manifest.json', 'egm96-15.bin.gz', 'dem-5min.bin.gz']);
  return async (input) => {
    const name = input.split('/').pop() ?? '';
    if (!allowed.has(name)) {
      return new Response('not found', { status: 404, statusText: 'Not Found' });
    }
    return new Response(arrayBufferOf(readDataFile(name)), { status: 200 });
  };
}

// ---------------------------------------------------------------------------
// PNG builders (test-only, using fflate for zlib)
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

interface FilteredPngSpec {
  width: number;
  height: number;
  colorType: number;
  channels: number;
  /** Complete filtered scanlines: each row = filter byte + width*channels bytes. */
  rawScanlines: Uint8Array;
  bitDepth?: number;
  interlace?: number;
  palette?: Uint8Array;
  trns?: Uint8Array;
}

function buildPngFromFiltered(spec: FilteredPngSpec): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, spec.width, false);
  view.setUint32(4, spec.height, false);
  ihdr[8] = spec.bitDepth ?? 8;
  ihdr[9] = spec.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = spec.interlace ?? 0;
  const chunks: Uint8Array[] = [PNG_SIGNATURE, pngChunk('IHDR', ihdr)];
  if (spec.palette) chunks.push(pngChunk('PLTE', spec.palette));
  if (spec.trns) chunks.push(pngChunk('tRNS', spec.trns));
  chunks.push(pngChunk('IDAT', zlibSync(spec.rawScanlines)));
  chunks.push(pngChunk('IEND', new Uint8Array(0)));
  return concatBytes(chunks);
}

interface UnfilteredPngOptions {
  width: number;
  height: number;
  colorType: number;
  channels: number;
  pixels: Uint8Array;
  bitDepth?: number;
  interlace?: number;
  palette?: Uint8Array;
  trns?: Uint8Array;
}

function buildUnfilteredPng(options: UnfilteredPngOptions): Uint8Array {
  const stride = options.width * options.channels;
  if (options.pixels.length !== stride * options.height) {
    throw new Error('test PNG builder: pixel buffer has the wrong length');
  }
  const raw = new Uint8Array(options.height * (stride + 1));
  for (let y = 0; y < options.height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(options.pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return buildPngFromFiltered({
    width: options.width,
    height: options.height,
    colorType: options.colorType,
    channels: options.channels,
    rawScanlines: raw,
    bitDepth: options.bitDepth,
    interlace: options.interlace,
    palette: options.palette,
    trns: options.trns,
  });
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const terrariumPngCache = new Map<number, Uint8Array>();

/** A valid 256x256 Terrarium PNG filled with one integer elevation (metres). */
function constantTerrariumPng(elevationM: number): Uint8Array {
  const cached = terrariumPngCache.get(elevationM);
  if (cached) return cached;
  if (!Number.isInteger(elevationM)) throw new Error('constantTerrariumPng expects integer metres');
  const value = elevationM + 32768;
  const r = Math.floor(value / 256);
  const g = value - r * 256;
  if (r < 0 || r > 255 || g < 0 || g > 255) throw new Error('elevation outside Terrarium range');
  const pixels = new Uint8Array(256 * 256 * 3);
  for (let i = 0; i < 65536; i++) {
    pixels[i * 3] = r;
    pixels[i * 3 + 1] = g;
    pixels[i * 3 + 2] = 0;
  }
  const png = buildUnfilteredPng({ width: 256, height: 256, colorType: 2, channels: 3, pixels });
  terrariumPngCache.set(elevationM, png);
  return png;
}

// ---------------------------------------------------------------------------
// Fake tile fetch and helpers for the fine terrain pack
// ---------------------------------------------------------------------------

type TileReply = Uint8Array | '404' | '500' | 'network';

function keyFromUrl(url: string): string {
  const match = /terrarium\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(url);
  return match ? `${match[1]}/${match[2]}/${match[3]}` : url;
}

function makeTileFetch(
  replies: Map<string, TileReply | TileReply[]>,
  calls: string[],
  onCall?: (key: string, callIndex: number) => void,
): FineFetch {
  const counts = new Map<string, number>();
  return async (url, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    calls.push(url);
    const key = keyFromUrl(url);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    onCall?.(key, count);
    const entry = replies.get(key);
    const reply = Array.isArray(entry) ? entry[Math.min(count - 1, entry.length - 1)] : entry;
    if (reply === undefined || reply === '404') {
      return new Response('not found', { status: 404, statusText: 'Not Found' });
    }
    if (reply === '500') {
      return new Response('server error', { status: 500, statusText: 'Internal Server Error' });
    }
    if (reply === 'network') throw new TypeError('simulated network failure');
    return new Response(arrayBufferOf(reply), { status: 200, headers: { 'Content-Type': 'image/png' } });
  };
}

function syntheticTile(
  z: number,
  x: number,
  y: number,
  elevation: (col: number, row: number) => number,
): TerrariumTile {
  const width = 256;
  const height = 256;
  const elevations = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      elevations[row * width + col] = elevation(col, row);
    }
  }
  return { key: tileKey(z, x, y), zoom: z, x, y, width, height, elevations };
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const CENTER = { lat: 23.1291, lon: 113.2644 }; // Guangzhou
const TILE_A: TileCoord = { z: 11, x: 1668, y: 888 };
const TILE_B: TileCoord = { z: 11, x: 1669, y: 888 };
const KEY_A = tileKey(TILE_A.z, TILE_A.x, TILE_A.y);
const KEY_B = tileKey(TILE_B.z, TILE_B.x, TILE_B.y);
const POINT_B = { lat: 23.13, lon: 113.46 }; // inside TILE_B

const REAL_TILE_PATH = (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.GEO_REAL_TILE;

let manifest!: GeodataManifest;
let geoidGz!: Uint8Array;
let demGz!: Uint8Array;
let geo!: GeoModel;

beforeAll(async () => {
  manifest = JSON.parse(new TextDecoder().decode(readDataFile('geodata-manifest.json'))) as GeodataManifest;
  geoidGz = readDataFile(manifest.geoid.file);
  demGz = readDataFile(manifest.dem.file);
  geo = await loadGeoModel({
    baseUrl: 'https://offline.test/data',
    fetchImpl: localDataFetch(),
    verifyChecksums: true,
  });
});

// ---------------------------------------------------------------------------
// 1. Shipped data and manifest
// ---------------------------------------------------------------------------

describe('离线高程数据产物与 geodata-manifest.json', () => {
  it('产物文件存在、总大小不超过 25 MB', () => {
    let total = 0;
    for (const name of [manifest.geoid.file, manifest.dem.file, 'geodata-manifest.json']) {
      const bytes = readDataFile(name);
      expect(bytes.byteLength).toBeGreaterThan(0);
      total += bytes.byteLength;
    }
    expect(total).toBeLessThan(25 * 1024 * 1024);
    expect(manifest.geoid.gzipBytes).toBe(geoidGz.byteLength);
    expect(manifest.dem.gzipBytes).toBe(demGz.byteLength);
  });

  it('清单记录了格网几何、版本与全局 5 角分 DEM 维度', () => {
    expect(manifest.schema).toBe('gps-pfd-geodata/1');
    expect(manifest.version).toBe(1);
    expect(manifest.units).toBe('m');
    expect(typeof manifest.generatedAt).toBe('string');
    expect(manifest.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(manifest.geoid.id).toBe('egm96-15');
    expect(manifest.geoid.dtype).toBe('int16');
    expect(manifest.geoid.endianness).toBe('little');
    expect(manifest.geoid.rows).toBe(721);
    expect(manifest.geoid.cols).toBe(1441);
    expect(manifest.geoid.periodCols).toBe(1440);
    expect(manifest.geoid.scale).toBe(0.01);
    expect(manifest.geoid.latRow0).toBe(90);
    expect(manifest.geoid.latStep).toBe(-0.25);
    expect(manifest.geoid.lonCol0).toBe(0);
    expect(manifest.geoid.lonStep).toBe(0.25);
    expect(manifest.geoid.rawBytes).toBe(721 * 1441 * 2);
    expect(manifest.geoid.valueRangeM[0]).toBeLessThan(-100);
    expect(manifest.geoid.valueRangeM[1]).toBeGreaterThan(80);

    expect(manifest.dem.id).toBe('terrarium-z5-5min');
    expect(manifest.dem.dtype).toBe('int16');
    expect(manifest.dem.endianness).toBe('little');
    expect(manifest.dem.rows).toBe(2160);
    expect(manifest.dem.cols).toBe(4320);
    expect(manifest.dem.periodCols).toBe(4320);
    expect(manifest.dem.scale).toBe(0.5);
    expect(manifest.dem.registration).toBe('cell-center');
    expect(manifest.dem.latRow0).toBeCloseTo(90 - 0.5 * (5 / 60), 10);
    expect(manifest.dem.latStep).toBeCloseTo(-(5 / 60), 12);
    expect(manifest.dem.lonCol0).toBeCloseTo(-180 + 0.5 * (5 / 60), 10);
    expect(manifest.dem.lonStep).toBeCloseTo(5 / 60, 12);
    expect(manifest.dem.rawBytes).toBe(2160 * 4320 * 2);
    expect(manifest.dem.rawBytes).toBe(18662400);
    expect(manifest.dem.valueRangeM[0]).toBe(0);
    expect(manifest.dem.valueRangeM[1]).toBeGreaterThan(6000);
    expect(manifest.dem.valueRangeM[1]).toBeLessThan(9000);
  });

  it('SHA-256 校验和与 .bin.gz、解压后的原始字节一致', () => {
    expect(manifest.geoid.sha256).toBe(sha256Hex(geoidGz));
    expect(manifest.dem.sha256).toBe(sha256Hex(demGz));
    const geoidRaw = gunzipSync(geoidGz);
    const demRaw = gunzipSync(demGz);
    expect(geoidRaw.byteLength).toBe(manifest.geoid.rawBytes);
    expect(demRaw.byteLength).toBe(manifest.dem.rawBytes);
    expect(sha256Hex(geoidRaw)).toBe(manifest.geoid.rawSha256);
    expect(sha256Hex(demRaw)).toBe(manifest.dem.rawSha256);
    expect(manifest.files?.map((entry) => entry.file)).toEqual([manifest.geoid.file, manifest.dem.file]);
    for (const entry of manifest.files ?? []) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('记录来源、许可、attribution 与数据处理说明', () => {
    expect(manifest.geoid.source.url).toContain('WW15MGH.GRD');
    expect(manifest.geoid.source.license).toMatch(/not subject to U\.S\.|public domain/i);
    expect(manifest.geoid.source.provider).toMatch(/NASA/);
    expect(manifest.geoid.source.provider).toMatch(/NGA/);
    expect(manifest.geoid.source.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.geoid.source.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(manifest.dem.source.urlTemplate).toBe(DEFAULT_TILE_URL_TEMPLATE);
    expect(manifest.dem.source.zoom).toBe(5);
    expect(manifest.dem.source.tileCount).toBe(1024);
    expect(manifest.dem.source.tilesAggregateSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.dem.source.license).toMatch(/attribution/i);
    const attribution = (manifest.dem.source.attribution ?? []).join('\n');
    expect(attribution).toMatch(/Mapzen/);
    expect(attribution).toMatch(/U\.S\. Geological Survey/);
    expect(attribution).toMatch(/ETOPO1/);
    expect(attribution).toMatch(/GMTED2010/);
    expect(manifest.dem.negativeElevationsClampedToZero).toBe(true);
    expect((manifest.dem.notes ?? []).join(' ')).toMatch(/below sea level|below-sea-level/i);
    expect(manifest.disclaimer).toMatch(/Not for navigation/i);
  });
});

// ---------------------------------------------------------------------------
// 2. GeoModel loading and error handling
// ---------------------------------------------------------------------------

describe('GeoModel 加载与错误处理', () => {
  it('通过注入 fetch 从本地 data 目录加载，并校验校验和', async () => {
    expect(geo).toBeInstanceOf(GeoModel);
    expect(geo.manifest.schema).toBe('gps-pfd-geodata/1');
    expect(geo.geoid.meta.id).toBe('egm96-15');
    expect(geo.dem.meta.id).toBe('terrarium-z5-5min');
  });

  it('fromGzip 可在无 I/O 的情况下构建等价模型', () => {
    const model = GeoModel.fromGzip(manifest, geoidGz, demGz);
    expect(model.geoidUndulation(23.1291, 113.2644)).toBe(geo.geoidUndulation(23.1291, 113.2644));
    expect(model.terrainAt(23.1291, 113.2644)?.elevationM).toBe(geo.terrainAt(23.1291, 113.2644)?.elevationM);
  });

  it('兼容传输层已解压的原始格网（如 Vite 对 .gz 返回 Content-Encoding: gzip）', async () => {
    const geoidRaw = gunzipSync(geoidGz);
    const demRaw = gunzipSync(demGz);
    const rawModel = GeoModel.fromGzip(manifest, geoidRaw, demRaw);
    expect(rawModel.altimetry(500, CENTER.lat, CENTER.lon)).toEqual(geo.altimetry(500, CENTER.lat, CENTER.lon));

    const rawFetch: FineFetch = async (url) => {
      const name = url.split('/').pop() ?? '';
      if (name === 'geodata-manifest.json') return new Response(JSON.stringify(manifest), { status: 200 });
      if (name === manifest.geoid.file) return new Response(arrayBufferOf(geoidRaw), { status: 200 });
      if (name === manifest.dem.file) return new Response(arrayBufferOf(demRaw), { status: 200 });
      return new Response('not found', { status: 404, statusText: 'Not Found' });
    };
    const loaded = await loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: rawFetch, verifyChecksums: true });
    expect(loaded.geoidUndulation(23.1291, 113.2644)).toBeCloseTo(-7.0009, 2);
    expect(loaded.terrainAt(CENTER.lat, CENTER.lon)!.elevationM).toBeCloseTo(21.9195, 1);
  });

  it('HTTP 404、网络异常、非法 JSON、缺失字段都以 GeoDataError 报错', async () => {
    const notFound: FineFetch = async () => new Response('nope', { status: 404, statusText: 'Not Found' });
    await expect(loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: notFound })).rejects.toThrow(GeoDataError);
    await expect(loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: notFound })).rejects.toThrow(/HTTP 404/);

    const networkDown: FineFetch = async () => {
      throw new TypeError('offline');
    };
    await expect(loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: networkDown })).rejects.toThrow(
      /failed to fetch.*offline/,
    );

    const badJson: FineFetch = async () => new Response('{not json', { status: 200 });
    await expect(loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: badJson })).rejects.toThrow(/invalid JSON/);

    const missingSection: FineFetch = async (url) => {
      if (url.endsWith('geodata-manifest.json')) {
        const broken = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
        delete broken.dem;
        return new Response(JSON.stringify(broken), { status: 200 });
      }
      return new Response(arrayBufferOf(geoidGz), { status: 200 });
    };
    await expect(
      loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: missingSection }),
    ).rejects.toThrow(/missing "dem"/);

    const wrongSchema: FineFetch = async (url) => {
      if (url.endsWith('geodata-manifest.json')) {
        const broken = { ...manifest, schema: 'something-else/9' };
        return new Response(JSON.stringify(broken), { status: 200 });
      }
      return new Response(arrayBufferOf(geoidGz), { status: 200 });
    };
    await expect(
      loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: wrongSchema }),
    ).rejects.toThrow(/unsupported geodata manifest schema/);
  });

  it('校验和不匹配会拒绝加载；损坏的 gzip 与截断的格网也报错', async () => {
    const tamperedManifestFetch: FineFetch = async (url) => {
      if (url.endsWith('geodata-manifest.json')) {
        const copy = JSON.parse(JSON.stringify(manifest)) as GeodataManifest;
        copy.geoid.sha256 = '0'.repeat(64);
        return new Response(JSON.stringify(copy), { status: 200 });
      }
      return localDataFetch()(url);
    };
    await expect(
      loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: tamperedManifestFetch, verifyChecksums: true }),
    ).rejects.toThrow(/geoid checksum mismatch/);
    // Without verification the loader accepts it (useful for custom hosting/tests).
    const unchecked = await loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: tamperedManifestFetch });
    expect(unchecked.geoidUndulation(0, 0)).toBeCloseTo(17.16, 2);

    const badGzip: FineFetch = async (url) => {
      if (url.endsWith('geodata-manifest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response(arrayBufferOf(new Uint8Array([1, 2, 3, 4, 5])), { status: 200 });
    };
    await expect(loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: badGzip })).rejects.toThrow(GeoDataError);
    await expect(loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: badGzip })).rejects.toThrow(/cannot gunzip/);

    // Truncated (but valid gzip) DEM payload is rejected with a byte-count message.
    const shortDem = gzipSync(gunzipSync(demGz).slice(0, 1000));
    const shortDemFetch: FineFetch = async (url) => {
      if (url.endsWith('geodata-manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      if (url.endsWith(manifest.geoid.file)) return new Response(arrayBufferOf(geoidGz), { status: 200 });
      return new Response(arrayBufferOf(shortDem), { status: 200 });
    };
    await expect(
      loadGeoModel({ baseUrl: 'https://x/data/', fetchImpl: shortDemFetch }),
    ).rejects.toThrow(/gunzipped 1000 bytes, expected 18662400/);
  });

  it('defaultDataBaseUrl 在非浏览器环境返回相对 data 路径', () => {
    expect(defaultDataBaseUrl()).toBe('./data/');
  });
});

// ---------------------------------------------------------------------------
// 3. Geoid undulation
// ---------------------------------------------------------------------------

describe('EGM96 geoidUndulation', () => {
  it('已知点数值合理（伦敦、纽约、悉尼、广州、珠峰）', () => {
    expect(geo.geoidUndulation(0, 0)).toBeCloseTo(17.16, 2);
    expect(geo.geoidUndulation(51.5, -0.12)).toBeCloseTo(45.9544, 2);
    expect(geo.geoidUndulation(40.7, -74)).toBeCloseTo(-32.774, 2);
    expect(geo.geoidUndulation(-33.87, 151.21)).toBeCloseTo(22.4161, 2);
    expect(geo.geoidUndulation(23.1291, 113.2644)).toBeCloseTo(-7.0009, 2);
    expect(geo.geoidUndulation(27.9881, 86.925)).toBeCloseTo(-28.8652, 2);
  });

  it('两极数值有限，极点处经度不敏感', () => {
    expect(geo.geoidUndulation(90, 0)).toBeCloseTo(13.61, 2);
    expect(geo.geoidUndulation(-90, 0)).toBeCloseTo(-29.53, 2);
    expect(geo.geoidUndulation(90, 123.4)).toBeCloseTo(geo.geoidUndulation(90, 0)!, 10);
    expect(geo.geoidUndulation(90, -77)).toBeCloseTo(geo.geoidUndulation(90, 0)!, 10);
    expect(geo.geoidUndulation(-90, 45)).toBeCloseTo(geo.geoidUndulation(-90, 180)!, 10);
  });

  it('支持 0–360 与 -180–180 经度归一及整数圈环绕', () => {
    const base = geo.geoidUndulation(23.1291, 113.2644)!;
    expect(geo.geoidUndulation(23.1291, 113.2644 + 360)).toBeCloseTo(base, 12);
    expect(geo.geoidUndulation(23.1291, 113.2644 - 360)).toBeCloseTo(base, 12);
    expect(geo.geoidUndulation(23.1291, 113.2644 + 720)).toBeCloseTo(base, 12);
    expect(geo.geoidUndulation(23.1291, 113.2644 - 720)).toBeCloseTo(base, 12);
    expect(geo.geoidUndulation(23.1291, -246.7356)).toBeCloseTo(base, 10);
    expect(geo.geoidUndulation(0, 180)).toBeCloseTo(geo.geoidUndulation(0, -180)!, 12);
    expect(geo.geoidUndulation(0, 360)).toBeCloseTo(geo.geoidUndulation(0, 0)!, 12);
    expect(geo.geoidUndulation(10, -350)).toBeCloseTo(geo.geoidUndulation(10, 10)!, 12);
    expect(geo.geoidUndulation(10, 370)).toBeCloseTo(geo.geoidUndulation(10, 10)!, 12);
    expect(geo.geoidUndulation(0, 180)).toBeCloseTo(21.15, 2);
  });

  it('NaN、Infinity、超出纬度范围返回 null 而不是 0', () => {
    expect(geo.geoidUndulation(NaN, 0)).toBeNull();
    expect(geo.geoidUndulation(0, NaN)).toBeNull();
    expect(geo.geoidUndulation(Infinity, 0)).toBeNull();
    expect(geo.geoidUndulation(0, -Infinity)).toBeNull();
    expect(geo.geoidUndulation(90.0001, 0)).toBeNull();
    expect(geo.geoidUndulation(-90.0001, 0)).toBeNull();
    // Latitude boundaries are valid and use the pole rows.
    expect(geo.geoidUndulation(90, 0)).not.toBeNull();
    expect(geo.geoidUndulation(-90, 0)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. Base DEM
// ---------------------------------------------------------------------------

describe('基础 DEM terrainAt', () => {
  it('已知点高程合理（珠峰地区、广州、伦敦、撒哈拉、海面）', () => {
    const everest = geo.terrainAt(27.9881, 86.925);
    expect(everest).not.toBeNull();
    expect(everest!.source).toBe('base');
    expect(everest!.elevationM).toBeCloseTo(6255.876, 1);
    expect(everest!.elevationM).toBeGreaterThan(5000);
    expect(everest!.elevationM).toBeLessThan(8000); // coarse GMTED-based base smooths the peak

    const guangzhou = geo.terrainAt(CENTER.lat, CENTER.lon);
    expect(guangzhou!.elevationM).toBeCloseTo(21.9195, 1);
    expect(guangzhou!.elevationM).toBeGreaterThan(0);
    expect(guangzhou!.elevationM).toBeLessThan(200);
    expect(guangzhou!.source).toBe('base');
    expect(guangzhou!.cellSizeDeg).toBeCloseTo(5 / 60, 12);
    expect(guangzhou!.cellSizeM).toBeCloseTo(geo.baseCellSizeM(CENTER.lat), 9);
    expect(guangzhou!.resolutionLabel).toBe('base DEM 5 arc-min');

    expect(geo.terrainAt(51.5074, -0.1278)!.elevationM).toBeCloseTo(37.3361, 1);
    expect(geo.terrainAt(23.4162, 25.6628)!.elevationM).toBeCloseTo(843.8734, 1);
    expect(geo.baseCellSizeM(0)).toBeCloseTo(9276.667, 2);

    // Open ocean is exactly 0 m.
    const ocean = geo.terrainAt(0, -140);
    expect(ocean).not.toBeNull();
    expect(ocean!.elevationM).toBe(0);
    expect(ocean!.source).toBe('base');
  });

  it('所有返回的高程均非负且有限（抽检全球网格）', () => {
    for (let lat = -85; lat <= 85; lat += 17) {
      for (let lon = -180; lon < 180; lon += 23) {
        const sample = geo.terrainAt(lat, lon);
        expect(sample).not.toBeNull();
        expect(Number.isFinite(sample!.elevationM)).toBe(true);
        expect(sample!.elevationM).toBeGreaterThanOrEqual(0);
        expect(sample!.elevationM).toBeLessThan(9000);
      }
    }
  });

  it('负高程海面与低于海平面的陆地按 0 处理（死海）', () => {
    const deadSea = geo.terrainAt(31.5417, 35.4583);
    expect(deadSea!.elevationM).toBeGreaterThanOrEqual(0);
    expect(deadSea!.elevationM).toBeLessThan(0.05);
    // Death Valley area is also flattened where the source is below sea level.
    const deathValley = geo.terrainAt(36.25, -116.8);
    expect(deathValley!.elevationM).toBeGreaterThanOrEqual(0);
  });

  it('经度环绕与纬度边界、夹取行为', () => {
    const base = geo.terrainAt(CENTER.lat, CENTER.lon)!;
    expect(geo.terrainAt(CENTER.lat, CENTER.lon + 360)!.elevationM).toBeCloseTo(base.elevationM, 10);
    expect(geo.terrainAt(CENTER.lat, CENTER.lon - 720)!.elevationM).toBeCloseTo(base.elevationM, 10);
    expect(geo.terrainAt(0, 180)!.elevationM).toBe(geo.terrainAt(0, -180)!.elevationM);
    expect(geo.terrainAt(10, -350)!.elevationM).toBe(geo.terrainAt(10, 10)!.elevationM);
    // Latitude outside the outermost cell centres clamps to the first/last row.
    expect(geo.terrainAt(90, 0)!.elevationM).toBe(geo.terrainAt(89.95833333333333, 0)!.elevationM);
    expect(geo.terrainAt(90, 0)!.elevationM).toBe(0);
    expect(geo.terrainAt(-90, 0)!.elevationM).toBe(geo.terrainAt(-89.95833333333333, 0)!.elevationM);
    expect(geo.terrainAt(-90, 0)!.elevationM).toBeCloseTo(379, 6);
  });

  it('NaN、Infinity、|lat| > 90 返回 null', () => {
    expect(geo.terrainAt(NaN, 0)).toBeNull();
    expect(geo.terrainAt(0, NaN)).toBeNull();
    expect(geo.terrainAt(Infinity, 0)).toBeNull();
    expect(geo.terrainAt(0, Infinity)).toBeNull();
    expect(geo.terrainAt(90.001, 0)).toBeNull();
    expect(geo.terrainAt(-90.001, 0)).toBeNull();
  });

  it('可注入精细源：覆盖时优先，缺失/NaN/抛错时回退基础 DEM', () => {
    const covered = geo.terrainAt(CENTER.lat, CENTER.lon, {
      sampleFine: (): FineTerrainSample => ({
        elevationM: 1234,
        source: 'fine',
        zoom: 11,
        tileKey: KEY_A,
        cellSizeM: 70,
        cellSizeDeg: 0.0007,
        resolutionLabel: 'fake fine',
      }),
    })!;
    expect(covered.source).toBe('fine');
    expect(covered.elevationM).toBe(1234);
    expect(covered.zoom).toBe(11);
    expect(covered.tileKey).toBe(KEY_A);
    expect(covered.resolutionLabel).toBe('fake fine');

    const uncovered = geo.terrainAt(CENTER.lat, CENTER.lon, { sampleFine: () => null })!;
    expect(uncovered.source).toBe('base');
    expect(uncovered.elevationM).toBeCloseTo(21.9195, 1);

    const nanFine = geo.terrainAt(CENTER.lat, CENTER.lon, {
      sampleFine: () => ({ ...({} as FineTerrainSample), elevationM: NaN }),
    })!;
    expect(nanFine.source).toBe('base');

    const throwingFine = geo.terrainAt(CENTER.lat, CENTER.lon, {
      sampleFine: () => {
        throw new Error('fine source failed');
      },
    })!;
    expect(throwingFine.source).toBe('base');

    const negativeFine = geo.terrainAt(CENTER.lat, CENTER.lon, {
      sampleFine: () => ({
        elevationM: -50,
        source: 'fine',
        zoom: 11,
        tileKey: KEY_A,
        cellSizeM: 70,
        cellSizeDeg: 0.0007,
        resolutionLabel: 'fake negative',
      }),
    })!;
    expect(negativeFine.source).toBe('fine');
    expect(negativeFine.elevationM).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. Altimetry
// ---------------------------------------------------------------------------

describe('altimetry：椭球高 → MSL → AGL', () => {
  it('广州：MSL = 椭球高 - N，AGL = MSL - DEM，单位换算正确', () => {
    const ellipsoidM = 500;
    const result = geo.altimetry(ellipsoidM, CENTER.lat, CENTER.lon);
    expect(result).not.toBeNull();
    const r = result!;
    const geoidN = geo.geoidUndulation(CENTER.lat, CENTER.lon)!;
    const terrainM = geo.terrainAt(CENTER.lat, CENTER.lon)!.elevationM;
    expect(r.geoidN).toBeCloseTo(geoidN, 12);
    expect(r.geoidSource).toBe('egm96-15');
    expect(r.ellipsoidM).toBe(ellipsoidM);
    expect(r.mslM).toBeCloseTo(ellipsoidM - geoidN, 12);
    expect(r.mslFt).toBeCloseTo(r.mslM * FEET_PER_METRE, 9);
    expect(FEET_PER_METRE).toBeCloseTo(3.280839895, 9);
    expect(r.terrainM).toBeCloseTo(terrainM, 12);
    expect(r.terrainSource).toBe('base');
    expect(r.terrain.source).toBe('base');
    expect(r.aglM).toBeCloseTo(r.mslM - terrainM, 12);
    expect(r.aglFt).toBeCloseTo(r.aglM * FEET_PER_METRE, 9);
    expect(r.aglM).toBeGreaterThan(400);
    expect(r.aglM).toBeLessThan(600);
    expect(r.belowTerrain).toBe(false);
    expect(r.coarseErrorM).not.toBeNull();
    expect(r.coarseErrorM!).toBeCloseTo(geo.baseCellSizeM(CENTER.lat) / 2, 9);
    expect(r.coarseErrorFt!).toBeCloseTo(r.coarseErrorM! * FEET_PER_METRE, 9);
    expect(r.lat).toBe(CENTER.lat);
    expect(r.lon).toBeCloseTo(CENTER.lon, 12);
  });

  it('海面高度：MSL 接近 0 时 AGL 为 0；低于地形时返回负 AGL 并标记 belowTerrain', () => {
    const oceanLat = 0;
    const oceanLon = -140;
    const n = geo.geoidUndulation(oceanLat, oceanLon)!;
    const atSeaLevel = geo.altimetry(n, oceanLat, oceanLon)!;
    expect(atSeaLevel.mslM).toBeCloseTo(0, 9);
    expect(atSeaLevel.terrainM).toBe(0);
    expect(atSeaLevel.aglM).toBeCloseTo(0, 9);
    expect(atSeaLevel.belowTerrain).toBe(false);

    const below = geo.altimetry(0, 0, 0)!;
    expect(below.geoidN).toBeCloseTo(17.16, 2);
    expect(below.mslM).toBeCloseTo(-below.geoidN, 12);
    expect(below.terrainM).toBeGreaterThanOrEqual(0);
    expect(below.aglM).toBeLessThan(0);
    expect(below.aglFt).toBeLessThan(0);
    expect(below.belowTerrain).toBe(true);
  });

  it('珠峰附近：高椭球高得到合理的大 AGL；GPS 高度外的负值不隐藏', () => {
    const result = geo.altimetry(9000, 27.9881, 86.925)!;
    expect(result.mslM).toBeCloseTo(9000 - result.geoidN, 10);
    expect(result.terrainM).toBeCloseTo(6255.876, 1);
    expect(result.aglM).toBeCloseTo(result.mslM - result.terrainM, 10);
    expect(result.aglM).toBeGreaterThan(2500);
    expect(result.aglM).toBeLessThan(3000);
    expect(result.aglFt).toBeCloseTo(result.aglM * FEET_PER_METRE, 6);
    expect(result.belowTerrain).toBe(false);
  });

  it('无效输入返回 null（不默默使用 0）', () => {
    expect(geo.altimetry(NaN, CENTER.lat, CENTER.lon)).toBeNull();
    expect(geo.altimetry(Infinity, CENTER.lat, CENTER.lon)).toBeNull();
    expect(geo.altimetry(500, NaN, CENTER.lon)).toBeNull();
    expect(geo.altimetry(500, CENTER.lat, NaN)).toBeNull();
    expect(geo.altimetry(500, 91, CENTER.lon)).toBeNull();
    expect(geo.altimetry(500, -91, CENTER.lon)).toBeNull();
    expect(geo.altimetry(500, CENTER.lat, -Infinity)).toBeNull();
  });

  it('传入精细源时使用 fine 地形并省略粗网格误差；未覆盖处回退 base', () => {
    const fineValue = 321;
    const fakeFine = {
      sampleFine: (lat: number, lon: number): FineTerrainSample | null =>
        Math.abs(lat - CENTER.lat) < 0.01 && Math.abs(lon - CENTER.lon) < 0.01
          ? {
              elevationM: fineValue,
              source: 'fine',
              zoom: 11,
              tileKey: KEY_A,
              cellSizeM: 70,
              cellSizeDeg: 360 / 524288,
              resolutionLabel: 'fake',
            }
          : null,
    };
    const fineAlt = geo.altimetry(500, CENTER.lat, CENTER.lon, fakeFine)!;
    expect(fineAlt.terrainSource).toBe('fine');
    expect(fineAlt.terrainM).toBe(fineValue);
    expect(fineAlt.aglM).toBeCloseTo(fineAlt.mslM - fineValue, 12);
    expect(fineAlt.coarseErrorM).toBeNull();
    expect(fineAlt.coarseErrorFt).toBeNull();
    expect(fineAlt.terrain.zoom).toBe(11);

    const uncoveredAlt = geo.altimetry(500, 0, 0, fakeFine)!;
    expect(uncoveredAlt.terrainSource).toBe('base');
    expect(uncoveredAlt.coarseErrorM).not.toBeNull();
  });

  it('经度 360 环绕后结果与等价经度完全一致', () => {
    const a = geo.altimetry(500, CENTER.lat, CENTER.lon)!;
    const b = geo.altimetry(500, CENTER.lat, CENTER.lon + 360)!;
    expect(b.mslM).toBeCloseTo(a.mslM, 12);
    expect(b.aglM).toBeCloseTo(a.aglM, 12);
    expect(b.lon).toBeCloseTo(a.lon, 12);
    expect(b.lon).toBeGreaterThanOrEqual(-180);
    expect(b.lon).toBeLessThan(180);
  });
});

// ---------------------------------------------------------------------------
// 6. Synthetic BinaryGrid
// ---------------------------------------------------------------------------

function syntheticGridMeta(partial: Partial<GridMeta> = {}): GridMeta {
  return {
    id: 'synthetic-node',
    description: 'test grid',
    file: 'synthetic.bin.gz',
    encoding: 'test',
    dtype: 'int16',
    endianness: 'little',
    rows: 3,
    cols: 5,
    scale: 1,
    units: 'm',
    latRow0: 10,
    latStep: -10,
    lonCol0: 0,
    lonStep: 90,
    periodCols: 4,
    registration: 'node',
    rawBytes: 3 * 5 * 2,
    gzipBytes: 0,
    sha256: '',
    rawSha256: '',
    valueRangeM: [0, 130],
    ...partial,
  };
}

describe('BinaryGrid 插值与格网元数据校验', () => {
  const values = new Int16Array([
    10, 20, 30, 40, 10, // row 0: lat +10, lon 0/90/180/270/360
    0, 10, 20, 30, 0, // row 1: lat 0
    100, 110, 120, 130, 100, // row 2: lat -10
  ]);

  it('双线性插值、经度首尾闭合与纬度夹取', () => {
    const grid = new BinaryGrid(syntheticGridMeta(), values);
    expect(grid.sample(0, 45)).toBeCloseTo(5, 12); // (0+10)/2 + (10+20)/2 ... midpoint between cols 0 and 1
    expect(grid.sample(0, 90)).toBeCloseTo(10, 12);
    expect(grid.sample(5, 45)).toBeCloseTo(10, 12);
    expect(grid.sample(10, 0)).toBeCloseTo(10, 12);
    expect(grid.sample(-10, 270)).toBeCloseTo(130, 12);
    expect(grid.sample(15, 45)).toBeCloseTo(15, 12); // latitude clamped to +10
    expect(grid.sample(-15, 45)).toBeCloseTo(105, 12); // latitude clamped to -10
    // Longitude wraps: 360+45 == 45; -315 == 45; 360 == 0; 180 == -180.
    expect(grid.sample(0, 360 + 45)).toBeCloseTo(5, 12);
    expect(grid.sample(0, -315)).toBeCloseTo(5, 12);
    expect(grid.sample(0, 360)).toBeCloseTo(0, 12);
    expect(grid.sample(0, 180)).toBeCloseTo(20, 12);
    expect(grid.sample(0, -180)).toBeCloseTo(20, 12);
    // Seam between lon 270 and lon 360/0: 315 is halfway between col 3 and the wrapped col 0.
    expect(grid.sample(0, 315)).toBeCloseTo((30 + 0) / 2, 12);
  });

  it('无效坐标返回 null', () => {
    const grid = new BinaryGrid(syntheticGridMeta(), values);
    expect(grid.sample(NaN, 0)).toBeNull();
    expect(grid.sample(0, NaN)).toBeNull();
    expect(grid.sample(0, Infinity)).toBeNull();
    expect(grid.sample(91, 0)).toBeNull();
    expect(grid.sample(-91, 0)).toBeNull();
  });

  it('元数据校验：periodCols、latStep、rawBytes、值数量', () => {
    expect(() => new BinaryGrid(syntheticGridMeta({ periodCols: 6 }), values)).toThrow(GeoDataError);
    expect(() => new BinaryGrid(syntheticGridMeta({ latStep: 10 }), values)).toThrow(/latStep must be negative/);
    expect(() => new BinaryGrid(syntheticGridMeta({ rawBytes: 10 }), values)).toThrow(/rawBytes/);
    expect(() => new BinaryGrid(syntheticGridMeta({ scale: 0 }), values)).toThrow(/scale must be positive/);
    expect(() => new BinaryGrid(syntheticGridMeta({ cols: 4, rawBytes: 24 }), values)).toThrow(
      /expected 12 values/,
    );
    expect(() => new BinaryGrid(syntheticGridMeta({ dtype: 'float32' as unknown as 'int16' }), values)).toThrow(
      /unsupported encoding/,
    );
  });

  it('decodeInt16LE 处理奇数字节偏移，并拒绝奇数长度', () => {
    const raw = new Uint8Array(6);
    raw.set([0x00, 0x00, 0xfe, 0xff, 0x2c, 0x01]); // 0, -2, 300
    const unaligned = Uint8Array.from([0xaa, ...raw]).subarray(1);
    const decoded = decodeInt16LE(unaligned);
    expect([...decoded]).toEqual([0, -2, 300]);
    expect(() => decodeInt16LE(new Uint8Array(3))).toThrow(GeoDataError);
  });

  it('gunzipGridData 对损坏的 gzip 抛出 GeoDataError', () => {
    expect(() => gunzipGridData({ file: 'x.bin.gz' }, new Uint8Array([1, 2, 3]))).toThrow(GeoDataError);
    expect(() => gunzipGridData({ file: 'x.bin.gz' }, new Uint8Array([1, 2, 3]))).toThrow(/x\.bin\.gz/);
  });
});

// ---------------------------------------------------------------------------
// 7. Tile math
// ---------------------------------------------------------------------------

describe('Terrarium 瓦片数学', () => {
  it('wrapLongitude / positiveModulo 边界', () => {
    expect(wrapLongitude(0)).toBe(0);
    expect(wrapLongitude(180)).toBe(-180);
    expect(wrapLongitude(-180)).toBe(-180);
    expect(wrapLongitude(181)).toBe(-179);
    expect(wrapLongitude(-181)).toBe(179);
    expect(wrapLongitude(360)).toBe(0);
    expect(wrapLongitude(540)).toBe(-180);
    expect(wrapLongitude(-540)).toBe(-180);
    expect(wrapLongitude(190.5)).toBe(-169.5);
    expect(wrapLongitude(23.1291 - 720)).toBeCloseTo(23.1291, 10);
    expect(Number.isNaN(wrapLongitude(NaN))).toBe(true);
    expect(Number.isNaN(wrapLongitude(Infinity))).toBe(true);
    expect(positiveModulo(-1, 4)).toBe(3);
    expect(positiveModulo(4, 4)).toBe(0);
    expect(positiveModulo(-0.5, 360)).toBe(359.5);
  });

  it('Terrarium 解码公式与像素分辨率', () => {
    expect(terrariumValue(128, 0, 0)).toBe(0);
    expect(terrariumValue(128, 1, 128)).toBe(1.5);
    expect(terrariumValue(0, 0, 0)).toBe(-32768);
    expect(terrariumValue(255, 255, 255)).toBeCloseTo(32767.99609375, 8);
    expect(terrariumPixelSizeM(0, 11)).toBeCloseTo(76.437, 2);
    expect(terrariumPixelSizeM(60, 11)).toBeCloseTo(38.2185, 3);
    expect(terrariumPixelSizeM(90, 11)).toBe(0);
  });

  it('lonLatToTile 与已知瓦片一致（珠峰 11/1518/858，广州 11/1668/888）', () => {
    expect(lonLatToTile(27.9881, 86.925, 11)).toEqual({ z: 11, x: 1518, y: 858 });
    expect(lonLatToTile(CENTER.lat, CENTER.lon, 11)).toEqual(TILE_A);
    expect(lonLatToTile(0, 0, 0)).toEqual({ z: 0, x: 0, y: 0 });
    expect(lonLatToTile(90, 0, 2)).toEqual({ z: 2, x: 2, y: 0 });
    expect(lonLatToTile(-90, 0, 2)).toEqual({ z: 2, x: 2, y: 3 });
    // Longitude wraps; 180 is normalised to -180 at the western edge.
    expect(lonLatToTile(0, 360 + 10, 2)).toEqual(lonLatToTile(0, 10, 2));
    expect(lonLatToTile(0, 180, 2).x).toBe(0);
    expect(() => lonLatToTile(NaN, 0, 2)).toThrow(RangeError);
    expect(() => lonLatToTile(0, NaN, 2)).toThrow(RangeError);
    expect(() => lonLatToTile(0, 0, 1.5)).toThrow(RangeError);
    expect(() => lonLatToTile(0, 0, -1)).toThrow(RangeError);

    const { px, py } = lonLatToWorldPixel(0, 0, 0);
    expect(px).toBeCloseTo(128, 12);
    expect(py).toBeCloseTo(128, 12);
    const east = lonLatToWorldPixel(0, 90, 0);
    expect(east.px).toBeCloseTo(192, 12);
    expect(lonLatToWorldPixel(0, 180, 0).px).toBeCloseTo(0, 12); // wrapped to -180
    expect(lonLatToWorldPixel(0, 10, 2).px).toBeCloseTo(((10 + 180) / 360) * 1024, 9);
  });

  it('tileBoundsDeg 与反投影 Mercator 边界', () => {
    const world = tileBoundsDeg(0, 0, 0);
    expect(world.west).toBe(-180);
    expect(world.east).toBe(180);
    expect(world.north).toBeCloseTo(85.0511287798066, 8);
    expect(world.south).toBeCloseTo(-85.0511287798066, 8);
    expect(tileBoundsDeg(1, 0, 0).north).toBeCloseTo(85.0511287798066, 8);
    expect(tileBoundsDeg(1, 0, 0).south).toBeCloseTo(0, 10);
    expect(tileBoundsDeg(1, 0, 0).west).toBe(-180);
    expect(tileBoundsDeg(1, 0, 0).east).toBe(0);
    const gz = tileBoundsDeg(11, TILE_A.x, TILE_A.y);
    expect(gz.north).toBeGreaterThan(CENTER.lat);
    expect(gz.south).toBeLessThanOrEqual(CENTER.lat);
    expect(gz.west).toBeLessThanOrEqual(CENTER.lon);
    expect(gz.east).toBeGreaterThan(CENTER.lon);
    expect(gz.east - gz.west).toBeCloseTo(360 / 2048, 12);
    expect(lonLatToTile((gz.north + gz.south) / 2, (gz.west + gz.east) / 2, 11)).toEqual(TILE_A);
  });

  it('tilesForRegion 覆盖珠峰、包含中心瓦片且按 y/x 排序', () => {
    const coords = tilesForRegion(27.9881, 86.925, 10, 11);
    expect(coords.length).toBeGreaterThanOrEqual(1);
    expect(coords.length).toBeLessThanOrEqual(64);
    expect(coords).toContainEqual({ z: 11, x: 1518, y: 858 });
    const seen = new Set<string>();
    for (const c of coords) {
      expect(c.z).toBe(11);
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.x).toBeLessThan(2048);
      expect(c.y).toBeGreaterThanOrEqual(0);
      expect(c.y).toBeLessThan(2048);
      seen.add(tileKey(c.z, c.x, c.y));
      const b = tileBoundsDeg(c.z, c.x, c.y);
      const dLat = 10 / 110.574;
      const dLon = 10 / (111.32 * Math.cos((27.9881 * Math.PI) / 180));
      const intersects =
        b.east > 86.925 - dLon &&
        b.west < 86.925 + dLon &&
        b.north > 27.9881 - dLat &&
        b.south < 27.9881 + dLat;
      expect(intersects).toBe(true);
    }
    expect(seen.size).toBe(coords.length);
    for (let i = 1; i < coords.length; i++) {
      const prev = coords[i - 1];
      const cur = coords[i];
      expect(cur.y > prev.y || (cur.y === prev.y && cur.x > prev.x)).toBe(true);
    }
  });

  it('tilesForRegion 处理跨 180° 经线与低纬度区域', () => {
    const cross = tilesForRegion(0, 179.99, 5, 4);
    const xs = [...new Set(cross.map((c) => c.x))].sort((a, b) => a - b);
    expect(xs).toContain(15);
    expect(xs).toContain(0);
    expect(xs).not.toContain(1);
    expect(cross.length).toBeGreaterThanOrEqual(2);
    for (const c of cross) expect(c.z).toBe(4);

    const small = tilesForRegion(0, 0, 5, 4);
    expect([...new Set(small.map((c) => c.x))].sort((a, b) => a - b)).toEqual([7, 8]);
    expect(tilesForRegion(0, 0, 1, 0, 1)).toEqual([{ z: 0, x: 0, y: 0 }]);
  });

  it('tilesForRegion 超过 maxTiles 或参数非法时抛 RangeError（不产生部分结果）', () => {
    expect(() => tilesForRegion(27.9881, 86.925, 100, 11, 4)).toThrow(RangeError);
    expect(() => tilesForRegion(27.9881, 86.925, 100, 11, 4)).toThrow(/exceeds maxTiles/);
    expect(() => tilesForRegion(0, 0, 5000, 11)).toThrow(/exceeds maxTiles/);
    expect(() => tilesForRegion(89.9, 10, 5, 11)).toThrow(/exceeds maxTiles/);
    expect(() => tilesForRegion(91, 0, 5, 11)).toThrow(RangeError);
    expect(() => tilesForRegion(0, Infinity, 5, 11)).toThrow(RangeError);
    expect(() => tilesForRegion(0, 0, 0, 11)).toThrow(RangeError);
    expect(() => tilesForRegion(0, 0, -5, 11)).toThrow(RangeError);
    expect(() => tilesForRegion(0, 0, NaN, 11)).toThrow(RangeError);
    expect(() => tilesForRegion(0, 0, 5, 2.5)).toThrow(RangeError);
    expect(() => tilesForRegion(0, 0, 5, 17)).toThrow(RangeError);
    expect(() => tilesForRegion(0, 0, 5, -1)).toThrow(RangeError);
    expect(() => tilesForRegion(0, 0, 5, 11, 0)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// 8. PNG decoder
// ---------------------------------------------------------------------------

describe('Terrarium PNG 解码器', () => {
  it('CRC-32 标准向量', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('RGB PNG：还原全部 5 种扫描行滤波器', () => {
    const width = 4;
    const height = 5;
    const channels = 3;
    const stride = width * channels;
    const pixels = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < channels; c++) {
          pixels[y * stride + x * channels + c] = (x * 53 + y * 91 + c * 37 + 17) & 0xff;
        }
      }
    }
    const filtered = new Uint8Array(height * (stride + 1));
    for (let y = 0; y < height; y++) {
      const filter = y; // rows 0..4 exercise None/Sub/Up/Average/Paeth
      filtered[y * (stride + 1)] = filter;
      for (let i = 0; i < stride; i++) {
        const raw = pixels[y * stride + i];
        const a = i >= channels ? pixels[y * stride + i - channels] : 0;
        const b = y > 0 ? pixels[(y - 1) * stride + i] : 0;
        const c = i >= channels && y > 0 ? pixels[(y - 1) * stride + i - channels] : 0;
        let predicted = 0;
        if (filter === 1) predicted = a;
        else if (filter === 2) predicted = b;
        else if (filter === 3) predicted = (a + b) >> 1;
        else if (filter === 4) predicted = paeth(a, b, c);
        filtered[y * (stride + 1) + 1 + i] = (raw - predicted) & 0xff;
      }
    }
    const png = buildPngFromFiltered({
      width,
      height,
      colorType: 2,
      channels: 3,
      rawScanlines: filtered,
    });
    const decoded = decodePngToRgba(png);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    for (let p = 0; p < width * height; p++) {
      expect(decoded.data[p * 4]).toBe(pixels[p * 3]);
      expect(decoded.data[p * 4 + 1]).toBe(pixels[p * 3 + 1]);
      expect(decoded.data[p * 4 + 2]).toBe(pixels[p * 3 + 2]);
      expect(decoded.data[p * 4 + 3]).toBe(255);
    }
  });

  it('灰度、灰度+Alpha、RGB、RGBA 与调色板（含 tRNS）', () => {
    const grey = decodePngToRgba(
      buildUnfilteredPng({ width: 2, height: 1, colorType: 0, channels: 1, pixels: new Uint8Array([10, 200]) }),
    );
    expect([...grey.data]).toEqual([10, 10, 10, 255, 200, 200, 200, 255]);

    const greyAlpha = decodePngToRgba(
      buildUnfilteredPng({
        width: 2,
        height: 1,
        colorType: 4,
        channels: 2,
        pixels: new Uint8Array([100, 50, 200, 128]),
      }),
    );
    expect([...greyAlpha.data]).toEqual([100, 100, 100, 50, 200, 200, 200, 128]);

    const rgba = decodePngToRgba(
      buildUnfilteredPng({
        width: 2,
        height: 1,
        colorType: 6,
        channels: 4,
        pixels: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      }),
    );
    expect([...rgba.data]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const palette = decodePngToRgba(
      buildUnfilteredPng({
        width: 4,
        height: 1,
        colorType: 3,
        channels: 1,
        pixels: new Uint8Array([0, 1, 2, 1]),
        palette: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255]),
        trns: new Uint8Array([128, 64]),
      }),
    );
    expect([...palette.data]).toEqual([
      255, 0, 0, 128, 0, 255, 0, 64, 0, 0, 255, 255, 0, 255, 0, 64,
    ]);
  });

  it('Terrarium 高程换算：(R*256+G+B/256)-32768，负值按 0', () => {
    const pixels = new Uint8Array([128, 0, 0, 128, 1, 128, 127, 255, 0, 131, 232, 0]);
    const png = buildUnfilteredPng({ width: 4, height: 1, colorType: 2, channels: 3, pixels });
    const decoded = decodeTerrariumPng(png);
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(1);
    expect([...decoded.elevations]).toEqual([0, 1.5, 0, 1000]);
  });

  it('损坏或不受支持的 PNG 抛出 PngDecodeError', () => {
    const valid = buildUnfilteredPng({
      width: 1,
      height: 1,
      colorType: 2,
      channels: 3,
      pixels: new Uint8Array([1, 2, 3]),
    });
    expect(() => decodePngToRgba(new Uint8Array([1, 2, 3, 4]))).toThrow(PngDecodeError);
    expect(() => decodePngToRgba(valid.slice(0, valid.length - 16))).toThrow(/truncated|missing IEND/);
    expect(() => decodePngToRgba(valid.slice(0, 20))).toThrow(PngDecodeError);

    const interlaced = buildUnfilteredPng({
      width: 1,
      height: 1,
      colorType: 2,
      channels: 3,
      pixels: new Uint8Array([1, 2, 3]),
      interlace: 1,
    });
    expect(() => decodePngToRgba(interlaced)).toThrow(/interlaced/);

    const bit16 = buildUnfilteredPng({
      width: 1,
      height: 1,
      colorType: 2,
      channels: 3,
      pixels: new Uint8Array([1, 2, 3]),
      bitDepth: 16,
    });
    expect(() => decodePngToRgba(bit16)).toThrow(/bit depth 16/);

    const badFilterRaw = new Uint8Array([9, 1, 2, 3]);
    const badFilter = buildPngFromFiltered({
      width: 1,
      height: 1,
      colorType: 2,
      channels: 3,
      rawScanlines: badFilterRaw,
    });
    expect(() => decodePngToRgba(badFilter)).toThrow(/invalid PNG filter/);

    const missingPalette = buildUnfilteredPng({
      width: 1,
      height: 1,
      colorType: 3,
      channels: 1,
      pixels: new Uint8Array([0]),
    });
    expect(() => decodePngToRgba(missingPalette)).toThrow(/missing PLTE/);

    const badColorTypePixels = new Uint8Array([0]);
    const badColorType = buildUnfilteredPng({
      width: 1,
      height: 1,
      colorType: 5,
      channels: 1,
      pixels: badColorTypePixels,
    });
    expect(() => decodePngToRgba(badColorType)).toThrow(/unsupported PNG colour type 5/);

    // Corrupted IDAT zlib stream.
    const ihdr = new Uint8Array(13);
    const view = new DataView(ihdr.buffer);
    view.setUint32(0, 1, false);
    view.setUint32(4, 1, false);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const corrupt = concatBytes([
      PNG_SIGNATURE,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', new Uint8Array([0xff, 0xff, 0xff])),
      pngChunk('IEND', new Uint8Array(0)),
    ]);
    expect(() => decodePngToRgba(corrupt)).toThrow(/IDAT inflate failed/);
  });

  it.skipIf(!REAL_TILE_PATH)('可选：解码真实 AWS Terrarium 瓦片（GEO_REAL_TILE）', () => {
    const bytes = new Uint8Array(readFileSync(REAL_TILE_PATH as string));
    const decoded = decodeTerrariumPng(bytes);
    expect(decoded.width).toBe(256);
    expect(decoded.height).toBe(256);
    let positive = 0;
    let max = 0;
    for (const value of decoded.elevations) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      if (value > 0) positive++;
      if (value > max) max = value;
    }
    expect(positive).toBeGreaterThan(0);
    expect(max).toBeLessThan(9000);
  });
});

// ---------------------------------------------------------------------------
// 9. Fine tile sampling (pure)
// ---------------------------------------------------------------------------

describe('sampleFineTileMap 精细瓦片采样', () => {
  it('常量瓦片返回精确高程与来源信息', () => {
    const tile = syntheticTile(11, TILE_A.x, TILE_A.y, () => 200);
    const map = new Map<string, TerrariumTile>([[tile.key, tile]]);
    const sample = sampleFineTileMap(map, CENTER.lat, CENTER.lon)!;
    expect(sample).not.toBeNull();
    expect(sample.source).toBe('fine');
    expect(sample.zoom).toBe(11);
    expect(sample.tileKey).toBe(KEY_A);
    expect(sample.elevationM).toBe(200);
    expect(sample.cellSizeDeg).toBeCloseTo(360 / (2048 * 256), 12);
    expect(sample.cellSizeM).toBeCloseTo(terrariumPixelSizeM(CENTER.lat, 11), 9);
    expect(sample.resolutionLabel).toMatch(/Terrarium z11/);
    expect(sampleFineTileMap(map, 0, 0)).toBeNull();
    expect(sampleFineTileMap(new Map(), CENTER.lat, CENTER.lon)).toBeNull();
    expect(sampleFineTileMap(map, NaN, CENTER.lon)).toBeNull();
    expect(sampleFineTileMap(map, 91, CENTER.lon)).toBeNull();
  });

  it('瓦片内双线性采样与负值归零', () => {
    const tile = syntheticTile(0, 0, 0, (col, row) => col * 0.5 + row * 2);
    const map = new Map<string, TerrariumTile>([[tile.key, tile]]);
    // lon 0, lat 0 -> global pixel 128/128 -> pixel-centre coordinates 127.5/127.5.
    const sample = sampleFineTileMap(map, 0, 0)!;
    expect(sample.elevationM).toBeCloseTo(318.75, 3);
    const negative = syntheticTile(0, 0, 0, () => -50);
    const negSample = sampleFineTileMap(new Map([[negative.key, negative]]), 0, 0)!;
    expect(negSample.elevationM).toBe(0);
  });

  it('跨 180° 经线时环绕到另一侧瓦片；只有单瓦片时使用边缘像素', () => {
    const colTile = syntheticTile(0, 0, 0, (col) => (col === 0 ? 1000 : col));
    const map = new Map<string, TerrariumTile>([[colTile.key, colTile]]);
    // lon 0 -> halfway between col 127 and 128.
    expect(sampleFineTileMap(map, 0, 0)!.elevationM).toBeCloseTo(127.5, 3);
    // lon 180 (wrapped to -180) -> halfway between col 255 and wrapped col 0 (1000).
    expect(sampleFineTileMap(map, 0, 180)!.elevationM).toBeCloseTo((255 + 1000) / 2, 3);
    expect(sampleFineTileMap(map, 0, -180)!.elevationM).toBeCloseTo((255 + 1000) / 2, 3);
  });

  it('瓦片接缝：相邻瓦片存在时插值，缺失时夹取到当前瓦片边缘', () => {
    const west = syntheticTile(1, 0, 0, () => 100);
    const east = syntheticTile(1, 1, 0, () => 200);
    // lon 0 at zoom 1 sits exactly on the seam between tile x=0 and x=1.
    const both = new Map<string, TerrariumTile>([
      [west.key, west],
      [east.key, east],
    ]);
    expect(sampleFineTileMap(both, 40, 0)!.elevationM).toBeCloseTo(150, 2);
    expect(sampleFineTileMap(both, 40, -1e-7)!.elevationM).toBeCloseTo(150, 2);
    const onlyEast = new Map<string, TerrariumTile>([[east.key, east]]);
    expect(sampleFineTileMap(onlyEast, 40, 0)!.elevationM).toBe(200);
    expect(sampleFineTileMap(onlyEast, 40, 0)!.tileKey).toBe('1/1/0');
    // Across the antimeridian at zoom 1: tile x=1 (300) and x=0 (400).
    const tEast = syntheticTile(1, 1, 0, () => 300);
    const tWest = syntheticTile(1, 0, 0, () => 400);
    const bothWrap = new Map<string, TerrariumTile>([
      [tEast.key, tEast],
      [tWest.key, tWest],
    ]);
    const wrapped = sampleFineTileMap(bothWrap, 40, 179.999)!;
    expect(wrapped.elevationM).toBeGreaterThan(300);
    expect(wrapped.elevationM).toBeLessThan(400);
    expect(wrapped.tileKey).toBe('1/1/0');
    const onlyT = new Map<string, TerrariumTile>([[tEast.key, tEast]]);
    expect(sampleFineTileMap(onlyT, 40, 179.999)!.elevationM).toBe(300);
  });

  it('最高 zoom 优先；损坏瓦片被跳过并回退到较低 zoom', () => {
    const z10Coord = lonLatToTile(CENTER.lat, CENTER.lon, 10);
    const z10 = syntheticTile(10, z10Coord.x, z10Coord.y, () => 10);
    const z11 = syntheticTile(11, TILE_A.x, TILE_A.y, () => 20);
    const both = new Map<string, TerrariumTile>([
      [z10.key, z10],
      [z11.key, z11],
    ]);
    expect(sampleFineTileMap(both, CENTER.lat, CENTER.lon)!.elevationM).toBe(20);
    expect(sampleFineTileMap(both, CENTER.lat, CENTER.lon)!.zoom).toBe(11);
    const broken = { ...z11, elevations: new Float32Array(10) };
    const withBroken = new Map<string, TerrariumTile>([
      [z10.key, z10],
      [z11.key, broken],
    ]);
    const fallback = sampleFineTileMap(withBroken, CENTER.lat, CENTER.lon)!;
    expect(fallback.zoom).toBe(10);
    expect(fallback.elevationM).toBe(10);
    expect(sampleFineTileMap(new Map([[z11.key, broken]]), CENTER.lat, CENTER.lon)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 10. FineTerrainPack (fake fetch + generated PNGs, no network)
// ---------------------------------------------------------------------------

describe('FineTerrainPack：下载、存储、采样与清除', () => {
  const RADIUS_KM = 15;

  function makeAroundFixture(): {
    coords: TileCoord[];
    replies: Map<string, Uint8Array>;
    expected: Map<string, number>;
  } {
    const coords = tilesForRegion(CENTER.lat, CENTER.lon, RADIUS_KM, DEFAULT_FINE_ZOOM);
    const replies = new Map<string, Uint8Array>();
    const expected = new Map<string, number>();
    coords.forEach((coord, index) => {
      const key = tileKey(coord.z, coord.x, coord.y);
      const elevation = 100 + index * 10;
      expected.set(key, elevation);
      replies.set(key, constantTerrariumPng(elevation));
    });
    return { coords, replies, expected };
  }

  it('downloadAround：下载覆盖区域、进度回调、IndexedDB 替换存储、精细采样', async () => {
    const { coords, replies, expected } = makeAroundFixture();
    expect(coords.length).toBeGreaterThan(1);
    expect(coords.length).toBeLessThanOrEqual(64);
    const storage = new MemoryTileStorage();
    const calls: string[] = [];
    const progress: DownloadProgress[] = [];
    const pack = new FineTerrainPack({
      storage,
      fetchImpl: makeTileFetch(replies, calls),
      retries: 0,
      concurrency: 3,
    });
    await pack.init();
    expect(pack.getUsage().tileCount).toBe(0);
    expect(pack.sampleFine(CENTER.lat, CENTER.lon)).toBeNull();

    const summary = await pack.downloadAround(CENTER.lat, CENTER.lon, RADIUS_KM, {
      zoom: 11,
      onProgress: (event) => progress.push({ ...event }),
    });
    expect(summary.requested).toBe(coords.length);
    expect(summary.downloaded).toBe(coords.length);
    expect(summary.reused).toBe(0);
    expect(summary.failed).toBe(0);
    expect(summary.zoom).toBe(11);
    expect(summary.bytes).toBeGreaterThan(coords.length * 100);
    expect(summary.tiles).toEqual(coords);
    expect(calls.length).toBe(coords.length);
    for (const call of calls) {
      expect(call).toMatch(
        /^https:\/\/s3\.amazonaws\.com\/elevation-tiles-prod\/terrarium\/11\/\d+\/\d+\.png$/,
      );
    }

    // Progress: starts fetching, passes saving, ends done; completed never decreases.
    expect(progress.length).toBeGreaterThan(2);
    expect(progress[0].phase).toBe('fetching');
    expect(progress.some((event) => event.phase === 'saving')).toBe(true);
    expect(progress[progress.length - 1].phase).toBe('done');
    expect(progress[progress.length - 1].completed).toBe(coords.length);
    expect(progress[progress.length - 1].downloaded).toBe(coords.length);
    expect(progress[progress.length - 1].reused).toBe(0);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i].completed).toBeGreaterThanOrEqual(progress[i - 1].completed);
      expect(progress[i].total).toBe(coords.length);
    }

    const usage = pack.getUsage();
    expect(usage.tileCount).toBe(coords.length);
    expect(usage.zooms).toEqual([11]);
    expect(usage.tileCountByZoom[11]).toBe(coords.length);
    expect(usage.elevationBytes).toBe(coords.length * 256 * 256 * 4);
    expect(usage.estimatedStorageBytes).toBeGreaterThan(usage.elevationBytes);
    expect(usage.keys).toEqual([...usage.keys].sort());
    expect(usage.keys).toContain(KEY_A);
    expect(usage.invalidStoredTiles).toBe(0);

    const sample = pack.sampleFine(CENTER.lat, CENTER.lon)!;
    expect(sample).not.toBeNull();
    expect(sample.source).toBe('fine');
    expect(sample.zoom).toBe(11);
    expect(sample.tileKey).toBe(KEY_A);
    expect(sample.elevationM).toBe(expected.get(KEY_A));
    expect(sample.cellSizeM).toBeCloseTo(terrariumPixelSizeM(CENTER.lat, 11), 9);
    expect(pack.hasCoverage(CENTER.lat, CENTER.lon)).toBe(true);
    expect(pack.hasCoverage(0, 0)).toBe(false);
    expect(pack.sampleFine(0, 0)).toBeNull();
    expect(pack.sampleFine(23.13, 113.46)!.tileKey).toBe(KEY_B);

    // GeoModel uses the fine pack where covered and the base DEM elsewhere.
    const fineAlt = geo.altimetry(500, CENTER.lat, CENTER.lon, pack)!;
    expect(fineAlt.terrainSource).toBe('fine');
    expect(fineAlt.terrainM).toBe(expected.get(KEY_A));
    expect(fineAlt.coarseErrorM).toBeNull();
    expect(fineAlt.coarseErrorFt).toBeNull();
    expect(fineAlt.aglM).toBeCloseTo(500 - fineAlt.geoidN - expected.get(KEY_A)!, 9);
    const baseAlt = geo.altimetry(500, 0, 0, pack)!;
    expect(baseAlt.terrainSource).toBe('base');
    expect(baseAlt.coarseErrorM).not.toBeNull();
  });

  it('已保存的瓦片在新实例中从存储加载且重复下载不联网', async () => {
    const { coords, replies, expected } = makeAroundFixture();
    const storage = new MemoryTileStorage();
    const first = new FineTerrainPack({ storage, fetchImpl: makeTileFetch(replies, []), retries: 0 });
    await first.init();
    await first.downloadAround(CENTER.lat, CENTER.lon, RADIUS_KM);

    const calls: string[] = [];
    const second = new FineTerrainPack({ storage, fetchImpl: makeTileFetch(new Map(), calls), retries: 0 });
    expect(second.isLoaded).toBe(false);
    await second.init();
    expect(second.isLoaded).toBe(true);
    expect(second.getUsage().tileCount).toBe(coords.length);
    expect(second.sampleFine(CENTER.lat, CENTER.lon)!.elevationM).toBe(expected.get(KEY_A));
    const summary = await second.downloadAround(CENTER.lat, CENTER.lon, RADIUS_KM);
    expect(summary.requested).toBe(coords.length);
    expect(summary.reused).toBe(coords.length);
    expect(summary.downloaded).toBe(0);
    expect(summary.bytes).toBe(0);
    expect(calls.length).toBe(0);
    expect(second.getUsage().tileCount).toBe(coords.length);
  });

  it('clear 同时清除存储和内存；openFineTerrainPack 读取空存储', async () => {
    const storage = new MemoryTileStorage();
    const replies = new Map<string, Uint8Array>([[KEY_A, constantTerrariumPng(250)]]);
    const pack = await openFineTerrainPack({ storage, fetchImpl: makeTileFetch(replies, []), retries: 0 });
    await pack.downloadTiles([TILE_A]);
    expect(pack.getUsage().tileCount).toBe(1);
    expect(pack.hasCoverage(CENTER.lat, CENTER.lon)).toBe(true);

    await pack.clear();
    expect(pack.getUsage().tileCount).toBe(0);
    expect(pack.getUsage().elevationBytes).toBe(0);
    expect(pack.sampleFine(CENTER.lat, CENTER.lon)).toBeNull();
    expect(pack.hasCoverage(CENTER.lat, CENTER.lon)).toBe(false);

    const reopened = await openFineTerrainPack({ storage, fetchImpl: makeTileFetch(new Map(), []) });
    expect(reopened.getUsage().tileCount).toBe(0);
    expect(reopened.sampleFine(CENTER.lat, CENTER.lon)).toBeNull();
    // GeoModel falls back to the base DEM after clearing.
    const alt = geo.altimetry(500, CENTER.lat, CENTER.lon, reopened)!;
    expect(alt.terrainSource).toBe('base');
  });

  it('404 / 非 PNG 瓦片整批失败且不留下部分包', async () => {
    // 404 on the second tile.
    const storage404 = new MemoryTileStorage();
    const calls404: string[] = [];
    const pack404 = new FineTerrainPack({
      storage: storage404,
      fetchImpl: makeTileFetch(
        new Map<string, TileReply>([
          [KEY_A, constantTerrariumPng(250)],
          [KEY_B, '404'],
        ]),
        calls404,
      ),
      retries: 2,
    });
    await pack404.init();
    let error: unknown;
    try {
      await pack404.downloadTiles([TILE_A, TILE_B]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(FinePackError);
    expect((error as FinePackError).name).toBe('FinePackError');
    expect((error as FinePackError).code).toBe('download-failed');
    expect((error as FinePackError).tileKey).toBe(KEY_B);
    expect((error as FinePackError).message).toContain(KEY_B);
    // 404 is not retried even though retries=2.
    expect(calls404.length).toBe(2);
    expect(pack404.getUsage().tileCount).toBe(0);
    expect(pack404.sampleFine(CENTER.lat, CENTER.lon)).toBeNull();
    const check404 = new FineTerrainPack({ storage: storage404, fetchImpl: makeTileFetch(new Map(), []) });
    await check404.init();
    expect(check404.getUsage().tileCount).toBe(0);

    // Invalid PNG bytes -> decode-failed.
    const storageDecode = new MemoryTileStorage();
    const packDecode = new FineTerrainPack({
      storage: storageDecode,
      fetchImpl: makeTileFetch(
        new Map<string, TileReply>([
          [KEY_A, constantTerrariumPng(250)],
          [KEY_B, new Uint8Array([1, 2, 3, 4])],
        ]),
        [],
      ),
      retries: 0,
    });
    await packDecode.init();
    await expect(packDecode.downloadTiles([TILE_A, TILE_B])).rejects.toMatchObject({
      name: 'FinePackError',
      code: 'decode-failed',
      tileKey: KEY_B,
    });
    expect(packDecode.getUsage().tileCount).toBe(0);
    const checkDecode = new FineTerrainPack({ storage: storageDecode, fetchImpl: makeTileFetch(new Map(), []) });
    await checkDecode.init();
    expect(checkDecode.getUsage().tileCount).toBe(0);
  });

  it('更新已有地形包失败时保留旧瓦片（原子提交）', async () => {
    const storage = new MemoryTileStorage();
    const pngA = constantTerrariumPng(250);
    const first = new FineTerrainPack({
      storage,
      fetchImpl: makeTileFetch(new Map([[KEY_A, pngA]]), []),
      retries: 0,
    });
    await first.init();
    const firstSummary = await first.downloadTiles([TILE_A]);
    expect(firstSummary.downloaded).toBe(1);
    expect(first.getUsage().keys).toEqual([KEY_A]);

    const calls: string[] = [];
    const second = new FineTerrainPack({
      storage,
      fetchImpl: makeTileFetch(new Map([[KEY_A, pngA]]), calls),
      retries: 0,
    });
    await second.init();
    await expect(second.downloadTiles([TILE_A, TILE_B])).rejects.toMatchObject({
      code: 'download-failed',
      tileKey: KEY_B,
    });
    // A was reused (no fetch); only the missing B was requested and failed.
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain('/11/1669/888.png');
    expect(second.getUsage().keys).toEqual([KEY_A]);
    expect(second.hasCoverage(CENTER.lat, CENTER.lon)).toBe(true);
    expect(second.hasCoverage(POINT_B.lat, POINT_B.lon)).toBe(false);
    expect(second.sampleFine(CENTER.lat, CENTER.lon)!.elevationM).toBe(250);

    const reopened = new FineTerrainPack({ storage, fetchImpl: makeTileFetch(new Map(), []) });
    await reopened.init();
    expect(reopened.getUsage().keys).toEqual([KEY_A]);
    expect(reopened.sampleFine(POINT_B.lat, POINT_B.lon)).toBeNull();
  });

  it('瞬时 500 可重试成功；网络错误可重试；重试次数耗尽后失败', async () => {
    const storage = new MemoryTileStorage();
    const calls: string[] = [];
    const pngA = constantTerrariumPng(250);
    const pack = new FineTerrainPack({
      storage,
      fetchImpl: makeTileFetch(new Map<string, TileReply | TileReply[]>([[KEY_A, ['500', pngA]]]), calls),
      retries: 1,
      concurrency: 1,
    });
    await pack.init();
    const summary = await pack.downloadTiles([TILE_A]);
    expect(summary.downloaded).toBe(1);
    expect(calls.length).toBe(2);
    expect(pack.sampleFine(CENTER.lat, CENTER.lon)!.elevationM).toBe(250);

    const networkCalls: string[] = [];
    const networkPack = new FineTerrainPack({
      storage: new MemoryTileStorage(),
      fetchImpl: makeTileFetch(
        new Map<string, TileReply | TileReply[]>([[KEY_A, ['network', pngA]]]),
        networkCalls,
      ),
      retries: 1,
    });
    await networkPack.init();
    await networkPack.downloadTiles([TILE_A]);
    expect(networkCalls.length).toBe(2);
    expect(networkPack.getUsage().tileCount).toBe(1);

    const exhaustedCalls: string[] = [];
    const exhausted = new FineTerrainPack({
      storage: new MemoryTileStorage(),
      fetchImpl: makeTileFetch(
        new Map<string, TileReply | TileReply[]>([[KEY_A, ['500', '500', '500']]]),
        exhaustedCalls,
      ),
      retries: 1,
    });
    await exhausted.init();
    await expect(exhausted.downloadTiles([TILE_A])).rejects.toMatchObject({ code: 'download-failed' });
    expect(exhaustedCalls.length).toBe(2);
    expect(exhausted.getUsage().tileCount).toBe(0);
  });

  it('AbortSignal：预取消不发请求；中途取消不改动存储', async () => {
    const preStorage = new MemoryTileStorage();
    const preCalls: string[] = [];
    const preController = new AbortController();
    preController.abort();
    const prePack = new FineTerrainPack({
      storage: preStorage,
      fetchImpl: makeTileFetch(new Map([[KEY_A, constantTerrariumPng(250)]]), preCalls),
      retries: 0,
    });
    await prePack.init();
    await expect(prePack.downloadTiles([TILE_A], { signal: preController.signal })).rejects.toMatchObject({
      name: 'FinePackError',
      code: 'aborted',
    });
    expect(preCalls.length).toBe(0);
    expect(prePack.getUsage().tileCount).toBe(0);

    const storage = new MemoryTileStorage();
    const calls: string[] = [];
    const controller = new AbortController();
    const abortingFetch: FineFetch = async (url, init) => {
      calls.push(url);
      controller.abort();
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      return new Response(arrayBufferOf(constantTerrariumPng(250)), { status: 200 });
    };
    const pack = new FineTerrainPack({ storage, fetchImpl: abortingFetch, retries: 0, concurrency: 1 });
    await pack.init();
    await expect(
      pack.downloadTiles([TILE_A, TILE_B], { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'FinePackError', code: 'aborted' });
    expect(calls.length).toBe(1);
    expect(pack.getUsage().tileCount).toBe(0);
    const check = new FineTerrainPack({ storage, fetchImpl: makeTileFetch(new Map(), []) });
    await check.init();
    expect(check.getUsage().tileCount).toBe(0);
  });

  it('参数与区域校验：非法坐标、超大区域、重复与空列表', async () => {
    const calls: string[] = [];
    const pack = createMemoryFinePack({
      fetchImpl: makeTileFetch(new Map(), calls),
      retries: 0,
    });
    await pack.init();
    await expect(pack.downloadTiles([{ z: 11, x: 2048, y: 0 }])).rejects.toMatchObject({ code: 'invalid-tile' });
    await expect(pack.downloadTiles([{ z: 11, x: 0, y: 2048 }])).rejects.toMatchObject({ code: 'invalid-tile' });
    await expect(pack.downloadTiles([{ z: 11, x: -1, y: 0 }])).rejects.toMatchObject({ code: 'invalid-tile' });
    await expect(pack.downloadTiles([{ z: 1.5, x: 0, y: 0 }])).rejects.toMatchObject({ code: 'invalid-tile' });
    await expect(pack.downloadAround(91, 0, 5)).rejects.toMatchObject({ code: 'invalid-region' });
    await expect(pack.downloadAround(0, 0, -5)).rejects.toMatchObject({ code: 'invalid-region' });
    await expect(pack.downloadAround(0, 0, 0)).rejects.toMatchObject({ code: 'invalid-region' });
    await expect(pack.downloadAround(0, 0, 5, { zoom: 11, maxTiles: 0 })).rejects.toMatchObject({
      code: 'invalid-region',
    });
    await expect(pack.downloadAround(0, 0, 5000, { zoom: 11 })).rejects.toMatchObject({ code: 'too-many-tiles' });
    await expect(pack.downloadAround(89.9, 10, 5, { zoom: 11 })).rejects.toMatchObject({ code: 'too-many-tiles' });
    expect(calls.length).toBe(0);

    const empty = await pack.downloadTiles([]);
    expect(empty.requested).toBe(0);
    expect(empty.downloaded).toBe(0);
    expect(empty.reused).toBe(0);
    expect(empty.bytes).toBe(0);
    expect(empty.zoom).toBeNull();
    expect(empty.tiles).toEqual([]);
    expect(calls.length).toBe(0);

    // Duplicate coordinates are deduplicated before fetching.
    const dedupCalls: string[] = [];
    const dedup = new FineTerrainPack({
      storage: new MemoryTileStorage(),
      fetchImpl: makeTileFetch(new Map([[KEY_A, constantTerrariumPng(250)]]), dedupCalls),
      retries: 0,
    });
    await dedup.init();
    const dedupSummary = await dedup.downloadTiles([TILE_A, TILE_A, { ...TILE_A }]);
    expect(dedupSummary.requested).toBe(1);
    expect(dedupSummary.tiles).toEqual([TILE_A]);
    expect(dedupSummary.downloaded).toBe(1);
    expect(dedupCalls.length).toBe(1);
  });

  it('可注入解码器；尺寸不符的瓦片被拒绝', async () => {
    const customElevations = new Float32Array(256 * 256).fill(777);
    const decode = (): DecodedTerrariumTile => ({ width: 256, height: 256, elevations: customElevations });
    const pack = new FineTerrainPack({
      storage: new MemoryTileStorage(),
      fetchImpl: makeTileFetch(new Map([[KEY_A, new Uint8Array([9, 9, 9])]]), []),
      decode,
      retries: 0,
    });
    await pack.init();
    await pack.downloadTiles([TILE_A]);
    expect(pack.sampleFine(CENTER.lat, CENTER.lon)!.elevationM).toBe(777);
    expect(geo.altimetry(500, CENTER.lat, CENTER.lon, pack)!.terrainM).toBe(777);

    const badDecode = (): DecodedTerrariumTile => ({
      width: 128,
      height: 256,
      elevations: new Float32Array(128 * 256),
    });
    const badPack = new FineTerrainPack({
      storage: new MemoryTileStorage(),
      fetchImpl: makeTileFetch(new Map([[KEY_A, new Uint8Array([9])]]), []),
      decode: badDecode,
      retries: 0,
    });
    await expect(badPack.downloadTiles([TILE_A])).rejects.toMatchObject({ code: 'decode-failed' });
  });

  it('init 跳过损坏的已存瓦片并计数，不使整个地形包不可用', async () => {
    class StaticStorage implements TileStorage {
      constructor(public tiles: unknown[]) {}
      async loadAll(): Promise<TerrariumTile[]> {
        return this.tiles as TerrariumTile[];
      }
      async saveTiles(): Promise<void> {
        // no-op
      }
      async clear(): Promise<void> {
        this.tiles = [];
      }
    }
    const good = syntheticTile(11, TILE_A.x, TILE_A.y, () => 123);
    const wrongKey = { ...good, key: '11/0/0' };
    const nanTile = syntheticTile(11, TILE_B.x, TILE_B.y, () => NaN);
    const storage = new StaticStorage([null, { foo: 'bar' }, wrongKey, nanTile, good]);
    const pack = new FineTerrainPack({
      storage: storage as unknown as TileStorage,
      fetchImpl: makeTileFetch(new Map(), []),
    });
    await pack.init();
    expect(pack.getUsage().tileCount).toBe(1);
    expect(pack.getUsage().invalidStoredTiles).toBe(4);
    expect(pack.sampleFine(CENTER.lat, CENTER.lon)!.elevationM).toBe(123);
    expect(pack.sampleFine(POINT_B.lat, POINT_B.lon)).toBeNull();
  });
});

describe('存储实现', () => {
  it('MemoryTileStorage 防御性拷贝、批量校验与清除', async () => {
    const storage = new MemoryTileStorage();
    const tile = syntheticTile(11, TILE_A.x, TILE_A.y, () => 10);
    await storage.saveTiles([tile]);
    tile.elevations[0] = 999;
    const firstRead = await storage.loadAll();
    expect(firstRead.length).toBe(1);
    expect(firstRead[0].elevations[0]).toBe(10);
    firstRead[0].elevations[1] = 555;
    const secondRead = await storage.loadAll();
    expect(secondRead[0].elevations[1]).toBe(10);
    await expect(storage.saveTiles([{ ...tile, key: 'bad-key' }])).rejects.toThrow(/invalid tile/);
    expect((await storage.loadAll()).length).toBe(1);
    await storage.clear();
    expect(await storage.loadAll()).toEqual([]);
  });

  it.skipIf(typeof indexedDB !== 'undefined')(
    'IndexedDbTileStorage 在无 IndexedDB 的 Node 环境给出明确错误',
    async () => {
      const storage = new IndexedDbTileStorage();
      // Constructor must not touch IndexedDB; only the operation rejects.
      await expect(storage.loadAll()).rejects.toThrow(/IndexedDB is not available/);
      await expect(storage.saveTiles([syntheticTile(0, 0, 0, () => 0)])).rejects.toThrow(
        /IndexedDB is not available/,
      );
    },
  );
});
