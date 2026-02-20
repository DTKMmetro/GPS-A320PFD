/**
 * 离线地图的纯地理数学函数（不依赖 DOM，可在 Node / Vitest 直接测试）。
 *
 * 约定：
 * - 经纬度单位为度（WGS84 近似），纬度范围 [-90, 90]，经度在入口处归一化到 [-180, 180)。
 * - 方位角（trackDeg / headingDeg）以正北为 0°，顺时针增加，归一化到 [0, 360)。
 * - 所有函数遇到无效输入时返回 null / NaN / 零半径，绝不抛异常。
 *
 * 这些换算只服务于“离线参考底图”，精度远不及导航级地图。
 */

export interface LatLon {
  latitude: number;
  longitude: number;
}

/** 调用方传入的自机位置；可选字段缺省或无效时按“未知”处理。 */
export interface MapPositionInput {
  latitude: number;
  longitude: number;
  /** GPS 水平精度半径（米，通常为 68% 置信半径）。0 或缺省表示不绘制精度圈。 */
  accuracyM?: number | null;
  /** 航迹角（度，真北为 0，顺时针）。 */
  trackDeg?: number | null;
  /** 航向角（度，真北为 0，顺时针），通常来自罗盘。 */
  headingDeg?: number | null;
}

/** 归一化后的自机位置（组件内部与快照使用）。 */
export interface MapPosition {
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  trackDeg: number | null;
  headingDeg: number | null;
}

export type PositionInput = MapPositionInput | MapPosition | null | undefined;

export interface ScreenVector {
  dx: number;
  dy: number;
}

/** 精度圈在等距圆柱投影中的屏幕半径（SVG ellipse 的 rx / ry，单位 CSS px）。 */
export interface AccuracyRadii {
  rxPx: number;
  ryPx: number;
}

/** 地球平均半径（IUGG 推荐值），用于 haversine 距离。 */
export const MEAN_EARTH_RADIUS_M = 6371008.8;
/** 1° 纬度的近似长度（米）。 */
export const METERS_PER_DEGREE_LAT = 110574;
/** 赤道上 1° 经度的近似长度（米）；其他纬度乘以 cos(lat)。 */
export const METERS_PER_DEGREE_LON_EQUATOR = 111320;
/**
 * 极地附近 cos(lat) → 0，东西向精度圈半径会发散；此处置下限，
 * 相当于把东西向放大限制在 100 倍以内（只是显示近似）。
 */
export const MIN_COS_LATITUDE = 0.01;

const DEG_TO_RAD = Math.PI / 180;

function cleanZero(value: number): number {
  return value === 0 ? 0 : value;
}

function cleanTiny(value: number): number {
  return Math.abs(value) < 1e-12 ? 0 : value;
}

function clampDigits(digits: number): number {
  if (!Number.isFinite(digits)) return 4;
  return Math.min(8, Math.max(0, Math.trunc(digits)));
}

/**
 * 把任意有限经度归一化到 [-180, 180)。180 归到 -180，保证结果唯一。
 * 非有限数（NaN / ±Infinity）返回 NaN。
 */
export function normalizeLongitude(longitude: number): number {
  if (typeof longitude !== 'number' || !Number.isFinite(longitude)) return NaN;
  let result = longitude % 360;
  if (result >= 180) result -= 360;
  else if (result < -180) result += 360;
  return cleanZero(result);
}

/** 把任意有限角度归一化到 [0, 360)。非有限数返回 NaN。 */
export function normalizeDegrees(degrees: number): number {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees)) return NaN;
  let result = degrees % 360;
  if (result < 0) result += 360;
  if (result >= 360) result -= 360;
  return cleanZero(result);
}

/**
 * 从 fromLongitude 沿最短方向到 toLongitude 的经度差，范围 [-180, 180)。
 * 跨越 180° 经线时不会出现 ±360° 的跳变。
 */
export function shortestLongitudeDelta(fromLongitude: number, toLongitude: number): number {
  if (!Number.isFinite(fromLongitude) || !Number.isFinite(toLongitude)) return NaN;
  let delta = (toLongitude - fromLongitude) % 360;
  if (delta >= 180) delta -= 360;
  else if (delta < -180) delta += 360;
  return cleanZero(delta);
}

/** 纬度是否在合法范围内（必须是有限数且 ∈ [-90, 90]）。 */
export function isValidLatitude(latitude: number): boolean {
  return typeof latitude === 'number' && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90;
}

/**
 * 经度是否可以安全使用：只要求有限数；任意实数都会被 normalizeLongitude 环绕。
 * 例如 190 → -170、-540 → -180 都是合法输入。
 */
export function isValidLongitude(longitude: number): boolean {
  return typeof longitude === 'number' && Number.isFinite(longitude);
}

function optionalAccuracy(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? cleanZero(value) : null;
}

function optionalAngle(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeDegrees(value);
}

/**
 * 校验并归一化位置输入。
 *
 * - 纬度非法（NaN、±Infinity、超出 ±90）或经纬度不是 number → 整个位置视为无效，返回 null。
 * - 经度任意有限数 → 归一化到 [-180, 180)。
 * - accuracyM 非负有限数 → 保留（0 也保留，但不会绘制精度圈）；否则为 null。
 * - trackDeg / headingDeg 有限数 → 归一化到 [0, 360)；否则为 null。
 */
export function sanitizePosition(input: PositionInput): MapPosition | null {
  if (input === null || input === undefined || typeof input !== 'object') return null;
  const raw = input as { latitude?: unknown; longitude?: unknown; accuracyM?: unknown; trackDeg?: unknown; headingDeg?: unknown };
  if (typeof raw.latitude !== 'number' || typeof raw.longitude !== 'number') return null;
  if (!isValidLatitude(raw.latitude) || !isValidLongitude(raw.longitude)) return null;
  return {
    latitude: cleanZero(raw.latitude),
    longitude: normalizeLongitude(raw.longitude),
    accuracyM: optionalAccuracy(raw.accuracyM),
    trackDeg: optionalAngle(raw.trackDeg),
    headingDeg: optionalAngle(raw.headingDeg),
  };
}

/**
 * 两点间的大圆距离（米，haversine，球面近似）。无效输入返回 NaN。
 * 经度差使用 shortestLongitudeDelta，因此跨越日界线时结果正确。
 */
export function haversineDistanceMeters(a: LatLon, b: LatLon): number {
  if (!a || !b) return NaN;
  if (!isValidLatitude(a.latitude) || !isValidLatitude(b.latitude)) return NaN;
  if (!isValidLongitude(a.longitude) || !isValidLongitude(b.longitude)) return NaN;
  const lat1 = a.latitude * DEG_TO_RAD;
  const lat2 = b.latitude * DEG_TO_RAD;
  const dLat = lat2 - lat1;
  const dLon = shortestLongitudeDelta(a.longitude, b.longitude) * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = Math.min(1, sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon);
  return 2 * MEAN_EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/**
 * 把“米”换算成等距圆柱投影下的精度圈屏幕半径。
 *
 * 等距圆柱投影在东西方向按 cos(lat) 压缩，所以地面上的正圆在屏幕上变成
 * ellipse(rx, ry)：rx = accuracyM / (111320·cos(lat)) × pxPerDegree，
 * ry = accuracyM / 110574 × pxPerDegree。纬度接近两极时 cos 下限为 0.01。
 *
 * 精度为百米级的地图显示（见 docs/map.md）：真实换算在国家级缩放下
 * 通常小于 1 像素，需要放大到很高倍率才能看见。
 */
export function accuracyCirclePx(accuracyM: number, latitude: number, pxPerDegree: number): AccuracyRadii {
  const zero: AccuracyRadii = { rxPx: 0, ryPx: 0 };
  if (typeof accuracyM !== 'number' || !Number.isFinite(accuracyM) || accuracyM <= 0) return zero;
  if (typeof pxPerDegree !== 'number' || !Number.isFinite(pxPerDegree) || pxPerDegree <= 0) return zero;
  if (!isValidLatitude(latitude)) return zero;
  const cosLat = Math.max(Math.cos(latitude * DEG_TO_RAD), MIN_COS_LATITUDE);
  return {
    rxPx: (accuracyM / (METERS_PER_DEGREE_LON_EQUATOR * cosLat)) * pxPerDegree,
    ryPx: (accuracyM / METERS_PER_DEGREE_LAT) * pxPerDegree,
  };
}

/**
 * 方位角 → 屏幕向量（x 向右、y 向下）。0° 为正北（屏幕上方），90° 为正东。
 * lengthPx 是屏幕固定长度，只表示方向，不代表距离。
 */
export function bearingToVector(bearingDeg: number, lengthPx: number): ScreenVector {
  if (!Number.isFinite(bearingDeg) || !Number.isFinite(lengthPx)) return { dx: NaN, dy: NaN };
  const radians = bearingDeg * DEG_TO_RAD;
  return {
    dx: cleanTiny(Math.sin(radians) * lengthPx),
    dy: cleanTiny(-Math.cos(radians) * lengthPx),
  };
}

/** 格式化纬度：例如 23.1291°N、-33.8688°S；接近 0 时不带半球字母。无效输入返回 '—'。 */
export function formatLatitude(latitude: number, digits = 4): string {
  if (!isValidLatitude(latitude)) return '—';
  const d = clampDigits(digits);
  const rounded = Math.round(Math.abs(latitude) * 10 ** d) / 10 ** d;
  if (rounded === 0) return `${(0).toFixed(d)}°`;
  return `${rounded.toFixed(d)}°${latitude > 0 ? 'N' : 'S'}`;
}

/**
 * 格式化经度：例如 113.2644°E、-122.4194°W；允许传入未归一化的数（先归一化）。
 * 精确的 +180 保留为 180°E（视图范围用），其余 180 按归一化规则为 180°W。
 */
export function formatLongitude(longitude: number, digits = 4): string {
  if (typeof longitude !== 'number' || !Number.isFinite(longitude)) return '—';
  const d = clampDigits(digits);
  const value = longitude === 180 ? 180 : normalizeLongitude(longitude);
  const rounded = Math.round(Math.abs(value) * 10 ** d) / 10 ** d;
  if (rounded === 0) return `${(0).toFixed(d)}°`;
  return `${rounded.toFixed(d)}°${value > 0 ? 'E' : 'W'}`;
}

/** 格式化方位角为三位数：0 → 000°，90 → 090°，359.6 → 000°。无效输入返回 '—'。 */
export function formatBearing(degrees: number): string {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees)) return '—';
  const rounded = Math.round(normalizeDegrees(degrees)) % 360;
  return `${String(rounded).padStart(3, '0')}°`;
}
