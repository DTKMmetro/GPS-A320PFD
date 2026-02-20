/**
 * Tile stores for the optional fine terrain pack.
 *
 * IndexedDbTileStorage is the default browser store (one atomic readwrite
 * transaction per download batch).  MemoryTileStorage is an in-memory store
 * for Node tests and for callers that prefer not to persist tiles.
 */

import type { TerrariumTile, TileStorage } from './types';
import { TILE_SIZE, tileKey } from './tile-math';

export const FINE_PACK_DB_NAME = 'gps-pfd-geo';
export const FINE_PACK_STORE_NAME = 'terrarium-tiles';

/** Structural + content validation for a stored tile. */
export function isValidStoredTile(value: unknown): value is TerrariumTile {
  if (!value || typeof value !== 'object') return false;
  const tile = value as Partial<TerrariumTile>;
  if (typeof tile.key !== 'string') return false;
  if (!Number.isInteger(tile.zoom) || (tile.zoom as number) < 0 || (tile.zoom as number) > 22) return false;
  const n = 2 ** (tile.zoom as number);
  if (!Number.isInteger(tile.x) || !Number.isInteger(tile.y)) return false;
  if ((tile.x as number) < 0 || (tile.x as number) >= n) return false;
  if ((tile.y as number) < 0 || (tile.y as number) >= n) return false;
  if (tile.key !== tileKey(tile.zoom as number, tile.x as number, tile.y as number)) return false;
  if (tile.width !== TILE_SIZE || tile.height !== TILE_SIZE) return false;
  if (!(tile.elevations instanceof Float32Array)) return false;
  if (tile.elevations.length !== (tile.width as number) * (tile.height as number)) return false;
  for (let i = 0; i < tile.elevations.length; i++) {
    if (!Number.isFinite(tile.elevations[i])) return false;
  }
  return true;
}

function cloneTile(tile: TerrariumTile): TerrariumTile {
  return {
    key: tile.key,
    zoom: tile.zoom,
    x: tile.x,
    y: tile.y,
    width: tile.width,
    height: tile.height,
    elevations: new Float32Array(tile.elevations),
  };
}

/** In-memory tile store (no persistence).  Defensive copies on read and write. */
export class MemoryTileStorage implements TileStorage {
  private readonly tiles = new Map<string, TerrariumTile>();

  async loadAll(): Promise<TerrariumTile[]> {
    return [...this.tiles.values()].map(cloneTile);
  }

  async saveTiles(tiles: TerrariumTile[]): Promise<void> {
    // Validate the whole batch before changing memory so the batch is atomic.
    for (const tile of tiles) {
      if (!isValidStoredTile(tile)) {
        throw new Error(`invalid tile for MemoryTileStorage: ${String((tile as Partial<TerrariumTile> | undefined)?.key)}`);
      }
    }
    for (const tile of tiles) this.tiles.set(tile.key, cloneTile(tile));
  }

  async clear(): Promise<void> {
    this.tiles.clear();
  }
}

export interface IndexedDbTileStorageOptions {
  dbName?: string;
  storeName?: string;
}

/**
 * IndexedDB-backed tile store.  The database is opened lazily (the constructor
 * touches no browser API), so the class can be imported and constructed in Node.
 */
export class IndexedDbTileStorage implements TileStorage {
  private readonly dbName: string;
  private readonly storeName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(options: IndexedDbTileStorageOptions = {}) {
    this.dbName = options.dbName ?? FINE_PACK_DB_NAME;
    this.storeName = options.storeName ?? FINE_PACK_STORE_NAME;
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      const factory = typeof indexedDB === 'undefined' ? undefined : indexedDB;
      if (!factory) {
        reject(new Error('IndexedDB is not available in this environment'));
        return;
      }
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(this.dbName, 1);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error(`cannot open IndexedDB "${this.dbName}"`));
      request.onblocked = () => reject(new Error(`IndexedDB "${this.dbName}" is blocked by another connection`));
    });
    this.dbPromise = promise;
    promise.catch(() => {
      if (this.dbPromise === promise) this.dbPromise = null;
    });
    return promise;
  }

  async loadAll(): Promise<TerrariumTile[]> {
    const db = await this.open();
    return new Promise<TerrariumTile[]>((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(this.storeName, 'readonly');
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const request = transaction.objectStore(this.storeName).getAll();
      request.onsuccess = () => resolve((request.result ?? []) as TerrariumTile[]);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB read aborted'));
    });
  }

  async saveTiles(tiles: TerrariumTile[]): Promise<void> {
    if (tiles.length === 0) return;
    const db = await this.open();
    return new Promise<void>((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(this.storeName, 'readwrite');
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const store = transaction.objectStore(this.storeName);
      for (const tile of tiles) store.put(tile);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB write aborted'));
    });
  }

  async clear(): Promise<void> {
    const db = await this.open();
    return new Promise<void>((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(this.storeName, 'readwrite');
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      transaction.objectStore(this.storeName).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB clear failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB clear aborted'));
    });
  }

  /** Close the underlying database connection (next operation reopens it). */
  async close(): Promise<void> {
    const promise = this.dbPromise;
    this.dbPromise = null;
    if (!promise) return;
    try {
      (await promise).close();
    } catch {
      // Database never opened; nothing to close.
    }
  }
}
