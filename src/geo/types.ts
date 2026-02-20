/**
 * Types shared by the offline geodata stack (geoid grid, base DEM, optional
 * fine terrain pack).  All elevations are metres; 1 m = 3.280839895013123 ft
 * (international foot).
 */

/** Layout metadata for one gzip-compressed int16 grid in `public/data/`. */
export interface GridMeta {
  id: string;
  description: string;
  file: string;
  encoding: string;
  dtype: 'int16';
  endianness: 'little';
  rows: number;
  cols: number;
  /** Physical value = stored int16 * scale. */
  scale: number;
  units: 'm';
  /**
   * Grid node coordinates.  Node (row, col) is at
   * latitude = latRow0 + row * latStep, longitude = lonCol0 + col * lonStep.
   * latStep is negative for every grid shipped by this project (row 0 is north).
   */
  latRow0: number;
  latStep: number;
  lonCol0: number;
  lonStep: number;
  /**
   * Number of columns in one full 360 degree longitude period.  For the geoid
   * ASCII source cols = periodCols + 1 (column 1440 repeats column 0 at 360
   * degrees); for the cell-centred DEM cols = periodCols.
   */
  periodCols: number;
  /** 'node' = samples sit on grid nodes (inclusive); 'cell-center' = samples at cell centres. */
  registration?: 'node' | 'cell-center';
  rawBytes: number;
  gzipBytes: number;
  /** SHA-256 of the .bin.gz file as shipped. */
  sha256: string;
  /** SHA-256 of the decompressed int16 bytes. */
  rawSha256: string;
  valueRangeM: [number, number];
}

export interface SourceMeta {
  name: string;
  provider?: string;
  url?: string;
  urlTemplate?: string;
  license: string;
  attribution?: string[];
  [key: string]: unknown;
}

export interface GeoidMeta extends GridMeta {
  registration?: 'node';
  source: SourceMeta;
  probeN?: Record<string, number>;
  notes?: string[];
}

export interface DemMeta extends GridMeta {
  registration: 'cell-center';
  source: SourceMeta;
  negativeElevationsClampedToZero: boolean;
  probeElevationM?: Record<string, number>;
  notes?: string[];
  processing?: string[];
  [key: string]: unknown;
}

export interface GeodataManifest {
  schema: string;
  version: number;
  generatedAt: string;
  units: 'm';
  geoid: GeoidMeta;
  dem: DemMeta;
  files?: Array<{ file: string; gzipBytes: number; sha256: string }>;
  attributionSummary?: string;
  disclaimer?: string;
  build?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Result of looking up terrain elevation at a position. */
export interface TerrainSample {
  /** Metres above mean sea level, never negative (negative source values are clamped to 0). */
  elevationM: number;
  source: 'base' | 'fine';
  /** Approximate east-west size of one grid cell / fine pixel at this latitude, in metres. */
  cellSizeM: number;
  /** Grid step in degrees of longitude (fine: one Mercator pixel). */
  cellSizeDeg: number;
  resolutionLabel: string;
  /** Present when source === 'fine'. */
  zoom?: number;
  tileKey?: string;
}

/** A fine terrain sample is always sourced from the downloaded Terrarium pack. */
export interface FineTerrainSample extends TerrainSample {
  source: 'fine';
  zoom: number;
  tileKey: string;
}

/**
 * Anything that can answer fine-terrain queries (typically FineTerrainPack).
 * Implementations must return null when the position is uncovered or invalid;
 * they must not hit the network.
 */
export interface FineTerrainSource {
  sampleFine(lat: number, lon: number): FineTerrainSample | null;
}

/** Result of the ellipsoid -> MSL -> AGL computation. */
export interface AltimetryResult {
  /** Wrapped longitude actually used, in [-180, 180). */
  lat: number;
  lon: number;
  ellipsoidM: number;
  /** EGM96 geoid undulation N at the position (metres). */
  geoidN: number;
  geoidSource: 'egm96-15';
  /** Mean sea level altitude = ellipsoid height - N. */
  mslM: number;
  mslFt: number;
  /** Terrain elevation used for AGL, metres MSL (clamped >= 0). */
  terrainM: number;
  terrainSource: 'base' | 'fine';
  terrain: TerrainSample;
  /** Height above the terrain directly below the position = MSL - DEM. Can be negative below terrain. */
  aglM: number;
  aglFt: number;
  /** True when MSL is below the sampled terrain (GPS noise, coarse DEM, or aircraft below ridge line). */
  belowTerrain: boolean;
  /**
   * Only when terrainSource === 'base': half of the base DEM cell width at this
   * latitude, in metres (a horizontal-position error scale, NOT a confidence
   * interval).  Null when the fine terrain pack supplied the sample.
   */
  coarseErrorM: number | null;
  coarseErrorFt: number | null;
}

/** One decoded Terrarium tile, as stored in IndexedDB / memory. */
export interface TerrariumTile {
  /** `${zoom}/${x}/${y}` */
  key: string;
  zoom: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Row-major (north to south), metres, negative values clamped to 0. */
  elevations: Float32Array;
}

/** Persistent store used by FineTerrainPack. */
export interface TileStorage {
  loadAll(): Promise<TerrariumTile[]>;
  /** Atomic commit: either all tiles become visible or none do. */
  saveTiles(tiles: TerrariumTile[]): Promise<void>;
  clear(): Promise<void>;
}
