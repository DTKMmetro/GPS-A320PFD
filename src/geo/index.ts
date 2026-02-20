/**
 * Offline elevation / altimetry barrel for gps-pfd.
 *
 * Typical browser use:
 *
 *   import { loadGeoModel, openFineTerrainPack, DEFAULT_FINE_ZOOM } from './geo';
 *   const geo = await loadGeoModel();                 // local ./data only
 *   const alt = geo.altimetry(gpsEllipsoidM, lat, lon); // base DEM (fast, coarse)
 *   const pack = await openFineTerrainPack();          // reads IndexedDB, no network
 *   // after an explicit user action, e.g. "下载当前区域精细地形":
 *   await pack.downloadAround(lat, lon, 12, { zoom: 11, onProgress });
 *   const fineAlt = geo.altimetry(gpsEllipsoidM, lat, lon, pack);
 */

export * from './types';
export * from './tile-math';
export * from './grid';
export * from './geo-model';
export * from './png';
export * from './indexeddb';
export * from './fine-pack';
