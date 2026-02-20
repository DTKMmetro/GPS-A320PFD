/**
 * GeoModel: offline geoid undulation, terrain elevation and GPS-altitude
 * altimetry (MSL / AGL) for the PFD's live mode.
 *
 * Data is loaded once from local, same-origin static files in `public/data/`
 * (served as `/data/...` in dev and `./data/...` in the built app).  Loading
 * never touches the network beyond those local files and never contacts the
 * Terrain Tiles service; the optional fine terrain pack is separate and only
 * downloads tiles after an explicit user action.
 *
 * Formula:  MSL = ellipsoid height (GPS h) - N (EGM96 geoid undulation)
 *           AGL = MSL - terrain elevation (DEM, metres above MSL)
 * These are approximations for a non-certified information display.  AGL is
 * the height above the terrain directly below the position, not clearance
 * along the flight path.
 */

import type {
  AltimetryResult,
  DemMeta,
  FineTerrainSample,
  FineTerrainSource,
  GeodataManifest,
  GeoidMeta,
  GridMeta,
  TerrainSample,
} from './types';
import { BinaryGrid, GeoDataError, validateGridMeta } from './grid';
import { isFiniteLatitude, wrapLongitude } from './tile-math';

/** Feet per metre (international foot). */
export const FEET_PER_METRE = 3.280839895013123;
/** Approximate metres per degree of longitude at the equator. */
export const BASE_LON_METRES_PER_DEGREE = 111320;

export type GeoFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface GeoModelLoadOptions {
  /**
   * Directory containing geodata-manifest.json and the .bin.gz files.
   * Relative URLs resolve against document.baseURI in a browser.  Node callers
   * (tests, tools) must pass an absolute URL or inject fetchImpl.
   */
  baseUrl?: string;
  /** Injectable fetch for tests / custom hosting. Defaults to globalThis.fetch. */
  fetchImpl?: GeoFetch;
  signal?: AbortSignal;
  /** Verify gzip SHA-256 against manifest hashes (requires WebCrypto / Node crypto.subtle). Default false. */
  verifyChecksums?: boolean;
}

export const MANIFEST_FILE = 'geodata-manifest.json';
export const GEOID_GRID_ID = 'egm96-15';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Base URL for the bundled data directory.
 * Browser: resolved against the document (works with Vite base './').
 * Non-browser: caller must supply a base URL to loadGeoModel(); './data/' is
 * returned only as a relative hint for custom fetch implementations.
 */
export function defaultDataBaseUrl(): string {
  if (
    typeof document !== 'undefined' &&
    typeof document.baseURI === 'string' &&
    document.baseURI.length > 0
  ) {
    try {
      return new URL('data/', document.baseURI).href;
    } catch {
      // fall through to the relative default
    }
  }
  return './data/';
}

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

function validateManifest(value: unknown): asserts value is GeodataManifest {
  if (!value || typeof value !== 'object') {
    throw new GeoDataError('geodata manifest is not an object');
  }
  const manifest = value as Partial<GeodataManifest>;
  if (typeof manifest.schema !== 'string' || !manifest.schema.startsWith('gps-pfd-geodata/')) {
    throw new GeoDataError(`unsupported geodata manifest schema: ${String(manifest.schema)}`);
  }
  if (manifest.version !== 1) {
    throw new GeoDataError(`unsupported geodata manifest version: ${String(manifest.version)}`);
  }
  const sections: Array<[string, unknown]> = [
    ['geoid', manifest.geoid],
    ['dem', manifest.dem],
  ];
  for (const [name, meta] of sections) {
    if (!meta || typeof meta !== 'object') {
      throw new GeoDataError(`geodata manifest is missing "${name}"`);
    }
    const grid = meta as Partial<GridMeta>;
    if (typeof grid.file !== 'string' || grid.file.length === 0) {
      throw new GeoDataError(`geodata manifest "${name}.file" is missing`);
    }
    try {
      validateGridMeta(grid as GridMeta, name);
    } catch (error) {
      throw new GeoDataError(`invalid geodata manifest: ${describeError(error)}`, { cause: error });
    }
  }
  if (manifest.geoid!.cols !== manifest.geoid!.periodCols + 1 && manifest.geoid!.cols !== manifest.geoid!.periodCols) {
    throw new GeoDataError('geoid grid must have periodCols equal to cols or cols - 1');
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const text = (await response.text()).slice(0, 200);
    return text ? `: ${text}` : '';
  } catch {
    return '';
  }
}

async function fetchManifest(
  url: string,
  fetchImpl: GeoFetch,
  signal?: AbortSignal,
): Promise<GeodataManifest> {
  let response: Response;
  try {
    response = await fetchImpl(url, { signal, headers: { Accept: 'application/json' } });
  } catch (error) {
    throw new GeoDataError(`failed to fetch ${url}: ${describeError(error)}`, { cause: error });
  }
  if (!response.ok) {
    throw new GeoDataError(
      `failed to fetch ${url}: HTTP ${response.status} ${response.statusText}${await readErrorMessage(response)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch (error) {
    throw new GeoDataError(`invalid JSON in ${url}: ${describeError(error)}`, { cause: error });
  }
  validateManifest(parsed);
  return parsed;
}

async function fetchBytes(
  url: string,
  fetchImpl: GeoFetch,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetchImpl(url, { signal, headers: { Accept: 'application/gzip, application/octet-stream' } });
  } catch (error) {
    throw new GeoDataError(`failed to fetch ${url}: ${describeError(error)}`, { cause: error });
  }
  if (!response.ok) {
    throw new GeoDataError(
      `failed to fetch ${url}: HTTP ${response.status} ${response.statusText}${await readErrorMessage(response)}`,
    );
  }
  try {
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new GeoDataError(`failed to read ${url}: ${describeError(error)}`, { cause: error });
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new GeoDataError('SHA-256 verification requires WebCrypto (crypto.subtle)');
  const digest = await subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class GeoModel {
  readonly manifest: GeodataManifest;
  readonly geoid: BinaryGrid;
  readonly dem: BinaryGrid;

  private constructor(manifest: GeodataManifest, geoid: BinaryGrid, dem: BinaryGrid) {
    this.manifest = manifest;
    this.geoid = geoid;
    this.dem = dem;
  }

  /**
   * Load the manifest and grids from a local data directory.
   * @param options base URL string or options object.
   */
  static async load(options: string | GeoModelLoadOptions = {}): Promise<GeoModel> {
    const opts: GeoModelLoadOptions = typeof options === 'string' ? { baseUrl: options } : options;
    const baseUrl = normalizeBaseUrl(opts.baseUrl ?? defaultDataBaseUrl());
    const fetchImpl: GeoFetch | undefined =
      opts.fetchImpl ?? (typeof fetch === 'function' ? (input, init) => fetch(input, init) : undefined);
    if (!fetchImpl) throw new GeoDataError('no fetch implementation available to load geodata');
    const manifest = await fetchManifest(`${baseUrl}${MANIFEST_FILE}`, fetchImpl, opts.signal);
    const geoidUrl = `${baseUrl}${manifest.geoid.file}`;
    const demUrl = `${baseUrl}${manifest.dem.file}`;
    const [geoidGz, demGz] = await Promise.all([
      fetchBytes(geoidUrl, fetchImpl, opts.signal),
      fetchBytes(demUrl, fetchImpl, opts.signal),
    ]);
    if (opts.verifyChecksums) {
      // A .bin.gz served with Content-Encoding: gzip arrives already
      // decompressed by the browser; accept either hash form in that case.
      const verify = async (bytes: Uint8Array, meta: GridMeta, label: string): Promise<void> => {
        const hash = await sha256Hex(bytes);
        if (hash === meta.sha256) return;
        if (bytes.byteLength === meta.rawBytes && hash === meta.rawSha256) return;
        throw new GeoDataError(`${label} checksum mismatch for ${meta.file}`);
      };
      await Promise.all([
        verify(geoidGz, manifest.geoid, 'geoid'),
        verify(demGz, manifest.dem, 'DEM'),
      ]);
    }
    return GeoModel.fromGzip(manifest, geoidGz, demGz);
  }

  /**
   * Build from a validated manifest plus the payload bytes of both grids (no
   * I/O).  Payloads may be gzip files or, when a static server already applied
   * `Content-Encoding: gzip`, the browser-decoded raw int16 grid bytes.
   */
  static fromGzip(manifest: GeodataManifest, geoidGzip: Uint8Array, demGzip: Uint8Array): GeoModel {
    validateManifest(manifest);
    const geoid = BinaryGrid.fromGzip(manifest.geoid, geoidGzip);
    const dem = BinaryGrid.fromGzip(manifest.dem, demGzip);
    if (geoid.meta.id !== GEOID_GRID_ID) {
      throw new GeoDataError(`unexpected geoid grid id "${geoid.meta.id}" (expected "${GEOID_GRID_ID}")`);
    }
    return new GeoModel(manifest, geoid, dem);
  }

  /**
   * EGM96 geoid undulation N in metres (geoid height above WGS 84 ellipsoid).
   * Returns null for non-finite coordinates or |lat| > 90.  Longitude wraps.
   */
  geoidUndulation(lat: number, lon: number): number | null {
    return this.geoid.sample(lat, lon);
  }

  /**
   * Terrain elevation at (lat, lon) in metres above MSL.
   * Uses the fine source when it has coverage and a finite sample; otherwise
   * falls back to the coarse base DEM.  Returns null for invalid coordinates.
   */
  terrainAt(
    lat: number,
    lon: number,
    fine?: FineTerrainSource | null,
  ): TerrainSample | null {
    if (!isFiniteLatitude(lat) || !Number.isFinite(lon)) return null;
    const lonWrapped = wrapLongitude(lon);
    if (fine) {
      let fineSample: FineTerrainSample | null = null;
      try {
        fineSample = fine.sampleFine(lat, lon);
      } catch {
        // A failing optional fine source must not break live altimetry; treat as uncovered.
        fineSample = null;
      }
      if (fineSample && Number.isFinite(fineSample.elevationM)) {
        return {
          elevationM: Math.max(0, fineSample.elevationM),
          source: 'fine',
          cellSizeM: fineSample.cellSizeM,
          cellSizeDeg: fineSample.cellSizeDeg,
          resolutionLabel: fineSample.resolutionLabel,
          zoom: fineSample.zoom,
          tileKey: fineSample.tileKey,
        };
      }
    }
    const base = this.dem.sample(lat, lonWrapped);
    if (base === null) return null;
    const cellSizeM = this.baseCellSizeM(lat);
    return {
      elevationM: Math.max(0, base),
      source: 'base',
      cellSizeM,
      cellSizeDeg: this.dem.meta.lonStep,
      resolutionLabel: `${this.dem.meta.registration === 'cell-center' ? 'base DEM' : 'DEM'} ${(this.dem.meta.lonStep * 60).toFixed(0)} arc-min`,
    };
  }

  /**
   * Convert ellipsoid height (GPS h) to MSL and AGL.
   *
   * Returns null for non-finite inputs, |lat| > 90, or unavailable data — never
   * substitutes 0.  AGL may be negative when MSL is below the sampled terrain
   * (then `belowTerrain` is true); callers that display RA should clamp to 0.
   */
  altimetry(
    ellipsoidM: number,
    lat: number,
    lon: number,
    fine?: FineTerrainSource | null,
  ): AltimetryResult | null {
    if (!Number.isFinite(ellipsoidM) || !isFiniteLatitude(lat) || !Number.isFinite(lon)) return null;
    const geoidN = this.geoidUndulation(lat, lon);
    if (geoidN === null) return null;
    const terrain = this.terrainAt(lat, lon, fine);
    if (terrain === null) return null;
    const mslM = ellipsoidM - geoidN;
    const aglM = mslM - terrain.elevationM;
    const coarseErrorM = terrain.source === 'base' ? this.baseCellSizeM(lat) / 2 : null;
    return {
      lat,
      lon: wrapLongitude(lon),
      ellipsoidM,
      geoidN,
      geoidSource: GEOID_GRID_ID,
      mslM,
      mslFt: mslM * FEET_PER_METRE,
      terrainM: terrain.elevationM,
      terrainSource: terrain.source,
      terrain,
      aglM,
      aglFt: aglM * FEET_PER_METRE,
      belowTerrain: aglM < 0,
      coarseErrorM,
      coarseErrorFt: coarseErrorM === null ? null : coarseErrorM * FEET_PER_METRE,
    };
  }

  /** Approximate east-west size of a base DEM cell at `lat`, in metres. */
  baseCellSizeM(lat: number): number {
    const meta = this.dem.meta;
    const cosLat = Math.max(0, Math.cos((lat * Math.PI) / 180));
    return BASE_LON_METRES_PER_DEGREE * cosLat * Math.abs(meta.lonStep);
  }
}

/** Convenience wrapper around {@link GeoModel.load}. */
export function loadGeoModel(options?: string | GeoModelLoadOptions): Promise<GeoModel> {
  return GeoModel.load(options);
}

/** Re-exported for callers that only need metadata types. */
export type { DemMeta, GeoidMeta, GeodataManifest };
