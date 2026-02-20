/**
 * 离线底图数据单例：world-atlas 的 countries-50m（Natural Earth 1:50m）。
 *
 * 数据在构建时由 Vite 打进 JS 包，运行时不会发起任何网络请求（无瓦片、无字体、无图标）。
 * 如需进一步减小包体，可把 worldGeometry / buildWorldPaths 放到预处理脚本里生成
 * 本地 TS 模块；当前直接在浏览器启动时编译（约几十毫秒）。
 */

import topology from 'world-atlas/countries-50m.json';
import { feature } from 'topojson-client';
import {
  buildWorldPaths,
  compileWorld,
  WORLD_SOURCE,
  type CompiledWorld,
  type GeoFeatureLike,
  type WorldPaths,
} from './worldGeometry';

function readCountriesObject(): unknown {
  const objects = (topology as { objects?: Record<string, unknown> }).objects;
  return objects ? objects.countries : undefined;
}

function readFeatures(): GeoFeatureLike[] {
  const collection = feature(topology, readCountriesObject());
  if (Array.isArray(collection)) return collection as GeoFeatureLike[];
  const features = (collection as { features?: unknown } | null)?.features;
  return Array.isArray(features) ? (features as GeoFeatureLike[]) : [];
}

/** 全部国家/地区（241 个要素，1,616 个多边形）。 */
export const WORLD: CompiledWorld = compileWorld(readFeatures());
/** 预生成的 SVG path d（even/odd 两组）。 */
export const WORLD_PATHS: WorldPaths = buildWorldPaths(WORLD);
export { WORLD_SOURCE };
