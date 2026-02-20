/**
 * 离线地图的视图状态机（纯 TypeScript，无 DOM 依赖，可在 Node 中完整测试）。
 *
 * OfflineMap 只负责把 MapModel 的快照画成 SVG；所有跟随自机、缩放、平移、
 * 最近视角重置、尺寸变化与边界规则都在这里，便于脱离浏览器验证。
 *
 * 行为约定（docs/map.md 有面向使用者的说明）：
 * - following=true 时，每次 setPosition 只把视图中心移到自机，绝不修改 pxPerDegree。
 * - 用户拖拽（panBy）会关闭 following（自由浏览）；滚轮/按钮缩放不改变 following。
 * - zoomAt 在 following 且已有自机时以自机为中心；否则保持锚点下的地理坐标不动。
 * - 首次获得有效定位（此前无位置）会回到自机并至少放大到 followZoomDegrees 视野。
 * - recenter 总是恢复 following 并居中自机；若当前比默认跟随视野更远则拉近，否则保留用户缩放。
 * - setPosition(null) / 非法输入：清空位置、恢复 following，视图中心与缩放保持不动（避免画面跳动）。
 * - 纬度中心夹在 [-90, 90]，经度中心归一化到 [-180, 180)，缩放夹在 [适配整世界, maxPxPerDegree]。
 */

import {
  accuracyCirclePx,
  normalizeLongitude,
  sanitizePosition,
  type AccuracyRadii,
  type MapPosition,
  type PositionInput,
} from './geo';
import {
  clamp,
  DEFAULT_FOLLOW_ZOOM_DEGREES,
  DEFAULT_VIEW_HEIGHT,
  DEFAULT_VIEW_WIDTH,
  fitWorldScale,
  MAX_PX_PER_DEGREE,
  projectPoint,
  viewBounds,
  type MapView,
  type ViewBounds,
} from './projection';

export interface MapLayers {
  /** 精度圈（需 accuracyM > 0）。 */
  accuracy: boolean;
  /** 航迹箭头（需 trackDeg）。 */
  track: boolean;
  /** 航向箭头（需 headingDeg）。 */
  heading: boolean;
  /** 经纬网。 */
  graticule: boolean;
}

export const DEFAULT_MAP_LAYERS: Readonly<MapLayers> = Object.freeze({
  accuracy: true,
  track: true,
  heading: true,
  graticule: true,
});

/** 初始视图覆盖项；都可省略。 */
export interface MapViewInput {
  centerLat?: number;
  centerLon?: number;
  /** 每度像素数；省略时：有位置 → 跟随视野，无位置 → 整世界视野。 */
  pxPerDegree?: number;
}

export interface MapModelOptions {
  /** 初始自机位置；与 initialPosition 等价（同时给出时优先 position）。 */
  position?: PositionInput;
  initialPosition?: PositionInput;
  /** 初始视图；与 initialView 等价（同时给出时优先 view）。 */
  view?: MapViewInput;
  initialView?: MapViewInput;
  /** 初始尺寸（CSS px），缺省 360×240；组件挂载后会按容器实际尺寸更新。 */
  width?: number;
  height?: number;
  /** 是否跟随自机，默认 true。仅在有有效位置时影响初始居中。 */
  following?: boolean;
  /** 默认跟随视野的横向经度跨度（度），默认 3。 */
  followZoomDegrees?: number;
  /** 最大缩放 px/度，缺省并封顶于 65536。 */
  maxPxPerDegree?: number;
  layers?: Partial<MapLayers>;
}

export interface MapScaleRange {
  min: number;
  max: number;
}

/** getSnapshot() 返回的只读状态副本；修改它不会影响模型。 */
export interface MapSnapshot {
  view: MapView;
  position: MapPosition | null;
  following: boolean;
  layers: MapLayers;
  /** 当前视野的经纬度范围。 */
  bounds: ViewBounds;
  scaleRange: MapScaleRange;
  /** 默认跟随视野对应的缩放（含边界夹取）。 */
  followScale: number;
}

export interface OwnshipProjection {
  x: number;
  y: number;
  /** 精度圈半径（屏幕 px）；无 accuracyM 时为零。 */
  accuracy: AccuracyRadii;
  /** 自机中心是否落在当前视口内（精度圈可能仍部分可见）。 */
  onScreen: boolean;
}

function positiveDimension(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function finitePositive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function mergeLayers(base: MapLayers, patch: Partial<MapLayers> | null | undefined): MapLayers {
  const merged: MapLayers = { ...base };
  if (!patch || typeof patch !== 'object') return merged;
  if (typeof patch.accuracy === 'boolean') merged.accuracy = patch.accuracy;
  if (typeof patch.track === 'boolean') merged.track = patch.track;
  if (typeof patch.heading === 'boolean') merged.heading = patch.heading;
  if (typeof patch.graticule === 'boolean') merged.graticule = patch.graticule;
  return merged;
}

export class MapModel {
  private width = DEFAULT_VIEW_WIDTH;
  private height = DEFAULT_VIEW_HEIGHT;
  private centerLat = 0;
  private centerLon = 0;
  private pxPerDegree = fitWorldScale(DEFAULT_VIEW_WIDTH, DEFAULT_VIEW_HEIGHT);
  private position: MapPosition | null = null;
  private following = true;
  private layers: MapLayers = { ...DEFAULT_MAP_LAYERS };
  private followZoomDegrees = DEFAULT_FOLLOW_ZOOM_DEGREES;
  private maxPxPerDegree = MAX_PX_PER_DEGREE;
  private destroyed = false;

  constructor(options: MapModelOptions = {}) {
    this.width = positiveDimension(options.width, DEFAULT_VIEW_WIDTH);
    this.height = positiveDimension(options.height, DEFAULT_VIEW_HEIGHT);
    this.followZoomDegrees = finitePositive(options.followZoomDegrees) ?? DEFAULT_FOLLOW_ZOOM_DEGREES;
    this.maxPxPerDegree = Math.min(finitePositive(options.maxPxPerDegree) ?? MAX_PX_PER_DEGREE, MAX_PX_PER_DEGREE);
    this.layers = mergeLayers(this.layers, options.layers);

    const viewInput: MapViewInput = { ...(options.initialView ?? {}), ...(options.view ?? {}) };
    const position = sanitizePosition(options.position !== undefined ? options.position : options.initialPosition);
    const following = typeof options.following === 'boolean' ? options.following : true;
    const { min, max } = this.scaleRange();

    const explicitScale = finitePositive(viewInput.pxPerDegree);
    const explicitLat = finiteInRange(viewInput.centerLat, -90, 90);
    const explicitLonInput = typeof viewInput.centerLon === 'number' && Number.isFinite(viewInput.centerLon) ? viewInput.centerLon : null;

    let centerLat = explicitLat ?? (position ? position.latitude : 0);
    let centerLon = explicitLonInput !== null ? normalizeLongitude(explicitLonInput) : position ? position.longitude : 0;

    if (position && following) {
      centerLat = position.latitude;
      centerLon = position.longitude;
    }

    let scale: number;
    if (explicitScale !== null) scale = clamp(explicitScale, min, max);
    else if (position) scale = this.followScale();
    else scale = min;

    this.position = position;
    this.following = following;
    this.centerLat = clamp(centerLat, -90, 90);
    this.centerLon = normalizeLongitude(centerLon);
    this.pxPerDegree = clamp(scale, min, max);
  }

  // ---------------------------------------------------------------- 只读查询

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getView(): MapView {
    return {
      centerLat: this.centerLat,
      centerLon: this.centerLon,
      pxPerDegree: this.pxPerDegree,
      width: this.width,
      height: this.height,
    };
  }

  getPosition(): MapPosition | null {
    return this.position ? { ...this.position } : null;
  }

  isFollowing(): boolean {
    return this.following;
  }

  getLayers(): MapLayers {
    return { ...this.layers };
  }

  getScaleRange(): MapScaleRange {
    return this.scaleRange();
  }

  getFollowScale(): number {
    return this.followScale();
  }

  getSnapshot(): MapSnapshot {
    const view = this.getView();
    return {
      view,
      position: this.getPosition(),
      following: this.following,
      layers: this.getLayers(),
      bounds: viewBounds(view),
      scaleRange: this.scaleRange(),
      followScale: this.followScale(),
    };
  }

  /**
   * 自机的屏幕投影与精度圈半径；无位置时返回 null。
   * 用于渲染和测试“位置更新不改变缩放/平移”的几何结果。
   */
  getOwnshipProjection(): OwnshipProjection | null {
    if (!this.position) return null;
    const view = this.getView();
    const point = projectPoint(this.position.latitude, this.position.longitude, view);
    return {
      x: point.x,
      y: point.y,
      accuracy: accuracyCirclePx(this.position.accuracyM ?? 0, this.position.latitude, view.pxPerDegree),
      onScreen: point.x >= 0 && point.x <= view.width && point.y >= 0 && point.y <= view.height,
    };
  }

  // ---------------------------------------------------------------- 变更操作

  /**
   * 更新自机位置。返回 true 表示输入有效并已采用；false 表示输入非法（NaN、纬度越界、
   * 类型错误等），此时按“无定位”处理：清空位置并恢复 following，不抛异常。
   * 位置为 null/undefined 也等价于清空，返回 false。
   *
   * 垂直/航向/精度字段每次都会整体替换：只传 latitude/longitude 会清掉上一帧的
   * trackDeg/headingDeg/accuracyM，调用方应传入完整的位置对象。
   */
  setPosition(input: PositionInput): boolean {
    if (this.destroyed) return false;
    const next = sanitizePosition(input);
    if (!next) {
      this.clearPositionInternal();
      return false;
    }
    const hadPosition = this.position !== null;
    this.position = next;
    if (!hadPosition) {
      // 首次有效定位：回到自机并至少放大到默认跟随视野；用户若已手动放大得更近则保留。
      this.following = true;
      this.centerLat = next.latitude;
      this.centerLon = next.longitude;
      this.pxPerDegree = Math.max(this.pxPerDegree, this.followScale());
    } else if (this.following) {
      // 仅移动中心；pxPerDegree 一律不动，用户的缩放得以保留。
      this.centerLat = next.latitude;
      this.centerLon = next.longitude;
    }
    return true;
  }

  /** 清空自机位置（无位置占位）；视图中心/缩放保持不变，恢复 following 以便下次定位跟随。 */
  clearPosition(): void {
    if (this.destroyed) return;
    this.clearPositionInternal();
  }

  /**
   * 回到自机：恢复 following、居中自机；若当前缩放小于默认跟随视野则拉近到该视野，
   * 否则保留用户已有的放大倍率。无位置或已销毁时不做任何事并返回 false。
   */
  recenter(): boolean {
    if (this.destroyed || !this.position) return false;
    this.following = true;
    this.centerLat = this.position.latitude;
    this.centerLon = this.position.longitude;
    const followScale = this.followScale();
    if (this.pxPerDegree < followScale) this.pxPerDegree = followScale;
    return true;
  }

  /**
   * 按屏幕像素平移地图内容（模拟拖拽：dx>0 表示手指/鼠标向右拖动，地图内容右移，
   * 视图中心向西移动）。会关闭 following。无效或零位移返回 false。
   */
  panBy(dxPx: number, dyPx: number): boolean {
    if (this.destroyed) return false;
    if (!Number.isFinite(dxPx) || !Number.isFinite(dyPx)) return false;
    if (dxPx === 0 && dyPx === 0) return false;
    const prevLat = this.centerLat;
    const prevLon = this.centerLon;
    const prevFollowing = this.following;
    this.centerLon = normalizeLongitude(this.centerLon - dxPx / this.pxPerDegree);
    this.centerLat = clamp(this.centerLat + dyPx / this.pxPerDegree, -90, 90);
    this.following = false;
    return this.centerLat !== prevLat || this.centerLon !== prevLon || prevFollowing !== false;
  }

  /**
   * 以锚点 (anchorX, anchorY) 为不动点缩放 factor 倍（相对屏幕左上角，单位 px）。
   * 锚点缺省为视口中心。following 且存在自机时改为以自机为不动点并保持居中。
   * 不改变 following；超出缩放范围/无效输入返回 false。
   */
  zoomAt(factor: number, anchorX?: number, anchorY?: number): boolean {
    if (this.destroyed) return false;
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return false;
    const ax = anchorX === undefined ? this.width / 2 : anchorX;
    const ay = anchorY === undefined ? this.height / 2 : anchorY;
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) return false;

    const { min, max } = this.scaleRange();
    const oldScale = this.pxPerDegree;
    const newScale = clamp(oldScale * factor, min, max);
    if (newScale === oldScale) return false;

    if (this.following && this.position) {
      this.pxPerDegree = newScale;
      this.centerLat = this.position.latitude;
      this.centerLon = this.position.longitude;
      return true;
    }

    const halfW = this.width / 2;
    const halfH = this.height / 2;
    // 锚点下的未环绕经度与纬度（缩放前）。
    const anchorLonUnwrapped = this.centerLon + (ax - halfW) / oldScale;
    const anchorLat = this.centerLat + (halfH - ay) / oldScale;
    // 缩放后保持同一地理点仍落在锚点像素上。
    this.centerLon = normalizeLongitude(anchorLonUnwrapped - (ax - halfW) / newScale);
    this.centerLat = clamp(anchorLat - (halfH - ay) / newScale, -90, 90);
    this.pxPerDegree = newScale;
    return true;
  }

  /** 以视口中心为锚点缩放。 */
  zoomBy(factor: number): boolean {
    return this.zoomAt(factor, this.width / 2, this.height / 2);
  }

  zoomIn(step = 1.6): boolean {
    return this.zoomBy(step);
  }

  zoomOut(step = 1.6): boolean {
    return Number.isFinite(step) && step > 0 ? this.zoomBy(1 / step) : false;
  }

  /** 更新视口尺寸（容器 ResizeObserver 调用）。保持当前中心与缩放（缩放仅按新范围夹取）。 */
  setSize(width: number, height: number): boolean {
    if (this.destroyed) return false;
    if (typeof width !== 'number' || typeof height !== 'number') return false;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
    if (width === this.width && height === this.height) return false;
    this.width = width;
    this.height = height;
    const { min, max } = this.scaleRange();
    this.pxPerDegree = clamp(this.pxPerDegree, min, max);
    if (this.following && this.position) {
      this.centerLat = this.position.latitude;
      this.centerLon = this.position.longitude;
    }
    return true;
  }

  /** 切换图层显示；只接受布尔值，返回是否有实际变化。 */
  setLayers(patch: Partial<MapLayers> | null | undefined): boolean {
    if (this.destroyed || !patch || typeof patch !== 'object') return false;
    const merged = mergeLayers(this.layers, patch);
    const changed =
      merged.accuracy !== this.layers.accuracy ||
      merged.track !== this.layers.track ||
      merged.heading !== this.layers.heading ||
      merged.graticule !== this.layers.graticule;
    this.layers = merged;
    return changed;
  }

  /** 销毁模型：之后的变更方法全部返回 false / 无操作；只读查询仍返回最后状态。 */
  destroy(): void {
    this.destroyed = true;
  }

  // ---------------------------------------------------------------- 内部辅助

  private clearPositionInternal(): void {
    this.position = null;
    this.following = true;
  }

  private scaleRange(): MapScaleRange {
    const min = fitWorldScale(this.width, this.height);
    const max = Math.max(min, Math.min(this.maxPxPerDegree, MAX_PX_PER_DEGREE));
    return { min, max };
  }

  private followScale(): number {
    const { min, max } = this.scaleRange();
    return clamp(this.width / this.followZoomDegrees, min, max);
  }
}
