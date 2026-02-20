/**
 * 等距圆柱（equirectangular / plate carrée）投影与视图换算（纯函数，无 DOM）。
 *
 * 屏幕坐标：x 向右、y 向下，原点为地图容器左上角。
 * 投影公式：
 *   x = width/2  + shortestLonDelta(centerLon, lon) × pxPerDegree
 *   y = height/2 − (lat − centerLat) × pxPerDegree
 *
 * 选择这种投影的原因：无需任何投影库、在区域尺度上直观、经纬网是直线；
 * 局限是面积/形状在高纬被拉伸，且不是导航级地图（详见 docs/map.md）。
 */

import {
  formatLatitude,
  formatLongitude,
  isValidLatitude,
  isValidLongitude,
  normalizeLongitude,
  shortestLongitudeDelta,
} from './geo';

export const DEFAULT_VIEW_WIDTH = 360;
export const DEFAULT_VIEW_HEIGHT = 240;
export const WORLD_LONGITUDE_SPAN = 360;
export const WORLD_LATITUDE_SPAN = 180;
/** 最大缩放：px/度。65536 px/度 ≈ 1 米约 0.59 px，足以观察几十米的精度圈。 */
export const MAX_PX_PER_DEGREE = 65536;
/** 刚获得首个定位（或回到自机且缩得太远）时的默认视野：横向约 3 个经度。 */
export const DEFAULT_FOLLOW_ZOOM_DEGREES = 3;
/** 每次按钮/键盘缩放的比例。 */
export const DEFAULT_ZOOM_STEP = 1.6;
/** 经纬网目标间距（CSS px）。 */
export const GRATICULE_TARGET_PX = 56;

/** 经纬网可选步长（度），从小到大；保证任何缩放下线距不会过密。 */
export const GRATICULE_STEPS: readonly number[] = [
  0.001, 0.002, 0.005, 0.01, 0.02, 0.025, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 45, 60, 90,
];

export interface MapView {
  /** 视图中心纬度，[-90, 90]。 */
  centerLat: number;
  /** 视图中心经度，[-180, 180)。 */
  centerLon: number;
  /** 缩放：每 1 经纬度对应的 CSS 像素数（横纵相同）。 */
  pxPerDegree: number;
  /** 视口宽（CSS px）。 */
  width: number;
  /** 视口高（CSS px）。 */
  height: number;
}

export interface ProjectedPoint {
  x: number;
  y: number;
}

export interface ViewBounds {
  north: number;
  south: number;
  west: number;
  east: number;
  /** 视野跨越 180° 经线（西界经度在数值上大于东界）。 */
  spansAntimeridian: boolean;
  /** 横向覆盖整个 360° 经度范围（此时 west=-180、east=180）。 */
  coversAllLongitudes: boolean;
}

export interface GraticuleMeridian {
  /** 归一化后的经度标签（用于调试/测试），x 为屏幕像素位置。 */
  longitude: number;
  x: number;
}

export interface GraticuleParallel {
  latitude: number;
  y: number;
}

export interface Graticule {
  stepDeg: number;
  meridians: GraticuleMeridian[];
  parallels: GraticuleParallel[];
  /** 经线只应画在南北极之间（纬度 ±90 在屏幕上的投影区间内）。 */
  meridianTopY: number;
  meridianBottomY: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** 恰好装下整个世界的最大 px/度（再小就会在两侧/上下看到大片空白）。 */
export function fitWorldScale(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  return Math.min(width / WORLD_LONGITUDE_SPAN, height / WORLD_LATITUDE_SPAN);
}

/** 视图是否可用于数学计算（尺寸、缩放为正有限数，中心为有限数）。 */
export function isUsableView(view: MapView | null | undefined): view is MapView {
  if (!view) return false;
  return (
    Number.isFinite(view.centerLat) &&
    Number.isFinite(view.centerLon) &&
    Number.isFinite(view.pxPerDegree) &&
    view.pxPerDegree > 0 &&
    Number.isFinite(view.width) &&
    view.width > 0 &&
    Number.isFinite(view.height) &&
    view.height > 0
  );
}

/**
 * 投影单个经纬度到屏幕。经度使用相对视图中心的最短经度差，自动处理跨 180° 经线。
 * 无效输入返回 { x: NaN, y: NaN }。
 */
export function projectPoint(latitude: number, longitude: number, view: MapView): ProjectedPoint {
  if (!isUsableView(view) || !isValidLatitude(latitude) || !isValidLongitude(longitude)) {
    return { x: NaN, y: NaN };
  }
  const deltaLon = shortestLongitudeDelta(view.centerLon, longitude);
  return {
    x: view.width / 2 + deltaLon * view.pxPerDegree,
    y: view.height / 2 - (latitude - view.centerLat) * view.pxPerDegree,
  };
}

/**
 * 屏幕点 → 未截断的地理坐标。纬度可能超出 ±90（例如把鼠标放在极区外空白处），
 * 经度归一化到 [-180, 180)。无效输入返回 { latitude: NaN, longitude: NaN }。
 */
export function unprojectPoint(x: number, y: number, view: MapView): { latitude: number; longitude: number } {
  if (!isUsableView(view) || !Number.isFinite(x) || !Number.isFinite(y)) {
    return { latitude: NaN, longitude: NaN };
  }
  return {
    latitude: view.centerLat + (view.height / 2 - y) / view.pxPerDegree,
    longitude: normalizeLongitude(view.centerLon + (x - view.width / 2) / view.pxPerDegree),
  };
}

/** 当前屏幕视野对应的经纬度范围。纬度夹在 ±90；经度处理跨日界线与全球覆盖。 */
export function viewBounds(view: MapView): ViewBounds {
  if (!isUsableView(view)) {
    return { north: NaN, south: NaN, west: NaN, east: NaN, spansAntimeridian: false, coversAllLongitudes: false };
  }
  const halfSpanLon = view.width / (2 * view.pxPerDegree);
  const halfSpanLat = view.height / (2 * view.pxPerDegree);
  const centerLat = clamp(view.centerLat, -90, 90);
  const north = clamp(centerLat + halfSpanLat, -90, 90);
  const south = clamp(centerLat - halfSpanLat, -90, 90);
  const centerLon = normalizeLongitude(view.centerLon);
  if (halfSpanLon >= 180 - 1e-9) {
    return { north, south, west: -180, east: 180, spansAntimeridian: false, coversAllLongitudes: true };
  }
  const west = normalizeLongitude(centerLon - halfSpanLon);
  const east = normalizeLongitude(centerLon + halfSpanLon);
  return { north, south, west, east, spansAntimeridian: west > east, coversAllLongitudes: false };
}

/** 根据缩放选择范围文本的小数位数：越放大显示越精细。 */
export function rangePrecisionForScale(pxPerDegree: number): number {
  if (!Number.isFinite(pxPerDegree) || pxPerDegree <= 0) return 1;
  if (pxPerDegree <= 20) return 1;
  if (pxPerDegree <= 200) return 2;
  if (pxPerDegree <= 2000) return 3;
  return 4;
}

/**
 * 投影范围的中文可读文本，例如：
 * “北界 24.50°N · 南界 22.50°N · 西界 111.50°E · 东界 115.50°E”
 * 跨日界线时追加“跨日界线”，覆盖全球经度时追加“全球经度”。
 */
export function formatViewRange(bounds: ViewBounds, digits = 2): string {
  if (
    !bounds ||
    !Number.isFinite(bounds.north) ||
    !Number.isFinite(bounds.south) ||
    !Number.isFinite(bounds.west) ||
    !Number.isFinite(bounds.east)
  ) {
    return '—';
  }
  const d = Number.isFinite(digits) ? Math.min(6, Math.max(0, Math.trunc(digits))) : 2;
  const parts = [
    `北界 ${formatLatitude(bounds.north, d)}`,
    `南界 ${formatLatitude(bounds.south, d)}`,
    `西界 ${formatLongitude(bounds.west, d)}`,
    `东界 ${formatLongitude(bounds.east, d)}`,
  ];
  if (bounds.spansAntimeridian) parts.push('跨日界线');
  else if (bounds.coversAllLongitudes) parts.push('全球经度');
  return parts.join(' · ');
}

function mergeZero(value: number): number {
  return Math.abs(value) < 1e-12 ? 0 : value;
}

/** 快照步长 k×step 到 1e-9 度，避免 0.1+0.2 之类的浮点毛刺。 */
function stepValue(k: number, step: number): number {
  return mergeZero(Math.round(k * step * 1e9) / 1e9);
}

/**
 * 生成当前视野的经纬网线（只返回线与屏幕坐标，不涉及 DOM）。
 * 步长从 GRATICULE_STEPS 中选最小的、使线距 ≥ targetPx 的候选；
 * 经纬线在屏幕空间中始终是水平/垂直直线，经线限制在南北极之间。
 */
export function buildGraticule(view: MapView, targetPx: number = GRATICULE_TARGET_PX): Graticule {
  const empty: Graticule = { stepDeg: GRATICULE_STEPS[GRATICULE_STEPS.length - 1], meridians: [], parallels: [], meridianTopY: 0, meridianBottomY: 0 };
  if (!isUsableView(view)) return empty;
  const target = Number.isFinite(targetPx) && targetPx > 0 ? targetPx : GRATICULE_TARGET_PX;
  let step = GRATICULE_STEPS[GRATICULE_STEPS.length - 1];
  for (const candidate of GRATICULE_STEPS) {
    if (candidate * view.pxPerDegree >= target) {
      step = candidate;
      break;
    }
  }

  const scale = view.pxPerDegree;
  const halfW = view.width / 2;
  const halfH = view.height / 2;
  const centerLon = normalizeLongitude(view.centerLon);
  const halfSpanLon = view.width / (2 * scale);
  const minLon = centerLon - halfSpanLon;
  const maxLon = centerLon + halfSpanLon;
  const meridians: GraticuleMeridian[] = [];
  const kMinLon = Math.ceil(minLon / step - 1e-9);
  const kMaxLon = Math.floor(maxLon / step + 1e-9);
  if (kMaxLon - kMinLon <= 7200) {
    for (let k = kMinLon; k <= kMaxLon; k++) {
      const lon = stepValue(k, step);
      const x = halfW + (lon - centerLon) * scale;
      if (x < -0.01 || x > view.width + 0.01) continue;
      meridians.push({ longitude: normalizeLongitude(lon), x: mergeZero(x) });
    }
  }

  const latMin = Math.max(-90, view.centerLat - halfH / scale);
  const latMax = Math.min(90, view.centerLat + halfH / scale);
  const parallels: GraticuleParallel[] = [];
  const kMinLat = Math.ceil(latMin / step - 1e-9);
  const kMaxLat = Math.floor(latMax / step + 1e-9);
  if (kMaxLat - kMinLat <= 7200) {
    for (let k = kMinLat; k <= kMaxLat; k++) {
      const rawLat = stepValue(k, step);
      if (rawLat < -90 - 1e-9 || rawLat > 90 + 1e-9) continue;
      const latitude = clamp(rawLat, -90, 90);
      const y = halfH - (latitude - view.centerLat) * scale;
      if (y < -0.01 || y > view.height + 0.01) continue;
      parallels.push({ latitude, y: mergeZero(y) });
    }
  }

  const yNorthPole = halfH - (90 - view.centerLat) * scale;
  const ySouthPole = halfH - (-90 - view.centerLat) * scale;
  return {
    stepDeg: step,
    meridians,
    parallels,
    meridianTopY: clamp(yNorthPole, 0, view.height),
    meridianBottomY: clamp(ySouthPole, 0, view.height),
  };
}

/** 把 buildGraticule 的结果拼成单条 SVG path 的 d；没有可画线时返回空串。 */
export function graticulePath(graticule: Graticule, view: MapView): string {
  if (!isUsableView(view) || !graticule) return '';
  const f = (value: number): string => {
    if (!Number.isFinite(value)) return '0';
    return String(Math.round(value * 100) / 100);
  };
  const parts: string[] = [];
  if (graticule.meridianBottomY > graticule.meridianTopY) {
    for (const meridian of graticule.meridians) {
      if (!Number.isFinite(meridian.x)) continue;
      parts.push(`M${f(meridian.x)} ${f(graticule.meridianTopY)}L${f(meridian.x)} ${f(graticule.meridianBottomY)}`);
    }
  }
  for (const parallel of graticule.parallels) {
    if (!Number.isFinite(parallel.y)) continue;
    parts.push(`M0 ${f(parallel.y)}L${f(view.width)} ${f(parallel.y)}`);
  }
  return parts.join('');
}
