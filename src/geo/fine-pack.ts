/**
 * Optional fine offline terrain pack.
 *
 * The user explicitly chooses a region; the pack then downloads the matching
 * Mapzen / AWS Terrarium PNG tiles (default zoom 11), decodes them to
 * elevations, and commits the whole batch atomically to IndexedDB.  Once
 * saved, `sampleFine(lat, lon)` answers queries purely from memory/IndexedDB
 * with no network access, and can be passed to GeoModel.altimetry/terrainAt as
 * the FineTerrainSource.  Failed or aborted downloads never leave a partial
 * pack behind.
 *
 * Node tests inject `storage`, `fetchImpl` and optionally `decode`; nothing in
 * the class touches the network or IndexedDB until a method is called.
 */

import { decodeTerrariumPng, type DecodedTerrariumTile } from './png';
import { IndexedDbTileStorage, isValidStoredTile, MemoryTileStorage } from './indexeddb';
import {
  sampleFineTileMap,
  TILE_SIZE,
  tileKey,
  tilesForRegion,
  type TileCoord,
} from './tile-math';
import type { FineTerrainSample, FineTerrainSource, TerrariumTile, TileStorage } from './types';

export const DEFAULT_FINE_ZOOM = 11;
export const DEFAULT_TILE_URL_TEMPLATE =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
export const DEFAULT_MAX_FINE_TILES = 64;

export type FinePackErrorCode =
  | 'invalid-region'
  | 'too-many-tiles'
  | 'invalid-tile'
  | 'download-failed'
  | 'decode-failed'
  | 'storage-failed'
  | 'aborted'
  | 'busy'
  | 'unavailable';

export class FinePackError extends Error {
  readonly code: FinePackErrorCode;
  readonly tileKey?: string;
  /** Internal hint: whether a failed tile fetch may succeed on retry. */
  readonly retryable: boolean;

  constructor(
    code: FinePackErrorCode,
    message: string,
    options: { cause?: unknown; tileKey?: string; retryable?: boolean } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'FinePackError';
    this.code = code;
    if (options.tileKey !== undefined) this.tileKey = options.tileKey;
    this.retryable = options.retryable ?? false;
  }
}

export type FineFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type TileDecodeFn = (pngBytes: Uint8Array) => DecodedTerrariumTile;

export type DownloadPhase = 'fetching' | 'decoding' | 'saving' | 'done' | 'error';

export interface DownloadProgress {
  phase: DownloadPhase;
  /** Number of unique tiles requested in this call. */
  total: number;
  /** Reused + downloaded + failed so far. */
  completed: number;
  reused: number;
  downloaded: number;
  failed: number;
  /** PNG bytes downloaded so far in this call. */
  bytes: number;
  currentKey?: string;
  error?: string;
}

export interface DownloadOptions {
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  /** Extra attempts per failed (retryable) tile. Default comes from the pack (2). */
  retries?: number;
  /** Parallel tile fetches. Default comes from the pack (4). */
  concurrency?: number;
}

export interface DownloadAroundOptions extends DownloadOptions {
  /** Terrarium zoom; default 11 (~76 m/px at the equator). */
  zoom?: number;
  /** Safety limit on tiles for the region; default 64. */
  maxTiles?: number;
}

export interface DownloadSummary {
  /** Unique tiles requested (order preserved, duplicates removed). */
  tiles: TileCoord[];
  requested: number;
  reused: number;
  downloaded: number;
  failed: number;
  /** PNG bytes transferred during this call. */
  bytes: number;
  zoom: number | null;
}

export interface FinePackUsage {
  loaded: boolean;
  tileCount: number;
  zooms: number[];
  tileCountByZoom: Record<number, number>;
  /** Elevation payload bytes held in memory (Float32 pixels). */
  elevationBytes: number;
  /** Rough IndexedDB footprint estimate: payload plus ~256 B bookkeeping per tile. */
  estimatedStorageBytes: number;
  keys: string[];
  invalidStoredTiles: number;
  downloading: boolean;
}

export interface FineTerrainPackOptions {
  /** Persistent store; defaults to IndexedDbTileStorage (touched only when init/download/clear runs). */
  storage?: TileStorage;
  /** Injectable fetch (required in Node); defaults to globalThis.fetch when present. */
  fetchImpl?: FineFetch;
  /** Injectable PNG decoder; defaults to decodeTerrariumPng. */
  decode?: TileDecodeFn;
  tileUrlTemplate?: string;
  /** Extra attempts per retryable tile failure (default 2, i.e. up to 3 tries). */
  retries?: number;
  /** Parallel fetches (default 4). */
  concurrency?: number;
  /** IndexedDB database name when using the default storage. */
  idbName?: string;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortLike(error: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError') ||
    (error instanceof FinePackError && error.code === 'aborted')
  );
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FinePackError('aborted', 'download aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new FinePackError('aborted', 'download aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class FineTerrainPack implements FineTerrainSource {
  private readonly storage: TileStorage;
  private readonly fetchImpl: FineFetch | null;
  private readonly decode: TileDecodeFn;
  private readonly tileUrlTemplate: string;
  private readonly defaultRetries: number;
  private readonly defaultConcurrency: number;
  private readonly tiles = new Map<string, TerrariumTile>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private busy = false;
  private invalidStoredTiles = 0;

  constructor(options: FineTerrainPackOptions = {}) {
    this.storage = options.storage ?? new IndexedDbTileStorage({ dbName: options.idbName });
    this.fetchImpl =
      options.fetchImpl ??
      (typeof fetch === 'function' ? (url, init) => fetch(url, init) : null);
    this.decode = options.decode ?? decodeTerrariumPng;
    this.tileUrlTemplate = options.tileUrlTemplate ?? DEFAULT_TILE_URL_TEMPLATE;
    this.defaultRetries = Math.max(0, clampInt(options.retries ?? 2, 0, 10));
    this.defaultConcurrency = clampInt(options.concurrency ?? 4, 1, 16);
  }

  /** Load previously saved tiles from storage into memory.  Safe to call repeatedly. */
  async init(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let stored: TerrariumTile[];
      try {
        stored = await this.storage.loadAll();
      } catch (error) {
        throw new FinePackError('storage-failed', `cannot read terrain pack storage: ${describeError(error)}`, {
          cause: error,
        });
      }
      let invalid = 0;
      for (const tile of stored) {
        if (isValidStoredTile(tile)) this.tiles.set(tile.key, tile);
        else invalid++;
      }
      this.invalidStoredTiles = invalid;
      this.loaded = true;
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get downloading(): boolean {
    return this.busy;
  }

  /**
   * Sample the downloaded pack at (lat, lon).  Returns null when the pack is
   * not loaded/has no covering tile or the coordinates are invalid.
   */
  sampleFine(lat: number, lon: number): FineTerrainSample | null {
    return sampleFineTileMap(this.tiles, lat, lon);
  }

  /** True when a downloaded tile of some zoom contains the position. */
  hasCoverage(lat: number, lon: number): boolean {
    return this.sampleFine(lat, lon) !== null;
  }

  /** Storage usage and tile inventory (for a settings screen). */
  getUsage(): FinePackUsage {
    let elevationBytes = 0;
    const tileCountByZoom: Record<number, number> = {};
    for (const tile of this.tiles.values()) {
      elevationBytes += tile.elevations.byteLength;
      tileCountByZoom[tile.zoom] = (tileCountByZoom[tile.zoom] ?? 0) + 1;
    }
    return {
      loaded: this.loaded,
      tileCount: this.tiles.size,
      zooms: Object.keys(tileCountByZoom)
        .map(Number)
        .sort((a, b) => a - b),
      tileCountByZoom,
      elevationBytes,
      estimatedStorageBytes: elevationBytes + this.tiles.size * 256,
      keys: [...this.tiles.keys()].sort(),
      invalidStoredTiles: this.invalidStoredTiles,
      downloading: this.busy,
    };
  }

  /**
   * Download the tiles covering a lat/lon bounding box around (lat, lon).
   * Throws FinePackError('too-many-tiles') before fetching anything when the
   * region would exceed maxTiles.
   */
  async downloadAround(
    lat: number,
    lon: number,
    radiusKm: number,
    options: DownloadAroundOptions = {},
  ): Promise<DownloadSummary> {
    const zoom = options.zoom ?? DEFAULT_FINE_ZOOM;
    const maxTiles = options.maxTiles ?? DEFAULT_MAX_FINE_TILES;
    let coords: TileCoord[];
    try {
      coords = tilesForRegion(lat, lon, radiusKm, zoom, maxTiles);
    } catch (error) {
      const message = describeError(error);
      const code: FinePackErrorCode = /exceeds maxTiles/.test(message) ? 'too-many-tiles' : 'invalid-region';
      throw new FinePackError(code, message, { cause: error });
    }
    return this.downloadTiles(coords, options);
  }

  /**
   * Download an explicit list of tiles.  Already stored tiles are reused
   * without network access.  Either every new tile is fetched, decoded and
   * committed, or the pack is left unchanged and an error is thrown.
   */
  async downloadTiles(
    tiles: readonly TileCoord[],
    options: DownloadOptions = {},
  ): Promise<DownloadSummary> {
    if (this.busy) {
      throw new FinePackError('busy', 'a terrain download or clear is already in progress');
    }
    if (!this.loaded) await this.init();

    const unique: TileCoord[] = [];
    const seen = new Set<string>();
    for (const coord of tiles) {
      const key = validateTileCoord(coord);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ z: coord.z, x: coord.x, y: coord.y });
    }
    const { signal } = options;
    if (signal?.aborted) throw new FinePackError('aborted', 'download aborted');

    const retries = Math.max(
      0,
      clampInt(options.retries ?? this.defaultRetries, 0, 10),
    );
    const concurrency = clampInt(options.concurrency ?? this.defaultConcurrency, 1, 16);
    const total = unique.length;
    const reusedCoords = unique.filter((c) => this.tiles.has(tileKey(c.z, c.x, c.y)));
    const newCoords = unique.filter((c) => !this.tiles.has(tileKey(c.z, c.x, c.y)));
    const reused = reusedCoords.length;

    const stats = { completed: reused, downloaded: 0, bytes: 0 };
    const emit = (phase: DownloadPhase, extra: Partial<DownloadProgress> = {}): void => {
      if (!options.onProgress) return;
      const progress: DownloadProgress = {
        phase,
        total,
        completed: stats.completed,
        reused,
        downloaded: stats.downloaded,
        failed: 0,
        bytes: stats.bytes,
        ...extra,
      };
      try {
        options.onProgress(progress);
      } catch {
        // A faulty progress listener must never break the download.
      }
    };

    if (total > 0) emit('fetching');
    if (newCoords.length === 0) {
      if (total > 0) emit('done');
      return {
        tiles: unique,
        requested: total,
        reused,
        downloaded: 0,
        failed: 0,
        bytes: 0,
        zoom: unique[0]?.z ?? null,
      };
    }

    this.busy = true;
    try {
      const state: { error: FinePackError | null } = { error: null };
      const results: TerrariumTile[] = [];
      const queue = newCoords.slice();
      const worker = async (): Promise<void> => {
        while (!state.error) {
          if (signal?.aborted) {
            state.error = new FinePackError('aborted', 'download aborted');
            break;
          }
          const coord = queue.shift();
          if (!coord) break;
          const key = tileKey(coord.z, coord.x, coord.y);
          try {
            const fetched = await this.fetchAndDecode(coord, retries, signal);
            results.push(fetched.tile);
            stats.downloaded++;
            stats.bytes += fetched.pngBytes;
            stats.completed++;
            emit('fetching', { currentKey: key });
          } catch (error) {
            const packError =
              error instanceof FinePackError
                ? error
                : new FinePackError('download-failed', `failed to download tile ${key}: ${describeError(error)}`, {
                    cause: error,
                    tileKey: key,
                  });
            if (!state.error) state.error = packError;
            break;
          }
        }
      };
      const workerCount = Math.min(concurrency, queue.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (state.error) {
        emit('error', { failed: 1, error: state.error.message });
        throw state.error;
      }

      emit('saving');
      try {
        await this.storage.saveTiles(results);
      } catch (error) {
        const storageError = new FinePackError(
          'storage-failed',
          `cannot save terrain tiles to storage: ${describeError(error)}`,
          { cause: error },
        );
        emit('error', { failed: 1, error: storageError.message });
        throw storageError;
      }
      for (const tile of results) this.tiles.set(tile.key, tile);
      emit('done');
      return {
        tiles: unique,
        requested: total,
        reused,
        downloaded: stats.downloaded,
        failed: 0,
        bytes: stats.bytes,
        zoom: unique[0]?.z ?? null,
      };
    } finally {
      this.busy = false;
    }
  }

  /** Remove every saved tile from storage and memory. */
  async clear(): Promise<void> {
    if (this.busy) {
      throw new FinePackError('busy', 'a terrain download or clear is already in progress');
    }
    this.busy = true;
    try {
      if (!this.loaded) await this.init();
      try {
        await this.storage.clear();
      } catch (error) {
        throw new FinePackError('storage-failed', `cannot clear terrain pack storage: ${describeError(error)}`, {
          cause: error,
        });
      }
      this.tiles.clear();
      this.invalidStoredTiles = 0;
    } finally {
      this.busy = false;
    }
  }

  private async fetchAndDecode(
    coord: TileCoord,
    retries: number,
    signal?: AbortSignal,
  ): Promise<{ tile: TerrariumTile; pngBytes: number }> {
    const key = tileKey(coord.z, coord.x, coord.y);
    if (!this.fetchImpl) {
      throw new FinePackError('download-failed', 'no fetch implementation available to download terrain tiles');
    }
    const url = this.tileUrlTemplate
      .replace('{z}', String(coord.z))
      .replace('{x}', String(coord.x))
      .replace('{y}', String(coord.y));
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) throw new FinePackError('aborted', 'download aborted');
      try {
        const response = await this.fetchImpl(url, {
          signal,
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
        });
        if (!response.ok) {
          const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
          throw new FinePackError(
            'download-failed',
            `failed to fetch tile ${key}: HTTP ${response.status} ${response.statusText}`.trim(),
            { tileKey: key, retryable },
          );
        }
        let buffer: ArrayBuffer;
        try {
          buffer = await response.arrayBuffer();
        } catch (error) {
          if (isAbortLike(error) || signal?.aborted) {
            throw new FinePackError('aborted', 'download aborted', { cause: error, tileKey: key });
          }
          throw new FinePackError('download-failed', `failed to read tile ${key}: ${describeError(error)}`, {
            cause: error,
            tileKey: key,
            retryable: true,
          });
        }
        if (buffer.byteLength === 0) {
          throw new FinePackError('download-failed', `empty response for tile ${key}`, {
            tileKey: key,
            retryable: true,
          });
        }
        const bytes = new Uint8Array(buffer);
        let decoded: DecodedTerrariumTile;
        try {
          decoded = this.decode(bytes);
        } catch (error) {
          throw new FinePackError('decode-failed', `cannot decode tile ${key}: ${describeError(error)}`, {
            cause: error,
            tileKey: key,
          });
        }
        if (
          !decoded ||
          decoded.width !== TILE_SIZE ||
          decoded.height !== TILE_SIZE ||
          !(decoded.elevations instanceof Float32Array) ||
          decoded.elevations.length !== TILE_SIZE * TILE_SIZE
        ) {
          throw new FinePackError(
            'decode-failed',
            `decoded tile ${key} is not a ${TILE_SIZE}x${TILE_SIZE} elevation grid`,
            { tileKey: key },
          );
        }
        const tile: TerrariumTile = {
          key,
          zoom: coord.z,
          x: coord.x,
          y: coord.y,
          width: TILE_SIZE,
          height: TILE_SIZE,
          elevations: decoded.elevations,
        };
        return { tile, pngBytes: bytes.byteLength };
      } catch (error) {
        if (isAbortLike(error) || signal?.aborted) {
          throw error instanceof FinePackError && error.code === 'aborted'
            ? error
            : new FinePackError('aborted', 'download aborted', { cause: error, tileKey: key });
        }
        const packError =
          error instanceof FinePackError
            ? error
            : new FinePackError('download-failed', `failed to fetch tile ${key}: ${describeError(error)}`, {
                cause: error,
                tileKey: key,
                retryable: true,
              });
        if (!packError.retryable || attempt >= retries) throw packError;
        const delayMs = 150 * 2 ** attempt;
        attempt++;
        await abortableDelay(delayMs, signal);
      }
    }
  }
}

function validateTileCoord(coord: TileCoord): string {
  if (
    !coord ||
    !Number.isInteger(coord.z) ||
    coord.z < 0 ||
    coord.z > 18 ||
    !Number.isInteger(coord.x) ||
    !Number.isInteger(coord.y)
  ) {
    throw new FinePackError('invalid-tile', `invalid tile coordinate: ${JSON.stringify(coord)}`);
  }
  const n = 2 ** coord.z;
  if (coord.x < 0 || coord.x >= n || coord.y < 0 || coord.y >= n) {
    throw new FinePackError(
      'invalid-tile',
      `tile coordinate out of range at zoom ${coord.z}: ${coord.x}/${coord.y}`,
    );
  }
  return tileKey(coord.z, coord.x, coord.y);
}

/** Create a pack, load stored tiles, and return it. */
export async function openFineTerrainPack(options: FineTerrainPackOptions = {}): Promise<FineTerrainPack> {
  const pack = new FineTerrainPack(options);
  await pack.init();
  return pack;
}

/** Convenience: a non-persistent in-memory pack (useful for tests or private browsing fallback). */
export function createMemoryFinePack(options: Omit<FineTerrainPackOptions, 'storage'> = {}): FineTerrainPack {
  return new FineTerrainPack({ ...options, storage: new MemoryTileStorage() });
}
