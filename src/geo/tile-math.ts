/**
 * Pure geometry helpers for Web-Mercator (slippy map) tiles and longitude
 * wrapping.  No DOM, network or IndexedDB access here, so everything in this
 * file is directly testable in Node.
 */

import type { FineTerrainSample, TerrariumTile } from './types';

/** Latitude limit of the Web-Mercator projection (where y -> +/- infinity). */
export const MERCATOR_MAX_LAT = 85.0511287798066;
/** Earth circumference at the equator in metres (WGS 84). */
export const EQUATORIAL_CIRCUMFERENCE_M = 40075016.686;
/** Metres per degree of latitude (spherical approximation used for coverage boxes). */
export const METRES_PER_DEG_LAT = 110574;
/** Metres per degree of longitude at the equator. */
export const METRES_PER_DEG_LON_EQUATOR = 111320;
/** Default Terrarium tile edge in pixels. */
export const TILE_SIZE = 256;
/** Average (equatorial) metres per pixel at zoom 0: 40075016.686 / 256. */
export const ZOOM0_PIXEL_M = EQUATORIAL_CIRCUMFERENCE_M / TILE_SIZE;

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

export interface LonLatBounds {
  north: number;
  south: number;
  west: number;
  east: number;
}

/** Normalise longitude to [-180, 180).  NaN/Infinity return NaN. */
export function wrapLongitude(lon: number): number {
  if (!Number.isFinite(lon)) return NaN;
  let wrapped = (((lon + 180) % 360) + 360) % 360 - 180;
  // Guard against tiny negative values rounding to exactly -180 vs 180.
  if (wrapped >= 180) wrapped -= 360;
  return Object.is(wrapped, -0) ? 0 : wrapped;
}

/** Mathematical modulo that always returns a value in [0, period). */
export function positiveModulo(value: number, period: number): number {
  const result = value % period;
  return result < 0 ? result + period : result;
}

export function isFiniteLatitude(lat: number): boolean {
  return Number.isFinite(lat) && lat >= -90 && lat <= 90;
}

export function isValidLonLat(lat: number, lon: number): boolean {
  return isFiniteLatitude(lat) && Number.isFinite(lon);
}

export function clampLatitude(lat: number): number {
  return Math.min(MERCATOR_MAX_LAT, Math.max(-MERCATOR_MAX_LAT, lat));
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

/** Total number of pixels along one axis of the whole world at `z`. */
export function worldSizePx(z: number): number {
  return TILE_SIZE * 2 ** z;
}

/**
 * Global Web-Mercator pixel coordinates of a lon/lat at zoom `z`.
 * x increases east from -180 deg; y increases south from the northern edge.
 * The returned x,y are in [0, 256 * 2^z) (y can equal ~size at the south edge).
 */
export function lonLatToWorldPixel(
  lat: number,
  lon: number,
  z: number,
): { px: number; py: number } {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new RangeError('lonLatToWorldPixel requires finite lat/lon');
  }
  if (!Number.isInteger(z) || z < 0 || z > 22) {
    throw new RangeError(`invalid zoom: ${z}`);
  }
  const size = worldSizePx(z);
  const lonWrapped = wrapLongitude(lon);
  const px = ((lonWrapped + 180) / 360) * size;
  const phi = (clampLatitude(lat) * Math.PI) / 180;
  const py = ((1 - Math.asinh(Math.tan(phi)) / Math.PI) / 2) * size;
  return { px, py };
}

/** Slippy-map tile containing lon/lat at zoom `z`.  Longitude wraps; latitude clamps to Mercator range. */
export function lonLatToTile(lat: number, lon: number, z: number): TileCoord {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new RangeError('lonLatToTile requires finite lat/lon');
  }
  const n = 2 ** z;
  const { px, py } = lonLatToWorldPixel(lat, lon, z);
  const maxIndex = n - 1;
  const x = Math.min(maxIndex, Math.max(0, Math.floor(px / TILE_SIZE)));
  const y = Math.min(maxIndex, Math.max(0, Math.floor(py / TILE_SIZE)));
  return { z, x, y };
}

/** Geographic bounds of tile (z, x, y).  `east`/`west` are not wrapped into [-180, 180). */
export function tileBoundsDeg(z: number, x: number, y: number): LonLatBounds {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const northY = y / n;
  const southY = (y + 1) / n;
  const latOfY = (fy: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * fy))) * 180) / Math.PI;
  return { north: latOfY(northY), south: latOfY(southY), west, east };
}

/** Inverse Mercator: latitude of a fractional tile-row position `fy` in [0, 1]. */
export function mercatorYToLat(fy: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * fy))) * 180) / Math.PI;
}

/** Fractional tile-row (north to south) of a latitude in [-90, 90]. */
export function latToMercatorY(lat: number): number {
  const phi = (clampLatitude(lat) * Math.PI) / 180;
  return (1 - Math.asinh(Math.tan(phi)) / Math.PI) / 2;
}

/**
 * Tiles at `zoom` covering a roughly circular region around (lat, lon).
 *
 * Coverage uses a latitude/longitude bounding box (not a true geodesic disk).
 * Throws a `RangeError` (converted to FinePackError by FineTerrainPack) when
 * the request is invalid or would exceed `maxTiles`.  Tile x wraps around the
 * antimeridian; y is clamped to the valid Mercator range.
 */
export function tilesForRegion(
  lat: number,
  lon: number,
  radiusKm: number,
  zoom: number,
  maxTiles = 64,
): TileCoord[] {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon)) {
    throw new RangeError('tilesForRegion: invalid latitude/longitude');
  }
  if (!Number.isFinite(radiusKm) || radiusKm <= 0) {
    throw new RangeError('tilesForRegion: radiusKm must be a positive number');
  }
  if (!Number.isInteger(zoom) || zoom < 0 || zoom > 16) {
    throw new RangeError('tilesForRegion: zoom must be an integer between 0 and 16');
  }
  if (!Number.isInteger(maxTiles) || maxTiles < 1) {
    throw new RangeError('tilesForRegion: maxTiles must be a positive integer');
  }
  const n = 2 ** zoom;
  const radiusM = radiusKm * 1000;
  const latN = Math.min(90, lat + radiusM / METRES_PER_DEG_LAT);
  const latS = Math.max(-90, lat - radiusM / METRES_PER_DEG_LAT);
  const yN = Math.max(0, Math.min(n - 1, Math.floor(latToMercatorY(latN) * n)));
  const yS = Math.max(0, Math.min(n - 1, Math.floor(latToMercatorY(latS) * n)));

  // Longitude half-width of the bounding box at the centre latitude.
  // Do not clamp cos(lat) aggressively: near the poles a small ground radius
  // spans many longitude columns.  Covering the full longitude band honestly
  // is safer than silently under-covering; the maxTiles guard then protects
  // the caller from downloading hundreds of tiles.
  const cosLat = Math.max(1e-12, Math.cos((lat * Math.PI) / 180));
  const dLon = radiusM / (METRES_PER_DEG_LON_EQUATOR * cosLat);
  const lonWrapped = wrapLongitude(lon);
  const xs: number[] = [];
  if (dLon >= 180) {
    for (let x = 0; x < n; x++) xs.push(x);
  } else {
    const xw = Math.floor(positiveModulo(lonWrapped - dLon + 180, 360) * (n / 360)) % n;
    const xe = Math.floor(positiveModulo(lonWrapped + dLon + 180, 360) * (n / 360)) % n;
    let x = xw;
    // Guard against a pathological loop; at most n tiles in a row.
    for (let guard = 0; guard <= n; guard++) {
      xs.push(x);
      if (x === xe) break;
      x = (x + 1) % n;
    }
  }
  const yCount = Math.max(0, yS - yN + 1);
  const total = xs.length * yCount;
  if (total > maxTiles) {
    throw new RangeError(
      `tilesForRegion: ${total} tiles requested (zoom ${zoom}) exceeds maxTiles ${maxTiles}; reduce radiusKm/zoom or raise maxTiles`,
    );
  }
  const result: TileCoord[] = [];
  for (let y = yN; y <= yS; y++) {
    for (const x of xs) result.push({ z: zoom, x, y });
  }
  return result;
}

/** Terrarium pixel value -> elevation in metres, before any clamping. */
export function terrariumValue(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

/** Approximate horizontal size of one Terrarium pixel at `lat` (metres). */
export function terrariumPixelSizeM(lat: number, zoom: number): number {
  if (Math.abs(lat) >= 90) return 0;
  const cosLat = Math.max(0, Math.cos((lat * Math.PI) / 180));
  return (ZOOM0_PIXEL_M * cosLat) / 2 ** zoom;
}

/**
 * Bilinearly sample a set of decoded Terrarium tiles at (lat, lon).
 *
 * - Longitude wraps around the globe and across the antimeridian.
 * - Latitude clamps to the tile set's Mercator extent (and +/-90 to the poles).
 * - At tile seams, a neighbouring tile at the same zoom is used when present;
 *   otherwise the edge pixel of the containing tile is used (no gap, slight
 *   discontinuity at the boundary of downloaded coverage).
 * - The highest zoom with a tile covering the point wins; if none covers it,
 *   lower zooms are tried, then null is returned.
 * - Elevations are clamped at 0 m (ocean / bathymetry / below-sea-level land)
 *   to match the base DEM's convention for AGL.
 */
export function sampleFineTileMap(
  tiles: ReadonlyMap<string, TerrariumTile>,
  lat: number,
  lon: number,
): FineTerrainSample | null {
  if (!isValidLonLat(lat, lon)) return null;
  if (tiles.size === 0) return null;
  const zooms = new Set<number>();
  for (const tile of tiles.values()) zooms.add(tile.zoom);
  const sorted = [...zooms].sort((a, b) => b - a);

  for (const z of sorted) {
    const coord = lonLatToTile(lat, lon, z);
    const containing = tiles.get(tileKey(z, coord.x, coord.y));
    if (!containing) continue;
    if (
      containing.width <= 0 ||
      containing.height <= 0 ||
      containing.elevations.length !== containing.width * containing.height
    ) {
      continue;
    }
    const n = 2 ** z;
    const size = n * TILE_SIZE;
    const { px, py } = lonLatToWorldPixel(lat, lon, z);
    // Continuous pixel-centre coordinates: pixel column c has centre c + 0.5.
    const gx = px - 0.5;
    const gy = py - 0.5;
    const ix0 = Math.floor(gx);
    const iy0 = Math.floor(gy);
    const fx = gx - ix0;
    const fy = gy - iy0;
    const tileOriginX = coord.x * TILE_SIZE;
    const tileOriginY = coord.y * TILE_SIZE;

    const lookup = (ix: number, iy: number): number | null => {
      const clampedY = Math.min(size - 1, Math.max(0, iy));
      const wrappedX = positiveModulo(ix, size);
      const tx = Math.floor(wrappedX / TILE_SIZE);
      const ty = Math.floor(clampedY / TILE_SIZE);
      const col = wrappedX - tx * TILE_SIZE;
      const row = clampedY - ty * TILE_SIZE;
      const tile = tiles.get(tileKey(z, tx, ty));
      if (!tile || col >= tile.width || row >= tile.height) return null;
      return tile.elevations[row * tile.width + col];
    };
    const clampedToContaining = (ix: number, iy: number): number => {
      const x = Math.min(tileOriginX + containing.width - 1, Math.max(tileOriginX, ix));
      const y = Math.min(tileOriginY + containing.height - 1, Math.max(tileOriginY, iy));
      // These coordinates are inside the containing tile by construction, so
      // the lookup must succeed; fall back to the edge pixel defensively.
      const value = lookup(x, y);
      if (value !== null) return value;
      const col = Math.min(containing.width - 1, Math.max(0, x - tileOriginX));
      const row = Math.min(containing.height - 1, Math.max(0, y - tileOriginY));
      return containing.elevations[row * containing.width + col];
    };
    const at = (ix: number, iy: number): number => lookup(ix, iy) ?? clampedToContaining(ix, iy);
    const v00 = at(ix0, iy0);
    const v10 = at(ix0 + 1, iy0);
    const v01 = at(ix0, iy0 + 1);
    const v11 = at(ix0 + 1, iy0 + 1);
    const value = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    if (!Number.isFinite(value)) continue;
    return {
      elevationM: Math.max(0, value),
      source: 'fine',
      zoom: z,
      tileKey: tileKey(z, coord.x, coord.y),
      cellSizeM: terrariumPixelSizeM(lat, z),
      cellSizeDeg: 360 / size,
      resolutionLabel: `Terrarium z${z} (~${Math.round(terrariumPixelSizeM(lat, z))} m/px at this latitude)`,
    };
  }
  return null;
}
