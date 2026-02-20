/**
 * 离线矢量地图模块的桶导出。
 *
 * 最小集成：
 *   import { OfflineMap } from './map';
 *   import type { MapPosition } from './map';
 *   const map = new OfflineMap(document.querySelector('#map')!, { position: initialFix });
 *   map.setPosition(fix);   // 例如每次 GPS 更新
 *   map.destroy();          // 组件卸载
 *
 * 样式由 OfflineMap 自动 import（src/map/map.css），调用方无需再引 CSS。
 * 库内全部逻辑离线运行，不会请求在线瓦片、字体或图标；可选的离线卫星瓦片只从
 * 本地/同源 manifest 与本地文件读取（默认自动发现 map-tiles/eox2025/manifest.json，
 * 传 `satelliteManifestUrl: null` 可禁用，缺失时自动回退矢量底图）。
 */

export { OfflineMap } from './OfflineMap';
export type { OfflineMapOptions } from './OfflineMap';
export { MAP_TEST_IDS } from './selectors';
export type { MapTestId } from './selectors';

export { MapModel, DEFAULT_MAP_LAYERS } from './model';
export type {
  MapLayers,
  MapModelOptions,
  MapScaleRange,
  MapSnapshot,
  MapViewInput,
  OwnshipProjection,
} from './model';

export { WORLD, WORLD_PATHS, WORLD_SOURCE } from './world';
export { compileWorld, buildWorldPaths } from './worldGeometry';
export type {
  CompiledCountry,
  CompiledPolygon,
  CompiledWorld,
  GeoFeatureLike,
  LonLatRing,
  WorldPaths,
} from './worldGeometry';

export {
  SATELLITE_MANIFEST_SCHEMA,
  DEFAULT_SATELLITE_MANIFEST_URL,
  SATELLITE_TILE_SIZE,
  SATELLITE_MAX_ZOOM,
  MAX_MERCATOR_LATITUDE,
  SATELLITE_TILE_CACHE_LIMIT,
  SATELLITE_ATTRIBUTION_PREFIX,
  isValidSatelliteBbox,
  parseSatelliteManifest,
  resolveSatelliteManifestUrl,
  resolveTileUrl,
  clampSatelliteDpr,
  satelliteDisplayZoom,
  activeSatelliteLayers,
  clampTileZoom,
  tileCountAtZoom,
  mercatorYFraction,
  longitudeToTileX,
  latitudeToTileY,
  tileLongitudeWest,
  tileLongitudeEast,
  tileLatitudeNorth,
  tileLatitudeSouth,
  tileRangeForBbox,
  tileKey,
  tileKeyFromPath,
  satellitePlaceholderKeySet,
  satellitePlaceholderUrlSet,
  satelliteStripCount,
  planSatelliteDraw,
  appendSatelliteAttribution,
} from './satellite';
export type {
  SatelliteBbox,
  SatelliteLayer,
  SatelliteManifest,
  TileIndexRange,
  ActiveSatelliteLayer,
  SatelliteTilePlacement,
  SatelliteDrawGroup,
} from './satellite';

export {
  normalizeLongitude,
  normalizeDegrees,
  shortestLongitudeDelta,
  isValidLatitude,
  isValidLongitude,
  sanitizePosition,
  haversineDistanceMeters,
  accuracyCirclePx,
  bearingToVector,
  formatLatitude,
  formatLongitude,
  formatBearing,
  MEAN_EARTH_RADIUS_M,
  METERS_PER_DEGREE_LAT,
  METERS_PER_DEGREE_LON_EQUATOR,
  MIN_COS_LATITUDE,
} from './geo';
export type {
  AccuracyRadii,
  LatLon,
  MapPosition,
  MapPositionInput,
  PositionInput,
  ScreenVector,
} from './geo';

export {
  DEFAULT_VIEW_WIDTH,
  DEFAULT_VIEW_HEIGHT,
  WORLD_LONGITUDE_SPAN,
  WORLD_LATITUDE_SPAN,
  MAX_PX_PER_DEGREE,
  DEFAULT_FOLLOW_ZOOM_DEGREES,
  DEFAULT_ZOOM_STEP,
  GRATICULE_TARGET_PX,
  GRATICULE_STEPS,
  clamp,
  fitWorldScale,
  isUsableView,
  projectPoint,
  unprojectPoint,
  viewBounds,
  rangePrecisionForScale,
  formatViewRange,
  buildGraticule,
  graticulePath,
} from './projection';
export type {
  Graticule,
  GraticuleMeridian,
  GraticuleParallel,
  MapView,
  ProjectedPoint,
  ViewBounds,
} from './projection';
