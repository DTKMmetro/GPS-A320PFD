/**
 * 把 Natural Earth（world-atlas countries-50m）的 GeoJSON 要素编译成
 * 适合等距圆柱投影的“连续经度”多边形，并生成 SVG path 字符串。
 *
 * 关键点：TopoJSON/GeoJSON 的环在 ±180° 处是断开的；直接按 [-180, 180]
 * 投影，跨日界线的环会被拉成横贯世界的线。这里把每个外环按首点连续化
 * （相邻点经度差取最短方向，允许经度超出 ±180），洞环则锚定到其外环，
 * 渲染时再按 360° 的整数倍复制整个世界，从而在任意中心经度下无缝显示。
 *
 * 所有坐标在编译时验证；畸形要素会被跳过而不是产生 NaN。
 */

import { normalizeLongitude } from './geo';

export interface GeoFeatureLike {
  type?: string;
  id?: string | number | null;
  properties?: Record<string, unknown> | null;
  geometry?: { type?: string; coordinates?: unknown } | null;
}

/** 一个环：经度已连续化（可能超出 ±180），纬度保持 [-90, 90]。 */
export interface LonLatRing {
  lon: number[];
  lat: number[];
}

export interface CompiledPolygon {
  rings: LonLatRing[];
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

export interface CompiledCountry {
  id: string;
  name: string;
  polygons: CompiledPolygon[];
}

export interface CompiledWorld {
  countries: CompiledCountry[];
  polygonCount: number;
  ringCount: number;
  pointCount: number;
}

export interface WorldPaths {
  /** 偶数索引国家的 path d（填充色 A）。 */
  even: string;
  /** 奇数索引国家的 path d（填充色 B）。 */
  odd: string;
}

/** 数据来源与许可（界面上也会显示简短版本，完整声明见 docs/map.md）。 */
export const WORLD_SOURCE = {
  dataset: 'Natural Earth 1:50m Admin 0 – Countries',
  detail: '1:50m',
  packageName: 'world-atlas',
  packageVersion: '2.0.2',
  file: 'world-atlas/countries-50m.json',
  attribution: 'Natural Earth（公有领域）· world-atlas © 2013–2019 Michael Bostock（ISC）· TopoJSON client © 2012–2019 Michael Bostock（ISC）',
} as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

interface CompiledRing {
  ring: LonLatRing;
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

/**
 * 编译一个 GeoJSON 环。
 * @param coords GeoJSON 坐标数组（[lon, lat, ...]）。
 * @param anchorLon 外环的锚点（外环中点）；洞环用它选择最近的 360° 副本，保证洞留在外环内。
 *                  外环传 null，首点使用归一化经度。
 * 任何坐标非法、纬度越界或点数不足都返回 null（整环丢弃）。
 */
function compileRing(coords: unknown, anchorLon: number | null): CompiledRing | null {
  if (!Array.isArray(coords)) return null;
  const lons: number[] = [];
  const lats: number[] = [];
  let previous: number | null = null;
  for (const raw of coords) {
    if (!Array.isArray(raw) || raw.length < 2) return null;
    const rawLon = raw[0];
    const rawLat = raw[1];
    if (!isFiniteNumber(rawLon) || !isFiniteNumber(rawLat)) return null;
    if (rawLat < -90 || rawLat > 90) return null;
    let lon = normalizeLongitude(rawLon);
    if (!Number.isFinite(lon)) return null;
    if (previous === null) {
      if (anchorLon !== null) lon += 360 * Math.round((anchorLon - lon) / 360);
    } else {
      lon += 360 * Math.round((previous - lon) / 360);
    }
    lons.push(lon);
    lats.push(rawLat);
    previous = lon;
  }
  if (lons.length < 3) return null;
  // GeoJSON 环首尾重复；去掉末尾重复点，由 SVG 的 Z 闭合。
  const last = lons.length - 1;
  if (lons.length > 3 && Math.abs(lons[last] - lons[0]) < 1e-9 && Math.abs(lats[last] - lats[0]) < 1e-9) {
    lons.pop();
    lats.pop();
  }
  if (lons.length < 3) return null;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (let i = 0; i < lons.length; i++) {
    if (lons[i] < minLon) minLon = lons[i];
    if (lons[i] > maxLon) maxLon = lons[i];
    if (lats[i] < minLat) minLat = lats[i];
    if (lats[i] > maxLat) maxLat = lats[i];
  }
  return { ring: { lon: lons, lat: lats }, minLon, maxLon, minLat, maxLat };
}

/**
 * 编译国家要素集合（来自 topojson-client 的 feature() 输出）。
 * 只接受 Polygon / MultiPolygon；其他类型或没有有效多边形的要素被忽略。
 */
export function compileWorld(features: readonly GeoFeatureLike[] | null | undefined): CompiledWorld {
  const countries: CompiledCountry[] = [];
  let polygonCount = 0;
  let ringCount = 0;
  let pointCount = 0;
  if (!Array.isArray(features)) return { countries, polygonCount, ringCount, pointCount };

  let generatedId = 0;
  for (const feature of features) {
    if (!feature || typeof feature !== 'object') continue;
    const geometry = feature.geometry;
    if (!geometry) continue;
    let rawPolygons: unknown[] = [];
    if (geometry.type === 'Polygon' && Array.isArray(geometry.coordinates)) {
      rawPolygons = [geometry.coordinates];
    } else if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
      rawPolygons = geometry.coordinates;
    } else {
      continue;
    }

    const polygons: CompiledPolygon[] = [];
    for (const rawPolygon of rawPolygons) {
      if (!Array.isArray(rawPolygon) || rawPolygon.length === 0) continue;
      const exterior = compileRing(rawPolygon[0], null);
      if (!exterior) continue;
      const anchorLon = (exterior.minLon + exterior.maxLon) / 2;
      const rings: LonLatRing[] = [exterior.ring];
      for (let i = 1; i < rawPolygon.length; i++) {
        const hole = compileRing(rawPolygon[i], anchorLon);
        if (hole) rings.push(hole.ring);
      }
      polygons.push({
        rings,
        minLon: exterior.minLon,
        maxLon: exterior.maxLon,
        minLat: exterior.minLat,
        maxLat: exterior.maxLat,
      });
    }
    if (polygons.length === 0) continue;

    const rawId = feature.id;
    const id = rawId === null || rawId === undefined || rawId === '' ? `feature-${generatedId++}` : String(rawId);
    const rawName = feature.properties && typeof feature.properties === 'object' ? feature.properties.name : undefined;
    const name = typeof rawName === 'string' && rawName.length > 0 ? rawName : id;
    countries.push({ id, name, polygons });
    polygonCount += polygons.length;
    for (const polygon of polygons) {
      ringCount += polygon.rings.length;
      for (const ring of polygon.rings) pointCount += ring.lon.length;
    }
  }
  return { countries, polygonCount, ringCount, pointCount };
}

function formatNumber(value: number, digits: number): string {
  if (!Number.isFinite(value)) return '0';
  return String(Number(value.toFixed(digits)));
}

/**
 * 生成 SVG path 字符串。坐标约定：x = 经度，y = −纬度（屏幕向上为北）。
 * 由调用方用 translate/scale 变换到屏幕像素；因此这里只做一次编译。
 * 国家按索引奇偶分入两条 path（用于深浅交替的陆地填色），每条 path 使用
 * fill-rule="evenodd"，洞环因此能正确镂空。
 */
export function buildWorldPaths(world: CompiledWorld, digits = 5): WorldPaths {
  const even: string[] = [];
  const odd: string[] = [];
  const fmt = (value: number): string => formatNumber(value, digits);
  world.countries.forEach((country, index) => {
    const parts: string[] = [];
    for (const polygon of country.polygons) {
      for (const ring of polygon.rings) {
        const n = ring.lon.length;
        if (n < 3) continue;
        let d = `M${fmt(ring.lon[0])} ${fmt(-ring.lat[0])}`;
        for (let i = 1; i < n; i++) d += `L${fmt(ring.lon[i])} ${fmt(-ring.lat[i])}`;
        parts.push(`${d}Z`);
      }
    }
    if (parts.length === 0) return;
    (index % 2 === 0 ? even : odd).push(parts.join(''));
  });
  return { even: even.join(''), odd: odd.join('') };
}
