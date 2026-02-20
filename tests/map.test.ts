/**
 * 离线矢量地图的 Node 单元测试（不依赖 jsdom / 浏览器）。
 *
 * 覆盖：
 *  1. 经度归一、最短经度差、位置清洗、距离、精度圈、方向向量与格式化；
 *  2. 等距圆柱投影、范围、经纬网（跨日界线、极地、极高缩放）；
 *  3. MapModel 视图状态机（跟随、不重置用户缩放/平移、回到自机、边界、销毁）；
 *  4. Natural Earth 1:50m 底图编译与 path 生成（含跨日界线/洞环合成数据）。
 *
 * DOM/SVG 与真实交互由 artifacts 下的 Edge 无头检查验证；DOM 结构不在本文件断言。
 */

import { describe, expect, it } from 'vitest';
import {
  accuracyCirclePx,
  bearingToVector,
  formatBearing,
  formatLatitude,
  formatLongitude,
  haversineDistanceMeters,
  isValidLatitude,
  isValidLongitude,
  normalizeDegrees,
  normalizeLongitude,
  sanitizePosition,
  shortestLongitudeDelta,
  type PositionInput,
} from '../src/map/geo';
import {
  buildGraticule,
  clamp,
  DEFAULT_ZOOM_STEP,
  fitWorldScale,
  formatViewRange,
  graticulePath,
  MAX_PX_PER_DEGREE,
  projectPoint,
  rangePrecisionForScale,
  unprojectPoint,
  viewBounds,
  type MapView,
} from '../src/map/projection';
import { DEFAULT_MAP_LAYERS, MapModel } from '../src/map/model';
import { buildWorldPaths, compileWorld, type GeoFeatureLike } from '../src/map/worldGeometry';
import { WORLD, WORLD_PATHS, WORLD_SOURCE } from '../src/map/world';
import { MAP_TEST_IDS } from '../src/map/selectors';

const GZ = { latitude: 23.1291, longitude: 113.2644 };

function makeView(overrides: Partial<MapView> = {}): MapView {
  return { centerLat: 0, centerLon: 0, pxPerDegree: 100, width: 400, height: 300, ...overrides };
}

describe('经度归一与最短经度差（跨 180° 经线）', () => {
  it('normalizeLongitude 把任意有限经度映射到 [-180, 180)', () => {
    expect(normalizeLongitude(0)).toBe(0);
    expect(normalizeLongitude(-0)).toBe(0);
    expect(normalizeLongitude(180)).toBe(-180);
    expect(normalizeLongitude(-180)).toBe(-180);
    expect(normalizeLongitude(540)).toBe(-180);
    expect(normalizeLongitude(360)).toBe(0);
    expect(normalizeLongitude(720)).toBe(0);
    expect(normalizeLongitude(-540)).toBe(-180);
    expect(normalizeLongitude(190)).toBe(-170);
    expect(normalizeLongitude(-190)).toBe(170);
    expect(normalizeLongitude(362)).toBe(2);
    expect(normalizeLongitude(-362)).toBe(-2);
    expect(normalizeLongitude(179.9)).toBeCloseTo(179.9, 12);
    expect(normalizeLongitude(-179.9)).toBeCloseTo(-179.9, 12);
    expect(normalizeLongitude(1e-13)).toBe(1e-13);
  });

  it('normalizeLongitude 对非有限数返回 NaN', () => {
    expect(normalizeLongitude(NaN)).toBeNaN();
    expect(normalizeLongitude(Infinity)).toBeNaN();
    expect(normalizeLongitude(-Infinity)).toBeNaN();
    expect(normalizeLongitude('10' as unknown as number)).toBeNaN();
  });

  it('normalizeDegrees 把角度归一化到 [0, 360)', () => {
    expect(normalizeDegrees(0)).toBe(0);
    expect(normalizeDegrees(-0)).toBe(0);
    expect(normalizeDegrees(360)).toBe(0);
    expect(normalizeDegrees(720)).toBe(0);
    expect(normalizeDegrees(370)).toBe(10);
    expect(normalizeDegrees(-10)).toBe(350);
    expect(normalizeDegrees(-370)).toBe(350);
    expect(normalizeDegrees(-720)).toBe(0);
    expect(normalizeDegrees(359.9)).toBeCloseTo(359.9, 12);
    expect(normalizeDegrees(NaN)).toBeNaN();
    expect(normalizeDegrees(Infinity)).toBeNaN();
  });

  it('shortestLongitudeDelta 在日界线两侧给出很小的差值', () => {
    expect(shortestLongitudeDelta(179, -179)).toBe(2);
    expect(shortestLongitudeDelta(-179, 179)).toBe(-2);
    expect(shortestLongitudeDelta(170, -170)).toBe(20);
    expect(shortestLongitudeDelta(-170, 170)).toBe(-20);
    expect(shortestLongitudeDelta(0, 180)).toBe(-180);
    expect(shortestLongitudeDelta(0, -180)).toBe(-180);
    expect(shortestLongitudeDelta(-180, 180)).toBe(0);
    expect(shortestLongitudeDelta(10, 10)).toBe(0);
    expect(shortestLongitudeDelta(350, 10)).toBe(20);
    expect(shortestLongitudeDelta(NaN, 10)).toBeNaN();
    expect(shortestLongitudeDelta(10, Infinity)).toBeNaN();
    for (const [from, to] of [
      [-720, 540],
      [179.99, -179.99],
      [-1e6, 1e6],
    ]) {
      const delta = shortestLongitudeDelta(from, to);
      expect(delta).toBeGreaterThanOrEqual(-180);
      expect(delta).toBeLessThan(180);
    }
  });
});

describe('位置校验与清洗', () => {
  it('接受合法位置并归一化经度/角度、保留精度', () => {
    const pos = sanitizePosition({ latitude: 23.1291, longitude: 190, accuracyM: 12, trackDeg: 725, headingDeg: -10 });
    expect(pos).toEqual({
      latitude: 23.1291,
      longitude: -170,
      accuracyM: 12,
      trackDeg: 5,
      headingDeg: 350,
    });
    expect(sanitizePosition({ latitude: -90, longitude: 180 })).toEqual({
      latitude: -90,
      longitude: -180,
      accuracyM: null,
      trackDeg: null,
      headingDeg: null,
    });
    expect(sanitizePosition({ latitude: 90, longitude: -540, trackDeg: 360, headingDeg: 360 })).toMatchObject({
      latitude: 90,
      longitude: -180,
      trackDeg: 0,
      headingDeg: 0,
    });
    expect(sanitizePosition({ latitude: 0, longitude: 1e-13 })).toMatchObject({ latitude: 0, longitude: 1e-13 });
  });

  it('纬度越界、非有限数、类型错误一律返回 null，不抛异常', () => {
    const invalidInputs: unknown[] = [
      null,
      undefined,
      {},
      { latitude: 0 },
      { longitude: 0 },
      { latitude: 90.0001, longitude: 0 },
      { latitude: -90.0001, longitude: 0 },
      { latitude: 0, longitude: NaN },
      { latitude: 0, longitude: Infinity },
      { latitude: NaN, longitude: 0 },
      { latitude: Infinity, longitude: 0 },
      { latitude: '23' as unknown as number, longitude: 113 },
      { latitude: 23, longitude: '113' as unknown as number },
      'not-an-object',
      42,
    ];
    for (const input of invalidInputs) {
      expect(sanitizePosition(input as PositionInput)).toBeNull();
    }
  });

  it('可选字段非法时降级为 null，不影响位置本身', () => {
    expect(
      sanitizePosition({ latitude: 10, longitude: 20, accuracyM: -1, trackDeg: NaN, headingDeg: Infinity }),
    ).toEqual({ latitude: 10, longitude: 20, accuracyM: null, trackDeg: null, headingDeg: null });
    expect(
      sanitizePosition({ latitude: 10, longitude: 20, accuracyM: 0, trackDeg: '90' as unknown as number, headingDeg: null }),
    ).toEqual({ latitude: 10, longitude: 20, accuracyM: 0, trackDeg: null, headingDeg: null });
    expect(sanitizePosition({ latitude: 10, longitude: 20, accuracyM: Infinity })).toMatchObject({ accuracyM: null });
  });

  it('isValidLatitude / isValidLongitude 的边界', () => {
    expect(isValidLatitude(-90)).toBe(true);
    expect(isValidLatitude(90)).toBe(true);
    expect(isValidLatitude(0)).toBe(true);
    expect(isValidLatitude(90.000001)).toBe(false);
    expect(isValidLatitude(-90.000001)).toBe(false);
    expect(isValidLatitude(NaN)).toBe(false);
    expect(isValidLatitude(Infinity)).toBe(false);
    expect(isValidLongitude(0)).toBe(true);
    expect(isValidLongitude(1e9)).toBe(true);
    expect(isValidLongitude(-1e9)).toBe(true);
    expect(isValidLongitude(NaN)).toBe(false);
    expect(isValidLongitude(Infinity)).toBe(false);
    expect(isValidLongitude('0' as unknown as number)).toBe(false);
  });
});

describe('距离与精度圈', () => {
  it('haversine：赤道 1° 约 111.19 km，跨日界线与本初子午线一致', () => {
    const oneDegree = haversineDistanceMeters({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1 });
    expect(oneDegree).toBeCloseTo(111195.08, 1);
    expect(haversineDistanceMeters({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0 })).toBe(0);
    expect(haversineDistanceMeters({ latitude: 0, longitude: 179.5 }, { latitude: 0, longitude: -179.5 })).toBeCloseTo(
      111195.08,
      1,
    );
    // 对称性
    const a = { latitude: 23.1291, longitude: 113.2644 };
    const b = { latitude: 39.9042, longitude: 116.4074 };
    expect(haversineDistanceMeters(a, b)).toBeCloseTo(haversineDistanceMeters(b, a), 6);
    // 极点：同一极点不同经度距离为 0
    expect(haversineDistanceMeters({ latitude: 90, longitude: 0 }, { latitude: 90, longitude: 120 })).toBeCloseTo(0, 6);
    // 经度未归一化也可用
    expect(haversineDistanceMeters({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 361 })).toBeCloseTo(oneDegree, 6);
  });

  it('haversine：无效输入返回 NaN', () => {
    expect(haversineDistanceMeters({ latitude: 91, longitude: 0 }, GZ)).toBeNaN();
    expect(haversineDistanceMeters(GZ, { latitude: 0, longitude: NaN })).toBeNaN();
    expect(haversineDistanceMeters(GZ, { latitude: 0, longitude: Infinity })).toBeNaN();
    expect(haversineDistanceMeters(null as unknown as { latitude: number; longitude: number }, GZ)).toBeNaN();
  });

  it('accuracyCirclePx：按米换算为屏幕椭圆半径，并随纬度东西向拉宽', () => {
    const atEquator = accuracyCirclePx(100, 0, 1000);
    expect(atEquator.rxPx).toBeCloseTo(0.89831, 4);
    expect(atEquator.ryPx).toBeCloseTo(0.90437, 4);

    const at60 = accuracyCirclePx(100, 60, 1000);
    expect(at60.ryPx).toBeCloseTo(atEquator.ryPx, 10);
    // 经度每度长度按 cos(lat) 缩短，同时纬度每度长度略不同于赤道经度：比值 ≈ 110574 / (111320 × 0.5)
    expect(at60.rxPx / at60.ryPx).toBeCloseTo(110574 / (111320 * 0.5), 6);

    const doubledScale = accuracyCirclePx(100, 0, 2000);
    expect(doubledScale.rxPx).toBeCloseTo(atEquator.rxPx * 2, 10);
    expect(doubledScale.ryPx).toBeCloseTo(atEquator.ryPx * 2, 10);

    const doubledAccuracy = accuracyCirclePx(200, 0, 1000);
    expect(doubledAccuracy.rxPx).toBeCloseTo(atEquator.rxPx * 2, 10);
    expect(doubledAccuracy.ryPx).toBeCloseTo(atEquator.ryPx * 2, 10);

    const larger = accuracyCirclePx(1000, 23.1291, 500);
    const smaller = accuracyCirclePx(100, 23.1291, 500);
    expect(larger.rxPx).toBeGreaterThan(smaller.rxPx);
    expect(larger.ryPx).toBeGreaterThan(smaller.ryPx);
    // 等距圆柱投影在纬度 23.13° 处把地面正圆压成东西略宽的椭圆（约 8%）
    expect(smaller.rxPx / smaller.ryPx).toBeCloseTo(110574 / (111320 * Math.cos((23.1291 * Math.PI) / 180)), 6);
  });

  it('accuracyCirclePx：两极附近有限且不除以零；无效输入返回零半径', () => {
    const pole = accuracyCirclePx(100, 90, 1000);
    expect(Number.isFinite(pole.rxPx)).toBe(true);
    expect(Number.isFinite(pole.ryPx)).toBe(true);
    expect(pole.rxPx).toBeGreaterThan(pole.ryPx);
    expect(accuracyCirclePx(100, -90, 1000).rxPx).toBeCloseTo(pole.rxPx, 10);

    for (const bad of [0, -5, NaN, Infinity]) {
      expect(accuracyCirclePx(bad, 0, 1000)).toEqual({ rxPx: 0, ryPx: 0 });
    }
    for (const badScale of [0, -100, NaN, Infinity]) {
      expect(accuracyCirclePx(100, 0, badScale)).toEqual({ rxPx: 0, ryPx: 0 });
    }
    expect(accuracyCirclePx(100, NaN, 1000)).toEqual({ rxPx: 0, ryPx: 0 });
    expect(accuracyCirclePx(100, 91, 1000)).toEqual({ rxPx: 0, ryPx: 0 });
  });

  it('bearingToVector：以正北为 0°、屏幕 y 向下', () => {
    expect(bearingToVector(0, 100)).toEqual({ dx: 0, dy: -100 });
    expect(bearingToVector(90, 100)).toEqual({ dx: 100, dy: 0 });
    expect(bearingToVector(180, 100)).toEqual({ dx: 0, dy: 100 });
    expect(bearingToVector(270, 100)).toEqual({ dx: -100, dy: 0 });
    const ne = bearingToVector(45, 100);
    expect(ne.dx).toBeCloseTo(70.710678, 5);
    expect(ne.dy).toBeCloseTo(-70.710678, 5);
    expect(ne.dx).toBeGreaterThan(0);
    expect(ne.dy).toBeLessThan(0);
    // 超过 360° 同样有效
    expect(bearingToVector(450, 100).dx).toBeCloseTo(100, 10);
    expect(Number.isNaN(bearingToVector(NaN, 10).dx)).toBe(true);
    expect(Number.isNaN(bearingToVector(10, Infinity).dy)).toBe(true);
  });
});

describe('经纬度/方位角格式化', () => {
  it('formatLatitude', () => {
    expect(formatLatitude(23.1291)).toBe('23.1291°N');
    expect(formatLatitude(-33.8688)).toBe('33.8688°S');
    expect(formatLatitude(0)).toBe('0.0000°');
    expect(formatLatitude(-0.00001)).toBe('0.0000°');
    expect(formatLatitude(90)).toBe('90.0000°N');
    expect(formatLatitude(-90)).toBe('90.0000°S');
    expect(formatLatitude(23.1291, 2)).toBe('23.13°N');
    expect(formatLatitude(23.1291, 0)).toBe('23°N');
    expect(formatLatitude(NaN)).toBe('—');
    expect(formatLatitude(91)).toBe('—');
    expect(formatLatitude(Infinity)).toBe('—');
  });

  it('formatLongitude（含 ±180 与未归一化输入）', () => {
    expect(formatLongitude(113.2644)).toBe('113.2644°E');
    expect(formatLongitude(-122.4194)).toBe('122.4194°W');
    expect(formatLongitude(190)).toBe('170.0000°W');
    expect(formatLongitude(540)).toBe('180.0000°W');
    expect(formatLongitude(-180)).toBe('180.0000°W');
    expect(formatLongitude(180)).toBe('180.0000°E');
    expect(formatLongitude(0)).toBe('0.0000°');
    expect(formatLongitude(360)).toBe('0.0000°');
    expect(formatLongitude(113.2644, 2)).toBe('113.26°E');
    expect(formatLongitude(NaN)).toBe('—');
    expect(formatLongitude(Infinity)).toBe('—');
  });

  it('formatBearing 始终是三位数', () => {
    expect(formatBearing(0)).toBe('000°');
    expect(formatBearing(90)).toBe('090°');
    expect(formatBearing(5)).toBe('005°');
    expect(formatBearing(359.4)).toBe('359°');
    expect(formatBearing(359.6)).toBe('000°');
    expect(formatBearing(-10)).toBe('350°');
    expect(formatBearing(725)).toBe('005°');
    expect(formatBearing(NaN)).toBe('—');
    expect(formatBearing(Infinity)).toBe('—');
  });
});

describe('等距圆柱投影与范围', () => {
  it('fitWorldScale 适配整个 360°×180° 世界', () => {
    expect(fitWorldScale(400, 300)).toBeCloseTo(400 / 360, 12);
    expect(fitWorldScale(400, 200)).toBeCloseTo(400 / 360, 12);
    expect(fitWorldScale(400, 100)).toBeCloseTo(100 / 180, 12);
    expect(fitWorldScale(300, 600)).toBeCloseTo(300 / 360, 12);
    expect(fitWorldScale(0, 300)).toBe(0);
    expect(fitWorldScale(400, -1)).toBe(0);
    expect(fitWorldScale(NaN, 300)).toBe(0);
  });

  it('projectPoint：中心、东西南北方向与整数缩放', () => {
    const view = makeView();
    expect(projectPoint(0, 0, view)).toEqual({ x: 200, y: 150 });
    expect(projectPoint(1, 0, view)).toEqual({ x: 200, y: 50 });
    expect(projectPoint(-1, 0, view)).toEqual({ x: 200, y: 250 });
    expect(projectPoint(0, 1, view)).toEqual({ x: 300, y: 150 });
    expect(projectPoint(0, -1, view)).toEqual({ x: 100, y: 150 });

    const gz = makeView({ centerLat: 23, centerLon: 113, pxPerDegree: 100 });
    expect(projectPoint(23, 113, gz)).toEqual({ x: 200, y: 150 });
    expect(projectPoint(24, 114, gz)).toEqual({ x: 300, y: 50 });

    // 经度可以是未归一化的数
    const around = makeView({ centerLat: 0, centerLon: 10 });
    expect(projectPoint(0, 370, around)).toEqual({ x: 200, y: 150 });
    expect(projectPoint(0, -350, around)).toEqual({ x: 200, y: 150 });
  });

  it('projectPoint：跨越 180° 经线时取最短方向', () => {
    const nearDateLine = makeView({ centerLat: 0, centerLon: 179 });
    expect(projectPoint(0, -179, nearDateLine).x).toBe(400);
    expect(projectPoint(0, 178, nearDateLine).x).toBe(100);
    const otherSide = makeView({ centerLat: 0, centerLon: -179 });
    expect(projectPoint(0, 179, otherSide).x).toBe(0);
    expect(projectPoint(0, -178, otherSide).x).toBe(300);
    // 对跖点取 −180 侧
    expect(projectPoint(0, 180, makeView({ pxPerDegree: 10 })).x).toBe(200 - 1800);
  });

  it('projectPoint：无效输入与无效视图返回 NaN 坐标', () => {
    const view = makeView();
    expect(projectPoint(91, 0, view)).toEqual({ x: NaN, y: NaN });
    expect(projectPoint(NaN, 0, view)).toEqual({ x: NaN, y: NaN });
    expect(projectPoint(0, NaN, view)).toEqual({ x: NaN, y: NaN });
    expect(projectPoint(0, Infinity, view)).toEqual({ x: NaN, y: NaN });
    expect(projectPoint(0, 0, makeView({ pxPerDegree: 0 }))).toEqual({ x: NaN, y: NaN });
    expect(projectPoint(0, 0, makeView({ width: 0 }))).toEqual({ x: NaN, y: NaN });
  });

  it('unprojectPoint 与 projectPoint 互逆（含跨日界线）', () => {
    const view = makeView({ centerLat: 0, centerLon: 0, pxPerDegree: 100 });
    expect(unprojectPoint(200, 150, view)).toEqual({ latitude: 0, longitude: 0 });
    const p = unprojectPoint(300, 50, view);
    expect(p.latitude).toBeCloseTo(1, 12);
    expect(p.longitude).toBeCloseTo(1, 12);

    const nearDateLine = makeView({ centerLat: -17.5, centerLon: 179, pxPerDegree: 50 });
    const point = { latitude: -18.25, longitude: -179.5 };
    const projected = projectPoint(point.latitude, point.longitude, nearDateLine);
    const back = unprojectPoint(projected.x, projected.y, nearDateLine);
    expect(back.latitude).toBeCloseTo(point.latitude, 10);
    expect(back.longitude).toBeCloseTo(point.longitude, 10);

    // 未截断纬度：视口最上方（北极以外）会得到 > 90 的纬度
    const farNorth = unprojectPoint(200, 0, view);
    expect(farNorth.latitude).toBeCloseTo(1.5, 12);
    expect(unprojectPoint(NaN, 0, view)).toEqual({ latitude: NaN, longitude: NaN });
    expect(unprojectPoint(0, 0, makeView({ height: 0 }))).toEqual({ latitude: NaN, longitude: NaN });
  });

  it('viewBounds：普通视图、跨日界线、全球覆盖、极地夹取', () => {
    const normal = viewBounds(makeView({ centerLat: GZ.latitude, centerLon: GZ.longitude, pxPerDegree: 100 }));
    expect(normal.north).toBeCloseTo(24.6291, 10);
    expect(normal.south).toBeCloseTo(21.6291, 10);
    expect(normal.west).toBeCloseTo(111.2644, 10);
    expect(normal.east).toBeCloseTo(115.2644, 10);
    expect(normal.spansAntimeridian).toBe(false);
    expect(normal.coversAllLongitudes).toBe(false);

    const east = viewBounds(makeView({ centerLat: 0, centerLon: 179 }));
    expect(east.west).toBe(177);
    expect(east.east).toBe(-179);
    expect(east.spansAntimeridian).toBe(true);
    expect(east.coversAllLongitudes).toBe(false);

    const west = viewBounds(makeView({ centerLat: 0, centerLon: -179 }));
    expect(west.west).toBe(179);
    expect(west.east).toBe(-177);
    expect(west.spansAntimeridian).toBe(true);

    const whole = viewBounds(makeView({ centerLat: 0, centerLon: 0, pxPerDegree: fitWorldScale(400, 300) }));
    expect(whole.coversAllLongitudes).toBe(true);
    expect(whole.west).toBe(-180);
    expect(whole.east).toBe(180);
    expect(whole.spansAntimeridian).toBe(false);
    expect(whole.north).toBe(90);
    expect(whole.south).toBe(-90);

    const northPole = viewBounds(makeView({ centerLat: 89.5, centerLon: 0, pxPerDegree: 100 }));
    expect(northPole.north).toBe(90);
    expect(northPole.south).toBeCloseTo(88, 10);
    const southPole = viewBounds(makeView({ centerLat: -89.5, centerLon: 0, pxPerDegree: 100 }));
    expect(southPole.south).toBe(-90);
    expect(southPole.north).toBeCloseTo(-88, 10);

    const invalid = viewBounds(makeView({ pxPerDegree: 0 }));
    expect(invalid.north).toBeNaN();
    expect(invalid.west).toBeNaN();
    expect(invalid.spansAntimeridian).toBe(false);
  });

  it('formatViewRange：中国区域、跨日界线、极区、全球与无效范围', () => {
    const bounds = viewBounds(makeView({ centerLat: 23, centerLon: 113, pxPerDegree: 100 }));
    expect(formatViewRange(bounds, 2)).toBe('北界 24.50°N · 南界 21.50°N · 西界 111.00°E · 东界 115.00°E');
    expect(formatViewRange(bounds, 1)).toBe('北界 24.5°N · 南界 21.5°N · 西界 111.0°E · 东界 115.0°E');

    const crossing = viewBounds(makeView({ centerLat: 0, centerLon: 179 }));
    expect(formatViewRange(crossing, 1)).toBe('北界 1.5°N · 南界 1.5°S · 西界 177.0°E · 东界 179.0°W · 跨日界线');

    const whole = viewBounds(makeView({ centerLat: 0, centerLon: 0, pxPerDegree: fitWorldScale(400, 300) }));
    expect(formatViewRange(whole, 1)).toBe('北界 90.0°N · 南界 90.0°S · 西界 180.0°W · 东界 180.0°E · 全球经度');

    expect(
      formatViewRange(
        { north: -10.25, south: -33.8688, west: -122.4194, east: 10.5, spansAntimeridian: false, coversAllLongitudes: false },
        2,
      ),
    ).toBe('北界 10.25°S · 南界 33.87°S · 西界 122.42°W · 东界 10.50°E');

    expect(formatViewRange({ north: NaN, south: 0, west: 0, east: 0, spansAntimeridian: false, coversAllLongitudes: false })).toBe('—');
  });

  it('rangePrecisionForScale 随缩放提高精度', () => {
    expect(rangePrecisionForScale(0.5)).toBe(1);
    expect(rangePrecisionForScale(20)).toBe(1);
    expect(rangePrecisionForScale(20.001)).toBe(2);
    expect(rangePrecisionForScale(200)).toBe(2);
    expect(rangePrecisionForScale(200.001)).toBe(3);
    expect(rangePrecisionForScale(2000)).toBe(3);
    expect(rangePrecisionForScale(2000.001)).toBe(4);
    expect(rangePrecisionForScale(MAX_PX_PER_DEGREE)).toBe(4);
    expect(rangePrecisionForScale(0)).toBe(1);
    expect(rangePrecisionForScale(NaN)).toBe(1);
    expect(rangePrecisionForScale(-100)).toBe(1);
  });

  it('clamp 辅助函数', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-5, 0, 3)).toBe(0);
    expect(clamp(2, 0, 3)).toBe(2);
  });
});

describe('经纬网（buildGraticule / graticulePath）', () => {
  it('区域视图：线距 >= 目标值、经线不越过视口、平行圈覆盖视野', () => {
    const view = makeView({ centerLat: 23, centerLon: 113, pxPerDegree: 100 });
    const graticule = buildGraticule(view);
    expect(graticule.stepDeg).toBe(1);
    expect(graticule.meridians.map((m) => m.x)).toEqual([0, 100, 200, 300, 400]);
    expect(graticule.meridians.map((m) => m.longitude)).toEqual([111, 112, 113, 114, 115]);
    expect(graticule.parallels.map((p) => p.latitude)).toEqual([22, 23, 24]);
    expect(graticule.parallels.map((p) => p.y)).toEqual([250, 150, 50]);
    expect(graticule.meridianTopY).toBe(0);
    expect(graticule.meridianBottomY).toBe(300);
  });

  it('整世界视图：自动放大步长，避免过密', () => {
    const view = makeView({ centerLat: 0, centerLon: 0, pxPerDegree: 1, width: 400, height: 300 });
    const graticule = buildGraticule(view);
    expect(graticule.stepDeg).toBe(60);
    expect(graticule.meridians.map((m) => m.x)).toEqual([20, 80, 140, 200, 260, 320, 380]);
    expect(graticule.parallels.map((p) => p.latitude)).toEqual([-60, 0, 60]);
    expect(graticule.parallels.map((p) => p.y)).toEqual([210, 150, 90]);
    for (let i = 1; i < graticule.meridians.length; i++) {
      expect(graticule.meridians[i].x - graticule.meridians[i - 1].x).toBeGreaterThanOrEqual(56);
    }
  });

  it('跨 180° 经线：经线位置连续递增，经度标签归一化', () => {
    const view = makeView({ centerLat: 0, centerLon: 179, pxPerDegree: 100 });
    const graticule = buildGraticule(view);
    expect(graticule.stepDeg).toBe(1);
    expect(graticule.meridians.map((m) => m.x)).toEqual([0, 100, 200, 300, 400]);
    expect(graticule.meridians.map((m) => m.longitude)).toEqual([177, 178, 179, -180, -179]);
    for (let i = 1; i < graticule.meridians.length; i++) {
      expect(graticule.meridians[i].x).toBeGreaterThan(graticule.meridians[i - 1].x);
    }
  });

  it('高倍率：步长细化到 0.001°，线条仍不过密（约 10 条以内）', () => {
    const view = makeView({ centerLat: GZ.latitude, centerLon: GZ.longitude, pxPerDegree: MAX_PX_PER_DEGREE });
    const graticule = buildGraticule(view);
    expect(graticule.stepDeg).toBe(0.001);
    expect(graticule.meridians.length).toBeGreaterThanOrEqual(5);
    expect(graticule.meridians.length).toBeLessThanOrEqual(10);
    expect(graticule.parallels.length).toBeGreaterThanOrEqual(3);
    expect(graticule.parallels.length).toBeLessThanOrEqual(10);
    for (const meridian of graticule.meridians) {
      expect(meridian.x).toBeGreaterThanOrEqual(0);
      expect(meridian.x).toBeLessThanOrEqual(view.width);
    }
    for (const parallel of graticule.parallels) {
      expect(parallel.y).toBeGreaterThanOrEqual(0);
      expect(parallel.y).toBeLessThanOrEqual(view.height);
      expect(parallel.latitude).toBeLessThanOrEqual(90);
      expect(parallel.latitude).toBeGreaterThanOrEqual(-90);
    }
  });

  it('近极地：平行圈止于 ±90°，经线只从极点线开始画', () => {
    const north = makeView({ centerLat: 89, centerLon: 0, pxPerDegree: 100 });
    const g = buildGraticule(north);
    expect(g.stepDeg).toBe(1);
    expect(g.parallels.map((p) => p.latitude)).toEqual([88, 89, 90]);
    expect(g.parallels.map((p) => p.y)).toEqual([250, 150, 50]);
    expect(g.meridianTopY).toBe(50);
    expect(g.meridianBottomY).toBe(300);
    const d = graticulePath(g, north);
    expect(d).not.toContain('NaN');
    // 经线从 y=50（北极）开始，整条 path 中不应出现任何经线画到 y<50 的垂线
    const verticals = d.match(/M[\d.-]+ [\d.-]+L[\d.-]+ [\d.-]+/g) ?? [];
    expect(verticals.length).toBeGreaterThan(0);
    for (const segment of verticals) {
      const coords = segment.match(/-?[\d.]+/g)?.map(Number) ?? [];
      if (coords.length === 4 && coords[0] === coords[2]) {
        expect(Math.min(coords[1], coords[3])).toBeGreaterThanOrEqual(50);
      }
    }

    const south = makeView({ centerLat: -89, centerLon: 0, pxPerDegree: 100 });
    const gs = buildGraticule(south);
    expect(gs.parallels.map((p) => p.latitude)).toEqual([-90, -89, -88]);
    expect(gs.meridianTopY).toBe(0);
    expect(gs.meridianBottomY).toBe(250);
    for (const parallel of gs.parallels) {
      expect(parallel.latitude).toBeGreaterThanOrEqual(-90);
    }
  });

  it('无效视图与自定义目标间距', () => {
    const empty = buildGraticule(makeView({ width: 0 }));
    expect(empty.meridians).toEqual([]);
    expect(empty.parallels).toEqual([]);
    expect(graticulePath(empty, makeView())).toBe('');
    expect(graticulePath(buildGraticule(makeView()), makeView({ pxPerDegree: 0 }))).toBe('');

    const view = makeView({ centerLat: 23, centerLon: 113, pxPerDegree: 100 });
    // 目标 250px：0.5°→50、1°→100、2°→200 不足，5°→500 达标
    const coarser = buildGraticule(view, 250);
    expect(coarser.stepDeg).toBe(5);
    // 110° 在视野（111°–115°）之外被过滤，只剩 115°
    expect(coarser.meridians.map((m) => m.longitude)).toEqual([115]);
    // 目标 20px：0.2°→20 正好达标（0.25° 在列表里排在 0.2° 之后，不会被选中）
    const finer = buildGraticule(view, 20);
    expect(finer.stepDeg).toBe(0.2);
    expect(finer.meridians.length).toBeGreaterThan(10);
    // 非法 target 回退默认值
    expect(buildGraticule(view, NaN).stepDeg).toBe(1);
    expect(buildGraticule(view, -5).stepDeg).toBe(1);
  });

  it('graticulePath 为每条经线/平行圈生成一段线，且没有 NaN/Infinity', () => {
    const view = makeView({ centerLat: 23, centerLon: 113, pxPerDegree: 100 });
    const graticule = buildGraticule(view);
    const d = graticulePath(graticule, view);
    expect(d.length).toBeGreaterThan(0);
    expect(d).not.toMatch(/NaN|Infinity|undefined/);
    expect((d.match(/M/g) ?? []).length).toBe(graticule.meridians.length + graticule.parallels.length);
    expect(d).toContain('M200 0L200 300');
    expect(d).toContain('M0 150L400 150');

    // 极点之外没有经线可画时，垂直段被省略，仅保留平行圈
    const manual = { stepDeg: 1, meridians: [{ longitude: 0, x: 200 }], parallels: [{ latitude: 0, y: 100 }], meridianTopY: 10, meridianBottomY: 5 };
    expect(graticulePath(manual, makeView())).toBe('M0 100L400 100');

    // 非有限坐标被跳过
    const broken = {
      stepDeg: 1,
      meridians: [{ longitude: 0, x: NaN }],
      parallels: [{ latitude: 0, y: 100 }, { latitude: 1, y: Infinity }],
      meridianTopY: 0,
      meridianBottomY: 10,
    };
    expect(graticulePath(broken, makeView())).toBe('M0 100L400 100');
  });
});

describe('MapModel：跟随、缩放与平移', () => {
  it('无位置时显示整世界，初始状态可预测', () => {
    const model = new MapModel({ width: 400, height: 300 });
    const snapshot = model.getSnapshot();
    expect(snapshot.position).toBeNull();
    expect(snapshot.following).toBe(true);
    expect(snapshot.view).toEqual({
      centerLat: 0,
      centerLon: 0,
      pxPerDegree: fitWorldScale(400, 300),
      width: 400,
      height: 300,
    });
    expect(snapshot.bounds.coversAllLongitudes).toBe(true);
    expect(snapshot.scaleRange).toEqual({ min: fitWorldScale(400, 300), max: MAX_PX_PER_DEGREE });
    expect(snapshot.layers).toEqual(DEFAULT_MAP_LAYERS);
    expect(snapshot.followScale).toBeCloseTo(400 / 3, 10);
    expect(model.getOwnshipProjection()).toBeNull();
    expect(DEFAULT_ZOOM_STEP).toBe(1.6);
  });

  it('首个有效定位：居中自机并放大到默认跟随视野；后续更新不改变缩放', () => {
    const model = new MapModel({ width: 400, height: 300 });
    expect(model.setPosition(GZ)).toBe(true);
    let snapshot = model.getSnapshot();
    expect(snapshot.position).toEqual({ ...GZ, accuracyM: null, trackDeg: null, headingDeg: null });
    expect(snapshot.following).toBe(true);
    expect(snapshot.view.centerLat).toBeCloseTo(GZ.latitude, 10);
    expect(snapshot.view.centerLon).toBeCloseTo(GZ.longitude, 10);
    expect(snapshot.view.pxPerDegree).toBeCloseTo(400 / 3, 10);
    expect(model.getOwnshipProjection()).toMatchObject({ x: 200, y: 150, onScreen: true });

    // 用户放大后 GPS 持续更新：中心跟随自机，缩放绝不被重置
    const zoomed = model.zoomBy(2);
    expect(zoomed).toBe(true);
    snapshot = model.getSnapshot();
    expect(snapshot.following).toBe(true);
    expect(snapshot.view.pxPerDegree).toBeCloseTo(800 / 3, 10);
    expect(snapshot.view.centerLat).toBeCloseTo(GZ.latitude, 10);

    const next = { latitude: 23.2, longitude: 113.3, accuracyM: 8, trackDeg: 90, headingDeg: 88 };
    expect(model.setPosition(next)).toBe(true);
    snapshot = model.getSnapshot();
    expect(snapshot.view.centerLat).toBeCloseTo(23.2, 10);
    expect(snapshot.view.centerLon).toBeCloseTo(113.3, 10);
    expect(snapshot.view.pxPerDegree).toBeCloseTo(800 / 3, 10);
    expect(snapshot.position).toEqual(next);
    expect(model.getOwnshipProjection()).toMatchObject({ x: 200, y: 150, onScreen: true });

    // 不传可选字段的新更新会整体替换，旧的方向/精度不会残留
    expect(model.setPosition({ latitude: 23.25, longitude: 113.35 })).toBe(true);
    expect(model.getSnapshot().position).toEqual({ latitude: 23.25, longitude: 113.35, accuracyM: null, trackDeg: null, headingDeg: null });
    expect(model.getSnapshot().view.pxPerDegree).toBeCloseTo(800 / 3, 10);
  });

  it('拖拽后退出跟随：位置更新不再移动视图或缩放；recenter 恢复跟随并保留更近的缩放', () => {
    const model = new MapModel({ position: GZ, width: 400, height: 300 });
    expect(model.zoomBy(2)).toBe(true); // 266.666… px/度，比默认跟随视野更近
    const scaleBeforePan = model.getView().pxPerDegree;
    expect(model.panBy(50, -30)).toBe(true);
    expect(model.isFollowing()).toBe(false);
    const panned = model.getView();
    expect(panned.centerLon).toBeCloseTo(GZ.longitude - 50 / scaleBeforePan, 10);
    expect(panned.centerLat).toBeCloseTo(GZ.latitude - 30 / scaleBeforePan, 10);

    const marker = { latitude: 24.5, longitude: 115.5, trackDeg: 45 };
    expect(model.setPosition(marker)).toBe(true);
    const afterUpdate = model.getView();
    expect(afterUpdate).toEqual(panned); // 位置更新不触碰视图
    expect(model.getSnapshot().position).toEqual({ ...marker, accuracyM: null, headingDeg: null });

    expect(model.recenter()).toBe(true);
    const afterRecenter = model.getView();
    expect(model.isFollowing()).toBe(true);
    expect(afterRecenter.centerLat).toBeCloseTo(marker.latitude, 10);
    expect(afterRecenter.centerLon).toBeCloseTo(marker.longitude, 10);
    expect(afterRecenter.pxPerDegree).toBeCloseTo(scaleBeforePan, 10); // 比默认更近：保留用户缩放
    expect(model.getOwnshipProjection()).toMatchObject({ x: 200, y: 150, onScreen: true });

    // 随后的 GPS 更新再次跟随自机，缩放仍不变
    expect(model.setPosition({ latitude: 24.6, longitude: 115.6 })).toBe(true);
    expect(model.getView().centerLat).toBeCloseTo(24.6, 10);
    expect(model.getView().pxPerDegree).toBeCloseTo(scaleBeforePan, 10);
  });

  it('缩得比默认跟随视野更远时：recenter 拉近到 followScale，而不是保留过小的缩放', () => {
    const model = new MapModel({ position: GZ, width: 400, height: 300 });
    expect(model.zoomBy(0.05)).toBe(true);
    expect(model.getView().pxPerDegree).toBeCloseTo(400 / 3 * 0.05, 10);
    expect(model.isFollowing()).toBe(true);
    // 位于视口中心；缩放为用户选择的小倍率
    expect(model.recenter()).toBe(true);
    expect(model.getView().pxPerDegree).toBeCloseTo(400 / 3, 10);
    expect(model.getView().centerLat).toBeCloseTo(GZ.latitude, 10);
  });

  it('recenter 在无位置时返回 false 且不改变视图', () => {
    const model = new MapModel({ width: 400, height: 300 });
    expect(model.zoomBy(5)).toBe(true);
    const before = model.getView();
    expect(model.recenter()).toBe(false);
    expect(model.getView()).toEqual(before);
    expect(model.isFollowing()).toBe(true);
  });

  it('zoomAt 在非跟随时保持锚点下的地理坐标不动', () => {
    const model = new MapModel({
      width: 400,
      height: 300,
      view: { centerLat: 20, centerLon: 110, pxPerDegree: 100 },
    });
    const anchorX = 320;
    const anchorY = 60;
    const before = unprojectPoint(anchorX, anchorY, model.getView());
    expect(model.zoomAt(2.5, anchorX, anchorY)).toBe(true);
    const viewAfter = model.getView();
    expect(viewAfter.pxPerDegree).toBeCloseTo(250, 10);
    const after = unprojectPoint(anchorX, anchorY, viewAfter);
    expect(after.latitude).toBeCloseTo(before.latitude, 9);
    expect(after.longitude).toBeCloseTo(before.longitude, 9);
    // 视图中心确实移动了（不是简单以中心缩放）
    expect(viewAfter.centerLat).not.toBeCloseTo(20, 5);

    // 缩小回原倍率应恢复原视图
    expect(model.zoomAt(1 / 2.5, anchorX, anchorY)).toBe(true);
    expect(model.getView().pxPerDegree).toBeCloseTo(100, 10);
    expect(model.getView().centerLat).toBeCloseTo(20, 10);
    expect(model.getView().centerLon).toBeCloseTo(110, 10);
  });

  it('zoomAt 在跟随且已有自机时以自机为不动点，锚点参数被忽略', () => {
    const model = new MapModel({ position: GZ, width: 400, height: 300 });
    const scale = model.getView().pxPerDegree;
    expect(model.zoomAt(2, 10, 10)).toBe(true);
    expect(model.getView().pxPerDegree).toBeCloseTo(scale * 2, 10);
    expect(model.getView().centerLat).toBeCloseTo(GZ.latitude, 10);
    expect(model.getView().centerLon).toBeCloseTo(GZ.longitude, 10);
    expect(model.isFollowing()).toBe(true);
    expect(model.getOwnshipProjection()).toMatchObject({ x: 200, y: 150, onScreen: true });
  });

  it('缩放范围夹取与无效倍率', () => {
    const model = new MapModel({ width: 400, height: 300 });
    expect(model.zoomAt(0, 10, 10)).toBe(false);
    expect(model.zoomAt(-2, 10, 10)).toBe(false);
    expect(model.zoomAt(NaN, 10, 10)).toBe(false);
    expect(model.zoomAt(Infinity, 10, 10)).toBe(false);
    expect(model.zoomAt(2, NaN, 10)).toBe(false);
    expect(model.zoomAt(1, 10, 10)).toBe(false);

    expect(model.zoomBy(1e12)).toBe(true);
    expect(model.getView().pxPerDegree).toBe(MAX_PX_PER_DEGREE);
    expect(model.zoomBy(2)).toBe(false); // 已在上限
    expect(model.zoomIn()).toBe(false);

    expect(model.zoomBy(1e-12)).toBe(true);
    expect(model.getView().pxPerDegree).toBeCloseTo(fitWorldScale(400, 300), 12);
    expect(model.zoomBy(0.5)).toBe(false); // 已在下限
    expect(model.zoomOut()).toBe(false);
  });

  it('panBy：拖拽方向与视图中心移动相反；零位移、非法输入不改变状态', () => {
    const model = new MapModel({
      width: 400,
      height: 300,
      view: { centerLat: 0, centerLon: 0, pxPerDegree: 100 },
    });
    const before = model.getView();
    expect(model.panBy(0, 0)).toBe(false);
    expect(model.panBy(NaN, 10)).toBe(false);
    expect(model.panBy(10, Infinity)).toBe(false);
    expect(model.getView()).toEqual(before);
    expect(model.isFollowing()).toBe(true);

    expect(model.panBy(100, 0)).toBe(true); // 向右拖 → 视图向西
    expect(model.getView().centerLon).toBeCloseTo(-1, 10);
    expect(model.getView().centerLat).toBeCloseTo(0, 10);
    expect(model.isFollowing()).toBe(false);
    expect(model.panBy(0, 100)).toBe(true); // 向下拖 → 视图向北
    expect(model.getView().centerLat).toBeCloseTo(1, 10);
    expect(model.getView().pxPerDegree).toBe(100);
  });

  it('panBy 跨越 180° 经线时中心归一化；到达极点后夹取并停止移动', () => {
    const model = new MapModel({
      width: 400,
      height: 300,
      view: { centerLat: 0, centerLon: 179.5, pxPerDegree: 100 },
    });
    expect(model.getSnapshot().bounds.spansAntimeridian).toBe(true);
    expect(model.panBy(-300, 0)).toBe(true); // 向左拖 3°：中心向东 179.5 → 182.5 → −177.5
    expect(model.getView().centerLon).toBeCloseTo(-177.5, 10);
    expect(model.getView().centerLat).toBeCloseTo(0, 10);

    expect(model.panBy(0, 1e9)).toBe(true);
    expect(model.getView().centerLat).toBe(90);
    expect(model.getSnapshot().bounds.north).toBe(90);
    expect(model.panBy(0, 100)).toBe(false); // 已在北极，继续向北无变化
    expect(model.getView().centerLat).toBe(90);

    expect(model.panBy(0, -5e10)).toBe(true);
    expect(model.getView().centerLat).toBe(-90);
    expect(model.getSnapshot().bounds.south).toBe(-90);
    expect(model.panBy(0, -100)).toBe(false);
  });

  it('近极地/极点定位：自机仍按中心投影，精度圈有限，范围不超过 ±90°', () => {
    const model = new MapModel({ width: 400, height: 300 });
    expect(model.setPosition({ latitude: 90, longitude: 0, accuracyM: 100 })).toBe(true);
    let snapshot = model.getSnapshot();
    expect(snapshot.view.centerLat).toBe(90);
    expect(snapshot.bounds.north).toBe(90);
    // 300px 高、133.33 px/度 → 上下各 1.125°
    expect(snapshot.bounds.south).toBeCloseTo(88.875, 10);
    let projection = model.getOwnshipProjection();
    expect(projection).not.toBeNull();
    expect(projection!.x).toBeCloseTo(200, 10);
    expect(projection!.y).toBeCloseTo(150, 10);
    expect(projection!.onScreen).toBe(true);
    expect(projection!.accuracy.rxPx).toBeGreaterThan(0);
    expect(Number.isFinite(projection!.accuracy.rxPx)).toBe(true);
    expect(Number.isFinite(projection!.accuracy.ryPx)).toBe(true);

    expect(model.setPosition({ latitude: 89.95, longitude: 179.99, accuracyM: 50, trackDeg: 10, headingDeg: 350 })).toBe(true);
    snapshot = model.getSnapshot();
    expect(snapshot.view.centerLat).toBeCloseTo(89.95, 10);
    expect(snapshot.view.centerLon).toBeCloseTo(179.99, 10);
    expect(snapshot.bounds.north).toBe(90);
    expect(snapshot.bounds.spansAntimeridian).toBe(true);
    projection = model.getOwnshipProjection();
    expect(projection).toMatchObject({ x: 200, y: 150, onScreen: true });
    expect(projection!.accuracy.rxPx).toBeGreaterThan(projection!.accuracy.ryPx);
    expect(Number.isFinite(projection!.accuracy.rxPx)).toBe(true);
  });
});

describe('MapModel：清空、非法定位、尺寸与图层', () => {
  it('clearPosition：显示占位状态、保留视图、恢复跟随；下次定位回到自机', () => {
    const model = new MapModel({ position: GZ, width: 400, height: 300 });
    expect(model.zoomBy(2)).toBe(true);
    expect(model.panBy(20, 10)).toBe(true);
    const before = model.getView();
    model.clearPosition();
    let snapshot = model.getSnapshot();
    expect(snapshot.position).toBeNull();
    expect(snapshot.following).toBe(true);
    expect(snapshot.view).toEqual(before);
    expect(model.getOwnshipProjection()).toBeNull();
    expect(model.recenter()).toBe(false);

    expect(model.setPosition({ latitude: 22.5, longitude: 113.3 })).toBe(true);
    snapshot = model.getSnapshot();
    expect(snapshot.view.centerLat).toBeCloseTo(22.5, 10);
    expect(snapshot.view.centerLon).toBeCloseTo(113.3, 10);
    expect(snapshot.view.pxPerDegree).toBeCloseTo(before.pxPerDegree, 10); // 已放大得比默认更近：保留

    // 若清空时缩放小于默认跟随视野，下次定位会放大到 followScale
    expect(model.zoomBy(0.001)).toBe(true);
    model.clearPosition();
    expect(model.setPosition(GZ)).toBe(true);
    expect(model.getView().pxPerDegree).toBeCloseTo(400 / 3, 10);
    expect(model.getView().centerLat).toBeCloseTo(GZ.latitude, 10);
  });

  it('非法位置与 null：按无定位处理，不抛异常，随后可恢复', () => {
    const model = new MapModel({ position: GZ, width: 400, height: 300 });
    expect(model.zoomBy(2)).toBe(true);
    const before = model.getView();
    const invalid: unknown[] = [
      null,
      undefined,
      { latitude: 91, longitude: 0 },
      { latitude: -91, longitude: 0 },
      { latitude: 23, longitude: NaN },
      { latitude: 23, longitude: Infinity },
      { latitude: NaN, longitude: 113 },
      { latitude: '23' as unknown as number, longitude: 113 },
      {},
    ];
    for (const input of invalid) {
      expect(model.setPosition(input as PositionInput)).toBe(false);
      const snapshot = model.getSnapshot();
      expect(snapshot.position).toBeNull();
      expect(snapshot.following).toBe(true);
      expect(snapshot.view).toEqual(before);
      expect(model.getOwnshipProjection()).toBeNull();
    }
    expect(model.setPosition(GZ)).toBe(true);
    expect(model.getSnapshot().position).not.toBeNull();
    expect(model.getSnapshot().view.pxPerDegree).toBeCloseTo(before.pxPerDegree, 10);
  });

  it('初始选项、别名与跟随开关', () => {
    const model = new MapModel({
      initialPosition: GZ,
      initialView: { centerLat: 0, centerLon: 0, pxPerDegree: 500 },
      following: false,
      width: 400,
      height: 300,
    });
    let snapshot = model.getSnapshot();
    expect(snapshot.position).toEqual({ ...GZ, accuracyM: null, trackDeg: null, headingDeg: null });
    expect(snapshot.following).toBe(false);
    expect(snapshot.view.centerLat).toBe(0);
    expect(snapshot.view.centerLon).toBe(0);
    expect(snapshot.view.pxPerDegree).toBe(500);
    expect(model.getOwnshipProjection()!.onScreen).toBe(false);

    // following=false：位置更新不动视图
    const before = model.getView();
    expect(model.setPosition({ latitude: 24, longitude: 114 })).toBe(true);
    expect(model.getView()).toEqual(before);

    // recenter 恢复跟随，且因 500 > followScale(133.33) 保留缩放
    expect(model.recenter()).toBe(true);
    snapshot = model.getSnapshot();
    expect(snapshot.following).toBe(true);
    expect(snapshot.view.pxPerDegree).toBe(500);
    expect(snapshot.view.centerLat).toBe(24);
    expect(snapshot.view.centerLon).toBe(114);

    // position 优先于 initialPosition；view 优先于 initialView
    const precedence = new MapModel({
      position: { latitude: 10, longitude: 20 },
      initialPosition: { latitude: 50, longitude: 60 },
      initialView: { centerLat: 1, centerLon: 2 },
      view: { centerLat: 3, centerLon: 4 },
      following: false,
      width: 400,
      height: 300,
    });
    expect(precedence.getSnapshot().position).toMatchObject({ latitude: 10, longitude: 20 });
    expect(precedence.getPosition()).toMatchObject({ latitude: 10, longitude: 20 });
    expect(precedence.getView().centerLat).toBe(3);
    expect(precedence.getView().centerLon).toBe(4);

    // 非法初始位置等价于无位置；非法视图字段被忽略
    const fallback = new MapModel({
      position: { latitude: 999, longitude: 0 },
      view: { centerLat: NaN, centerLon: Infinity, pxPerDegree: -5 },
      width: 400,
      height: 300,
    });
    expect(fallback.getSnapshot().position).toBeNull();
    expect(fallback.getView()).toEqual({
      centerLat: 0,
      centerLon: 0,
      pxPerDegree: fitWorldScale(400, 300),
      width: 400,
      height: 300,
    });

    // 视图中心初值越界会被夹取 / 经度归一化；缩放越界被夹取
    const clamped = new MapModel({
      width: 400,
      height: 300,
      view: { centerLat: 120, centerLon: 540, pxPerDegree: 1e12 },
    });
    expect(clamped.getView().centerLat).toBe(0);
    expect(clamped.getView().centerLon).toBe(-180);
    expect(clamped.getView().pxPerDegree).toBe(MAX_PX_PER_DEGREE);
  });

  it('followZoomDegrees 与 maxPxPerDegree 选项生效并夹取', () => {
    const custom = new MapModel({ position: GZ, width: 400, height: 300, followZoomDegrees: 4 });
    expect(custom.getView().pxPerDegree).toBeCloseTo(100, 10);
    const snapshot = custom.getSnapshot();
    expect(snapshot.bounds.west).toBeCloseTo(GZ.longitude - 2, 10);
    expect(snapshot.bounds.east).toBeCloseTo(GZ.longitude + 2, 10);

    const badFollow = new MapModel({ position: GZ, width: 400, height: 300, followZoomDegrees: 0 });
    expect(badFollow.getView().pxPerDegree).toBeCloseTo(400 / 3, 10);
    for (const bad of [-3, NaN, Infinity]) {
      expect(new MapModel({ position: GZ, width: 400, height: 300, followZoomDegrees: bad }).getView().pxPerDegree).toBeCloseTo(400 / 3, 10);
    }

    const capped = new MapModel({ width: 400, height: 300, maxPxPerDegree: 1000 });
    expect(capped.getScaleRange().max).toBe(1000);
    expect(capped.zoomBy(1e9)).toBe(true);
    expect(capped.getView().pxPerDegree).toBe(1000);
    expect(capped.zoomBy(2)).toBe(false);

    const hardCapped = new MapModel({ width: 400, height: 300, maxPxPerDegree: 1e12 });
    expect(hardCapped.getScaleRange().max).toBe(MAX_PX_PER_DEGREE);

    const belowMin = new MapModel({ width: 400, height: 300, maxPxPerDegree: 0.5 });
    const min = fitWorldScale(400, 300);
    expect(belowMin.getScaleRange()).toEqual({ min, max: min });
    expect(belowMin.zoomBy(10)).toBe(false);

    const invalidMax = new MapModel({ width: 400, height: 300, maxPxPerDegree: -1 });
    expect(invalidMax.getScaleRange().max).toBe(MAX_PX_PER_DEGREE);
  });

  it('setSize：保留中心与缩放，按新范围夹取，跟随中保持自机居中', () => {
    const model = new MapModel({ position: GZ, width: 400, height: 300, view: { pxPerDegree: 200 } });
    expect(model.setSize(800, 300)).toBe(true);
    let view = model.getView();
    expect(view.width).toBe(800);
    expect(view.height).toBe(300);
    expect(view.pxPerDegree).toBe(200);
    expect(view.centerLat).toBeCloseTo(GZ.latitude, 10);
    expect(view.centerLon).toBeCloseTo(GZ.longitude, 10);
    expect(model.getOwnshipProjection()).toMatchObject({ x: 400, y: 150, onScreen: true });
    expect(model.setSize(800, 300)).toBe(false);
    for (const [w, h] of [
      [0, 300],
      [-10, 300],
      [400, 0],
      [NaN, 300],
      [400, Infinity],
    ]) {
      expect(model.setSize(w, h)).toBe(false);
    }
    expect(model.getView().width).toBe(800);

    // 新尺寸下最小缩放变大：原缩放被抬升到新的最小缩放
    const shrinking = new MapModel({ width: 400, height: 300 });
    expect(shrinking.zoomBy(1e-9)).toBe(false); // 初始就是最小缩放
    expect(shrinking.getView().pxPerDegree).toBeCloseTo(fitWorldScale(400, 300), 12);
    expect(shrinking.setSize(800, 300)).toBe(true);
    expect(shrinking.getView().pxPerDegree).toBeCloseTo(fitWorldScale(800, 300), 12);

    // 非跟随状态改变尺寸：不移动视图中心；recenter 使用新宽度计算跟随视野
    const free = new MapModel({ position: GZ, width: 400, height: 300 });
    expect(free.panBy(10, 0)).toBe(true);
    const centerLon = free.getView().centerLon;
    const centerLat = free.getView().centerLat;
    expect(free.setSize(500, 300)).toBe(true);
    expect(free.getView().centerLon).toBeCloseTo(centerLon, 10);
    expect(free.getView().centerLat).toBeCloseTo(centerLat, 10);
    expect(free.isFollowing()).toBe(false);
    expect(free.recenter()).toBe(true);
    expect(free.getView().pxPerDegree).toBeCloseTo(500 / 3, 10);
    expect(free.getView().centerLat).toBeCloseTo(GZ.latitude, 10);
  });

  it('setLayers 只接受布尔值并报告是否有变化', () => {
    const model = new MapModel();
    expect(model.setLayers({ track: false })).toBe(true);
    expect(model.getLayers()).toEqual({ accuracy: true, track: false, heading: true, graticule: true });
    expect(model.setLayers({ track: false })).toBe(false);
    expect(model.setLayers({ track: true, heading: false, accuracy: false, graticule: false })).toBe(true);
    expect(model.getLayers()).toEqual({ accuracy: false, track: true, heading: false, graticule: false });
    expect(model.setLayers({ track: 'yes' as unknown as boolean })).toBe(false);
    expect(model.setLayers({ unknown: false } as unknown as Partial<typeof DEFAULT_MAP_LAYERS>)).toBe(false);
    expect(model.setLayers(null)).toBe(false);
    expect(model.setLayers(undefined)).toBe(false);
  });

  it('getSnapshot 返回深拷贝，外部修改不会污染模型', () => {
    const model = new MapModel({ position: { ...GZ, accuracyM: 12 }, width: 400, height: 300 });
    const snapshot = model.getSnapshot();
    snapshot.view.pxPerDegree = 0;
    snapshot.view.centerLat = 999;
    snapshot.position!.latitude = -12;
    snapshot.position!.accuracyM = 999;
    snapshot.layers.track = false;
    snapshot.scaleRange.min = -1;
    snapshot.bounds.north = 0;
    const fresh = model.getSnapshot();
    expect(fresh.view.pxPerDegree).toBeCloseTo(400 / 3, 10);
    expect(fresh.view.centerLat).toBeCloseTo(GZ.latitude, 10);
    expect(fresh.position).toEqual({ ...GZ, accuracyM: 12, trackDeg: null, headingDeg: null });
    expect(fresh.layers).toEqual(DEFAULT_MAP_LAYERS);
    expect(fresh.scaleRange.min).toBeCloseTo(fitWorldScale(400, 300), 12);
    expect(fresh.bounds.north).toBeGreaterThan(GZ.latitude);
  });

  it('destroy：之后的变更方法全部无效，只读查询仍可用', () => {
    const model = new MapModel({ position: { ...GZ, accuracyM: 15 }, width: 400, height: 300 });
    model.destroy();
    expect(model.isDestroyed()).toBe(true);
    const before = model.getSnapshot();
    expect(model.setPosition({ latitude: 0, longitude: 0 })).toBe(false);
    expect(model.setPosition(null)).toBe(false);
    expect(model.recenter()).toBe(false);
    expect(model.zoomIn()).toBe(false);
    expect(model.zoomOut()).toBe(false);
    expect(model.zoomBy(2)).toBe(false);
    expect(model.zoomAt(2)).toBe(false);
    expect(model.panBy(10, 10)).toBe(false);
    expect(model.setSize(500, 400)).toBe(false);
    expect(model.setLayers({ track: false })).toBe(false);
    model.clearPosition();
    expect(model.getSnapshot()).toEqual(before);
    expect(model.destroy).toBeTypeOf('function');
    model.destroy(); // 幂等
    expect(model.getSnapshot()).toEqual(before);
  });
});

describe('离线底图数据（Natural Earth 1:50m / world-atlas / TopoJSON）', () => {
  it('world-atlas countries-50m 编译为 realistic 规模的国家集合', () => {
    expect(WORLD_SOURCE.detail).toBe('1:50m');
    expect(WORLD_SOURCE.packageName).toBe('world-atlas');
    expect(WORLD_SOURCE.file).toContain('countries-50m.json');
    expect(WORLD_SOURCE.attribution).toContain('Natural Earth');
    expect(WORLD_SOURCE.attribution).toContain('ISC');
    expect(WORLD_SOURCE.attribution).toContain('TopoJSON');

    expect(WORLD.countries.length).toBeGreaterThanOrEqual(230);
    expect(WORLD.countries.length).toBeLessThanOrEqual(260);
    expect(WORLD.polygonCount).toBeGreaterThan(1500);
    expect(WORLD.ringCount).toBeGreaterThanOrEqual(WORLD.polygonCount);
    expect(WORLD.pointCount).toBeGreaterThan(20000);

    // 关键国家存在（ISO 3166-1 numeric id；world-atlas 50m 的 id 为字符串）
    expect(WORLD.countries.find((c) => c.id === '156')?.name).toBe('China');
    expect(WORLD.countries.find((c) => c.id === '840')?.name).toBe('United States of America');
    expect(WORLD.countries.find((c) => c.id === '242')?.name).toBe('Fiji');
    expect(WORLD.countries.find((c) => c.id === '250')?.name).toBe('France');
    expect(WORLD.countries.find((c) => c.id === '010')?.name).toBe('Antarctica');

    // 所有多边形坐标有限、纬度合法、经度跨度不超过 360°
    let pointCount = 0;
    for (const country of WORLD.countries) {
      expect(country.polygons.length).toBeGreaterThan(0);
      for (const polygon of country.polygons) {
        for (const value of [polygon.minLon, polygon.maxLon, polygon.minLat, polygon.maxLat]) {
          expect(Number.isFinite(value)).toBe(true);
        }
        expect(polygon.minLat).toBeGreaterThanOrEqual(-90);
        expect(polygon.maxLat).toBeLessThanOrEqual(90);
        expect(polygon.maxLat).toBeGreaterThanOrEqual(polygon.minLat);
        expect(polygon.maxLon - polygon.minLon).toBeLessThanOrEqual(360.0001);
        expect(polygon.rings[0].lon.length).toBeGreaterThanOrEqual(3);
        for (const ring of polygon.rings) {
          expect(ring.lon.length).toBe(ring.lat.length);
          expect(ring.lon.length).toBeGreaterThanOrEqual(3);
          for (let i = 0; i < ring.lon.length; i++) {
            expect(Number.isFinite(ring.lon[i])).toBe(true);
            expect(ring.lat[i]).toBeGreaterThanOrEqual(-90);
            expect(ring.lat[i]).toBeLessThanOrEqual(90);
          }
          pointCount += ring.lon.length;
        }
      }
    }
    expect(pointCount).toBe(WORLD.pointCount);
  });

  it('WORLD_PATHS：无 NaN、每个环恰好一个子路径、两条填充组均非空', () => {
    expect(WORLD_PATHS.even.length).toBeGreaterThan(100000);
    expect(WORLD_PATHS.odd.length).toBeGreaterThan(100000);
    for (const d of [WORLD_PATHS.even, WORLD_PATHS.odd]) {
      expect(d).not.toMatch(/NaN|Infinity|undefined|null/);
      expect(d.startsWith('M')).toBe(true);
      expect(d.endsWith('Z')).toBe(true);
      expect(d).not.toContain('--');
    }
    const moves = (WORLD_PATHS.even.match(/M/g) ?? []).length + (WORLD_PATHS.odd.match(/M/g) ?? []).length;
    expect(moves).toBe(WORLD.ringCount);
    // 每个子路径都以 Z 闭合，且没有空子路径
    expect(WORLD_PATHS.even.split('Z').length - 1 + (WORLD_PATHS.odd.split('Z').length - 1)).toBe(moves);
    expect(WORLD_PATHS.even).not.toMatch(/MZ|M\s/);
  });

  it('合成跨日界线多边形：外环连续化、洞环锚定到外环、path 方向为 y = −纬度', () => {
    const feature: GeoFeatureLike = {
      type: 'Feature',
      id: '999',
      properties: { name: 'Testland' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          // 外环：从 170°E 往东跨过 180° 到 170°W
          [
            [170, 10],
            [-170, 10],
            [-170, 20],
            [170, 20],
            [170, 10],
          ],
          // 洞 1（东半球一侧）
          [
            [175, 12],
            [178, 12],
            [178, 14],
            [175, 14],
            [175, 12],
          ],
          // 洞 2（西半球一侧）：应被平移 +360°，与外环处于同一副本
          [
            [-176, 12],
            [-173, 12],
            [-173, 14],
            [-176, 14],
            [-176, 12],
          ],
        ],
      },
    };
    const world = compileWorld([feature]);
    expect(world.countries).toHaveLength(1);
    expect(world.countries[0]).toMatchObject({ id: '999', name: 'Testland' });
    expect(world.polygonCount).toBe(1);
    expect(world.ringCount).toBe(3);
    expect(world.pointCount).toBe(12);
    const polygon = world.countries[0].polygons[0];
    expect(polygon.minLon).toBe(170);
    expect(polygon.maxLon).toBe(190);
    expect(polygon.minLat).toBe(10);
    expect(polygon.maxLat).toBe(20);
    // 末尾闭合的重复点已去掉
    expect(polygon.rings[0].lon).toEqual([170, 190, 190, 170]);
    expect(polygon.rings[0].lat).toEqual([10, 10, 20, 20]);
    // 东侧洞：留在 175–178
    expect(polygon.rings[1].lon).toEqual([175, 178, 178, 175]);
    // 西侧洞：−176 → 184、−173 → 187，位于同一个 360° 副本内
    expect(polygon.rings[2].lon).toEqual([184, 187, 187, 184]);
    expect(polygon.rings[2].lat).toEqual([12, 12, 14, 14]);

    const paths = buildWorldPaths(world, 3);
    expect(paths.odd).toBe('');
    expect(paths.even).toBe(
      'M170 -10L190 -10L190 -20L170 -20Z' +
        'M175 -12L178 -12L178 -14L175 -14Z' +
        'M184 -12L187 -12L187 -14L184 -14Z',
    );
  });

  it('MultiPolygon、缺失 id/name 与畸形要素的健壮性', () => {
    const multi: GeoFeatureLike = {
      type: 'Feature',
      properties: null,
      geometry: {
        type: 'MultiPolygon',
        coordinates: [
          // 第一个多边形外环含 NaN：整环丢弃，该多边形跳过
          [
            [
              [0, 0],
              [1, NaN],
              [1, 1],
              [0, 0],
            ],
          ],
          // 第二个多边形有效，带一个非法洞（应只丢弃洞）
          [
            [
              [10, 10],
              [12, 10],
              [12, 12],
              [10, 12],
              [10, 10],
            ],
            [
              [10.5, 10.5],
              [11, 10.5],
              [11, 11],
              [10.5, 11],
              [10.5, 10.5],
            ],
            [
              [11.2, 10.6],
              [11.5, 10.6],
              [11.5, 95],
              [11.2, 10.6],
            ],
          ],
          // 第三个多边形：纬度越界，跳过
          [
            [
              [20, 10],
              [21, 10],
              [21, 95],
              [20, 10],
            ],
          ],
        ],
      },
    };
    const point: GeoFeatureLike = { type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] } };
    const emptyPolygon: GeoFeatureLike = { type: 'Feature', geometry: { type: 'Polygon', coordinates: [] } };
    const brokenRing: GeoFeatureLike = {
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 0],
          ],
        ],
      },
    };
    const world = compileWorld([null as unknown as GeoFeatureLike, {}, point, emptyPolygon, brokenRing, multi]);
    expect(world.countries).toHaveLength(1);
    const country = world.countries[0];
    expect(country.id).toBe('feature-0');
    expect(country.name).toBe('feature-0');
    expect(country.polygons).toHaveLength(1);
    // 外环 + 只有合法洞被保留（越界洞整环丢弃）
    expect(country.polygons[0].rings).toHaveLength(2);
    expect(country.polygons[0].rings[0].lon).toEqual([10, 12, 12, 10]);
    expect(country.polygons[0].rings[1].lon).toEqual([10.5, 11, 11, 10.5]);
    expect(world.polygonCount).toBe(1);
    expect(world.ringCount).toBe(2);
    expect(world.pointCount).toBe(8);
    const paths = buildWorldPaths(world, 2);
    expect(paths.even).toBe('M10 -10L12 -10L12 -12L10 -12ZM10.5 -10.5L11 -10.5L11 -11L10.5 -11Z');
    expect(paths.odd).toBe('');

    // 完全无有效内容时返回空集合，不抛异常
    for (const input of [null, undefined, [], [point], [null as unknown as GeoFeatureLike]]) {
      const empty = compileWorld(input as GeoFeatureLike[] | null | undefined);
      expect(empty).toEqual({ countries: [], polygonCount: 0, ringCount: 0, pointCount: 0 });
      expect(buildWorldPaths(empty)).toEqual({ even: '', odd: '' });
    }
  });

  it('国家奇偶分组：偶数索引进 even，奇数索引进 odd', () => {
    const square = (x: number): GeoFeatureLike => ({
      type: 'Feature',
      properties: { name: `S${x}` },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [x, 0],
            [x + 1, 0],
            [x + 1, 1],
            [x, 1],
            [x, 0],
          ],
        ],
      },
    });
    const world = compileWorld([square(0), square(2), square(4), square(6)]);
    expect(world.countries.map((c) => c.name)).toEqual(['S0', 'S2', 'S4', 'S6']);
    const paths = buildWorldPaths(world, 1);
    expect((paths.even.match(/M/g) ?? []).length).toBe(2);
    expect((paths.odd.match(/M/g) ?? []).length).toBe(2);
    expect(paths.even).toContain('M0 0L1 0L1 -1L0 -1Z');
    expect(paths.odd).toContain('M2 0L3 0L3 -1L2 -1Z');
  });
});

describe('E2E 选择器契约', () => {
  it('MAP_TEST_IDS 稳定、唯一且全部为 ASCII 短标识', () => {
    const values = Object.values(MAP_TEST_IDS);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(value).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(value.length).toBeLessThanOrEqual(24);
    }
    expect(MAP_TEST_IDS).toMatchObject({
      root: 'map-root',
      recenter: 'map-recenter',
      zoomIn: 'zoom-in',
      zoomOut: 'zoom-out',
      placeholder: 'map-placeholder',
      ownship: 'map-ownship',
      accuracy: 'map-accuracy',
      track: 'map-track',
      heading: 'map-heading',
    });
    expect(MAP_TEST_IDS.badge).toBe('map-offline-badge');
    expect(MAP_TEST_IDS.attribution).toBe('map-attribution');
    expect(MAP_TEST_IDS.readout).toBe('map-readout');
  });
});
