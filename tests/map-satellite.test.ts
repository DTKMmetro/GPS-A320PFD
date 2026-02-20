/**
 * 离线卫星瓦片图层的纯函数测试（Node / Vitest；不读取真实 public/map-tiles 文件）。
 *
 * 覆盖：manifest 校验与占位字段、相对 URL/同源限制、Web Mercator 瓦片数学、
 * 显示缩放 Z 选择与图层叠放、可见瓦片规划/bbox 裁剪/跨日界线、占位瓦片跳过、
 * 署名拼接、以及真实 manifest 约定下的瓦片总数（2980）。
 * 浏览器 DOM/Canvas 行为由开发期 Edge 无头核验验证（见交付说明）。
 */

import { describe, expect, it } from 'vitest';
import type { MapView } from '../src/map/projection';
import { MAP_TEST_IDS } from '../src/map/selectors';
import {
  activeSatelliteLayers,
  appendSatelliteAttribution,
  clampSatelliteDpr,
  clampTileZoom,
  DEFAULT_SATELLITE_MANIFEST_URL,
  isValidSatelliteBbox,
  latitudeToTileY,
  longitudeToTileX,
  MAX_MERCATOR_LATITUDE,
  mercatorYFraction,
  parseSatelliteManifest,
  planSatelliteDraw,
  resolveSatelliteManifestUrl,
  resolveTileUrl,
  SATELLITE_ATTRIBUTION_PREFIX,
  SATELLITE_MANIFEST_SCHEMA,
  SATELLITE_MAX_ZOOM,
  SATELLITE_TILE_CACHE_LIMIT,
  SATELLITE_TILE_SIZE,
  satelliteDisplayZoom,
  satellitePlaceholderKeySet,
  satellitePlaceholderUrlSet,
  satelliteStripCount,
  tileCountAtZoom,
  tileKey,
  tileKeyFromPath,
  tileLatitudeNorth,
  tileLatitudeSouth,
  tileLongitudeEast,
  tileLongitudeWest,
  tileRangeForBbox,
  type SatelliteLayer,
  type SatelliteManifest,
} from '../src/map/satellite';

const ATTRIBUTION = 'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)';
const MANIFEST_URL = 'https://example.test/app/map-tiles/eox2025/manifest.json';
const BASE_ATTRIBUTION =
  '底图：Natural Earth（公有领域）· world-atlas © 2013–2019 Michael Bostock（ISC）· TopoJSON client © 2012–2019 Michael Bostock（ISC）· 仅作位置参考，非导航地图';

const LAYERS: SatelliteLayer[] = [
  { id: 'global', minZoom: 0, maxZoom: 4, bbox: [-180, -85.05112878, 180, 85.05112878] },
  { id: 'china', minZoom: 5, maxZoom: 8, bbox: [73, 18, 135, 54] },
  { id: 'guangzhou', minZoom: 9, maxZoom: 12, bbox: [112.8, 22.1, 114.3, 23.8] },
];

/** 与 scripts/fetch_satellite_tiles.py 产出的 manifest 字段形状一致（外加占位字段）。 */
function rawManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'a320-gps-pfd-satellite-tiles/1',
    id: 'eox2025',
    createdAt: '2026-12-29T11:06:50Z',
    source: 'EOxCloudless 2025 (Sentinel-2 cloudless)',
    sourceUrl: 'https://cloudless.eox.at/',
    attribution: ATTRIBUTION,
    license: 'CC BY-NC-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
    tileUrlTemplate: '{z}/{x}/{y}.jpg',
    tileScheme: 'xyz',
    tileSize: 256,
    format: 'jpg',
    layers: LAYERS.map((layer) => ({ ...layer, bbox: [...layer.bbox] })),
    totalTiles: 2980,
    totalBytes: 699756,
    completedTiles: 78,
    placeholderTiles: ['8/207/110.jpg', './8/208/111.jpg'],
    placeholderCount: 2,
    ...overrides,
  };
}

function manifest(overrides: Record<string, unknown> = {}): SatelliteManifest {
  const parsed = parseSatelliteManifest(rawManifest(overrides));
  if (!parsed) throw new Error('fixture manifest should parse');
  return parsed;
}

/** 没有任何占位瓦片的基准清单，用于验证完整可见瓦片列表。 */
const BASE_MANIFEST = manifest({ placeholderTiles: [], placeholderCount: 0 });

function view(overrides: Partial<MapView> = {}): MapView {
  return { centerLat: 23.1291, centerLon: 113.2644, pxPerDegree: 219.03, width: 657.09, height: 428, ...overrides };
}

function keysOf(groups: ReturnType<typeof planSatelliteDraw>): string[] {
  return groups.flatMap((group) => group.tiles.map((tile) => tile.key));
}

describe('manifest 校验与占位字段', () => {
  it('解析真实字段形状的清单，原样保留 attribution 与占位字段', () => {
    const parsed = manifest();
    expect(parsed.schema).toBe(SATELLITE_MANIFEST_SCHEMA);
    expect(parsed.id).toBe('eox2025');
    expect(parsed.attribution).toBe(ATTRIBUTION);
    expect(parsed.tileUrlTemplate).toBe('{z}/{x}/{y}.jpg');
    expect(parsed.tileScheme).toBe('xyz');
    expect(parsed.tileSize).toBe(SATELLITE_TILE_SIZE);
    expect(parsed.layers).toEqual(LAYERS);
    expect(parsed.placeholderTiles).toEqual(['8/207/110.jpg', './8/208/111.jpg']);
    expect(parsed.placeholderCount).toBe(2);
    expect(parsed.source).toBe('EOxCloudless 2025 (Sentinel-2 cloudless)');
    expect(parsed.sourceUrl).toBe('https://cloudless.eox.at/');
    expect(parsed.license).toBe('CC BY-NC-SA 4.0');
    expect(parsed.licenseUrl).toBe('https://creativecommons.org/licenses/by-nc-sa/4.0/');
    expect(parsed.createdAt).toBe('2026-12-29T11:06:50Z');
    // 未知/诊断字段不会被带进对象
    expect((parsed as unknown as Record<string, unknown>).totalTiles).toBeUndefined();
    expect((parsed as unknown as Record<string, unknown>).completedTiles).toBeUndefined();
  });

  it('不含 placeholderTiles/placeholderCount 的清单（下载中/旧版）仍可用，占位为空', () => {
    const parsed = manifest({ placeholderTiles: undefined, placeholderCount: undefined });
    expect(parsed.placeholderTiles).toEqual([]);
    expect(parsed.placeholderCount).toBe(0);
    const noCount = manifest({ placeholderTiles: ['8/207/110.jpg'], placeholderCount: undefined });
    expect(noCount.placeholderCount).toBe(1);
  });

  it('占位列表过滤非法条目；placeholderCount 非负整数才采用，否则回退为列表长度', () => {
    const filtered = manifest({
      placeholderTiles: ['8/207/110.jpg', 42, null, '', '   ', { path: 'x' }, './8/208/111.jpg'],
      placeholderCount: 5,
    });
    expect(filtered.placeholderTiles).toEqual(['8/207/110.jpg', './8/208/111.jpg']);
    expect(filtered.placeholderCount).toBe(5);
    for (const badCount of [-1, 1.5, '3', null, NaN]) {
      expect(manifest({ placeholderTiles: ['a.jpg', 'b.jpg'], placeholderCount: badCount }).placeholderCount).toBe(2);
    }
    expect(manifest({ placeholderTiles: 'not-an-array', placeholderCount: 3 }).placeholderTiles).toEqual([]);
    expect(manifest({ placeholderTiles: 'not-an-array', placeholderCount: 3 }).placeholderCount).toBe(3);
  });

  it('拒绝核心字段非法的清单', () => {
    const badCases: Record<string, unknown>[] = [
      { schema: 'a320-gps-pfd-satellite-tiles/2' },
      { schema: undefined },
      { id: '' },
      { id: 42 },
      { attribution: '' },
      { attribution: '   ' },
      { attribution: undefined },
      { attribution: 42 },
      { tileUrlTemplate: 'tiles/{z}/{x}.jpg' },
      { tileUrlTemplate: '' },
      { tileScheme: 'tms' },
      { tileScheme: undefined },
      { tileSize: 0 },
      { tileSize: 32 },
      { tileSize: 4096 },
      { tileSize: 256.5 },
      { tileSize: '256' },
      { layers: 'nope' },
      { layers: [] },
      { layers: [{ id: 'bad', minZoom: 0, maxZoom: 4, bbox: [10, 10, 10, 20] }] },
    ];
    for (const overrides of badCases) {
      expect(parseSatelliteManifest(rawManifest(overrides))).toBeNull();
    }
    for (const value of [null, undefined, [], 'manifest', 42, true]) {
      expect(parseSatelliteManifest(value)).toBeNull();
    }
    // schema 必须精确匹配
    expect(parseSatelliteManifest(rawManifest({ schema: SATELLITE_MANIFEST_SCHEMA + ' ' }))).toBeNull();
    // bbox 允许 ±90 纬度边界（瓦片本身在 ±85.0511 截止）
    expect(isValidSatelliteBbox([-180, -90, 180, 90])).toBe(true);
    expect(isValidSatelliteBbox([-180, -85.05112878, 180, 85.05112878])).toBe(true);
  });

  it('逐个跳过非法/重复图层；至少保留一个合法图层才有效', () => {
    const parsed = manifest({
      layers: [
        { id: 'global', minZoom: 0, maxZoom: 4, bbox: [-180, -85.05112878, 180, 85.05112878] },
        { id: 'global', minZoom: 0, maxZoom: 4, bbox: [-10, -10, 10, 10] }, // 重复 id
        { id: 'reverseLon', minZoom: 5, maxZoom: 8, bbox: [135, 18, 73, 54] }, // west > east
        { id: 'reverseLat', minZoom: 5, maxZoom: 8, bbox: [73, 54, 135, 18] },
        { id: 'outOfRange', minZoom: 5, maxZoom: 8, bbox: [73, -95, 135, 54] },
        { id: 'nonFinite', minZoom: 5, maxZoom: 8, bbox: [73, 18, NaN, 54] },
        { id: 'shortBbox', minZoom: 5, maxZoom: 8, bbox: [73, 18, 135] },
        { id: 'zoomReversed', minZoom: 8, maxZoom: 5, bbox: [73, 18, 135, 54] },
        { id: 'zoomNegative', minZoom: -1, maxZoom: 5, bbox: [73, 18, 135, 54] },
        { id: 'zoomFloat', minZoom: 4.5, maxZoom: 8, bbox: [73, 18, 135, 54] },
        { id: '', minZoom: 5, maxZoom: 8, bbox: [73, 18, 135, 54] },
        'not-an-object',
        null,
        { id: 'china', minZoom: 5, maxZoom: 8, bbox: [73, 18, 135, 54] },
        { id: 'fine', minZoom: 9, maxZoom: 9, bbox: [112.8, 22.1, 114.3, 23.8] },
      ],
    });
    expect(parsed.layers.map((layer) => layer.id)).toEqual(['global', 'china', 'fine']);
    expect(parsed.layers[0].bbox).toEqual([-180, -85.05112878, 180, 85.05112878]);
    // 所有图层都非法时整体解析失败
    expect(parseSatelliteManifest(rawManifest({ layers: [{ id: 'bad', minZoom: 0, maxZoom: 4, bbox: [3, 2, 1, 4] }] }))).toBeNull();
  });

  it('无 manifest / 加载失败的纯函数降级：解析为 null、空计划、署名不追加', () => {
    expect(parseSatelliteManifest(null)).toBeNull();
    expect(planSatelliteDraw(null as unknown as SatelliteManifest, view())).toEqual([]);
    expect(planSatelliteDraw({} as unknown as SatelliteManifest, view())).toEqual([]);
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, null)).toBe(BASE_ATTRIBUTION);
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, undefined)).toBe(BASE_ATTRIBUTION);
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, '')).toBe(BASE_ATTRIBUTION);
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, '   ')).toBe(BASE_ATTRIBUTION);
  });
});

describe('本地 manifest 与瓦片 URL 解析', () => {
  it('默认相对 document.baseURI 发现 map-tiles/eox2025/manifest.json（含子路径/尾斜杠/查询串）', () => {
    const cases: Array<[string, string]> = [
      ['https://example.test/app/index.html', 'https://example.test/app/map-tiles/eox2025/manifest.json'],
      ['https://example.test/app/', 'https://example.test/app/map-tiles/eox2025/manifest.json'],
      ['https://example.test/app/index.html?x=1#hash', 'https://example.test/app/map-tiles/eox2025/manifest.json'],
      ['https://example.test/sub/dir/page', 'https://example.test/sub/dir/map-tiles/eox2025/manifest.json'],
      ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/map-tiles/eox2025/manifest.json'],
      ['https://example.test/', 'https://example.test/map-tiles/eox2025/manifest.json'],
    ];
    for (const [baseUri, expected] of cases) {
      expect(resolveSatelliteManifestUrl(undefined, baseUri)).toBe(expected);
    }
    expect(DEFAULT_SATELLITE_MANIFEST_URL).toBe('map-tiles/eox2025/manifest.json');
  });

  it('覆盖与禁用：相对/同源绝对 URL 可用；null/空串禁用；跨源一律拒绝', () => {
    const base = 'https://example.test/app/index.html';
    expect(resolveSatelliteManifestUrl('./custom/manifest.json', base)).toBe('https://example.test/app/custom/manifest.json');
    expect(resolveSatelliteManifestUrl('map-tiles/other/manifest.json', base)).toBe('https://example.test/app/map-tiles/other/manifest.json');
    expect(resolveSatelliteManifestUrl('/abs/manifest.json', base)).toBe('https://example.test/abs/manifest.json');
    expect(resolveSatelliteManifestUrl('https://example.test/app/custom.json', base)).toBe('https://example.test/app/custom.json');
    expect(resolveSatelliteManifestUrl('https://example.test/other/manifest.json', base)).toBe('https://example.test/other/manifest.json');

    expect(resolveSatelliteManifestUrl(null, base)).toBeNull();
    expect(resolveSatelliteManifestUrl('', base)).toBeNull();
    expect(resolveSatelliteManifestUrl('   ', base)).toBeNull();
    expect(resolveSatelliteManifestUrl(42 as unknown as string, base)).toBeNull();

    // 绝不尝试在线瓦片服务或任何跨源资源
    for (const override of [
      'https://tiles.maps.eox.at/manifest.json',
      '//tiles.maps.eox.at/manifest.json',
      'http://example.test/app/manifest.json',
      'https://example.test:444/app/manifest.json',
      'https://cloudless.eox.at/manifest.json',
      'ftp://example.test/manifest.json',
      'data:application/json,{}',
      'javascript:alert(1)',
    ]) {
      expect(resolveSatelliteManifestUrl(override, base)).toBeNull();
    }
  });

  it('file: 页面与非法 baseURI', () => {
    expect(resolveSatelliteManifestUrl(undefined, 'file:///C:/app/index.html')).toBe('file:///C:/app/map-tiles/eox2025/manifest.json');
    expect(resolveSatelliteManifestUrl('local/manifest.json', 'file:///C:/app/index.html')).toBe('file:///C:/app/local/manifest.json');
    expect(resolveSatelliteManifestUrl('https://example.test/map.json', 'file:///C:/app/index.html')).toBeNull();
    for (const baseUri of ['', '   ', 'not a url', 'about:blank', 'data:text/html,<p>x</p>', 'blob:https://example.test/x', 'javascript:void(0)']) {
      expect(resolveSatelliteManifestUrl(undefined, baseUri)).toBeNull();
    }
  });

  it('resolveTileUrl 按 manifest 所在目录解析模板、占位符与查询串', () => {
    expect(resolveTileUrl(MANIFEST_URL, '{z}/{x}/{y}.jpg', 8, 207, 110)).toBe(
      'https://example.test/app/map-tiles/eox2025/8/207/110.jpg',
    );
    expect(resolveTileUrl(MANIFEST_URL, './{z}/{x}/{y}.jpg', 8, 207, 110)).toBe(
      'https://example.test/app/map-tiles/eox2025/8/207/110.jpg',
    );
    expect(resolveTileUrl(MANIFEST_URL, 'tiles/{z}/{x}/{y}.jpg', 0, 0, 0)).toBe(
      'https://example.test/app/map-tiles/eox2025/tiles/0/0/0.jpg',
    );
    expect(resolveTileUrl(MANIFEST_URL, '{z}/{x}/{y}.jpg?v=2', 12, 3348, 1790)).toBe(
      'https://example.test/app/map-tiles/eox2025/12/3348/1790.jpg?v=2',
    );
    expect(resolveTileUrl('https://example.test/manifest.json', '{z}/{x}/{y}.jpg', 1, 1, 1)).toBe(
      'https://example.test/1/1/1.jpg',
    );
    expect(resolveTileUrl('https://example.test/app/manifest.json?token=1', '{z}/{x}/{y}.jpg', 2, 3, 1)).toBe(
      'https://example.test/app/2/3/1.jpg',
    );
    // 文件协议下也允许相对本地瓦片
    expect(resolveTileUrl('file:///C:/app/eox2025/manifest.json', '{z}/{x}/{y}.jpg', 3, 2, 1)).toBe(
      'file:///C:/app/eox2025/3/2/1.jpg',
    );
    // 模板替换不能注入其他目录：z/x/y 只能是整数
    expect(resolveTileUrl(MANIFEST_URL, '{z}/{x}/{y}.jpg', 8, 207, 110)).not.toContain('..');
  });

  it('resolveTileUrl 拒绝越界瓦片索引、缺失占位符与跨源/外网模板', () => {
    const good = '{z}/{x}/{y}.jpg';
    for (const [z, x, y] of [
      [-1, 0, 0],
      [31, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [8, 256, 0],
      [8, 0, 256],
      [8, -1, 0],
      [8, 1.5, 0],
      [8, NaN, 0],
      [8, 207, Infinity],
    ]) {
      expect(resolveTileUrl(MANIFEST_URL, good, z, x, y)).toBeNull();
    }
    expect(resolveTileUrl(MANIFEST_URL, 'tiles/{z}/{x}.jpg', 8, 207, 110)).toBeNull();
    expect(resolveTileUrl(MANIFEST_URL, 'tiles/no-placeholders.jpg', 8, 207, 110)).toBeNull();
    expect(resolveTileUrl('not a url', good, 8, 207, 110)).toBeNull();
    expect(resolveTileUrl(MANIFEST_URL, 'https://tiles.maps.eox.at/wmts/{z}/{y}/{x}.jpg', 8, 207, 110)).toBeNull();
    expect(resolveTileUrl(MANIFEST_URL, '//tiles.maps.eox.at/{z}/{x}/{y}.jpg', 8, 207, 110)).toBeNull();
    expect(resolveTileUrl(MANIFEST_URL, 'http://example.test/{z}/{x}/{y}.jpg', 8, 207, 110)).toBeNull();
    expect(resolveTileUrl('file:///C:/app/manifest.json', 'https://example.test/{z}/{x}/{y}.jpg', 8, 207, 110)).toBeNull();
    expect(resolveTileUrl('data:application/json,{}', good, 0, 0, 0)).toBeNull();
  });
});

describe('Web Mercator 瓦片数学', () => {
  it('clampSatelliteDpr 限制在 [1, 4]', () => {
    expect(clampSatelliteDpr(undefined)).toBe(1);
    expect(clampSatelliteDpr(null)).toBe(1);
    expect(clampSatelliteDpr(NaN)).toBe(1);
    expect(clampSatelliteDpr(0)).toBe(1);
    expect(clampSatelliteDpr(-2)).toBe(1);
    expect(clampSatelliteDpr(0.5)).toBe(1);
    expect(clampSatelliteDpr(1)).toBe(1);
    expect(clampSatelliteDpr(1.5)).toBe(1.5);
    expect(clampSatelliteDpr(2)).toBe(2);
    expect(clampSatelliteDpr(4)).toBe(4);
    expect(clampSatelliteDpr(8)).toBe(4);
  });

  it('mercatorYFraction / latitudeToTileY：0° 居中，±85.0511 到 0/1，极点被夹取', () => {
    expect(mercatorYFraction(0)).toBe(0.5);
    expect(mercatorYFraction(MAX_MERCATOR_LATITUDE)).toBeCloseTo(0, 9);
    expect(mercatorYFraction(-MAX_MERCATOR_LATITUDE)).toBeCloseTo(1, 9);
    expect(mercatorYFraction(90)).toBeCloseTo(0, 9);
    expect(mercatorYFraction(-90)).toBeCloseTo(1, 9);
    expect(mercatorYFraction(23.1291) + mercatorYFraction(-23.1291)).toBeCloseTo(1, 12);
    // 纬度越高，mercator y 变化越快（高纬拉伸）
    expect(mercatorYFraction(60)).toBeLessThan(0.5 - (mercatorYFraction(30) - 0.5) * 1.9);
    expect(latitudeToTileY(0, 8)).toBe(128);
    expect(latitudeToTileY(85.05112878, 8)).toBeCloseTo(0, 6);
    expect(latitudeToTileY(-85.05112878, 8)).toBeCloseTo(256, 6);
    expect(latitudeToTileY(90, 4)).toBeCloseTo(0, 8);
    expect(latitudeToTileY(-90, 4)).toBeCloseTo(16, 8);
    expect(latitudeToTileY(23.1291, 8)).toBeCloseTo(mercatorYFraction(23.1291) * 256, 12);
  });

  it('经度↔瓦片 x 与瓦片经度边界', () => {
    expect(tileCountAtZoom(0)).toBe(1);
    expect(tileCountAtZoom(4)).toBe(16);
    expect(tileCountAtZoom(8)).toBe(256);
    expect(tileCountAtZoom(12)).toBe(4096);
    expect(longitudeToTileX(-180, 8)).toBe(0);
    expect(longitudeToTileX(0, 8)).toBe(128);
    expect(longitudeToTileX(180, 8)).toBe(256);
    expect(longitudeToTileX(113.2644, 8)).toBeCloseTo((293.2644 / 360) * 256, 10);
    expect(tileLongitudeWest(0, 0)).toBe(-180);
    expect(tileLongitudeEast(0, 0)).toBe(180);
    expect(tileLongitudeWest(15, 4)).toBe(157.5);
    expect(tileLongitudeEast(15, 4)).toBe(180);
    expect(tileLongitudeWest(207, 8)).toBeCloseTo(111.09375, 12);
    expect(tileLongitudeEast(207, 8)).toBeCloseTo(112.5, 12);
  });

  it('瓦片纬度边界：z0 为 ±85.0511，z1 中行为 0，z2 的 y=1 北界约 66.513°', () => {
    expect(tileLatitudeNorth(0, 0)).toBeCloseTo(85.05112878, 5);
    expect(tileLatitudeSouth(0, 0)).toBeCloseTo(-85.05112878, 5);
    expect(tileLatitudeNorth(1, 1)).toBeCloseTo(0, 10);
    expect(tileLatitudeSouth(1, 1)).toBeCloseTo(-85.05112878, 5);
    // z2：y=0 → [85.0511, 66.5133]；y=1 → [66.5133, 0]；y=2 → [0, -66.5133]
    expect(tileLatitudeNorth(1, 2)).toBeCloseTo(66.51326044, 5);
    expect(tileLatitudeSouth(1, 2)).toBeCloseTo(0, 10);
    expect(tileLatitudeNorth(2, 2)).toBeCloseTo(0, 10);
    expect(tileLatitudeSouth(2, 2)).toBeCloseTo(-66.51326044, 5);
    expect(tileLatitudeNorth(0, 2)).toBeCloseTo(85.05112878, 5);
    expect(tileLatitudeSouth(0, 2)).toBeCloseTo(66.51326044, 5);
    for (const z of [0, 1, 4, 8, 12]) {
      const n = tileCountAtZoom(z);
      expect(tileLatitudeNorth(0, z)).toBeCloseTo(85.05112878, 5);
      expect(tileLatitudeSouth(n - 1, z)).toBeCloseTo(-85.05112878, 5);
      // 南界 = 下一行北界
      expect(tileLatitudeSouth(3, z)).toBeCloseTo(tileLatitudeNorth(4, z), 12);
    }
  });

  it('tileRangeForBbox 与下载脚本覆盖一致：global 341 + china 2078 + guangzhou 561 = 2980', () => {
    expect(tileRangeForBbox(LAYERS[0].bbox, 0)).toEqual({ xMin: 0, xMax: 0, yMin: 0, yMax: 0 });
    expect(tileRangeForBbox(LAYERS[0].bbox, 4)).toEqual({ xMin: 0, xMax: 15, yMin: 0, yMax: 15 });
    expect(tileRangeForBbox(LAYERS[1].bbox, 5)).toEqual({ xMin: 22, xMax: 28, yMin: 10, yMax: 14 });
    expect(tileRangeForBbox(LAYERS[1].bbox, 8)).toEqual({ xMin: 179, xMax: 224, yMin: 82, yMax: 114 });
    expect(tileRangeForBbox(LAYERS[2].bbox, 9)).toEqual({ xMin: 416, xMax: 418, yMin: 221, yMax: 223 });
    expect(tileRangeForBbox(LAYERS[2].bbox, 12)).toEqual({ xMin: 3331, xMax: 3348, yMin: 1769, yMax: 1790 });

    const count = (layer: SatelliteLayer, zooms: number[]): number =>
      zooms.reduce((total, z) => {
        const range = tileRangeForBbox(layer.bbox, z);
        if (!range) return total;
        return total + (range.xMax - range.xMin + 1) * (range.yMax - range.yMin + 1);
      }, 0);
    const global = [0, 1, 2, 3, 4].map((z) => count(LAYERS[0], [z]));
    const china = [5, 6, 7, 8].map((z) => count(LAYERS[1], [z]));
    const guangzhou = [9, 10, 11, 12].map((z) => count(LAYERS[2], [z]));
    expect(global).toEqual([1, 4, 16, 64, 256]);
    expect(china).toEqual([35, 117, 408, 1518]);
    expect(guangzhou).toEqual([9, 36, 120, 396]);
    expect(global.reduce((a, b) => a + b, 0)).toBe(341);
    expect(china.reduce((a, b) => a + b, 0)).toBe(2078);
    expect(guangzhou.reduce((a, b) => a + b, 0)).toBe(561);
    expect(global.reduce((a, b) => a + b, 0) + china.reduce((a, b) => a + b, 0) + guangzhou.reduce((a, b) => a + b, 0)).toBe(2980);

    expect(tileRangeForBbox([10, 10, 10, 20], 4)).toBeNull();
    expect(tileRangeForBbox([0, 20, 10, 10], 4)).toBeNull();
    expect(tileRangeForBbox([0, 10, 10, 20, 30] as unknown as SatelliteLayer['bbox'], 4)).toBeNull();
    expect(tileRangeForBbox(LAYERS[0].bbox, NaN)).toEqual({ xMin: 0, xMax: 0, yMin: 0, yMax: 0 });
    expect(clampTileZoom(-5)).toBe(0);
    expect(clampTileZoom(99)).toBe(SATELLITE_MAX_ZOOM);
  });

  it('tileKey 与 tileKeyFromPath 识别多种占位路径写法', () => {
    expect(tileKey(8, 207, 110)).toBe('8/207/110');
    expect(tileKeyFromPath('8/207/110.jpg')).toBe('8/207/110');
    expect(tileKeyFromPath('./8/207/110.jpg')).toBe('8/207/110');
    expect(tileKeyFromPath('/8/207/110.jpg')).toBe('8/207/110');
    expect(tileKeyFromPath('map-tiles/eox2025/8/207/110.jpg')).toBe('8/207/110');
    expect(tileKeyFromPath('tiles\\12\\3348\\1790.png')).toBe('12/3348/1790');
    expect(tileKeyFromPath('https://example.test/app/8/207/110.jpg?v=2#frag')).toBe('8/207/110');
    expect(tileKeyFromPath('  8/207/110.JPEG  ')).toBe('8/207/110');
    for (const bad of ['', '8/207.jpg', '8/207/110', 'foo.jpg', '8/256/110.jpg', '8/207/256.jpg', '31/0/0.jpg', '-1/0/0.jpg', '8/207/110?x=1']) {
      expect(tileKeyFromPath(bad)).toBeNull();
    }
  });

  it('占位键集合与占位 URL 集合：解析相对路径、忽略越界/跨源/畸形条目', () => {
    const parsed = manifest({
      placeholderTiles: ['8/207/110.jpg', './8/208/111.jpg', 'tiles\\9\\416\\221.png', 'bogus', '8/256/110.jpg', 42, ''],
    });
    expect([...satellitePlaceholderKeySet(parsed)].sort()).toEqual(['8/207/110', '8/208/111', '9/416/221']);
    expect(satellitePlaceholderKeySet(manifest({ placeholderTiles: [], placeholderCount: 0 })).size).toBe(0);
    expect(satellitePlaceholderKeySet(null).size).toBe(0);

    const urls = satellitePlaceholderUrlSet(
      manifest({
        placeholderTiles: [
          '8/207/110.jpg',
          './8/208/111.jpg',
          'https://evil.example/8/209/110.jpg',
          'https://example.test/app/map-tiles/eox2025/8/209/111.jpg',
          '//evil.example/1/2/3.jpg',
          'http://[invalid',
        ],
      }),
      MANIFEST_URL,
    );
    expect([...urls].sort()).toEqual([
      'https://example.test/app/map-tiles/eox2025/8/207/110.jpg',
      'https://example.test/app/map-tiles/eox2025/8/208/111.jpg',
      'https://example.test/app/map-tiles/eox2025/8/209/111.jpg',
    ]);
    expect(satellitePlaceholderUrlSet(manifest({ placeholderTiles: [] }), MANIFEST_URL).size).toBe(0);
    expect(satellitePlaceholderUrlSet(manifest(), 'not a url').size).toBe(0);
  });
});

describe('显示缩放 Z 与图层叠放顺序', () => {
  it('satelliteDisplayZoom 由 px/度、DPR 与 tileSize 决定，DPR 提高一级分辨率', () => {
    expect(satelliteDisplayZoom(219.03, 1)).toBe(8); // 桌面默认跟随视野
    expect(satelliteDisplayZoom(219.03, 2)).toBe(9);
    expect(satelliteDisplayZoom(116.6667, 1)).toBe(7); // 手机默认跟随视野
    expect(satelliteDisplayZoom(116.6667, 2)).toBe(8);
    expect(satelliteDisplayZoom(350.448, 1)).toBe(9); // 放大 1.6×
    expect(satelliteDisplayZoom(560.7168, 1)).toBe(10);
    expect(satelliteDisplayZoom(2800, 1)).toBe(12);
    expect(satelliteDisplayZoom(1.825, 1)).toBe(1);
    expect(satelliteDisplayZoom(0.6, 1)).toBe(0);
    expect(satelliteDisplayZoom(0.6, 4)).toBe(2);
    expect(satelliteDisplayZoom(219.03, 8)).toBe(satelliteDisplayZoom(219.03, 4));
    expect(satelliteDisplayZoom(219.03, 0.5)).toBe(satelliteDisplayZoom(219.03, 1));
    expect(satelliteDisplayZoom(219.03, NaN)).toBe(satelliteDisplayZoom(219.03, 1));
    expect(satelliteDisplayZoom(219.03, 1)).toBe(satelliteDisplayZoom(219.03, 1, 256));
    expect(satelliteDisplayZoom(219.03, 1, 512)).toBe(7);
    expect(satelliteDisplayZoom(219.03, 1, 0)).toBe(8);
    expect(satelliteDisplayZoom(0, 1)).toBe(0);
    expect(satelliteDisplayZoom(-10, 1)).toBe(0);
    expect(satelliteDisplayZoom(NaN, 1)).toBe(0);
    const values = [1, 2, 5, 10, 20, 50, 100, 219.03, 500, 1000, 5000, 20000, 65536];
    for (const s of values) {
      const z = satelliteDisplayZoom(s, 1);
      expect(Number.isInteger(z)).toBe(true);
      expect(z).toBeGreaterThanOrEqual(0);
      expect(z).toBeLessThanOrEqual(SATELLITE_MAX_ZOOM);
    }
  });

  it('activeSatelliteLayers：按 Z 逐层启用并 clamp，低层先画、高层后画', () => {
    const ids = (z: number): string[] => activeSatelliteLayers(BASE_MANIFEST, z).map((item) => `${item.layer.id}@${item.tileZoom}`);
    expect(ids(0)).toEqual(['global@0']);
    expect(ids(3)).toEqual(['global@3']);
    expect(ids(4)).toEqual(['global@4']);
    expect(ids(5)).toEqual(['global@4', 'china@5']);
    expect(ids(6)).toEqual(['global@4', 'china@6']);
    expect(ids(7)).toEqual(['global@4', 'china@7']);
    expect(ids(8)).toEqual(['global@4', 'china@8']);
    expect(ids(9)).toEqual(['global@4', 'china@8', 'guangzhou@9']);
    expect(ids(10)).toEqual(['global@4', 'china@8', 'guangzhou@10']);
    expect(ids(11)).toEqual(['global@4', 'china@8', 'guangzhou@11']);
    expect(ids(12)).toEqual(['global@4', 'china@8', 'guangzhou@12']);
    expect(ids(13)).toEqual(['global@4', 'china@8', 'guangzhou@12']);
    expect(ids(30)).toEqual(['global@4', 'china@8', 'guangzhou@12']);
    // china 在 Z=4 时不出现；guangzhou 在 Z=8 时不出现
    expect(ids(4)).not.toContain('china@4');
    expect(ids(8)).not.toContain('guangzhou@8');
    // 非法 Z 降级到 0
    expect(ids(NaN)).toEqual(['global@0']);
    expect(ids(-5)).toEqual(['global@0']);
  });

  it('清单图层乱序时仍按 tileZoom / minZoom / 原始顺序稳定排序', () => {
    const reversed = manifest({ layers: [...LAYERS].reverse() });
    expect(activeSatelliteLayers(reversed, 9).map((item) => `${item.layer.id}@${item.tileZoom}`)).toEqual([
      'global@4',
      'china@8',
      'guangzhou@9',
    ]);
    const ties = manifest({
      layers: [
        { id: 'b', minZoom: 3, maxZoom: 5, bbox: [0, 0, 10, 10] },
        { id: 'a', minZoom: 3, maxZoom: 5, bbox: [0, 0, 10, 10] },
        { id: 'c', minZoom: 4, maxZoom: 4, bbox: [0, 0, 10, 10] },
      ],
    });
    // Z=5：b/a 都是 tileZoom 5、minZoom 3，依原始顺序；c 只有 tileZoom 4（更低）先画
    expect(activeSatelliteLayers(ties, 5).map((item) => `${item.layer.id}@${item.tileZoom}`)).toEqual(['c@4', 'b@5', 'a@5']);
    expect(activeSatelliteLayers(ties, 4).map((item) => `${item.layer.id}@${item.tileZoom}`)).toEqual(['b@4', 'a@4', 'c@4']);
  });

  it('satelliteStripCount：低 zoom 多、高 zoom 单条带', () => {
    expect(satelliteStripCount(0)).toBe(32);
    expect(satelliteStripCount(2)).toBe(32);
    expect(satelliteStripCount(3)).toBe(24);
    expect(satelliteStripCount(4)).toBe(24);
    expect(satelliteStripCount(5)).toBe(16);
    expect(satelliteStripCount(7)).toBe(16);
    expect(satelliteStripCount(8)).toBe(4);
    expect(satelliteStripCount(9)).toBe(1);
    expect(satelliteStripCount(12)).toBe(1);
    expect(satelliteStripCount(NaN)).toBe(32);
  });
});

describe('planSatelliteDraw：可见瓦片、裁剪、跨日界线与占位跳过', () => {
  it('默认广州跟随视图（dpr1）：Z=8 → global z4 + china z8，精确瓦片键与顺序', () => {
    const groups = planSatelliteDraw(BASE_MANIFEST, view(), 1);
    expect(groups.map((group) => `${group.layerId}@${group.tileZoom}#k${group.copyIndex}`)).toEqual([
      'global@4#k0',
      'china@8#k0',
    ]);
    expect(groups.map((group) => group.tiles.map((tile) => tile.key))).toEqual([
      ['4/12/6', '4/13/6'],
      ['8/207/110', '8/207/111', '8/208/110', '8/208/111', '8/209/110', '8/209/111'],
    ]);
    for (const group of groups) {
      expect(group.clipLeft).toBe(0);
      expect(group.clipTop).toBe(0);
      expect(group.clipRight).toBeCloseTo(view().width, 6);
      expect(group.clipBottom).toBeCloseTo(view().height, 6);
    }
    // 所有瓦片都在图层的允许范围内
    const globalRange = tileRangeForBbox(LAYERS[0].bbox, 4)!;
    for (const tile of groups[0].tiles) {
      expect(tile.x).toBeGreaterThanOrEqual(globalRange.xMin);
      expect(tile.x).toBeLessThanOrEqual(globalRange.xMax);
      expect(tile.y).toBeGreaterThanOrEqual(globalRange.yMin);
      expect(tile.y).toBeLessThanOrEqual(globalRange.yMax);
    }
    const chinaRange = tileRangeForBbox(LAYERS[1].bbox, 8)!;
    for (const tile of groups[1].tiles) {
      expect(tile.x).toBeGreaterThanOrEqual(chinaRange.xMin);
      expect(tile.x).toBeLessThanOrEqual(chinaRange.xMax);
      expect(tile.y).toBeGreaterThanOrEqual(chinaRange.yMin);
      expect(tile.y).toBeLessThanOrEqual(chinaRange.yMax);
    }
  });

  it('devicePixelRatio=2 时 Z=9：额外叠加 guangzhou z9（9 张），顺序仍在最后', () => {
    const groups = planSatelliteDraw(BASE_MANIFEST, view(), 2);
    expect(groups.map((group) => `${group.layerId}@${group.tileZoom}`)).toEqual(['global@4', 'china@8', 'guangzhou@9']);
    const gz = groups[2];
    expect(gz.tiles.map((tile) => tile.key)).toEqual([
      '9/416/221',
      '9/416/222',
      '9/416/223',
      '9/417/221',
      '9/417/222',
      '9/417/223',
      '9/418/221',
      '9/418/222',
      '9/418/223',
    ]);
    // guangzhou 层被裁剪到 bbox：左右上界由 bbox 决定，底部到达视口底
    expect(gz.clipLeft).toBeCloseTo(226.83, 1);
    expect(gz.clipTop).toBeCloseTo(67.05, 1);
    expect(gz.clipRight).toBeCloseTo(555.37, 1);
    expect(gz.clipBottom).toBeCloseTo(428, 5);
    // 高 DPR 与低 DPR 的屏幕裁剪矩形一致，仅多出更高层
    const low = planSatelliteDraw(BASE_MANIFEST, view(), 1);
    expect(low[0].clipLeft).toBe(groups[0].clipLeft);
    expect(low[1].clipRight).toBe(groups[1].clipRight);
  });

  it('放大 1.6×（Z=9）与继续放大（Z=10/12）：瓦片级别跟随 Z 并 clamp 到 12', () => {
    const zoom1 = planSatelliteDraw(BASE_MANIFEST, view({ pxPerDegree: 350.448 }), 1);
    expect(zoom1.map((group) => `${group.layerId}@${group.tileZoom}`)).toEqual(['global@4', 'china@8', 'guangzhou@9']);
    expect(zoom1[2].clipLeft).toBeCloseTo(165.8, 1);
    expect(zoom1[2].clipRight).toBeCloseTo(657.09, 2);
    expect(zoom1[2].tiles.map((tile) => tile.key)).toHaveLength(9);

    const zoom2 = planSatelliteDraw(BASE_MANIFEST, view({ pxPerDegree: 560.7168 }), 1);
    expect(zoom2.map((group) => `${group.layerId}@${group.tileZoom}`)).toEqual(['global@4', 'china@8', 'guangzhou@10']);
    expect(zoom2[0].tiles.map((tile) => tile.key)).toEqual(['4/13/6']);
    expect(zoom2[1].tiles.map((tile) => tile.key)).toEqual(['8/208/110', '8/208/111']);
    expect(zoom2[2].tiles.map((tile) => tile.key)).toEqual([
      '10/832/443',
      '10/832/444',
      '10/832/445',
      '10/833/443',
      '10/833/444',
      '10/833/445',
      '10/834/443',
      '10/834/444',
      '10/834/445',
      '10/835/443',
      '10/835/444',
      '10/835/445',
    ]);

    const zoom12 = planSatelliteDraw(BASE_MANIFEST, view({ pxPerDegree: 2800 }), 1);
    expect(zoom12.map((group) => `${group.layerId}@${group.tileZoom}`)).toEqual(['global@4', 'china@8', 'guangzhou@12']);
    expect(zoom12[2].tiles.map((tile) => tile.key)).toEqual([
      '12/3335/1776',
      '12/3335/1777',
      '12/3335/1778',
      '12/3336/1776',
      '12/3336/1777',
      '12/3336/1778',
      '12/3337/1776',
      '12/3337/1777',
      '12/3337/1778',
      '12/3338/1776',
      '12/3338/1777',
      '12/3338/1778',
    ]);
    // s=6000 → Z=13，但 guangzhou 只有 z12 数据：仍用 z12（绝不请求不存在的 z13）
    const z13 = planSatelliteDraw(BASE_MANIFEST, view({ pxPerDegree: 6000 }), 1);
    expect(z13.map((group) => `${group.layerId}@${group.tileZoom}`)).toEqual(['global@4', 'china@8', 'guangzhou@12']);
    for (const tile of z13[2].tiles) expect(tile.tileZoom).toBe(12);
    const gzRange = tileRangeForBbox(LAYERS[2].bbox, 12)!;
    for (const tile of z13[2].tiles) {
      expect(tile.x).toBeGreaterThanOrEqual(gzRange.xMin);
      expect(tile.x).toBeLessThanOrEqual(gzRange.xMax);
      expect(tile.y).toBeGreaterThanOrEqual(gzRange.yMin);
      expect(tile.y).toBeLessThanOrEqual(gzRange.yMax);
    }
    // Z=4（更远）：只有 global z4
    const z4 = planSatelliteDraw(BASE_MANIFEST, view({ pxPerDegree: 10 }), 1);
    expect(z4.length).toBeGreaterThan(0);
    expect(new Set(z4.map((group) => group.layerId))).toEqual(new Set(['global']));
    for (const tile of z4.flatMap((group) => group.tiles)) expect(tile.tileZoom).toBe(4);
  });

  it('瓦片矩形几何：宽 = 360/n·s、高 = (latN−latS)·s，位置符合等距圆柱投影', () => {
    const v = view();
    const groups = planSatelliteDraw(BASE_MANIFEST, v, 1);
    const china = groups[1];
    const s = v.pxPerDegree;
    for (const tile of china.tiles) {
      const z = tile.tileZoom;
      const n = 2 ** z;
      expect(tile.right - tile.left).toBeCloseTo((360 / n) * s, 6);
      expect(tile.bottom - tile.top).toBeCloseTo((tileLatitudeNorth(tile.y, z) - tileLatitudeSouth(tile.y, z)) * s, 6);
      expect(tile.left).toBeCloseTo(v.width / 2 + (tileLongitudeWest(tile.x, z) - v.centerLon) * s, 6);
      expect(tile.right).toBeCloseTo(v.width / 2 + (tileLongitudeEast(tile.x, z) - v.centerLon) * s, 6);
      expect(tile.top).toBeCloseTo(v.height / 2 - (tileLatitudeNorth(tile.y, z) - v.centerLat) * s, 6);
      expect(tile.bottom).toBeCloseTo(v.height / 2 - (tileLatitudeSouth(tile.y, z) - v.centerLat) * s, 6);
      // 与裁剪区相交（否则不应出现在计划里）
      expect(tile.right).toBeGreaterThan(china.clipLeft);
      expect(tile.left).toBeLessThan(china.clipRight);
      expect(tile.bottom).toBeGreaterThan(china.clipTop);
      expect(tile.top).toBeLessThan(china.clipBottom);
      expect(tile.key).toBe(tileKey(z, tile.x, tile.y));
    }
    // 瓦片按 x 升序、同 x 内 y 升序
    for (let i = 1; i < china.tiles.length; i++) {
      const prev = china.tiles[i - 1];
      const cur = china.tiles[i];
      expect(cur.x * 1000 + cur.y).toBeGreaterThan(prev.x * 1000 + prev.y);
    }
    // 裁剪矩形始终在视口内
    for (const group of groups) {
      expect(group.clipLeft).toBeGreaterThanOrEqual(0);
      expect(group.clipTop).toBeGreaterThanOrEqual(0);
      expect(group.clipRight).toBeLessThanOrEqual(v.width + 1e-9);
      expect(group.clipBottom).toBeLessThanOrEqual(v.height + 1e-9);
    }
  });

  it('视口在覆盖范围外（140°E, 35°N）：不产生 china/guangzhou 图层，也不请求其瓦片', () => {
    const v = view({ centerLat: 35, centerLon: 140, pxPerDegree: 350 });
    expect(satelliteDisplayZoom(v.pxPerDegree, 1)).toBe(9);
    const groups = planSatelliteDraw(BASE_MANIFEST, v, 1);
    expect(groups.map((group) => group.layerId)).toEqual(['global']);
    expect(groups[0].tiles.map((tile) => tile.key)).toEqual(['4/14/6']);
    // china bbox 东界 135 < 139.06，完全不可见
    const chinaVisible = planSatelliteDraw(BASE_MANIFEST, v, 1).some((group) => group.layerId === 'china');
    expect(chinaVisible).toBe(false);
  });

  it('bbox 裁剪：广州东缘 114.2°E 时 guangzhou 裁剪矩形止于 bbox 东界，只取 417/418 两列', () => {
    const v = view({ centerLat: 23, centerLon: 114.2, pxPerDegree: 350 });
    const groups = planSatelliteDraw(BASE_MANIFEST, v, 1);
    const gz = groups.find((group) => group.layerId === 'guangzhou')!;
    expect(gz).toBeDefined();
    const expectedRight = v.width / 2 + (114.3 - v.centerLon) * v.pxPerDegree;
    expect(gz.clipRight).toBeCloseTo(expectedRight, 6);
    expect(gz.clipRight).toBeLessThan(v.width);
    expect(gz.clipLeft).toBeCloseTo(0, 6);
    expect(gz.tiles.map((tile) => tile.key)).toEqual([
      '9/417/221',
      '9/417/222',
      '9/417/223',
      '9/418/221',
      '9/418/222',
      '9/418/223',
    ]);
    for (const tile of gz.tiles) expect(tile.x).toBeLessThanOrEqual(418);
    // china 层更大，仍覆盖整个视口
    const china = groups.find((group) => group.layerId === 'china')!;
    expect(china.clipRight).toBeCloseTo(v.width, 6);
    // 所有组的 bbox 裁剪都不会超出 bbox 对应的屏幕范围
    for (const group of groups) {
      if (group.layerId === 'guangzhou') {
        const bboxLeft = v.width / 2 + (112.8 - v.centerLon) * v.pxPerDegree;
        expect(group.clipLeft).toBeGreaterThanOrEqual(Math.max(0, bboxLeft) - 1e-9);
      }
    }
  });

  it('跨 180° 经线（中心 179.5°E，s=60）：global 分成 k=0 与 k=1 两个副本，瓦片 x 环绕到 15 与 0', () => {
    const v = view({ centerLat: 0, centerLon: 179.5, pxPerDegree: 60 });
    expect(satelliteDisplayZoom(60, 1)).toBe(6);
    const groups = planSatelliteDraw(BASE_MANIFEST, v, 1);
    // Z=6 会启用 china 图层，但视野在日界线附近、不在中国 bbox 内 → 只有 global 两个副本
    expect(groups.map((group) => `${group.layerId}#k${group.copyIndex}@${group.tileZoom}`)).toEqual(['global#k0@4', 'global#k1@4']);
    expect(groups[0].tiles.map((tile) => tile.key)).toEqual(['4/15/7', '4/15/8']);
    expect(groups[1].tiles.map((tile) => tile.key)).toEqual(['4/0/7', '4/0/8']);
    expect(groups[0].copyIndex).toBe(0);
    expect(groups[1].copyIndex).toBe(1);
    expect(groups[0].clipLeft).toBe(0);
    expect(groups[0].clipRight).toBeCloseTo(358.55, 1);
    expect(groups[1].clipLeft).toBeCloseTo(358.55, 1);
    expect(groups[1].clipRight).toBeCloseTo(657.09, 2);
    // 两个副本的屏幕矩形在 180° 经线处正好衔接
    const leftTile = groups[0].tiles[0];
    const rightTile = groups[1].tiles[0];
    expect(leftTile.right).toBeCloseTo(v.width / 2 + (180 - 179.5) * 60, 6);
    expect(rightTile.left).toBeCloseTo(leftTile.right, 6);
    // x 片段规范化在 [0, n)
    for (const tile of groups.flatMap((group) => group.tiles)) {
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.x).toBeLessThan(16);
    }
  });

  it('占位瓦片被跳过：默认视图中 8/207/110 与 8/208/111 不出现，其余瓦片与图层不变', () => {
    const groups = planSatelliteDraw(manifest(), view(), 1);
    expect(groups.map((group) => group.layerId)).toEqual(['global', 'china']);
    expect(groups[0].tiles.map((tile) => tile.key)).toEqual(['4/12/6', '4/13/6']);
    expect(groups[1].tiles.map((tile) => tile.key)).toEqual(['8/207/111', '8/208/110', '8/209/110', '8/209/111']);
    expect(keysOf(groups)).not.toContain('8/207/110');
    expect(keysOf(groups)).not.toContain('8/208/111');
    // 占位键不会导致其他图层被裁剪/丢瓦片
    expect(groups[1].clipRight).toBeCloseTo(view().width, 6);
  });

  it('占位路径的多种写法（./、反斜杠、前缀、.png、查询串）都按瓦片键跳过', () => {
    const withPaths = manifest({
      placeholderTiles: ['8/207/110.jpg', '.\\8\\208\\111.png', 'map-tiles/eox2025/8/209/110.jpg?v=2', 'unrelated/foo.jpg', '8/999/1.jpg'],
      placeholderCount: 5,
    });
    const keys = keysOf(planSatelliteDraw(withPaths, view(), 1));
    expect(keys).toEqual(['4/12/6', '4/13/6', '8/207/111', '8/208/110', '8/209/111']);
    expect(keys.filter((key) => key.startsWith('8/'))).toHaveLength(3);
    // 占位键只影响匹配的瓦片；对更高 zoom 的 guangzhou 层无影响
    const high = planSatelliteDraw(withPaths, view({ pxPerDegree: 350.448 }), 1);
    expect(high[2].tiles).toHaveLength(9);
  });

  it('当前视野全部是占位瓦片时返回空计划（不请求 img，矢量海洋底图透出）', () => {
    const tinyLayers = [{ id: 'only', minZoom: 0, maxZoom: 4, bbox: [112.5, 22.4, 112.7, 22.6] as [number, number, number, number] }];
    const v = view({ centerLat: 22.5, centerLon: 112.6, pxPerDegree: 0.6, width: 400, height: 300 });
    expect(satelliteDisplayZoom(v.pxPerDegree, 1)).toBe(0);
    const real = manifest({ layers: tinyLayers, placeholderTiles: [], placeholderCount: 0 });
    const before = planSatelliteDraw(real, v, 1);
    expect(before).toHaveLength(1);
    expect(before[0].tiles.map((tile) => tile.key)).toEqual(['0/0/0']);
    const allPlaceholder = manifest({ layers: tinyLayers, placeholderTiles: ['0/0/0.jpg'], placeholderCount: 1 });
    expect(planSatelliteDraw(allPlaceholder, v, 1)).toEqual([]);
    // 即使占位列表还包含无关项，也仍然为空
    const extra = manifest({ layers: tinyLayers, placeholderTiles: ['./0/0/0.jpg', '8/207/110.jpg'], placeholderCount: 2 });
    expect(planSatelliteDraw(extra, v, 1)).toEqual([]);
  });

  it('无效输入、禁用缩放与空图层：返回空计划/不抛出', () => {
    expect(planSatelliteDraw(BASE_MANIFEST, view({ width: 0 }), 1)).toEqual([]);
    expect(planSatelliteDraw(BASE_MANIFEST, view({ height: -1 }), 1)).toEqual([]);
    expect(planSatelliteDraw(BASE_MANIFEST, view({ pxPerDegree: 0 }), 1)).toEqual([]);
    expect(planSatelliteDraw(BASE_MANIFEST, view({ pxPerDegree: NaN }), 1)).toEqual([]);
    expect(planSatelliteDraw(BASE_MANIFEST, view({ centerLat: NaN }), 1)).toEqual([]);
    expect(planSatelliteDraw(BASE_MANIFEST, null as unknown as MapView, 1)).toEqual([]);
    const noLayers = { ...BASE_MANIFEST, layers: [] } as SatelliteManifest;
    expect(planSatelliteDraw(noLayers, view(), 1)).toEqual([]);
    const emptyLayers = manifest({ layers: [{ id: 'empty', minZoom: 0, maxZoom: 4, bbox: [0, 0, 1, 1] }] });
    expect(planSatelliteDraw(emptyLayers, view({ centerLat: 23.1291, centerLon: 113.2644 }), 1)).toEqual([]);
    // 高纬超出 Mercator 覆盖：没有瓦片，计划为空
    expect(planSatelliteDraw(BASE_MANIFEST, view({ centerLat: 89.9, centerLon: 10, pxPerDegree: 219.03 }), 1)).toEqual([]);
    // 极端 DPR 也只影响选层，不会产生 NaN
    const groups = planSatelliteDraw(BASE_MANIFEST, view(), 100);
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) {
      for (const value of [group.clipLeft, group.clipTop, group.clipRight, group.clipBottom]) expect(Number.isFinite(value)).toBe(true);
    }
  });
});

describe('署名拼接（EOxCloudless 原文）', () => {
  it('appendSatelliteAttribution：无卫星/空署名时保持原署名；有卫星时追加且原文完整出现', () => {
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, null)).toBe(BASE_ATTRIBUTION);
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, undefined)).toBe(BASE_ATTRIBUTION);
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, '')).toBe(BASE_ATTRIBUTION);
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, '   ')).toBe(BASE_ATTRIBUTION);
    const combined = appendSatelliteAttribution(BASE_ATTRIBUTION, ATTRIBUTION);
    expect(combined).toBe(`${BASE_ATTRIBUTION} · ${SATELLITE_ATTRIBUTION_PREFIX}${ATTRIBUTION}`);
    expect(combined.startsWith(BASE_ATTRIBUTION)).toBe(true);
    expect(combined).toContain(ATTRIBUTION);
    expect(combined).toContain('Natural Earth');
    expect(combined).toContain('world-atlas');
    expect(combined).toContain('TopoJSON');
    expect(combined).toContain('EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH');
    expect(combined).toContain('(Contains modified Copernicus Sentinel data 2025)');
    // 不改写、不翻译、不截断 manifest.attribution
    for (const attribution of [ATTRIBUTION, '署名A（原样）', '  spaced attribution  ']) {
      expect(appendSatelliteAttribution(BASE_ATTRIBUTION, attribution)).toContain(attribution);
    }
    expect(appendSatelliteAttribution('', 'X')).toBe('卫星影像：X');
    expect(appendSatelliteAttribution('base  ', 'X')).toBe('base · 卫星影像：X');
    expect(appendSatelliteAttribution(BASE_ATTRIBUTION, 42 as unknown as string)).toBe(BASE_ATTRIBUTION);
  });

  it('真实 manifest 的 attribution 字段与约定原文一致且包含 EOxCloudless', () => {
    expect(manifest().attribution).toBe(ATTRIBUTION);
    expect(manifest().attribution).toMatch(/^EOxCloudless https:\/\/cloudless\.eox\.at by EOX IT Services GmbH/);
  });
});

describe('选择器扩展与常量', () => {
  it('新增的卫星图层 testid 与常量保持稳定', () => {
    expect(MAP_TEST_IDS.satellite).toBe('map-satellite');
    expect(MAP_TEST_IDS.overlaySvg).toBe('map-overlay-svg');
    expect(MAP_TEST_IDS.worldFill).toBe('map-world-fill');
    expect(MAP_TEST_IDS.svg).toBe('map-svg');
    expect(MAP_TEST_IDS.world).toBe('map-world');
    expect(MAP_TEST_IDS.worldCopy).toBe('map-world-copy');
    const values = Object.values(MAP_TEST_IDS);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) expect(value).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(SATELLITE_TILE_CACHE_LIMIT).toBe(64);
    expect(SATELLITE_ATTRIBUTION_PREFIX).toBe('卫星影像：');
    expect(SATELLITE_TILE_SIZE).toBe(256);
  });
});
