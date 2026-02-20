/**
 * 离线卫星瓦片图层的纯函数层（不依赖 DOM，可在 Node / Vitest 中直接测试）。
 *
 * 数据形态：Web Mercator XYZ 瓦片（x 向东、y 向南，256px），本地清单 manifest.json，
 * 瓦片 URL 相对清单所在目录解析。地图本体是等距圆柱投影；本模块负责：
 * - 校验清单、解析相对 URL（只允许本地/同源，绝不把瓦片指向外网）；
 * - 按当前缩放与 devicePixelRatio 选择“显示缩放 Z”和要叠加的图层（先低层后高层）；
 * - 计算每个图层的可见瓦片及其在等距圆柱屏幕上的位置、图层覆盖 bbox 的裁剪矩形；
 * - 生成署名文本片段。
 *
 * Web Mercator 的瓦片上下边是纬线、左右边是经线，在等距圆柱投影里仍是轴对齐矩形；
 * 但瓦片内部纬度是非线性（Mercator）的，直接拉伸到等距圆柱会有误差，因此实际绘制
 * 时按水平条带重采样（见 OfflineMap 的 SatelliteRenderer）。本模块只给出矩形与元数据。
 */

import { normalizeLongitude } from './geo';
import { clamp, isUsableView, type MapView } from './projection';

export const SATELLITE_MANIFEST_SCHEMA = 'a320-gps-pfd-satellite-tiles/1';
export const DEFAULT_SATELLITE_MANIFEST_URL = 'map-tiles/eox2025/manifest.json';
export const SATELLITE_TILE_SIZE = 256;
export const SATELLITE_MAX_ZOOM = 30;
/** Web Mercator 可表示的纬度极限（±atan(sinh(π))）。 */
export const MAX_MERCATOR_LATITUDE = 85.05112878;
/** 同时缓存的已加载/加载中瓦片上限（256×256 RGBA 约 256 KB/张，64 张约 16 MB 解码内存）。 */
export const SATELLITE_TILE_CACHE_LIMIT = 64;
export const SATELLITE_ATTRIBUTION_PREFIX = '卫星影像：';

/** [west, south, east, north]，单位度；west < east（不支持跨日界线的 bbox），south < north。 */
export type SatelliteBbox = [number, number, number, number];

export interface SatelliteLayer {
  id: string;
  minZoom: number;
  maxZoom: number;
  bbox: SatelliteBbox;
}

export interface SatelliteManifest {
  schema: typeof SATELLITE_MANIFEST_SCHEMA;
  id: string;
  /** 原样使用（不得改写）；只要卫星层在当前视野生效，就必须出现在地图署名中。 */
  attribution: string;
  tileUrlTemplate: string;
  tileScheme: 'xyz';
  tileSize: number;
  layers: SatelliteLayer[];
  /**
   * 占位瓦片相对路径（例如 "8/207/110.jpg"）；这些位置实际是无影像的不透明纯白 PNG 占位，
   * 渲染时必须跳过（不创建 <img>、不重试），让矢量海洋底图透出。
   */
  placeholderTiles: string[];
  /** 清单声明的占位瓦片数量（用于诊断/与 placeholderTiles 对照；跳过逻辑以路径集合为准）。 */
  placeholderCount: number;
  source?: string;
  sourceUrl?: string;
  license?: string;
  licenseUrl?: string;
  createdAt?: string;
}

export interface TileIndexRange {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface ActiveSatelliteLayer {
  layer: SatelliteLayer;
  /** 该图层本次使用的瓦片缩放级别（clamp(显示缩放 Z, minZoom, maxZoom)）。 */
  tileZoom: number;
  /** 清单中的原始顺序（同级别图层的稳定次序）。 */
  order: number;
}

export interface SatelliteTilePlacement {
  /** 规范瓦片键 `${z}/${x}/${y}`（x/y 已对 2^z 取模）。 */
  key: string;
  tileZoom: number;
  x: number;
  y: number;
  /** 世界副本序号 k：屏幕上的副本经度 = 瓦片规范经度 + 360·k。 */
  copyIndex: number;
  /** 瓦片在等距圆柱屏幕上的矩形（CSS px，可能部分超出视口，由裁剪矩形/画布裁掉）。 */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 一个“图层 × 世界副本”的绘制组：clip 为图层 bbox ∩ 视口 的屏幕裁剪矩形，
 * tiles 按绘制顺序排列。组按图层从低到高返回；同层按副本 k 升序。
 */
export interface SatelliteDrawGroup {
  layerId: string;
  tileZoom: number;
  copyIndex: number;
  clipLeft: number;
  clipTop: number;
  clipRight: number;
  clipBottom: number;
  tiles: SatelliteTilePlacement[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function integerZoom(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= SATELLITE_MAX_ZOOM ? value : null;
}

/** 校验 bbox：[west, south, east, north]，有限数、west < east、south < north、在合法经纬度范围内。 */
export function isValidSatelliteBbox(bbox: unknown): bbox is SatelliteBbox {
  if (!Array.isArray(bbox) || bbox.length !== 4) return false;
  const [west, south, east, north] = bbox;
  if (typeof west !== 'number' || typeof south !== 'number' || typeof east !== 'number' || typeof north !== 'number') return false;
  if (![west, south, east, north].every((value) => Number.isFinite(value))) return false;
  return west >= -180 && east <= 180 && west < east && south >= -90 && north <= 90 && south < north;
}

/**
 * 校验并规范化 manifest.json 的解析结果。
 *
 * 严格项（任一不满足即整体返回 null，回退矢量底图）：
 * - schema === 'a320-gps-pfd-satellite-tiles/1'
 * - tileScheme === 'xyz'
 * - id、attribution（非空，原样保留）、tileUrlTemplate（非空且含 {z}/{x}/{y}）
 * - tileSize 为 64..2048 的整数（约定为 256）
 * - layers 为至少包含一个合法图层的数组；单个非法/重复 id 的图层会被跳过
 */
export function parseSatelliteManifest(raw: unknown): SatelliteManifest | null {
  if (!isRecord(raw)) return null;
  if (raw.schema !== SATELLITE_MANIFEST_SCHEMA) return null;
  if (raw.tileScheme !== 'xyz') return null;
  const id = nonEmptyString(raw.id);
  const attribution = typeof raw.attribution === 'string' && raw.attribution.trim().length > 0 ? raw.attribution : null;
  const template = raw.tileUrlTemplate;
  const tileUrlTemplate =
    typeof template === 'string' && template.includes('{z}') && template.includes('{x}') && template.includes('{y}') ? template : null;
  const rawTileSize = raw.tileSize === undefined ? SATELLITE_TILE_SIZE : raw.tileSize;
  const tileSize =
    typeof rawTileSize === 'number' && Number.isInteger(rawTileSize) && rawTileSize >= 64 && rawTileSize <= 2048 ? rawTileSize : null;
  if (id === null || attribution === null || tileUrlTemplate === null || tileSize === null) return null;
  if (!Array.isArray(raw.layers)) return null;

  const layers: SatelliteLayer[] = [];
  const seen = new Set<string>();
  for (const entry of raw.layers) {
    if (!isRecord(entry)) continue;
    const layerId = nonEmptyString(entry.id);
    const minZoom = integerZoom(entry.minZoom);
    const maxZoom = integerZoom(entry.maxZoom);
    if (layerId === null || minZoom === null || maxZoom === null || minZoom > maxZoom) continue;
    if (seen.has(layerId) || !isValidSatelliteBbox(entry.bbox)) continue;
    seen.add(layerId);
    layers.push({ id: layerId, minZoom, maxZoom, bbox: [entry.bbox[0], entry.bbox[1], entry.bbox[2], entry.bbox[3]] });
  }
  if (layers.length === 0) return null;

  const placeholderTiles: string[] = [];
  if (Array.isArray(raw.placeholderTiles)) {
    for (const entry of raw.placeholderTiles) {
      if (typeof entry === 'string' && entry.trim().length > 0) placeholderTiles.push(entry);
    }
  }
  const rawPlaceholderCount = raw.placeholderCount;
  const placeholderCount =
    typeof rawPlaceholderCount === 'number' && Number.isInteger(rawPlaceholderCount) && rawPlaceholderCount >= 0
      ? rawPlaceholderCount
      : placeholderTiles.length;

  const manifest: SatelliteManifest = {
    schema: SATELLITE_MANIFEST_SCHEMA,
    id,
    attribution,
    tileUrlTemplate,
    tileScheme: 'xyz',
    tileSize,
    layers,
    placeholderTiles,
    placeholderCount,
  };
  const source = optionalString(raw.source);
  const sourceUrl = optionalString(raw.sourceUrl);
  const license = optionalString(raw.license);
  const licenseUrl = optionalString(raw.licenseUrl);
  const createdAt = optionalString(raw.createdAt);
  if (source !== undefined) manifest.source = source;
  if (sourceUrl !== undefined) manifest.sourceUrl = sourceUrl;
  if (license !== undefined) manifest.license = license;
  if (licenseUrl !== undefined) manifest.licenseUrl = licenseUrl;
  if (createdAt !== undefined) manifest.createdAt = createdAt;
  return manifest;
}

function isAllowedUrlProtocol(protocol: string): boolean {
  return protocol === 'http:' || protocol === 'https:' || protocol === 'file:';
}

/** 只允许同源（或同为 file:）的本地 URL；任何跨源 URL 返回 false，杜绝请求在线瓦片服务。 */
function isSameOfflineOrigin(a: URL, b: URL): boolean {
  if (a.protocol === 'file:' && b.protocol === 'file:') return true;
  return a.protocol === b.protocol && a.origin === b.origin;
}

/**
 * 解析清单 URL。
 * - undefined：相对当前 document.baseURI 的 `map-tiles/eox2025/manifest.json`（支持 --base/子路径部署）；
 * - 字符串：覆盖，可为相对 baseUri 的相对路径或同源绝对 URL；空字符串视为禁用；
 * - null：禁用卫星图层（不发起任何请求）。
 * 基础 URI 非法、协议不受支持（如 about:/data:/blob:）或结果与页面跨源时返回 null。
 */
export function resolveSatelliteManifestUrl(override: string | null | undefined, baseUri: string): string | null {
  if (override === null) return null;
  if (override !== undefined && typeof override !== 'string') return null;
  const raw = override === undefined ? DEFAULT_SATELLITE_MANIFEST_URL : override.trim();
  if (raw.length === 0) return null;
  if (typeof baseUri !== 'string' || baseUri.trim().length === 0) return null;
  let base: URL;
  try {
    base = new URL(baseUri);
  } catch {
    return null;
  }
  if (!isAllowedUrlProtocol(base.protocol)) return null;
  let resolved: URL;
  try {
    resolved = new URL(raw, base);
  } catch {
    return null;
  }
  if (!isAllowedUrlProtocol(resolved.protocol) || !isSameOfflineOrigin(resolved, base)) return null;
  return resolved.href;
}

/**
 * 解析单张瓦片的本地 URL：模板相对清单 URL 所在目录解析，必须包含 {z}/{x}/{y} 占位符；
 * z/x/y 必须为整数且 x/y 在 [0, 2^z) 内（越界返回 null，不会请求不存在的瓦片）；
 * 解析结果跨源或协议非法时返回 null。
 */
export function resolveTileUrl(manifestUrl: string, template: string, zoom: number, x: number, y: number): string | null {
  if (!Number.isInteger(zoom) || zoom < 0 || zoom > SATELLITE_MAX_ZOOM) return null;
  const n = 2 ** zoom;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n) return null;
  if (typeof manifestUrl !== 'string' || typeof template !== 'string') return null;
  if (!template.includes('{z}') || !template.includes('{x}') || !template.includes('{y}')) return null;
  let base: URL;
  try {
    base = new URL(manifestUrl);
  } catch {
    return null;
  }
  if (!isAllowedUrlProtocol(base.protocol)) return null;
  const relative = template.split('{z}').join(String(zoom)).split('{x}').join(String(x)).split('{y}').join(String(y));
  let resolved: URL;
  try {
    resolved = new URL(relative, base);
  } catch {
    return null;
  }
  if (!isAllowedUrlProtocol(resolved.protocol) || !isSameOfflineOrigin(resolved, base)) return null;
  return resolved.href;
}

/**
 * 把页面 devicePixelRatio 规范到 [1, 4]（用作瓦片分辨率选择与画布后备存储的倍率）。
 * 非有限/非正数按 1 处理。
 */
export function clampSatelliteDpr(dpr: number | null | undefined): number {
  return typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 ? Math.min(Math.max(dpr, 1), 4) : 1;
}

/**
 * 由当前地图缩放（等距圆柱的 px/度）与 devicePixelRatio 计算 Web Mercator 显示缩放级别 Z。
 *
 * 瓦片在 z 级时世界宽度为 tileSize·2^z 设备像素；地图世界宽度为 360·pxPerDegree·dpr。
 * 取 `round(log2(360·pxPerDegree·dpr / tileSize))`，让瓦片设备像素与屏幕设备像素最接近
 * （比值在 2^±0.5 内）。Z 为 0..30 的整数；无效输入返回 0。
 */
export function satelliteDisplayZoom(pxPerDegree: number, dpr: number | null | undefined = 1, tileSize = SATELLITE_TILE_SIZE): number {
  if (typeof pxPerDegree !== 'number' || !Number.isFinite(pxPerDegree) || pxPerDegree <= 0) return 0;
  const size = typeof tileSize === 'number' && Number.isFinite(tileSize) && tileSize > 0 ? tileSize : SATELLITE_TILE_SIZE;
  const exact = Math.log2((360 * pxPerDegree * clampSatelliteDpr(dpr)) / size);
  if (!Number.isFinite(exact)) return 0;
  return Math.min(SATELLITE_MAX_ZOOM, Math.max(0, Math.round(exact)));
}

/**
 * 按显示缩放 Z 选出本次要叠加的图层，并按“低层先画、高层后画”排序。
 *
 * 约定（与 manifest 的三个图层对应）：
 * - 仅当 Z >= layer.minZoom 时该图层参与；
 * - 参与图层的瓦片级别 = clamp(Z, layer.minZoom, layer.maxZoom)；
 * - 例如 Z=4 → global(z4)；Z=5 → global(z4) + china(z5)；Z=8 → global(z4) + china(z8)；
 *   Z=9 → global(z4) + china(z8) + guangzhou(z9)；Z=13 → global(z4) + china(z8) + guangzhou(z12)。
 * 排序：tileZoom 升序 → layer.minZoom 升序 → 清单原始顺序，保证高层覆盖低层。
 */
export function activeSatelliteLayers(manifest: SatelliteManifest, displayZoom: number): ActiveSatelliteLayer[] {
  if (!manifest || !Array.isArray(manifest.layers)) return [];
  const z = typeof displayZoom === 'number' && Number.isFinite(displayZoom) ? Math.max(0, Math.round(displayZoom)) : 0;
  const active: ActiveSatelliteLayer[] = [];
  manifest.layers.forEach((layer, order) => {
    if (z < layer.minZoom) return;
    active.push({ layer, tileZoom: clamp(z, layer.minZoom, layer.maxZoom), order });
  });
  active.sort((a, b) => a.tileZoom - b.tileZoom || a.layer.minZoom - b.layer.minZoom || a.order - b.order);
  return active;
}

// ---------------------------------------------------------------- Web Mercator 瓦片数学

export function clampTileZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 0;
  return Math.min(SATELLITE_MAX_ZOOM, Math.max(0, Math.trunc(zoom)));
}

export function tileCountAtZoom(zoom: number): number {
  return 2 ** clampTileZoom(zoom);
}

/** 纬度（度）→ 归一化 Web Mercator 纵向位置 [0（北端）, 1（南端）]；超出 ±85.0511 被夹取。 */
export function mercatorYFraction(latitude: number): number {
  const lat = clamp(latitude, -MAX_MERCATOR_LATITUDE, MAX_MERCATOR_LATITUDE);
  return (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;
}

/** 经度（度）→ 连续的瓦片 x 坐标（可带小数；180° 返回 n）。 */
export function longitudeToTileX(longitude: number, zoom: number): number {
  return ((longitude + 180) / 360) * tileCountAtZoom(zoom);
}

/** 纬度（度）→ 连续的瓦片 y 坐标（可带小数；超出 Mercator 极限被夹到 [0, n]）。 */
export function latitudeToTileY(latitude: number, zoom: number): number {
  return mercatorYFraction(latitude) * tileCountAtZoom(zoom);
}

export function tileLongitudeWest(tileX: number, zoom: number): number {
  return (tileX / tileCountAtZoom(zoom)) * 360 - 180;
}

export function tileLongitudeEast(tileX: number, zoom: number): number {
  return ((tileX + 1) / tileCountAtZoom(zoom)) * 360 - 180;
}

/** 瓦片行 y 的北边界纬度（度）。 */
export function tileLatitudeNorth(tileY: number, zoom: number): number {
  const n = tileCountAtZoom(zoom);
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * tileY) / n))) * 180) / Math.PI;
}

/** 瓦片行 y 的南边界纬度（度）。 */
export function tileLatitudeSouth(tileY: number, zoom: number): number {
  return tileLatitudeNorth(tileY + 1, zoom);
}

/**
 * 图层 bbox 在瓦片级别 zoom 下覆盖的整数瓦片范围（含边界，与下载脚本一致）：
 * xMin = floor(tileX(west))、xMax = floor(tileX(east))、yMin = floor(tileY(north))、yMax = floor(tileY(south))，
 * 再夹到 [0, 2^z−1]。这样 global z0..4 得 341 张、china z5..8 得 2078 张、guangzhou z9..12 得 561 张。
 * 非法 bbox 返回 null。
 */
export function tileRangeForBbox(bbox: SatelliteBbox, zoom: number): TileIndexRange | null {
  if (!isValidSatelliteBbox(bbox)) return null;
  const z = clampTileZoom(zoom);
  const n = 2 ** z;
  const xMin = clamp(Math.floor(longitudeToTileX(bbox[0], z)), 0, n - 1);
  const xMax = clamp(Math.floor(longitudeToTileX(bbox[2], z)), 0, n - 1);
  const yMin = clamp(Math.floor(latitudeToTileY(bbox[3], z)), 0, n - 1);
  const yMax = clamp(Math.floor(latitudeToTileY(bbox[1], z)), 0, n - 1);
  if (xMin > xMax || yMin > yMax) return null;
  return { xMin, xMax, yMin, yMax };
}

export function tileKey(zoom: number, x: number, y: number): string {
  return `${zoom}/${x}/${y}`;
}

/**
 * 从占位瓦片路径（如 "8/207/110.jpg"、"./8/207/110.jpg"、带查询串或完整 URL）中提取规范瓦片键
 * `${z}/${x}/${y}`；无法识别或索引越界返回 null。只认末尾 ≤3 段整数路径 + 扩展名。
 */
export function tileKeyFromPath(pathLike: string): string | null {
  if (typeof pathLike !== 'string') return null;
  const clean = pathLike.trim().replace(/\\/g, '/').split(/[?#]/)[0];
  const match = /(?:^|\/)(\d+)\/(\d+)\/(\d+)\.[A-Za-z0-9]+$/.exec(clean);
  if (!match) return null;
  const zoom = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  if (!Number.isInteger(zoom) || zoom < 0 || zoom > SATELLITE_MAX_ZOOM) return null;
  const n = 2 ** zoom;
  if (x < 0 || y < 0 || x >= n || y >= n) return null;
  return tileKey(zoom, x, y);
}

/**
 * 清单中占位瓦片的规范键集合（`${z}/${x}/${y}`）。规划瓦片时用它直接排除占位瓦片，
 * 因此这些瓦片既不会进入绘制组，也不会被创建 <img>、不会产生加载失败或重试。
 * 结果按 manifest 对象缓存（WeakMap）：占位列表可能有数千项，避免每次平移/缩放重复解析；
 * 返回的 Set 视为只读，调用方不要修改它。manifest 对象应视为不可变。
 */
const placeholderKeyCache = new WeakMap<object, Set<string>>();
export function satellitePlaceholderKeySet(manifest: Pick<SatelliteManifest, 'placeholderTiles'> | null | undefined): Set<string> {
  if (!manifest || !Array.isArray(manifest.placeholderTiles)) return new Set<string>();
  const cached = placeholderKeyCache.get(manifest as object);
  if (cached) return cached;
  const keys = new Set<string>();
  for (const entry of manifest.placeholderTiles) {
    const key = tileKeyFromPath(entry);
    if (key !== null) keys.add(key);
  }
  placeholderKeyCache.set(manifest as object, keys);
  return keys;
}

/**
 * 把占位瓦片路径按清单 URL 解析成本地绝对 URL 集合（仅同源/同协议 file:）。
 * 这是对键匹配的补充：即使 tileUrlTemplate 不是标准的 {z}/{x}/{y}.jpg，也能按最终 URL 跳过占位瓦片。
 * 跨源或非法条目会被忽略（它们本来也不会被请求）。
 */
export function satellitePlaceholderUrlSet(
  manifest: Pick<SatelliteManifest, 'placeholderTiles'> | null | undefined,
  manifestUrl: string,
): Set<string> {
  const urls = new Set<string>();
  if (!manifest || !Array.isArray(manifest.placeholderTiles) || typeof manifestUrl !== 'string') return urls;
  let base: URL;
  try {
    base = new URL(manifestUrl);
  } catch {
    return urls;
  }
  if (!isAllowedUrlProtocol(base.protocol)) return urls;
  for (const entry of manifest.placeholderTiles) {
    if (typeof entry !== 'string' || entry.trim().length === 0) continue;
    try {
      const resolved = new URL(entry.trim(), base);
      if (isAllowedUrlProtocol(resolved.protocol) && isSameOfflineOrigin(resolved, base)) urls.add(resolved.href);
    } catch {
      /* 忽略无法解析的占位路径 */
    }
  }
  return urls;
}

/**
 * 瓦片内部 Mercator→等距圆柱的纵向重采样条带数。瓦片纬度跨度越大（低 zoom）需要越多条带；
 * 高 zoom 下瓦片内纬度非线性可忽略，直接一次拉伸即可。
 */
export function satelliteStripCount(tileZoom: number): number {
  const z = clampTileZoom(tileZoom);
  if (z <= 2) return 32;
  if (z <= 4) return 24;
  if (z <= 7) return 16;
  if (z === 8) return 4;
  return 1;
}

// ---------------------------------------------------------------- 可见瓦片规划

/**
 * 计算当前视口要绘制的卫星瓦片。
 *
 * - 输入 view 与地图主投影完全一致（等距圆柱）；centerLon 会自动归一化，centerLat 夹到 ±90；
 * - 每个参与图层先按 bbox 计算允许瓦片范围（与下载脚本相同），再与视口/图层裁剪范围求交，
 *   因此永远不会请求清单范围外或不存在的缩放级别；
 * - 返回的组按图层从低到高、同层按世界副本 k 升序排列；组内瓦片按 x 升序、再按 y 升序；
 * - 组 clip 为图层 bbox ∩ 视口 的屏幕矩形（CSS px，已夹在视口内）；瓦片矩形可以超出 clip/视口，
 *   由绘制端的 clip 与画布负责裁剪；
 * - 位于 bbox 边界上但完全落在裁剪区之外的瓦片会被剔除（可见范围与允许范围求交后再做屏幕相交判断）。
 *
 * 无效输入或清单为空时返回 []。
 */
export function planSatelliteDraw(manifest: SatelliteManifest, view: MapView, dpr: number | null | undefined = 1): SatelliteDrawGroup[] {
  if (!manifest || !Array.isArray(manifest.layers) || !isUsableView(view)) return [];
  const displayZoom = satelliteDisplayZoom(view.pxPerDegree, dpr, manifest.tileSize);
  const layers = activeSatelliteLayers(manifest, displayZoom);
  if (layers.length === 0) return [];
  const placeholderKeys = satellitePlaceholderKeySet(manifest);

  const scale = view.pxPerDegree;
  const centerLat = clamp(view.centerLat, -90, 90);
  const centerLon = normalizeLongitude(view.centerLon);
  const centerX = view.width / 2;
  const centerY = view.height / 2;
  const halfSpanLon = view.width / (2 * scale);
  const halfSpanLat = view.height / (2 * scale);
  const viewWest = centerLon - halfSpanLon;
  const viewEast = centerLon + halfSpanLon;
  const viewNorth = centerLat + halfSpanLat;
  const viewSouth = centerLat - halfSpanLat;
  const groups: SatelliteDrawGroup[] = [];

  for (const active of layers) {
    const layer = active.layer;
    const z = active.tileZoom;
    const n = 2 ** z;
    const range = tileRangeForBbox(layer.bbox, z);
    if (!range) continue;
    const [west, south, east, north] = layer.bbox;
    const kMin = Math.ceil((viewWest - east) / 360 - 1e-9);
    const kMax = Math.floor((viewEast - west) / 360 + 1e-9);
    if (!Number.isFinite(kMin) || !Number.isFinite(kMax)) continue;

    for (let k = kMin; k <= kMax; k++) {
      const copyIndex = k === 0 ? 0 : k;
      const shift = 360 * k;
      const clipLonWest = Math.max(viewWest, west + shift);
      const clipLonEast = Math.min(viewEast, east + shift);
      const clipLatNorth = Math.min(viewNorth, north);
      const clipLatSouth = Math.max(viewSouth, south);
      if (!(clipLonEast > clipLonWest) || !(clipLatNorth > clipLatSouth)) continue;

      const rawLeft = centerX + (clipLonWest - centerLon) * scale;
      const rawRight = centerX + (clipLonEast - centerLon) * scale;
      const rawTop = centerY - (clipLatNorth - centerLat) * scale;
      const rawBottom = centerY - (clipLatSouth - centerLat) * scale;
      const clipLeft = clamp(rawLeft, 0, view.width);
      const clipRight = clamp(rawRight, 0, view.width);
      const clipTop = clamp(rawTop, 0, view.height);
      const clipBottom = clamp(rawBottom, 0, view.height);
      if (clipRight - clipLeft <= 0.01 || clipBottom - clipTop <= 0.01) continue;

      const xMinUnwrapped = Math.max(range.xMin + k * n, Math.floor(longitudeToTileX(clipLonWest, z)));
      const xMaxUnwrapped = Math.min(range.xMax + k * n, Math.floor(longitudeToTileX(clipLonEast, z)));
      const yMin = Math.max(range.yMin, Math.floor(latitudeToTileY(clipLatNorth, z)));
      const yMax = Math.min(range.yMax, Math.floor(latitudeToTileY(clipLatSouth, z)));
      if (xMaxUnwrapped < xMinUnwrapped || yMax < yMin) continue;

      const tiles: SatelliteTilePlacement[] = [];
      for (let xUnwrapped = xMinUnwrapped; xUnwrapped <= xMaxUnwrapped; xUnwrapped++) {
        const left = centerX + (tileLongitudeWest(xUnwrapped, z) - centerLon) * scale;
        const right = centerX + (tileLongitudeEast(xUnwrapped, z) - centerLon) * scale;
        if (right <= rawLeft + 1e-6 || left >= rawRight - 1e-6 || right <= 0 || left >= view.width) continue;
        const x = ((xUnwrapped % n) + n) % n;
        for (let y = yMin; y <= yMax; y++) {
          const top = centerY - (tileLatitudeNorth(y, z) - centerLat) * scale;
          const bottom = centerY - (tileLatitudeSouth(y, z) - centerLat) * scale;
          if (bottom <= rawTop + 1e-6 || top >= rawBottom - 1e-6 || bottom <= 0 || top >= view.height) continue;
          const key = tileKey(z, x, y);
          // 占位瓦片（不透明纯白 PNG，纯海洋）直接跳过：不进入计划、不请求、不绘制，矢量底图透出。
          if (placeholderKeys.has(key)) continue;
          tiles.push({
            key,
            tileZoom: z,
            x,
            y,
            copyIndex,
            left,
            top,
            right,
            bottom,
          });
        }
      }
      if (tiles.length === 0) continue;
      groups.push({
        layerId: layer.id,
        tileZoom: z,
        copyIndex,
        clipLeft,
        clipTop,
        clipRight,
        clipBottom,
        tiles,
      });
    }
  }
  return groups;
}

/**
 * 在基础署名文本后追加卫星影像署名（manifest.attribution 原样使用）。
 * 空/仅空白/非字符串的卫星署名不追加，返回基础文本（保持 Natural Earth 署名不变）。
 */
export function appendSatelliteAttribution(baseText: string, satelliteAttribution: string | null | undefined): string {
  if (typeof satelliteAttribution !== 'string' || satelliteAttribution.trim().length === 0) return baseText;
  const base = baseText.trimEnd();
  return base.length === 0 ? `${SATELLITE_ATTRIBUTION_PREFIX}${satelliteAttribution}` : `${base} · ${SATELLITE_ATTRIBUTION_PREFIX}${satelliteAttribution}`;
}
