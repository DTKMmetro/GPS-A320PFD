/**
 * OfflineMap：纯本地离线矢量地图组件（SVG，非导航级）。
 *
 * 用法：
 *   const map = new OfflineMap(container, { position: { latitude: 23.1291, longitude: 113.2644, accuracyM: 12 } });
 *   map.setPosition({ latitude: 23.13, longitude: 113.27, accuracyM: 15, trackDeg: 72, headingDeg: 68 });
 *   map.destroy();
 *
 * 设计要点：
 * - 矢量底图来自 world-atlas/countries-50m.json（构建时打入 JS），不请求在线底图/字体/图标。
 * - 可选的离线卫星瓦片底图：自动发现本地 `map-tiles/eox2025/manifest.json`，只读取本地/同源
 *   瓦片文件（不请求在线 EOX 或其他外网）；manifest 缺失/无效时静默回退纯矢量底图。
 * - 国家轮廓只编译一次并以“经度/度”坐标保存；平移/缩放只更新每个世界副本的 transform，
 *   拖拽时不会重建 756 KB 底图的 path 字符串。
 * - 图层自下而上：矢量海洋渐变 + 陆地填充（base SVG）→ 卫星瓦片（单个 canvas）→
 *   国界/海岸线描边 + 经纬网 + 自机/精度/航迹/航向（overlay SVG）→ 占位/控件/读数（HTML）。
 * - 自机、精度圈、航迹/航向箭头在屏幕像素空间绘制，尺寸不随缩放膨胀。
 * - 样式位于同目录 map.css，由本模块 import；所有类名与 data-testid 以 gps-map / map- 为前缀。
 * - 不修改主界面标题；标题由调用方负责。模块不触碰全局 CSS。
 */

import './map.css';
import {
  bearingToVector,
  formatBearing,
  formatLatitude,
  formatLongitude,
  type MapPosition,
  type PositionInput,
} from './geo';
import { MapModel, type MapLayers, type MapModelOptions, type MapSnapshot } from './model';
import {
  buildGraticule,
  clamp,
  DEFAULT_ZOOM_STEP,
  formatViewRange,
  graticulePath,
  rangePrecisionForScale,
  type MapView,
} from './projection';
import { MAP_TEST_IDS } from './selectors';
import {
  appendSatelliteAttribution,
  clampSatelliteDpr,
  mercatorYFraction,
  parseSatelliteManifest,
  planSatelliteDraw,
  resolveSatelliteManifestUrl,
  resolveTileUrl,
  satellitePlaceholderUrlSet,
  satelliteStripCount,
  SATELLITE_TILE_CACHE_LIMIT,
  type SatelliteDrawGroup,
  type SatelliteManifest,
  type SatelliteTilePlacement,
} from './satellite';
import { WORLD_PATHS, WORLD_SOURCE } from './world';

export { MAP_TEST_IDS } from './selectors';

export interface OfflineMapOptions extends MapModelOptions {
  /** 根元素 aria-label；默认“离线矢量地图（非导航级）”。 */
  ariaLabel?: string;
  /** 是否响应滚轮 / 触控板缩放，默认 true。 */
  wheelZoom?: boolean;
  /** 是否响应双击地图回到自机（恢复跟随并居中），默认 true。 */
  doubleClickRecenter?: boolean;
  /** 画布聚焦时是否响应方向键、+/-、Home/0，默认 true。 */
  keyboardNavigation?: boolean;
  /**
   * 本地卫星瓦片 manifest URL。
   * - 省略（undefined）：自动发现相对 `document.baseURI` 的 `map-tiles/eox2025/manifest.json`
   *   （兼容 Vite base './' 与 --base 子路径部署）；
   * - `null` 或空字符串：禁用卫星图层，只用矢量底图；
   * - 字符串：覆盖清单地址（相对 baseURI 或同源绝对 URL；跨源地址被拒绝，不会请求外网）。
   */
  satelliteManifestUrl?: string | null;
  /**
   * 放置坐标/范围和底图署名信息的宿主。省略时保持旧行为（读数叠在地图
   * 底部、署名在组件根元素内）；主应用把它指向页面最底部的地图信息栏。
   */
  infoHost?: HTMLElement | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_ARIA_LABEL = '离线矢量地图（非导航级）';
const WORLD_STROKE_PX = 0.75;
const MAX_WORLD_COPIES = 16;
const HEADING_VECTOR_PX = 36;
const TRACK_VECTOR_PX = 48;
const VECTOR_START_OFFSET_PX = 9;
const VECTOR_ARROW_LENGTH_PX = 8;
const VECTOR_ARROW_HALF_WIDTH_PX = 3.6;
const MAX_ACCURACY_RENDER_PX = 1_000_000;
const KEY_PAN_STEP_PX = 48;
const KEY_SHIFT_STEP_PX = 160;
const WHEEL_ZOOM_RATE = 0.0015;
const WORLD_FILL_A = '#0d2637';
const WORLD_FILL_B = '#0f2b3d';
const WORLD_STROKE = '#2b5a72';
const ATTRIBUTION_TEXT = `底图：${WORLD_SOURCE.attribution} · 仅作位置参考，非导航地图`;
const HELP_TEXT =
  '离线矢量地图，非导航级。操作：拖拽平移；滚轮或加号、减号按钮缩放；双击（触屏双击）地图回到自机；画布聚焦后可用方向键平移、Shift 加方向键快速平移、加号或减号缩放、Home 或 0 回到自机。';

type SvgTag = 'svg' | 'g' | 'path' | 'ellipse' | 'circle' | 'line' | 'polygon';

function svgEl<K extends SvgTag>(tag: K, attributes: Record<string, string> = {}): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

/** 把数字格式化为 SVG 属性字符串，避免指数形式与 -0。 */
function svgNumber(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) return '0';
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return String(rounded === 0 ? 0 : rounded);
}

function setAttrIfChanged(element: Element, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

function setDisplayIfChanged(element: Element, value: string): void {
  if ((element as HTMLElement | SVGElement).style.display !== value) {
    (element as HTMLElement | SVGElement).style.display = value;
  }
}

function html<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, testId?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (testId) node.setAttribute('data-testid', testId);
  return node;
}

/** 调用方是否显式指定了初始缩放（决定首次量到真实容器尺寸时是否要按 followScale 校正）。 */
function hasExplicitInitialScale(options: OfflineMapOptions): boolean {
  for (const view of [options.initialView, options.view]) {
    const scale = view?.pxPerDegree;
    if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0) return true;
  }
  return false;
}

interface MapDom {
  root: HTMLDivElement;
  stage: HTMLDivElement;
  /** 底图 SVG：海洋渐变 + 陆地填色（在世界最底层）。 */
  baseSvg: SVGSVGElement;
  /** 卫星瓦片 canvas（在 base SVG 之上、overlay SVG 之下；单元素，非每瓦片一个 DOM）。 */
  satellite: HTMLCanvasElement;
  /** overlay SVG：国界/海岸线描边、经纬网、自机/精度/航迹/航向（始终置顶）。 */
  overlaySvg: SVGSVGElement;
  fillLayer: SVGGElement;
  worldLayer: SVGGElement;
  graticule: SVGPathElement;
  accuracy: SVGEllipseElement;
  headingGroup: SVGGElement;
  headingLine: SVGLineElement;
  headingHead: SVGPolygonElement;
  trackGroup: SVGGElement;
  trackLine: SVGLineElement;
  trackHead: SVGPolygonElement;
  ownship: SVGGElement;
  ownshipGlyph: SVGPathElement;
  placeholder: HTMLDivElement;
  controls: HTMLDivElement;
  zoomIn: HTMLButtonElement;
  zoomOut: HTMLButtonElement;
  readout: HTMLDivElement;
  coords: HTMLSpanElement;
  motion: HTMLSpanElement;
  range: HTMLSpanElement;
  attribution: HTMLParagraphElement;
  status: HTMLSpanElement;
}

interface PinchState {
  distance: number;
  centerX: number;
  centerY: number;
}

type SatelliteStatus = 'disabled' | 'loading' | 'unavailable' | 'ready';

interface SatelliteTileEntry {
  image: HTMLImageElement;
  status: 'loading' | 'loaded' | 'error';
  lastUsed: number;
}

interface SatelliteDrawResult {
  /** 当前视野需要绘制至少一张非占位卫星瓦片（即使仍在加载）。 */
  planned: boolean;
  /** 本次至少有一张已加载瓦片真正画到了 canvas 上。 */
  painted: boolean;
}

let instanceCounter = 0;

export class OfflineMap {
  /** 组件根元素（已追加到构造时传入的容器）。 */
  readonly element: HTMLDivElement;

  private readonly dom: MapDom;
  private readonly model: MapModel;
  private readonly options: { wheelZoom: boolean; doubleClickRecenter: boolean; keyboardNavigation: boolean };
  private readonly infoHost: HTMLElement | null;
  private readonly cleanupFns: Array<() => void> = [];
  private readonly worldCopies = new Map<number, SVGGElement>();
  private readonly fillCopies = new Map<number, SVGGElement>();
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private readonly satelliteCache = new Map<string, SatelliteTileEntry>();
  private readonly satelliteFailed = new Set<string>();
  private satellitePlaceholderUrls: Set<string> = new Set();
  private satelliteManifest: SatelliteManifest | null = null;
  private satelliteManifestUrl: string | null = null;
  private satelliteStatus: SatelliteStatus = 'disabled';
  private satelliteAbort: AbortController | null = null;
  private satelliteFrame = 0;
  /** Scene signature for the last full world/satellite paint. */
  private lastSceneKey = '';
  private pinch: PinchState | null = null;
  /** Multi-touch/鼠标双击由 dblclick 处理；触屏双击单独识别，保证 WebView 下也能回到自机。 */
  private tapDown: { pointerId: number; x: number; y: number; time: number } | null = null;
  private lastTap: { x: number; y: number; time: number } | null = null;
  private dragging = false;
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;
  private announcedHasPosition: boolean | null = null;
  private pendingInitialFollowScale = false;

  constructor(container: HTMLElement, options: OfflineMapOptions = {}) {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      throw new Error('OfflineMap 需要浏览器 DOM 环境（document / window 不可用）。');
    }
    if (!container || typeof container.appendChild !== 'function') {
      throw new Error('OfflineMap 需要一个有效的容器元素。');
    }
    this.options = {
      wheelZoom: options.wheelZoom !== false,
      doubleClickRecenter: options.doubleClickRecenter !== false,
      keyboardNavigation: options.keyboardNavigation !== false,
    };
    this.infoHost = options.infoHost ?? null;
    const helpId = `gps-map-help-${++instanceCounter}`;
    this.dom = this.buildDom(options.ariaLabel ?? DEFAULT_ARIA_LABEL, helpId);
    if (this.infoHost) {
      // Put the coordinate/range readout and attribution at the requested host
      // (the app footer); custom properties on the map root no longer apply,
      // so the app CSS styles these classes directly at the bottom of the page.
      this.infoHost.append(this.dom.readout, this.dom.attribution);
    }
    this.element = this.dom.root;
    container.appendChild(this.element);

    // 先量测真实容器再创建模型：初始跟随视野的 followScale 按实际宽度计算，
    // 而不是按默认 360px。容器初始为 0×0（隐藏/尚未布局）时，等首次量到尺寸再校正。
    const measured = this.measure();
    this.model = new MapModel({
      ...options,
      width: measured ? measured.width : options.width,
      height: measured ? measured.height : options.height,
    });
    this.pendingInitialFollowScale = measured === null && !hasExplicitInitialScale(options);
    this.initSatellite(options.satelliteManifestUrl);
    this.bindEvents();
    this.setupResizeObserver();
    this.render();
  }

  // ------------------------------------------------------------ 公开 API

  /**
   * 更新自机位置。返回 true 表示输入有效；false 表示非法输入（按“无定位”处理并显示占位）。
   * 每次调用都会整体替换 accuracyM / trackDeg / headingDeg，未传即视为未知。
   */
  setPosition(input: PositionInput): boolean {
    if (this.destroyed) return false;
    const accepted = this.model.setPosition(input);
    this.render();
    return accepted;
  }

  /** 清空自机位置并显示占位；视图中心/缩放不变，重新获得定位后自动回到自机。 */
  clearPosition(): void {
    if (this.destroyed) return;
    this.model.clearPosition();
    this.render();
  }

  /** 回到自机：恢复跟随并居中；若当前视野比默认跟随视野更远则拉近，否则保留用户缩放。无定位返回 false。 */
  recenter(): boolean {
    if (this.destroyed) return false;
    if (!this.model.recenter()) return false;
    this.render();
    return true;
  }

  /** 放大一级（×1.6）。 */
  zoomIn(): boolean {
    if (this.destroyed) return false;
    const changed = this.model.zoomIn(DEFAULT_ZOOM_STEP);
    if (changed) this.render();
    return changed;
  }

  /** 缩小一级（÷1.6）。 */
  zoomOut(): boolean {
    if (this.destroyed) return false;
    const changed = this.model.zoomOut(DEFAULT_ZOOM_STEP);
    if (changed) this.render();
    return changed;
  }

  /** 以视口中心为锚点按任意倍率缩放（>1 放大，<1 缩小）。 */
  zoomBy(factor: number): boolean {
    if (this.destroyed) return false;
    const changed = this.model.zoomBy(factor);
    if (changed) this.render();
    return changed;
  }

  /** 以画布内某像素点为锚点缩放；following 且有自机时改为以自机为锚点。 */
  zoomAt(factor: number, anchorX?: number, anchorY?: number): boolean {
    if (this.destroyed) return false;
    const changed = this.model.zoomAt(factor, anchorX, anchorY);
    if (changed) this.render();
    return changed;
  }

  /** 以屏幕像素平移地图内容（dx>0 向右拖）。会退出跟随；零位移返回 false。 */
  panBy(dxPx: number, dyPx: number): boolean {
    if (this.destroyed) return false;
    const changed = this.model.panBy(dxPx, dyPx);
    if (changed) this.render();
    return changed;
  }

  /** 显示/隐藏精度圈、航迹、航向、经纬网。 */
  setLayers(patch: Partial<MapLayers>): boolean {
    if (this.destroyed) return false;
    const changed = this.model.setLayers(patch);
    if (changed) this.render();
    return changed;
  }

  /** 重新量测容器尺寸并重绘（一般由 ResizeObserver 自动调用）。 */
  resize(): void {
    if (this.destroyed) return;
    const size = this.measure();
    if (!size) return;
    const changed = this.model.setSize(size.width, size.height);
    if (this.pendingInitialFollowScale) {
      // 容器从隐藏变为可见：若此时正跟随自机（且调用方没指定初始缩放），
      // 按真实宽度重新套用默认跟随视野；用户已放大的更近倍率仍由 recenter 保留。
      this.pendingInitialFollowScale = false;
      if (this.model.getPosition() !== null && this.model.isFollowing()) this.model.recenter();
      this.render();
      return;
    }
    if (changed) this.render();
  }

  /** 当前状态深拷贝快照（视图、位置、跟随、图层、范围、缩放上下限）。 */
  getState(): MapSnapshot {
    return this.model.getSnapshot();
  }

  getPosition(): MapPosition | null {
    return this.model.getPosition();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  /** 移除监听、ResizeObserver 与 DOM；可重复调用。销毁后所有方法为空操作（读方法仍返回最后状态）。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.disposeSatellite();
    this.cancelGestures();
    for (const cleanup of this.cleanupFns.splice(0)) {
      try {
        cleanup();
      } catch {
        /* 忽略清理异常：销毁流程必须完成 */
      }
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.worldCopies.clear();
    this.fillCopies.clear();
    this.model.destroy();
    // When an external info host is used these two nodes do not live under the
    // map root, so remove them explicitly; otherwise this is a harmless no-op.
    for (const node of [this.dom.readout, this.dom.attribution]) {
      if (node.parentNode) node.parentNode.removeChild(node);
    }
    const parent = this.dom.root.parentNode;
    if (parent) parent.removeChild(this.dom.root);
  }

  // ------------------------------------------------------------ DOM 构建

  private buildDom(ariaLabel: string, helpId: string): MapDom {
    const root = html('div', 'gps-map', MAP_TEST_IDS.root);
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', ariaLabel);
    root.setAttribute('data-offline', 'true');
    root.setAttribute('data-has-position', 'false');
    root.setAttribute('data-following', 'true');

    const help = html('p', 'gps-map__sr', MAP_TEST_IDS.instructions);
    help.id = helpId;
    help.textContent = HELP_TEXT;

    const stage = html('div', 'gps-map__stage', MAP_TEST_IDS.stage);
    stage.tabIndex = 0;
    stage.setAttribute('role', 'group');
    stage.setAttribute('aria-label', '地图画布');
    stage.setAttribute('aria-describedby', helpId);

    // 最底层：矢量海洋渐变 + 陆地填色（卫星影像会盖在它上面；无影像处它自然透出）。
    const baseSvg = svgEl('svg', {
      class: 'gps-map__svg gps-map__svg--base',
      'data-testid': MAP_TEST_IDS.svg,
      'aria-hidden': 'true',
      focusable: 'false',
      preserveAspectRatio: 'none',
      viewBox: '0 0 360 240',
    });
    const fillLayer = svgEl('g', {
      class: 'gps-map__layer gps-map__layer--world-fill',
      'data-testid': MAP_TEST_IDS.worldFill,
      'aria-hidden': 'true',
    });
    baseSvg.append(fillLayer);

    // 中间层：单个 canvas 承载所有可见卫星瓦片（不按瓦片创建 DOM；无影像时隐藏且不占位）。
    const satellite = document.createElement('canvas');
    satellite.className = 'gps-map__satellite';
    satellite.setAttribute('data-testid', MAP_TEST_IDS.satellite);
    satellite.setAttribute('aria-hidden', 'true');
    satellite.hidden = true;

    // 顶层 SVG：国界/海岸线描边、经纬网、自机/精度/航迹/航向，始终覆盖在卫星影像之上。
    const overlaySvg = svgEl('svg', {
      class: 'gps-map__svg gps-map__svg--overlay',
      'data-testid': MAP_TEST_IDS.overlaySvg,
      'aria-hidden': 'true',
      focusable: 'false',
      preserveAspectRatio: 'none',
      viewBox: '0 0 360 240',
    });
    const worldLayer = svgEl('g', { class: 'gps-map__layer gps-map__layer--world', 'data-testid': MAP_TEST_IDS.world, 'aria-hidden': 'true' });
    const graticule = svgEl('path', {
      class: 'gps-map__graticule',
      'data-testid': MAP_TEST_IDS.graticule,
      'aria-hidden': 'true',
      fill: 'none',
    });
    const overlayLayer = svgEl('g', { class: 'gps-map__layer gps-map__layer--overlays', 'aria-hidden': 'true' });

    const accuracy = svgEl('ellipse', {
      class: 'gps-map__accuracy',
      'data-testid': MAP_TEST_IDS.accuracy,
      cx: '0',
      cy: '0',
      rx: '0',
      ry: '0',
    });
    accuracy.style.display = 'none';

    const headingGroup = svgEl('g', { class: 'gps-map__vector gps-map__vector--heading', 'data-testid': MAP_TEST_IDS.heading });
    const headingLine = svgEl('line', { x1: '0', y1: '0', x2: '0', y2: '0' });
    const headingHead = svgEl('polygon', { points: '0,0 0,0 0,0' });
    headingGroup.append(headingLine, headingHead);
    headingGroup.style.display = 'none';

    const trackGroup = svgEl('g', { class: 'gps-map__vector gps-map__vector--track', 'data-testid': MAP_TEST_IDS.track });
    const trackLine = svgEl('line', { x1: '0', y1: '0', x2: '0', y2: '0' });
    const trackHead = svgEl('polygon', { points: '0,0 0,0 0,0' });
    trackGroup.append(trackLine, trackHead);
    trackGroup.style.display = 'none';

    const ownship = svgEl('g', { class: 'gps-map__ownship', 'data-testid': MAP_TEST_IDS.ownship, 'data-orientation': 'none' });
    ownship.append(
      svgEl('circle', { class: 'gps-map__ownship-halo', cx: '0', cy: '0', r: '15' }),
      svgEl('circle', { class: 'gps-map__ownship-ring', cx: '0', cy: '0', r: '6.5' }),
      svgEl('path', { class: 'gps-map__ownship-glyph', d: 'M0 -11 L6.2 7 L0 4.3 L-6.2 7 Z' }),
      svgEl('circle', { class: 'gps-map__ownship-dot', cx: '0', cy: '0', r: '2.1' }),
    );
    const ownshipGlyph = ownship.querySelector<SVGPathElement>('.gps-map__ownship-glyph') as SVGPathElement;
    ownship.style.display = 'none';

    overlayLayer.append(accuracy, headingGroup, trackGroup, ownship);
    overlaySvg.append(worldLayer, graticule, overlayLayer);

    const placeholder = html('div', 'gps-map__placeholder', MAP_TEST_IDS.placeholder);
    placeholder.setAttribute('role', 'status');
    const placeholderIcon = svgEl('svg', {
      class: 'gps-map__placeholder-icon',
      viewBox: '0 0 48 48',
      'aria-hidden': 'true',
      focusable: 'false',
    });
    placeholderIcon.append(
      svgEl('circle', { cx: '24', cy: '24', r: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-dasharray': '3 5' }),
      svgEl('circle', { cx: '24', cy: '24', r: '8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', opacity: '0.8' }),
      svgEl('path', { d: 'M24 2V12M24 36V46M2 24H12M36 24H46', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round' }),
      svgEl('circle', { cx: '24', cy: '24', r: '2.6', fill: 'currentColor' }),
    );
    const placeholderTitle = html('strong', 'gps-map__placeholder-title');
    placeholderTitle.textContent = '等待 GPS 位置…';
    const placeholderNote = html('span', 'gps-map__placeholder-note');
    placeholderNote.textContent = '无有效定位时仅显示离线世界轮廓；获得定位后显示自机、精度范围与方向。';
    placeholder.append(placeholderIcon, placeholderTitle, placeholderNote);

    const badge = html('div', 'gps-map__badge', MAP_TEST_IDS.badge);
    badge.setAttribute('title', '底图与控件全部打包在本地，不请求在线瓦片、字体或图标');
    const badgeDot = html('span', 'gps-map__badge-dot');
    badgeDot.setAttribute('aria-hidden', 'true');
    const badgeText = html('span');
    badgeText.textContent = '离线底图';
    badge.append(badgeDot, badgeText);

    const makeZoomButton = (testId: string, action: string, label: string, title: string, symbol: string): HTMLButtonElement => {
      const button = html('button', 'gps-map__btn gps-map__btn--zoom', testId);
      button.type = 'button';
      button.setAttribute('data-map-action', action);
      button.setAttribute('aria-label', label);
      button.setAttribute('title', title);
      const glyph = html('span');
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = symbol;
      button.appendChild(glyph);
      return button;
    };

    const controls = html('div', 'gps-map__controls', MAP_TEST_IDS.controls);
    controls.setAttribute('data-map-controls', 'true');
    const zoomGroup = html('div', 'gps-map__zoom');
    zoomGroup.setAttribute('role', 'group');
    zoomGroup.setAttribute('aria-label', '地图缩放');
    const zoomIn = makeZoomButton(MAP_TEST_IDS.zoomIn, 'zoom-in', '放大地图', '放大地图（+）', '+');
    const zoomOut = makeZoomButton(MAP_TEST_IDS.zoomOut, 'zoom-out', '缩小地图', '缩小地图（−）', '−');
    zoomGroup.append(zoomIn, zoomOut);

    controls.append(zoomGroup);

    const readout = html('div', 'gps-map__readout', MAP_TEST_IDS.readout);
    const coordsItem = html('span', 'gps-map__readout-item');
    const coordsLabel = html('span', 'gps-map__readout-label');
    coordsLabel.textContent = '自机';
    const coords = html('span', undefined, MAP_TEST_IDS.coords);
    coords.textContent = '无定位';
    coordsItem.append(coordsLabel, coords);

    const motion = html('span', 'gps-map__readout-item', MAP_TEST_IDS.motion);
    motion.hidden = true;

    const rangeItem = html('span', 'gps-map__readout-item gps-map__readout-item--range');
    const rangeLabel = html('span', 'gps-map__readout-label');
    rangeLabel.textContent = '范围';
    const range = html('span', undefined, MAP_TEST_IDS.range);
    range.textContent = '—';
    rangeItem.append(rangeLabel, range);
    readout.append(coordsItem, motion, rangeItem);

    const attribution = html('p', 'gps-map__attribution', MAP_TEST_IDS.attribution);
    attribution.textContent = ATTRIBUTION_TEXT;
    attribution.setAttribute('title', '数据来源与许可详见 docs/map.md；本地图不是导航级地图，不可用于真实导航或飞行。');

    const status = html('span', 'gps-map__sr', MAP_TEST_IDS.status);
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    stage.append(baseSvg, satellite, overlaySvg, placeholder, badge, controls, readout);
    root.append(help, stage, attribution, status);

    return {
      root,
      stage,
      baseSvg,
      satellite,
      overlaySvg,
      fillLayer,
      worldLayer,
      graticule,
      accuracy,
      headingGroup,
      headingLine,
      headingHead,
      trackGroup,
      trackLine,
      trackHead,
      ownship,
      ownshipGlyph,
      placeholder,
      controls,
      zoomIn,
      zoomOut,
      readout,
      coords,
      motion,
      range,
      attribution,
      status,
    };
  }

  // ------------------------------------------------------------ 事件绑定

  private listen(target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions): void {
    target.addEventListener(type, handler, options);
    this.cleanupFns.push(() => target.removeEventListener(type, handler, options));
  }

  private bindEvents(): void {
    const { stage, zoomIn, zoomOut } = this.dom;
    this.listen(stage, 'pointerdown', (event) => this.onPointerDown(event as PointerEvent));
    this.listen(stage, 'pointermove', (event) => this.onPointerMove(event as PointerEvent));
    this.listen(stage, 'pointerup', (event) => this.onPointerUp(event as PointerEvent));
    this.listen(stage, 'pointercancel', (event) => {
      this.tapDown = null;
      this.lastTap = null;
      this.endPointer((event as PointerEvent).pointerId, true);
    });
    this.listen(stage, 'lostpointercapture', (event) => this.onLostCapture(event as PointerEvent));
    this.listen(stage, 'wheel', (event) => this.onWheel(event as WheelEvent), { passive: false });
    this.listen(stage, 'dblclick', (event) => this.onDoubleClick(event as MouseEvent));
    this.listen(stage, 'keydown', (event) => this.onKeyDown(event as KeyboardEvent));
    this.listen(stage, 'dragstart', (event) => event.preventDefault());

    this.listen(zoomIn, 'click', () => {
      this.zoomIn();
    });
    this.listen(zoomOut, 'click', () => {
      this.zoomOut();
    });
    this.listen(window, 'blur', () => this.cancelGestures());
  }

  private setupResizeObserver(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.dom.stage);
    }
    // 兜底：ResizeObserver 不可用、显示缩放变化或部分浏览器遗漏尺寸变化时仍能重绘。
    this.listen(window, 'resize', () => this.resize(), { passive: true });
  }

  private measure(): { width: number; height: number } | null {
    const rect = this.dom.stage.getBoundingClientRect();
    const width = Math.round(rect.width * 100) / 100;
    const height = Math.round(rect.height * 100) / 100;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  }

  /** 事件是否来自地图控件（按钮区不参与拖拽/滚轮/双击）。 */
  private isControlTarget(target: EventTarget | null): boolean {
    if (target === null || typeof Element === 'undefined' || !(target instanceof Element)) return false;
    return target.closest('[data-map-controls]') !== null;
  }

  private localPoint(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.dom.stage.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  private onPointerDown(event: PointerEvent): void {
    if (this.destroyed) return;
    if (event.pointerType !== 'touch' && event.button !== 0) return;
    if (this.isControlTarget(event.target)) {
      this.tapDown = null;
      this.lastTap = null;
      return;
    }
    if (this.pointers.size > 0) {
      // A second finger means this gesture is a pinch, not a tap.
      this.tapDown = null;
      this.lastTap = null;
    }
    if (this.pointers.size === 0) {
      this.tapDown =
        event.pointerType === 'touch'
          ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp }
          : null;
    }
    event.preventDefault();
    try {
      this.dom.stage.setPointerCapture(event.pointerId);
    } catch {
      /* 合成事件或环境不支持指针捕获时仍然支持单指拖拽 */
    }
    this.pointers.set(event.pointerId, this.localPoint(event.clientX, event.clientY));
    this.dragging = true;
    this.dom.stage.classList.add('is-dragging');
    this.pinch = this.computePinch();
    try {
      this.dom.stage.focus({ preventScroll: true });
    } catch {
      /* 忽略：老环境可能不支持 focus options */
    }
  }

  private onPointerMove(event: PointerEvent): void {
    if (this.destroyed) return;
    const previous = this.pointers.get(event.pointerId);
    if (!previous) return;
    const next = this.localPoint(event.clientX, event.clientY);
    this.pointers.set(event.pointerId, next);

    if (this.pointers.size === 1) {
      this.pinch = null;
      const dx = next.x - previous.x;
      const dy = next.y - previous.y;
      if (dx !== 0 || dy !== 0) this.panBy(dx, dy);
      return;
    }

    const current = this.computePinch();
    const previousPinch = this.pinch;
    this.pinch = current;
    if (!current || !previousPinch) return;
    const dx = current.centerX - previousPinch.centerX;
    const dy = current.centerY - previousPinch.centerY;
    if (dx !== 0 || dy !== 0) this.panBy(dx, dy);
    if (previousPinch.distance > 0.01 && current.distance > 0.01) {
      const factor = current.distance / previousPinch.distance;
      if (Number.isFinite(factor) && Math.abs(factor - 1) > 0.0005) {
        this.zoomAt(factor, current.centerX, current.centerY);
      }
    }
  }

  private onPointerUp(event: PointerEvent): void {
    const tap = this.tapDown;
    this.tapDown = null;
    this.endPointer(event.pointerId, true);
    if (!tap || tap.pointerId !== event.pointerId || this.pointers.size > 0) return;
    const dx = event.clientX - tap.x;
    const dy = event.clientY - tap.y;
    const dt = event.timeStamp - tap.time;
    // Treat only a short, nearly stationary touch as a tap; dragging never
    // counts.  Two taps within 420 ms and 28 px are a double-tap.
    if (Math.hypot(dx, dy) > 12 || dt < 0 || dt > 320) {
      this.lastTap = null;
      return;
    }
    const previous = this.lastTap;
    if (
      previous &&
      event.timeStamp - previous.time >= 0 &&
      event.timeStamp - previous.time <= 420 &&
      Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 28
    ) {
      this.lastTap = null;
      if (this.options.doubleClickRecenter) this.recenter();
      return;
    }
    this.lastTap = { x: event.clientX, y: event.clientY, time: event.timeStamp };
  }

  private onLostCapture(event: PointerEvent): void {
    this.tapDown = null;
    this.endPointer(event.pointerId, false);
  }

  private endPointer(pointerId: number, releaseCapture: boolean): void {
    if (!this.pointers.has(pointerId)) return;
    this.pointers.delete(pointerId);
    if (releaseCapture) {
      try {
        if (this.dom.stage.hasPointerCapture(pointerId)) this.dom.stage.releasePointerCapture(pointerId);
      } catch {
        /* 忽略 */
      }
    }
    this.pinch = this.computePinch();
    if (this.pointers.size === 0) {
      this.dragging = false;
      this.dom.stage.classList.remove('is-dragging');
    }
  }

  private computePinch(): PinchState | null {
    if (this.pointers.size < 2) return null;
    const iterator = this.pointers.values();
    const first = iterator.next();
    const second = iterator.next();
    if (first.done || second.done) return null;
    const a = first.value;
    const b = second.value;
    return {
      distance: Math.hypot(b.x - a.x, b.y - a.y),
      centerX: (a.x + b.x) / 2,
      centerY: (a.y + b.y) / 2,
    };
  }

  /** 取消所有进行中的手势（窗口失焦或销毁时）；不会改变视图状态。 */
  private cancelGestures(): void {
    for (const pointerId of this.pointers.keys()) {
      try {
        if (this.dom.stage.hasPointerCapture(pointerId)) this.dom.stage.releasePointerCapture(pointerId);
      } catch {
        /* 忽略 */
      }
    }
    this.pointers.clear();
    this.pinch = null;
    this.dragging = false;
    this.dom.stage.classList.remove('is-dragging');
  }

  private onWheel(event: WheelEvent): void {
    if (this.destroyed || !this.options.wheelZoom) return;
    if (this.isControlTarget(event.target)) return;
    const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1;
    const delta = event.deltaY * unit;
    if (!Number.isFinite(delta) || delta === 0) return;
    event.preventDefault();
    const factor = clamp(Math.exp(-delta * WHEEL_ZOOM_RATE), 0.25, 4);
    const point = this.localPoint(event.clientX, event.clientY);
    if (this.model.zoomAt(factor, point.x, point.y)) this.render();
  }

  private onDoubleClick(event: MouseEvent): void {
    if (this.destroyed || !this.options.doubleClickRecenter) return;
    if (this.isControlTarget(event.target)) return;
    event.preventDefault();
    this.recenter();
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (this.destroyed || !this.options.keyboardNavigation) return;
    if (event.defaultPrevented) return;
    if (event.target !== this.dom.stage) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const step = event.shiftKey ? KEY_SHIFT_STEP_PX : KEY_PAN_STEP_PX;
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        this.panBy(step, 0);
        return;
      case 'ArrowRight':
        event.preventDefault();
        this.panBy(-step, 0);
        return;
      case 'ArrowUp':
        event.preventDefault();
        this.panBy(0, step);
        return;
      case 'ArrowDown':
        event.preventDefault();
        this.panBy(0, -step);
        return;
      case '+':
      case '=':
        event.preventDefault();
        this.zoomIn();
        return;
      case '-':
      case '_':
        event.preventDefault();
        this.zoomOut();
        return;
      case 'Home':
      case '0':
        if (this.model.getPosition() !== null) {
          event.preventDefault();
          this.recenter();
        }
        return;
      default:
        return;
    }
  }

  // ------------------------------------------------------------ 渲染

  private render(): void {
    if (this.destroyed) return;
    const snapshot = this.model.getSnapshot();
    const { view, position, layers } = snapshot;

    // A heading/position update while the view is unchanged must not repaint
    // the expensive world outlines or the full satellite canvas.  Keep a
    // scene signature for the background layers and only update the ownship
    // overlay in the common case.
    const sceneKey = [
      view.width, view.height, view.centerLat, view.centerLon, view.pxPerDegree,
      layers.graticule ? 1 : 0, layers.accuracy ? 1 : 0, layers.track ? 1 : 0, layers.heading ? 1 : 0,
      this.satelliteStatus, this.satelliteManifestUrl ?? '', this.satelliteManifest ? 'manifest' : 'none',
      this.devicePixelRatio(),
    ].join('|');
    if (sceneKey !== this.lastSceneKey) {
      const viewBox = `0 0 ${svgNumber(view.width)} ${svgNumber(view.height)}`;
      this.dom.baseSvg.setAttribute('viewBox', viewBox);
      this.dom.overlaySvg.setAttribute('viewBox', viewBox);
      this.updateWorld(view);
      if (layers.graticule) {
        const d = graticulePath(buildGraticule(view), view);
        this.dom.graticule.setAttribute('d', d);
        this.dom.graticule.style.display = d ? '' : 'none';
      } else {
        this.dom.graticule.setAttribute('d', '');
        this.dom.graticule.style.display = 'none';
      }
      // 卫星瓦片画在 base SVG 之上、overlay SVG 之下；这里只负责准备 canvas 与署名/状态。
      this.applySatelliteDom(this.drawSatellite(view));
      this.lastSceneKey = sceneKey;
    }
    this.updateOverlays(position, layers);

    const hasPosition = position !== null;
    this.dom.root.setAttribute('data-has-position', hasPosition ? 'true' : 'false');
    this.dom.root.setAttribute('data-following', snapshot.following ? 'true' : 'false');
    this.dom.placeholder.hidden = hasPosition;
    if (this.announcedHasPosition !== hasPosition) {
      this.announcedHasPosition = hasPosition;
      this.dom.status.textContent = hasPosition ? '已获得有效定位，显示自机位置。' : '无有效定位，显示占位提示与离线世界轮廓。';
    }

    if (position) {
      this.dom.coords.textContent = `${formatLatitude(position.latitude, 4)} · ${formatLongitude(position.longitude, 4)}`;
      const parts: string[] = [];
      if (position.trackDeg !== null) parts.push(`航迹 ${formatBearing(position.trackDeg)}`);
      if (position.headingDeg !== null) parts.push(`航向 ${formatBearing(position.headingDeg)}`);
      this.dom.motion.textContent = parts.join(' · ');
      this.dom.motion.hidden = parts.length === 0;
    } else {
      this.dom.coords.textContent = '无定位';
      this.dom.motion.textContent = '';
      this.dom.motion.hidden = true;
    }
    // 窄容器里换行时，避免“东界”与数值被拆开：界名和数值之间用不换行空格，段间 “ · ” 仍可换行。
    this.dom.range.textContent = formatViewRange(snapshot.bounds, rangePrecisionForScale(view.pxPerDegree)).replace(
      /(?<!·) (?!·)/g,
      '\u00a0',
    );

    this.dom.zoomIn.disabled = view.pxPerDegree >= snapshot.scaleRange.max - 1e-9;
    this.dom.zoomOut.disabled = view.pxPerDegree <= snapshot.scaleRange.min + 1e-9;
  }

  // ------------------------------------------------------------ 离线卫星瓦片图层

  /**
   * 发现/加载本地 manifest（异步、不阻塞首屏）。失败时静默回退纯矢量底图：
   * 不抛异常、不影响占位/读数/按钮/交互，只把根元素 `data-satellite` 设为 unavailable。
   * 只允许相对 document.baseURI 或同源 URL（resolveSatelliteManifestUrl 拒绝跨源地址）。
   */
  private initSatellite(override: string | null | undefined): void {
    this.satelliteManifest = null;
    this.satelliteManifestUrl = null;
    this.satellitePlaceholderUrls = new Set();
    if (override === null) {
      this.satelliteStatus = 'disabled';
      return;
    }
    this.satelliteStatus = 'loading';
    const baseUri = typeof document !== 'undefined' ? document.baseURI : '';
    const manifestUrl = resolveSatelliteManifestUrl(override, baseUri);
    if (manifestUrl === null) {
      this.satelliteStatus = 'unavailable';
      return;
    }
    this.satelliteManifestUrl = manifestUrl;
    if (typeof fetch !== 'function') {
      this.satelliteStatus = 'unavailable';
      return;
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.satelliteAbort = controller;
    let request: Promise<Response>;
    try {
      request = fetch(manifestUrl, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch {
      this.satelliteStatus = 'unavailable';
      return;
    }
    request
      .then((response) => {
        if (!response.ok) throw new Error(`satellite manifest HTTP ${response.status}`);
        return response.json() as Promise<unknown>;
      })
      .then((raw) => {
        if (this.destroyed || this.satelliteAbort !== controller) return;
        const manifest = parseSatelliteManifest(raw);
        if (!manifest) {
          this.satelliteManifest = null;
          this.satellitePlaceholderUrls = new Set();
          this.satelliteStatus = 'unavailable';
          this.render();
          return;
        }
        this.satelliteManifest = manifest;
        this.satellitePlaceholderUrls = satellitePlaceholderUrlSet(manifest, manifestUrl);
        this.satelliteStatus = 'ready';
        this.render();
      })
      .catch(() => {
        // manifest 缺失、404、网络错误、JSON 解析失败或被 abort：全部静默回退矢量底图。
        if (this.destroyed || this.satelliteAbort !== controller) return;
        this.satelliteManifest = null;
        this.satellitePlaceholderUrls = new Set();
        this.satelliteStatus = 'unavailable';
        this.render();
      });
  }

  /** 取消未完成的 manifest 请求、清空瓦片缓存与画布后备存储。 */
  private disposeSatellite(): void {
    if (this.satelliteAbort) {
      try {
        this.satelliteAbort.abort();
      } catch {
        /* 忽略 abort 异常 */
      }
      this.satelliteAbort = null;
    }
    for (const entry of this.satelliteCache.values()) {
      entry.image.onload = null;
      entry.image.onerror = null;
    }
    this.satelliteCache.clear();
    this.satelliteFailed.clear();
    this.satellitePlaceholderUrls = new Set();
    this.satelliteManifest = null;
    const canvas = this.dom.satellite;
    if (canvas.width !== 0 || canvas.height !== 0) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  private devicePixelRatio(): number {
    return clampSatelliteDpr(typeof window !== 'undefined' ? window.devicePixelRatio : 1);
  }

  /** 清空并隐藏卫星 canvas；释放后备位图（不保留上一视野的像素）。 */
  private discardSatelliteCanvas(): void {
    const canvas = this.dom.satellite;
    canvas.hidden = true;
    if (canvas.width !== 0 || canvas.height !== 0) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  /**
   * 按当前视图规划并绘制卫星瓦片（单 canvas，无逐瓦片 DOM）：
   * 1. planSatelliteDraw 选层/选瓦片并排除占位瓦片；
   * 2. 未缓存的瓦片创建 <img>（只请求本地 URL；占位/失败 URL 不再请求）；
   * 3. 已加载的瓦片按水平条带重采样（Web Mercator → 等距圆柱），各图层按 bbox 裁剪后从低到高叠放。
   * 返回 { planned, painted }，供署名与 data-satellite 状态使用。
   */
  private drawSatellite(view: MapView): SatelliteDrawResult {
    const canvas = this.dom.satellite;
    const manifest = this.satelliteManifest;
    const manifestUrl = this.satelliteManifestUrl;
    if (!manifest || !manifestUrl) {
      this.discardSatelliteCanvas();
      return { planned: false, painted: false };
    }
    const dpr = this.devicePixelRatio();
    const groups = planSatelliteDraw(manifest, view, dpr);
    const frame = ++this.satelliteFrame;
    const drawList: Array<{ group: SatelliteDrawGroup; tiles: Array<{ tile: SatelliteTilePlacement; url: string }> }> = [];
    for (const group of groups) {
      const tiles: Array<{ tile: SatelliteTilePlacement; url: string }> = [];
      for (const tile of group.tiles) {
        const url = resolveTileUrl(manifestUrl, manifest.tileUrlTemplate, tile.tileZoom, tile.x, tile.y);
        // 占位瓦片（仅 manifest 中以其他路径形式声明时才会走到这里）同样跳过：不创建 <img>、不按失败重试。
        if (url === null || this.satellitePlaceholderUrls.has(url)) continue;
        tiles.push({ tile, url });
      }
      if (tiles.length > 0) drawList.push({ group, tiles });
    }
    if (drawList.length === 0) {
      this.discardSatelliteCanvas();
      return { planned: false, painted: false };
    }

    const pixelWidth = Math.max(1, Math.round(view.width * dpr));
    const pixelHeight = Math.max(1, Math.round(view.height * dpr));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const context = canvas.getContext('2d');
    if (!context) {
      canvas.hidden = true;
      return { planned: true, painted: false };
    }
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    let painted = false;
    for (const item of drawList) {
      const group = item.group;
      context.save();
      context.beginPath();
      context.rect(group.clipLeft, group.clipTop, group.clipRight - group.clipLeft, group.clipBottom - group.clipTop);
      context.clip();
      for (const { tile, url } of item.tiles) {
        let entry = this.satelliteCache.get(url);
        if (!entry) {
          this.ensureSatelliteTile(url, frame);
          entry = this.satelliteCache.get(url);
        }
        if (!entry) continue;
        entry.lastUsed = frame;
        if (entry.status !== 'loaded') continue;
        if (this.paintSatelliteTile(context, entry.image, tile, view)) painted = true;
      }
      context.restore();
    }
    this.evictSatelliteCache(frame);
    return { planned: true, painted };
  }

  /**
   * 绘制单张瓦片：按水平条带把 Web Mercator 的纵向非线性重采样到等距圆柱。
   * 高 zoom（≥9）瓦片内非线性可忽略（1 条带直接拉伸）；低 zoom 条带更多。
   */
  private paintSatelliteTile(
    context: CanvasRenderingContext2D,
    image: HTMLImageElement,
    tile: SatelliteTilePlacement,
    view: MapView,
  ): boolean {
    const imageWidth = image.naturalWidth;
    const imageHeight = image.naturalHeight;
    if (!(imageWidth > 0) || !(imageHeight > 0)) return false;
    const destWidth = tile.right - tile.left;
    const destHeight = tile.bottom - tile.top;
    if (!(destWidth > 0) || !(destHeight > 0)) return false;
    const strips = satelliteStripCount(tile.tileZoom);
    if (strips <= 1) {
      context.drawImage(image, tile.left, tile.top, destWidth, destHeight);
      return true;
    }
    const scale = view.pxPerDegree;
    const centerLat = clamp(view.centerLat, -90, 90);
    const centerY = view.height / 2;
    const n = 2 ** tile.tileZoom;
    let drew = false;
    for (let index = 0; index < strips; index++) {
      const dstTop = tile.top + (destHeight * index) / strips;
      const dstBottom = tile.top + (destHeight * (index + 1)) / strips;
      if (!(dstBottom > dstTop)) continue;
      const latTop = centerLat + (centerY - dstTop) / scale;
      const latBottom = centerLat + (centerY - dstBottom) / scale;
      const sourceTop = clamp((mercatorYFraction(latTop) * n - tile.y) * imageHeight, 0, imageHeight);
      const sourceBottom = clamp((mercatorYFraction(latBottom) * n - tile.y) * imageHeight, 0, imageHeight);
      if (!(sourceBottom > sourceTop)) continue;
      context.drawImage(image, 0, sourceTop, imageWidth, sourceBottom - sourceTop, tile.left, dstTop, destWidth, dstBottom - dstTop);
      drew = true;
    }
    return drew;
  }

  /** 首次需要某张瓦片时创建图像并请求本地 URL；已失败过的 URL 不再重试（避免 404 风暴）。 */
  private ensureSatelliteTile(url: string, frame: number): void {
    const existing = this.satelliteCache.get(url);
    if (existing) {
      existing.lastUsed = frame;
      return;
    }
    if (this.satelliteFailed.has(url)) return;
    const image = new Image();
    image.decoding = 'async';
    image.alt = '';
    const entry: SatelliteTileEntry = { image, status: 'loading', lastUsed: frame };
    this.satelliteCache.set(url, entry);
    image.onload = () => {
      if (this.destroyed) return;
      if (this.satelliteCache.get(url) !== entry) return;
      if (!(image.naturalWidth > 0) || !(image.naturalHeight > 0)) {
        this.satelliteTileFailed(url, entry);
        return;
      }
      entry.status = 'loaded';
      this.refreshSatelliteVisual();
    };
    image.onerror = () => {
      this.satelliteTileFailed(url, entry);
    };
    image.src = url;
  }

  private satelliteTileFailed(url: string, entry: SatelliteTileEntry): void {
    if (this.destroyed) return;
    this.satelliteFailed.add(url);
    if (this.satelliteCache.get(url) === entry) entry.status = 'error';
    this.refreshSatelliteVisual();
  }

  /** LRU：只淘汰本次绘制未使用且最久未用的瓦片；当前视野用到的瓦片始终保留（即使暂时超过上限）。 */
  private evictSatelliteCache(frame: number): void {
    if (this.satelliteCache.size <= SATELLITE_TILE_CACHE_LIMIT) return;
    const candidates = [...this.satelliteCache.entries()]
      .filter(([, entry]) => entry.lastUsed < frame)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [url, entry] of candidates) {
      if (this.satelliteCache.size <= SATELLITE_TILE_CACHE_LIMIT) break;
      this.satelliteCache.delete(url);
      entry.image.onload = null;
      entry.image.onerror = null;
    }
  }

  /** 图片加载/失败后的轻量重绘：只重画 canvas 并更新署名/状态，不重建矢量 path。 */
  private refreshSatelliteVisual(): void {
    if (this.destroyed) return;
    const snapshot = this.model.getSnapshot();
    this.applySatelliteDom(this.drawSatellite(snapshot.view));
  }

  /**
   * 同步卫星相关 DOM 状态：
   * - data-satellite: disabled | loading | unavailable | ready | active（active = 本次至少画出一张瓦片）；
   * - canvas 的 hidden：仅在有像素时显示（加载中/失败/无覆盖时矢量底图完整可见）；
   * - 署名：只要当前视野规划到卫星瓦片（含加载中），就在原 Natural Earth 署名后追加
   *   manifest.attribution 原文；完全无卫星（缺失/禁用/视野无覆盖）时保持原署名不变。
   */
  private applySatelliteDom(state: SatelliteDrawResult): void {
    const status = this.satelliteStatus;
    const satelliteState =
      status === 'disabled' ? 'disabled' : status === 'unavailable' ? 'unavailable' : status === 'loading' ? 'loading' : state.painted ? 'active' : 'ready';
    if (this.dom.root.getAttribute('data-satellite') !== satelliteState) {
      this.dom.root.setAttribute('data-satellite', satelliteState);
    }
    this.dom.satellite.hidden = !state.painted;
    const attribution = appendSatelliteAttribution(
      ATTRIBUTION_TEXT,
      state.planned && this.satelliteManifest ? this.satelliteManifest.attribution : null,
    );
    if (this.dom.attribution.textContent !== attribution) {
      this.dom.attribution.textContent = attribution;
    }
  }

  /**
   * 世界底图按 360° 整数倍平铺，只保留与视口相交的副本。
   * 每个副本在两个 SVG 层各有一个 <g>：
   * - base SVG 的填充副本：even / odd 两条预编译 path（陆地深浅两色）；
   * - overlay SVG 的描边副本：相同的 path 数据、fill=none，只画海岸线/国界（始终在卫星之上）。
   * 屏幕坐标由 translate(w/2 − centerLon·s + 360k·s, h/2 + centerLat·s) scale(s) 得到。
   */
  private updateWorld(view: MapView): void {
    const scale = view.pxPerDegree;
    const halfSpanLon = view.width / (2 * scale);
    let kMin = Math.ceil((view.centerLon - halfSpanLon - 180) / 360 - 1e-9);
    let kMax = Math.floor((view.centerLon + halfSpanLon + 180) / 360 + 1e-9);
    if (!Number.isFinite(kMin) || !Number.isFinite(kMax)) return;
    if (kMax < kMin) {
      kMin = 0;
      kMax = 0;
    }
    if (kMax - kMin + 1 > MAX_WORLD_COPIES) {
      const centerK = Math.round(view.centerLon / 360);
      kMin = centerK - Math.floor((MAX_WORLD_COPIES - 1) / 2);
      kMax = kMin + MAX_WORLD_COPIES - 1;
    }

    for (const copies of [this.fillCopies, this.worldCopies]) {
      for (const [k, group] of copies) {
        if (k < kMin || k > kMax) {
          group.remove();
          copies.delete(k);
        }
      }
    }

    const translateX = view.width / 2 - view.centerLon * scale;
    const translateY = view.height / 2 + view.centerLat * scale;
    for (let k = kMin; k <= kMax; k++) {
      const transform = `translate(${svgNumber(translateX + 360 * k * scale, 3)} ${svgNumber(translateY, 3)}) scale(${String(scale)})`;
      let fillGroup = this.fillCopies.get(k);
      if (!fillGroup) {
        fillGroup = this.createWorldFillCopy(k);
        this.dom.fillLayer.appendChild(fillGroup);
        this.fillCopies.set(k, fillGroup);
      }
      fillGroup.setAttribute('transform', transform);

      let group = this.worldCopies.get(k);
      if (!group) {
        group = this.createWorldCopy(k);
        this.dom.worldLayer.appendChild(group);
        this.worldCopies.set(k, group);
      }
      group.setAttribute('transform', transform);
      // 描边随缩放反向调整，保证在任意倍率下都是约 0.75 CSS px（不依赖 vector-effect 的浏览器支持）。
      group.setAttribute('stroke-width', String(WORLD_STROKE_PX / scale));
    }
  }

  /** 底层填充副本：只填色、不描边（描边由 overlay SVG 的同位置副本负责）。 */
  private createWorldFillCopy(copyIndex: number): SVGGElement {
    const group = svgEl('g', {
      class: 'gps-map__world-fill-copy',
      'data-world-fill-copy': String(copyIndex),
      'aria-hidden': 'true',
    });
    if (WORLD_PATHS.even) {
      group.appendChild(
        svgEl('path', {
          class: 'gps-map__country gps-map__country--a',
          d: WORLD_PATHS.even,
          fill: WORLD_FILL_A,
          'fill-rule': 'evenodd',
          'clip-rule': 'evenodd',
        }),
      );
    }
    if (WORLD_PATHS.odd) {
      group.appendChild(
        svgEl('path', {
          class: 'gps-map__country gps-map__country--b',
          d: WORLD_PATHS.odd,
          fill: WORLD_FILL_B,
          'fill-rule': 'evenodd',
          'clip-rule': 'evenodd',
        }),
      );
    }
    return group;
  }

  /** 顶层描边副本：只描边、不填色，保证国界/海岸线始终显示在卫星影像与矢量填充之上。 */
  private createWorldCopy(copyIndex: number): SVGGElement {
    const group = svgEl('g', {
      class: 'gps-map__world-copy',
      'data-testid': MAP_TEST_IDS.worldCopy,
      'data-world-copy': String(copyIndex),
      'aria-hidden': 'true',
    });
    if (WORLD_PATHS.even) {
      group.appendChild(
        svgEl('path', {
          class: 'gps-map__country-outline gps-map__country-outline--a',
          d: WORLD_PATHS.even,
          fill: 'none',
          stroke: WORLD_STROKE,
          'stroke-opacity': '0.9',
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round',
        }),
      );
    }
    if (WORLD_PATHS.odd) {
      group.appendChild(
        svgEl('path', {
          class: 'gps-map__country-outline gps-map__country-outline--b',
          d: WORLD_PATHS.odd,
          fill: 'none',
          stroke: WORLD_STROKE,
          'stroke-opacity': '0.9',
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round',
        }),
      );
    }
    return group;
  }

  private updateOverlays(position: MapPosition | null, layers: MapLayers): void {
    const { ownship, ownshipGlyph, accuracy, headingGroup, trackGroup } = this.dom;
    const projection = position ? this.model.getOwnshipProjection() : null;
    if (!position || !projection) {
      setDisplayIfChanged(ownship, 'none');
      setDisplayIfChanged(accuracy, 'none');
      setDisplayIfChanged(headingGroup, 'none');
      setDisplayIfChanged(trackGroup, 'none');
      return;
    }

    const { x, y } = projection;
    setDisplayIfChanged(ownship, '');
    setAttrIfChanged(ownship, 'transform', `translate(${svgNumber(x)} ${svgNumber(y)})`);
    const orientation = position.headingDeg ?? position.trackDeg;
    if (orientation !== null) {
      setDisplayIfChanged(ownshipGlyph, '');
      setAttrIfChanged(ownshipGlyph, 'transform', `rotate(${svgNumber(orientation, 1)})`);
      setAttrIfChanged(ownship, 'data-orientation', position.headingDeg !== null ? 'heading' : 'track');
    } else {
      setDisplayIfChanged(ownshipGlyph, 'none');
      if (ownshipGlyph.hasAttribute('transform')) ownshipGlyph.removeAttribute('transform');
      setAttrIfChanged(ownship, 'data-orientation', 'none');
    }

    const { rxPx, ryPx } = projection.accuracy;
    if (layers.accuracy && rxPx > 0 && ryPx > 0 && Number.isFinite(rxPx) && Number.isFinite(ryPx)) {
      const rx = Math.min(rxPx, MAX_ACCURACY_RENDER_PX);
      const ry = Math.min(ryPx, MAX_ACCURACY_RENDER_PX);
      setAttrIfChanged(accuracy, 'cx', svgNumber(x));
      setAttrIfChanged(accuracy, 'cy', svgNumber(y));
      setAttrIfChanged(accuracy, 'rx', svgNumber(rx));
      setAttrIfChanged(accuracy, 'ry', svgNumber(ry));
      setAttrIfChanged(accuracy, 'data-accuracy-m', String(position.accuracyM ?? 0));
      setDisplayIfChanged(accuracy, '');
    } else {
      setDisplayIfChanged(accuracy, 'none');
    }

    this.updateVector(headingGroup, this.dom.headingLine, this.dom.headingHead, x, y, position.headingDeg, layers.heading, HEADING_VECTOR_PX);
    this.updateVector(trackGroup, this.dom.trackLine, this.dom.trackHead, x, y, position.trackDeg, layers.track, TRACK_VECTOR_PX);
  }

  /**
   * 方向箭头：从自机向外延伸固定屏幕长度（只表示方向，不表示距离/速度）。
   * 线终点缩到箭头底边，避免线段戳出箭头尖端。
   */
  private updateVector(
    group: SVGGElement,
    line: SVGLineElement,
    head: SVGPolygonElement,
    x: number,
    y: number,
    bearing: number | null,
    enabled: boolean,
    lengthPx: number,
  ): void {
    if (!enabled || bearing === null) {
      setDisplayIfChanged(group, 'none');
      return;
    }
    const unit = bearingToVector(bearing, 1);
    if (!Number.isFinite(unit.dx) || !Number.isFinite(unit.dy)) {
      setDisplayIfChanged(group, 'none');
      return;
    }
    const startX = x + unit.dx * VECTOR_START_OFFSET_PX;
    const startY = y + unit.dy * VECTOR_START_OFFSET_PX;
    const tipX = x + unit.dx * lengthPx;
    const tipY = y + unit.dy * lengthPx;
    const baseX = tipX - unit.dx * VECTOR_ARROW_LENGTH_PX;
    const baseY = tipY - unit.dy * VECTOR_ARROW_LENGTH_PX;
    const half = VECTOR_ARROW_HALF_WIDTH_PX;
    const perpX = -unit.dy;
    const perpY = unit.dx;
    setAttrIfChanged(line, 'x1', svgNumber(startX));
    setAttrIfChanged(line, 'y1', svgNumber(startY));
    setAttrIfChanged(line, 'x2', svgNumber(baseX));
    setAttrIfChanged(line, 'y2', svgNumber(baseY));
    setAttrIfChanged(
      head,
      'points',
      `${svgNumber(tipX)},${svgNumber(tipY)} ${svgNumber(baseX + perpX * half)},${svgNumber(baseY + perpY * half)} ${svgNumber(baseX - perpX * half)},${svgNumber(baseY - perpY * half)}`,
    );
    setAttrIfChanged(group, 'data-bearing', svgNumber(bearing, 1));
    setDisplayIfChanged(group, '');
  }
}
