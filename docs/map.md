# 离线地图组件：矢量底图 + 可选本地卫星层（gps-pfd · 非导航级）

> 适用范围：`gps-pfd` 项目的“你的位置（离线地图）”区域。
> 本组件是一个**纯本地、离线、参考性质**的地图：始终提供 Natural Earth 矢量轮廓底图；当本地存在 `map-tiles/eox2025/manifest.json` 与瓦片包时，自动叠加 **EOxCloudless 2025 离线卫星地景**。没有在线瓦片、没有街道/地名/机场数据，**不是导航级地图，不可用于真实导航、飞行或任何安全关键用途**。卫星覆盖、许可、固定署名、PWA 预缓存与限制详见 [satellite-map.md](satellite-map.md)。
> 代码范围：`src/map/**`、`tests/map.test.ts`、`tests/map-satellite.test.ts`、`docs/map.md`（卫星专题另见 `docs/satellite-map.md`）。
>
> **当前可见 UI 范围**：主程序的地图上方状态行、额外坐标/范围脚注和卡片说明段落已从可见界面隐藏；`OfflineMap` 组件自身显示离线底图图例与缩放按钮；坐标/范围信息与底图署名由主应用接到页面最底部的 `#map-info-bottom`；回到自机通过双击地图/触屏双击（或键盘 Home/0）触发，不再有可见的“回到自机”按钮。详见下方 2026-12-30 更新与第 8 节。

> **2026-12-30 更新**：离线卫星包已从 EOxCloudless 2016 换为 **EOxCloudless 2025**
> （授权 **CC BY-NC-SA 4.0**），默认清单改为 `map-tiles/eox2025/manifest.json`。
> 地图上的“回到自机”按钮已移除，改为**双击地图回到自机**（`doubleClickRecenter`，
> 键盘 Home/0 仍可用）；原先的双击放大取消。坐标/范围与底图署名（含卫星署名）
> 统一由外部 `infoHost` 放到应用页面最底部的“地图信息”栏，不再叠在地图上。
> 组件的 `OfflineMapOptions` 新增 `infoHost` 选项，主应用在 `main.ts` 传入
> `#map-info-bottom`。以下较长的历史设计章节仍保留旧版按钮/2016 的描述，凡冲突处
> 以本段与 `docs/satellite-map.md` 为准。

---

## 1. 概览

| 项目 | 内容 |
| --- | --- |
| 渲染方式 | 混合：矢量底图与覆盖层为 SVG；卫星瓦片画在单个 Canvas 上。无地图库、无在线瓦片 |
| 底图数据 | `world-atlas@2.0.2` 的 `countries-50m.json`（Natural Earth 1:50m Admin 0 – Countries），构建时由 Vite 打包进 JS；可选的本地 `public/map-tiles/eox2025/`（EOxCloudless 2025，2,980 个文件，不入 Git） |
| 投影 | 等距圆柱（equirectangular / plate carrée） |
| 交互 | 拖拽平移、滚轮/触控板缩放、双指捏合缩放、双击（触屏双击）回到自机、`+`/`−` 按钮、键盘方向键/`+`/`-`/`Home`/`0` |
| 覆盖层 | 卫星层之上：海岸线/国界描边、自机标记、精度范围（地面圆在屏幕上的椭圆）、航迹箭头、航向箭头、经纬网、世界轮廓副本 |
| 无定位状态 | 占位提示覆盖层 + 可浏览的离线世界轮廓；自机/精度/航迹/航向隐藏，回到自机禁用 |
| 样式 | `src/map/map.css`，由 `src/map/OfflineMap.ts` 自动 `import`；全部选择器限定在 `.gps-map` 内，不触碰主界面全局样式 |
| 外部依赖（运行时） | 无第三方地图服务。只请求打包在产物中的本地 JS/CSS/JSON、本地 manifest 与本地 `/map-tiles/eox2025/` 瓦片；不请求在线瓦片、字体、图标或脚本 |
| 数据/许可 | Natural Earth（公有领域）+ world-atlas（ISC）+ topojson-client（ISC）+ 可选 EOxCloudless 2025（CC BY-NC-SA 4.0，需可见署名），详见 §8 与 [satellite-map.md](satellite-map.md) |
| 测试 | `npx vitest run tests/map.test.ts tests/map-satellite.test.ts` → 93/93（57 + 36）；完整自动化回归与可选卫星 E2E 见 §11 和 [testing.md](testing.md) |

设计目标是在断网、无 GPS、手机或桌面浏览器下，给出一个**可读、可交互、诚实标注局限**的位置参考底图；卫星层只补充“地景”观感，不提供导航级信息。没有本地瓦片包时自动回退矢量底图（例如 CI 或未运行下载脚本的克隆）。开发期临时 harness、脚本和截图已清理，不随仓库提交；主应用最终截图见 [screenshots/](../screenshots/)。

---

## 2. 文件结构

| 文件 | 职责 |
| --- | --- |
| `src/map/index.ts` | 桶导出；主界面只需 `import { OfflineMap } from './map'` |
| `src/map/OfflineMap.ts` | DOM/SVG 组件：创建结构、事件、渲染、公开方法 |
| `src/map/map.css` | 组件样式（深色 PFD 配色、控件、占位、可访问性、容器查询） |
| `src/map/model.ts` | `MapModel`：无 DOM 的视图状态机（跟随/缩放/平移/回到自机/图层/尺寸/销毁），可在 Node 测试 |
| `src/map/geo.ts` | 纯地理函数：经度归一、最短经度差、位置清洗、haversine、精度圈、方位向量、格式化 |
| `src/map/projection.ts` | 等距圆柱投影、反投影、视图范围、经纬网（线表 + path 字符串）、缩放/精度工具 |
| `src/map/worldGeometry.ts` | 把 GeoJSON 要素编译成连续经度多边形并生成两条 SVG path（even/odd）；`compileWorld`、`buildWorldPaths` 可单测 |
| `src/map/world.ts` | 导入 `world-atlas/countries-50m.json` + `topojson-client`，导出 `WORLD`、`WORLD_PATHS`、`WORLD_SOURCE` 单例 |
| `src/map/satellite.ts` | 纯函数卫星层：manifest 校验、相对/同源 URL 解析、Web Mercator 数学、DPR/Z 选择、图层叠放、bbox 裁剪、可见瓦片规划、占位瓦片跳过、EOX 署名拼接 |
| `src/map/selectors.ts` | `MAP_TEST_IDS`：稳定的 `data-testid` 契约（纯常量，Node 可 import） |
| `src/map/vendor.d.ts` | 仅声明 `world-atlas/countries-50m.json` 与 `topojson-client` 的最小类型（两个包不自带 d.ts） |
| `tests/map.test.ts`、`tests/map-satellite.test.ts` | 57 + 36 个 Vitest 用例（Node 环境，无需 jsdom；卫星测试不读取真实瓦片） |
| `docs/testing.md`、`tests/e2e/app.spec.ts` | 当前仓库保留的正式回归测试与记录；开发期临时 artifacts 不提交 |

---

## 3. 快速集成

`src/main.ts` 已按下面的方式接入；组件不需要改主界面或 `types.ts`。样式由 `OfflineMap` 模块自动引入，**调用方不要再手写 CSS import**。

卫星层默认自动发现相对 `document.baseURI` 的 `map-tiles/eox2025/manifest.json`，因此主界面无需改动。可传 `satelliteManifestUrl: null` 禁用卫星层，或传同源地址覆盖（跨源地址会被拒绝）。没有清单时静默回退矢量底图。

```html
<!-- 宿主负责标题；容器必须有高度（固定高度、clamp 或 flex:1） -->
<section class="map-card" aria-labelledby="map-section-title">
  <h2 id="map-section-title">你的位置（离线地图）</h2>
  <div id="map-host" style="height: 320px"></div>
</section>
```

```ts
import { OfflineMap, type MapPosition } from './map';

const map = new OfflineMap(document.querySelector<HTMLDivElement>('#map-host')!, {
  position: {
    latitude: 23.1291,
    longitude: 113.2644,
    accuracyM: 18,      // 可选：GPS 水平精度半径（米）
    trackDeg: 72,       // 可选：航迹角（真北 0°，顺时针）
    headingDeg: 65,     // 可选：航向角（真北 0°，顺时针）
  },
});

// 每次 GPS 更新时调用：跟随中只移动视图中心，绝不重置用户的缩放/平移
map.setPosition({ latitude: 23.13, longitude: 113.27, accuracyM: 15, trackDeg: 75, headingDeg: 70 });

// 进入 DEMO（固定示例位置）时同样调用 setPosition；accuracyM: null 表示不画精度圈
map.setPosition({ latitude: 23.3924, longitude: 113.2988, accuracyM: null, trackDeg: 270, headingDeg: 270 });

// 清空位置 → 显示占位；重新有定位后首次 setPosition 自动回到自机并恢复跟随
map.clearPosition();

// 组件卸载（主界面切换布局/销毁时）
map.destroy();
```

布局要求：

- 根元素 `.gps-map` 为 `width: 100%; height: 100%; min-height: 180px;`，即在**有确定高度**的容器内会填满容器。若父容器高度为 `auto`，则取 `min-height: 180px`。
- 旧版 iOS/浏览器不支持 `ResizeObserver` 时仍由 `window.resize` 兜底；容器从 `display:none` 变为可见后会自动重新量测。
- 根元素会带 1px 边框，所以内部舞台宽度 = 容器内容宽度 − 2px；初始跟随视野按舞台实测宽度计算。

---

## 4. 公开 API

### 4.1 `new OfflineMap(container, options?)`

`container: HTMLElement` 必须存在且可 `appendChild`（否则抛错，便于主界面 try/catch 显示降级提示）。必须在浏览器环境（`document`/`window` 存在）调用；Node 单测请使用 `MapModel` 与纯函数。

`OfflineMapOptions`（全部可选）：

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `position` / `initialPosition` | `MapPositionInput \| null` | 无 | 初始自机位置；`position` 优先。非法位置按无定位处理 |
| `view` / `initialView` | `{ centerLat?, centerLon?, pxPerDegree? }` | 无 | 初始视图覆盖；`view` 优先。`pxPerDegree` 显式给出时不套用默认跟随视野 |
| `width` / `height` | `number` | 360 / 240 | 仅在容器暂时量不到有效尺寸（如初始隐藏）时作为回退；可见容器以实测为准 |
| `following` | `boolean` | `true` | 是否跟随自机。仅影响初始/后续位置更新时的居中；拖拽仍会关闭跟随 |
| `followZoomDegrees` | `number` | `3` | 默认跟随视野的横向经度跨度（度）；`followScale = clamp(width / followZoomDegrees, min, max)` |
| `maxPxPerDegree` | `number` | `65536` | 最大缩放（px/度），并被硬上限 `MAX_PX_PER_DEGREE = 65536` 封顶 |
| `layers` | `Partial<{ accuracy, track, heading, graticule }>` | 全 `true` | 初始图层开关 |
| `ariaLabel` | `string` | `离线矢量地图（非导航级）` | 根元素 `role="region"` 的可访问名称 |
| `wheelZoom` | `boolean` | `true` | 是否响应滚轮/触控板滚动缩放 |
| `doubleClickRecenter` | `boolean` | `true` | 是否响应双击地图（触屏双击同样识别）回到自机/恢复跟随；已取消双击放大 |
| `keyboardNavigation` | `boolean` | `true` | 画布聚焦时是否响应方向键、`+`/`-`、`Home`/`0` |
| `satelliteManifestUrl` | `string \| null` | `undefined`（自动发现） | `undefined` 时发现相对 `document.baseURI` 的 `map-tiles/eox2025/manifest.json`；`null`/空串禁用卫星层；字符串覆盖（仅本地/同源，跨源被拒绝）。缺失/失败时回退矢量底图 |
| `infoHost` | `HTMLElement \| null` | `null` | 非空时把坐标/范围读数（`map-readout`）与底图署名（`map-attribution`）移到该宿主；主应用指向页面最底部的 `#map-info-bottom`，地图内不再显示它们 |

`position` 每个字段的清洗规则（`sanitizePosition`）：

- `latitude`：必须是有限 `number` 且 ∈ [-90, 90]；否则整个位置无效。
- `longitude`：必须是有限 `number`，任意实数都会被归一化到 [-180, 180)（如 `190 → -170`、`540 → -180`）。
- `accuracyM`：非负有限数保留（`0` 保留，但不绘制精度圈）；其余（负数、`NaN`、`Infinity`、缺省）为 `null`。
- `trackDeg` / `headingDeg`：有限数归一化到 [0, 360)；其余为 `null`。
- 每次 `setPosition` 都是**整体替换**：没传的可选字段会变为 `null`，不会沿用上一帧的精度/方向。调用方应传完整对象。

### 4.2 实例方法

| 方法 | 返回 | 行为 |
| --- | --- | --- |
| `setPosition(input)` | `boolean` | 有效输入 → 采用并返回 `true`。无效输入（`null`/`undefined`、NaN、纬度越界、类型错误）→ 按无定位处理（清空位置、显示占位、恢复 `following=true`、视图中心/缩放保持不变）并返回 `false`，不抛异常。跟随中只把中心移到自机，`pxPerDegree` 不变；**首次**有效定位会把缩放至少抬到默认跟随视野（已有更近缩放则保留） |
| `clearPosition()` | `void` | 清空自机位置；保留当前视图中心/缩放；恢复 `following=true` |
| `recenter()` | `boolean` | 无位置返回 `false`。有位置：`following=true`、居中自机；若当前缩放**小于** `followScale` 则拉近到 `followScale`，若用户已放大得更近则保留。不会把用户缩放改小 |
| `zoomIn()` / `zoomOut()` | `boolean` | 以视口中心（跟随中为自机）缩放 ×1.6 / ÷1.6；到达上下限返回 `false` |
| `zoomBy(factor)` | `boolean` | 以视口中心缩放任意倍率（>1 放大）；非法倍率或已到边界返回 `false` |
| `zoomAt(factor, anchorX?, anchorY?)` | `boolean` | 以画布内像素锚点缩放（保持锚点下地理坐标不动）；跟随中且有自机时改为以自机为不动点。不改变 `following` |
| `panBy(dxPx, dyPx)` | `boolean` | 按屏幕像素平移内容（`dx>0` 表示向右拖，内容右移、视图中心向西）；会关闭 `following`；零位移/非有限输入返回 `false` |
| `setLayers(patch)` | `boolean` | 只接受布尔值；返回是否有实际变化。图层：`accuracy`（精度圈）、`track`（航迹箭头）、`heading`（航向箭头）、`graticule`（经纬网） |
| `resize()` | `void` | 手动重新量测容器并重绘；通常由 `ResizeObserver`/`window.resize` 自动触发 |
| `getState()` | `MapSnapshot` | 深拷贝快照：`view`、`position`、`following`、`layers`、`bounds`、`scaleRange`、`followScale` |
| `getPosition()` | `MapPosition \| null` | 当前自机位置（深拷贝） |
| `isDestroyed()` | `boolean` | 是否已销毁 |
| `destroy()` | `void` | 幂等。移除所有事件监听/`ResizeObserver`/DOM 节点并标记模型销毁；之后写方法均返回 `false` 或为空操作，读方法仍返回最后状态 |
| `element` | `HTMLDivElement` | 组件根元素（只读，已追加到容器） |

### 4.3 类型与快照

```ts
interface MapPosition {
  latitude: number;
  longitude: number;          // 归一化到 [-180, 180)
  accuracyM: number | null;
  trackDeg: number | null;    // [0, 360)
  headingDeg: number | null;  // [0, 360)
}

interface MapSnapshot {
  view: { centerLat; centerLon; pxPerDegree; width; height };
  position: MapPosition | null;
  following: boolean;
  layers: { accuracy; track; heading; graticule };
  bounds: { north; south; west; east; spansAntimeridian; coversAllLongitudes };
  scaleRange: { min; max };
  followScale: number;
}
```

### 4.4 `MapModel` 与纯函数（Node 可测）

`OfflineMap` 只是 `MapModel` 的 SVG 视图。若需要无 DOM 地验证跟随/缩放规则，直接使用：

```ts
import { MapModel, projectPoint, viewBounds, sanitizePosition } from './map';
const model = new MapModel({ width: 400, height: 300, position: { latitude: 23.1291, longitude: 113.2644 } });
model.zoomBy(2);                  // 用户放大
model.setPosition({ latitude: 23.2, longitude: 113.3 });
model.getSnapshot().view.pxPerDegree; // 仍是原来的 2 倍，不会重置
```

主要纯函数/常量（全部从 `src/map/index.ts` 导出）：

| 模块 | 导出（节选） |
| --- | --- |
| `geo.ts` | `normalizeLongitude`、`normalizeDegrees`、`shortestLongitudeDelta`、`isValidLatitude`、`isValidLongitude`、`sanitizePosition`、`haversineDistanceMeters`、`accuracyCirclePx`、`bearingToVector`、`formatLatitude`、`formatLongitude`、`formatBearing`；常量 `METERS_PER_DEGREE_LAT=110574`、`METERS_PER_DEGREE_LON_EQUATOR=111320`、`MIN_COS_LATITUDE=0.01`、`MEAN_EARTH_RADIUS_M=6371008.8` |
| `projection.ts` | `projectPoint`、`unprojectPoint`、`fitWorldScale`、`viewBounds`、`formatViewRange`、`rangePrecisionForScale`、`buildGraticule`、`graticulePath`、`isUsableView`、`clamp`；常量 `MAX_PX_PER_DEGREE=65536`、`DEFAULT_FOLLOW_ZOOM_DEGREES=3`、`DEFAULT_ZOOM_STEP=1.6`、`GRATICULE_TARGET_PX=56`、`GRATICULE_STEPS` |
| `model.ts` | `MapModel`、`DEFAULT_MAP_LAYERS`；类型 `MapSnapshot`、`MapModelOptions`、`MapLayers`、`MapViewInput`、`OwnshipProjection` |
| `worldGeometry.ts` | `compileWorld`、`buildWorldPaths`、`WORLD_SOURCE`；类型 `CompiledWorld`、`CompiledCountry`、`CompiledPolygon`、`LonLatRing`、`WorldPaths`、`GeoFeatureLike` |
| `world.ts` | `WORLD`（241 个要素 / 1616 个多边形 / 1629 个环 / 97,910 个顶点）、`WORLD_PATHS`（`even`/`odd` 两条 d 字符串）、`WORLD_SOURCE` |
| `selectors.ts` | `MAP_TEST_IDS`（见 §5） |

---

## 5. DOM 结构与选择器契约

### 5.1 结构（简化）

```html
<div class="gps-map" data-testid="map-root" role="region" aria-label="离线矢量地图（非导航级）"
     data-offline="true" data-has-position="true" data-following="true"
     data-satellite="disabled|loading|unavailable|ready|active">
  <p class="gps-map__sr" id="gps-map-help-1" data-testid="map-instructions">操作说明…</p>

  <div class="gps-map__stage" data-testid="map-stage" role="group" aria-label="地图画布"
       aria-describedby="gps-map-help-1" tabindex="0">
    <!-- 底层：矢量海洋渐变 + 陆地填充；无卫星影像处自然透出 -->
    <svg class="gps-map__svg gps-map__svg--base" data-testid="map-svg" aria-hidden="true" focusable="false" viewBox="0 0 656 429">
      <g class="gps-map__layer gps-map__layer--world-fill" data-testid="map-world-fill" aria-hidden="true">
        <g class="gps-map__world-fill-copy" transform="translate(…) scale(…)">
          <path class="gps-map__country gps-map__country--a" d="M…Z" fill-rule="evenodd"/>
          <path class="gps-map__country gps-map__country--b" d="M…Z" fill-rule="evenodd"/>
        </g>
      </g>
    </svg>

    <!-- 中间层：所有可见卫星瓦片画进同一个 canvas；无影像/加载中/失败时 hidden -->
    <canvas class="gps-map__satellite" data-testid="map-satellite" aria-hidden="true" hidden></canvas>

    <!-- 顶层：矢量边界描边、经纬网、自机/精度/航迹/航向始终在卫星之上 -->
    <svg class="gps-map__svg gps-map__svg--overlay" data-testid="map-overlay-svg" aria-hidden="true" focusable="false" viewBox="0 0 656 429">
      <g data-testid="map-world" aria-hidden="true">
        <g class="gps-map__world-copy" data-testid="map-world-copy" data-world-copy="0" transform="translate(…) scale(…)">
          <path class="gps-map__country gps-map__country--a" d="M…Z" fill-rule="evenodd"/>
          <path class="gps-map__country gps-map__country--b" d="M…Z" fill-rule="evenodd"/>
        </g>
        <!-- 视需要还有 data-world-copy="-1"、1 … 的相邻 360° 副本 -->
      </g>
      <path data-testid="map-graticule" class="gps-map__graticule" aria-hidden="true"/>
      <g aria-hidden="true">
        <ellipse data-testid="map-accuracy" class="gps-map__accuracy" rx="…" ry="…"/>
        <g data-testid="map-heading" class="gps-map__vector gps-map__vector--heading">
          <line/><polygon/>
        </g>
        <g data-testid="map-track" class="gps-map__vector gps-map__vector--track">
          <line/><polygon/>
        </g>
        <g data-testid="map-ownship" class="gps-map__ownship" data-orientation="heading|track|none"
           transform="translate(x y)">
          <circle class="gps-map__ownship-halo" r="15"/>
          <circle class="gps-map__ownship-ring" r="6.5"/>
          <path class="gps-map__ownship-glyph" transform="rotate(65)"/>
          <circle class="gps-map__ownship-dot" r="2.1"/>
        </g>
      </g>
    </svg>

    <div class="gps-map__placeholder" data-testid="map-placeholder" role="status">…</div>
    <div class="gps-map__badge" data-testid="map-offline-badge">…</div>

    <div class="gps-map__controls" data-testid="map-controls" data-map-controls="true">
      <div class="gps-map__zoom" role="group" aria-label="地图缩放">
        <button type="button" data-testid="zoom-in"  aria-label="放大地图" title="放大地图（+）">+</button>
        <button type="button" data-testid="zoom-out" aria-label="缩小地图" title="缩小地图（−）">−</button>
      </div>
      <button type="button" class="gps-map__btn--recenter" data-testid="map-recenter" aria-label="回到自机位置">
        回到自机
      </button>
    </div>

    <div class="gps-map__readout" data-testid="map-readout">
      <span>自机 <span data-testid="map-coords">23.1291°N · 113.2644°E</span></span>
      <span data-testid="map-motion">航迹 072° · 航向 065°</span>
      <span>范围 <span data-testid="map-range">北界 … · 南界 … · 西界 … · 东界 …</span></span>
    </div>
  </div>

  <p class="gps-map__attribution" data-testid="map-attribution">底图：Natural Earth…非导航地图</p>
  <span class="gps-map__sr" data-testid="map-a11y-status" role="status" aria-live="polite">…</span>
</div>
```

### 5.2 稳定 `data-testid` 表（`MAP_TEST_IDS`）

| testid | 元素 | 可见性 / 备注 |
| --- | --- | --- |
| `map-root` | 组件根 `div`（`role=region`） | 始终存在；属性 `data-has-position="true|false"`、`data-following="true|false"`、`data-offline="true"`、`data-satellite="disabled|loading|unavailable|ready|active"`（`active` = 当前视野至少画出一张影像瓦片） |
| `map-stage` | 可聚焦画布（`tabindex="0"`，`role=group`） | 拖拽/滚轮/捏合/键盘手势的接收区；`aria-describedby` 指向操作说明 |
| `map-svg` | 底层填充 `svg` | `aria-hidden="true"`，`viewBox="0 0 宽 高"` 与舞台盒一致（1:1）；只画海洋/陆地填充 |
| `map-satellite` | 单个卫星层 `canvas` | 有影像像素时可见；无影像/加载中/失败时 `hidden`；所有可见瓦片画在同一画布，无逐瓦片 DOM |
| `map-overlay-svg` | 顶层 `svg` | 承载 `map-world`（仅描边）、经纬网、自机/精度/航迹/航向；层叠顺序在 `map-satellite` 之上 |
| `map-world-fill` | 底层世界填充 `g` | 只用于矢量填充；`map-world` 则位于顶层覆盖层 |
| `map-world` | 顶层世界轮廓 `g` | 内部包含一个或多个 `map-world-copy`；只描边、不遮挡卫星 |
| `map-world-copy` | 一个 360° 世界副本 `g` | **可能有多个**（整世界/跨日界线视野）；属性 `data-world-copy="…-1|0|1…"`；E2E 请用 `.first()` 或计数 |
| `map-graticule` | 经纬网 `path` | 图层关闭或无可见线时 `display:none` |
| `map-accuracy` | 精度范围 `ellipse` | 仅当 `accuracyM > 0` 且图层开启时可见；属性 `data-accuracy-m`；`cx/cy/rx/ry` 为屏幕 px |
| `map-track` | 航迹箭头组 `g`（line + polygon） | 仅当 `trackDeg != null` 且图层开启时可见；`data-bearing` |
| `map-heading` | 航向箭头组 `g` | 仅当 `headingDeg != null` 且图层开启时可见；`data-bearing` |
| `map-ownship` | 自机标记组 `g` | 有位置时 `display` 为空（在视野外时被 SVG 视口裁掉）；属性 `data-orientation="heading|track|none"`；`transform="translate(x y)"` |
| `map-placeholder` | 占位提示 `div`（`role=status`） | 无定位时可见，文案含“等待 GPS 位置…”；有定位时 `hidden` |
| `map-controls` | 控件容器（`data-map-controls="true"`） | 事件系统据此忽略控件上的拖拽/滚轮/双击；其子元素 `pointer-events:auto` |
| `zoom-in` | 放大按钮（原生 `button`） | `aria-label="放大地图"`、`title="放大地图（+）"`；到最大缩放时 `disabled` |
| `zoom-out` | 缩小按钮（原生 `button`） | `aria-label="缩小地图"`、`title="缩小地图（−）"`；到最小缩放（整世界）时 `disabled` |
| `map-recenter` | 历史选择器常量（2026-12-30 起不再渲染按钮） | 现用双击地图/触屏双击回到自机；键盘 Home/0 保留 |
| `map-offline-badge` | “离线底图”徽标 | 静态文本“离线底图” |
| `map-readout` | 读数容器 | 底部浮层（`pointer-events:none`） |
| `map-coords` | 自机经纬度文本 | 格式 `23.1291°N · 113.2644°E`；无定位为“无定位” |
| `map-motion` | 航迹/航向文本 | 例如 `航迹 072° · 航向 065°`；两者都未知时 `hidden` |
| `map-range` | 当前投影范围文本 | 例如 `北界 24.106°N · 南界 22.152°N · 西界 111.764°E · 东界 114.764°E`；跨日界线时追加 `· 跨日界线`，全球经度覆盖时追加 `· 全球经度`；文本内的不换行空格只用于排版 |
| `map-attribution` | 底图与许可说明 `p` | 始终可见；有卫星时在 Natural Earth 署名后追加 EOX 原文（`卫星影像：…`），完整文案见 §8 |
| `map-instructions` | 视觉隐藏的操作说明 `p` | 供 `aria-describedby` 引用；唯一 id 形如 `gps-map-help-<n>` |
| `map-a11y-status` | 视觉隐藏的播报区（`role=status`） | 仅在“有/无有效定位”状态切换时更新。**注意不叫 `map-status`**：主界面已有 `data-testid="map-status"`（地图上方状态行），避免重复 |

其他约定：

- 缩放按钮的 testid 就是 `zoom-in` / `zoom-out`（与主界面/E2E 示例一致），不带 `map-` 前缀。
- 组件内没有误导性的 `<h1>/<h2>/<h3>` 标题；标题由宿主负责。
- `map-ownship` 等 SVG 覆盖层在无位置时是 `style.display='none'`，而不是从 DOM 移除（有位置时即便用户把自机平移到视野外元素仍在，只是被 SVG 视口裁掉）。
- 自机/控件全部带 `aria-label` 或可见文本；所有按钮为 `type="button"`，最小触控尺寸 34×34（回到自机 32px 高）。

---

## 6. 交互与行为规则

### 6.1 跟随 / 缩放 / 平移（核心语义）

| 场景 | 行为 |
| --- | --- |
| 无定位初始 | 视图中心 (0°, 0°)，缩放 = 适配整世界 `fitWorldScale(width, height) = min(width/360, height/180)`；显示世界轮廓 + 占位；`zoom-out` 禁用；`map-recenter` 禁用 |
| 有定位初始（无显式 `view.pxPerDegree`） | 居中自机；缩放 = `clamp(width / followZoomDegrees, min, max)`（默认横向约 3° 视野，具体经度跨度随中心经度与纬度投影无关，恒为 3° 经度宽度）；`following=true` |
| 跟随中的 `setPosition` | 只更新视图中心到新自机；**不改变 `pxPerDegree`**；精度/方向覆盖层按新值重画；若自机在视口内则保持居中 |
| 自由浏览中的 `setPosition` | 视图中心、缩放完全不变；仅更新自机、读数和覆盖层位置 |
| 首次有效定位（此前无有效位置） | 自动把 `following` 设为 `true`，居中自机；若当前缩放小于 `followScale` 则抬到 `followScale`（已有更近缩放则保留） |
| `panBy` / 拖拽 | 视图中心按像素反向移动（向右拖 → 中心向西），缩放不变；`following=false`；到达 ±90° 纬度后夹取并停止 |
| `zoomBy` / 按钮 / 滚轮 / 双击 | 不改变 `following`。跟随且有自机时以自机为不动点并居中；否则按钮以视口中心、滚轮/双击以鼠标位置为不动点（保持该点地理坐标不变） |
| `recenter` | 恢复 `following=true`、居中自机；若当前比默认跟随视野更远（`pxPerDegree < followScale`）则拉近到 `followScale`；已放大得更近则保持 |
| 缩放范围 | `min = fitWorldScale(width, height)`（整世界），`max = 65536 px/度`（或更小的 `maxPxPerDegree`）。到边界后返回 `false`、按钮禁用 |
| `clearPosition` / 非法位置 | 位置清空、显示占位、`following=true`；视图中心/缩放保持不动（避免画面跳动）；下一次有效定位按“首次定位”处理 |
| 容器尺寸变化 | 中心与缩放保持（缩放仅按新范围夹取）；`following` 且有位置时中心继续对准自机；`followScale` 随新宽度重算（`recenter`/首次定位时使用） |
| 开始隐藏、之后可见的容器 | 若定位在隐藏期间到达，首次量到真实尺寸时按真实宽度重新套用默认跟随视野（`pendingInitialFollowScale`）；用户已放大得更近则保留 |

> 为什么 `setPosition` 不会重置缩放：视图中心与缩放是模型里独立的字段；跟随只写 `centerLat/centerLon`，缩放只在用户操作（`zoomAt`/`recenter` 的拉近/首次定位）时修改。`MapModel` 单测与 Edge 核验都直接断言了这一点。

### 6.2 指针 / 触控 / 键盘

- **拖拽**：`pointerdown`（主键/触摸/笔）→ `setPointerCapture` → `pointermove` 的逐帧像素差调用 `panBy`；`pointerup`/`pointercancel`/`lostpointercapture` 正确结束；窗口失焦取消手势。控件区域（`[data-map-controls]`）不参与拖拽。
- **双指捏合**：第二根手指按下时建立两指距离与中点基准；移动时平移中点并缩放两指距离比（以中点为锚，跟随中则以自机为锚）；任一手指抬起/取消后用剩余手指重建单指拖拽基准。`pointerdown` 对非触摸输入只接受主键。Edge 无头核验使用 CDP `Input.dispatchTouchEvent` 注入真实双指触摸（36px → 76px，约 2.1× 放大）。
- **滚轮/触控板**：`wheel` 以非 passive 监听并 `preventDefault`（阻止页面在画布上滚动）；`deltaMode` 为行/页时换算为像素；倍率 `clamp(exp(-deltaY × 0.0015), 0.25, 4)`；指针在控件区域时不拦截。
- **双击**：×2 放大，锚点为双击位置（跟随中为自机）。
- **键盘**（需先让 `map-stage` 获得焦点；Tab 可到达）：
  - `←` `→` `↑` `↓`：平移 48px（按住 `Shift` 为 160px）
  - `+` / `=`：放大 ×1.6；`-` / `_`：缩小 ÷1.6
  - `Home` / `0`：回到自机（无定位时不拦截浏览器默认行为）
  - `Ctrl`/`Meta`/`Alt` 组合不拦截；事件目标不是画布（例如焦点在按钮上）时，画布不处理，按钮的 Enter/Space 由浏览器原生触发
  - 画布被聚焦时显示 `:focus-visible` 内描边；Tab 顺序：画布 → 放大 → 缩小 → 回到自机
- **按钮**：原生 `<button type="button">`，支持鼠标、触摸、Enter/Space；禁用状态使用原生 `disabled`。

### 6.3 覆盖层显示规则

- **自机**：位置有效时显示；始终位于投影后的屏幕坐标。`headingDeg ?? trackDeg` 存在时显示方向箭头（优先航向，其次航迹）并按该角度旋转；两者都没有时**隐藏方向箭头**，只保留圆环与中心圆点，避免暗示一个未知航向。`data-orientation` 反映用了哪一个。
- **精度范围**：`accuracyM` 为正有限数且 `layers.accuracy` 为真时，绘制以自机为圆心的 `ellipse(rx, ry)`；`accuracyM` 为 `0`/`null`/图层关闭时不绘制。
- **航迹箭头**：`trackDeg != null` 且 `layers.track`；琥珀色虚线，固定屏幕长度 48px。
- **航向箭头**：`headingDeg != null` 且 `layers.heading`；青色实线，固定屏幕长度 36px。
- **方向指示的语义**：两条箭头都从自机屏幕位置向外延伸，长度**固定为屏幕像素**，只表示方向，**不代表距离、速度或到达时间**；方向数据由调用方提供（GPS 航迹/罗盘/GPS 地面航向），组件不自行推断。
- **经纬网**：步长从 `0.001°` 到 `90°` 中选使屏幕间距 ≥ 56px 的最小值；经线只画在南北极投影线之间；跨日界线时经线在屏幕坐标中连续、不重复。
- **读数**：自机经纬度（4 位小数，约 11m 显示精度）、航迹/航向（三位数角度）、当前视野四至（小数位随缩放：≤20 px/° → 1 位，≤200 → 2 位，≤2000 → 3 位，更大 → 4 位）。范围文本不含“北界 24°N”这类数值与方向符号不一致的写法：北界/南界显示带 N/S 后缀的纬度，西界/东界带 E/W 后缀的经度。

---

## 7. 投影、数学与显示近似

### 7.1 等距圆柱投影

对视图中心 `(centerLat, centerLon)`、缩放 `s = pxPerDegree`、舞台 `W×H`：

```
Δlon = normalize( lon − centerLon ) ∈ [−180, 180)
x = W/2 + Δlon × s
y = H/2 − (lat − centerLat) × s
```

- 经度：`normalizeLongitude` 把任何有限数归一化到 [-180, 180)；`shortestLongitudeDelta` 处理跨 180° 经线（179° 到 -179° 的差为 2°）。
- 纬度：中心夹在 [-90, 90]；`viewBounds` 的北/南界也夹在 ±90；屏幕在极区之外的空白不会伪造陆地。经纬网经线只画在极线之间。
- 世界底图：环的经度在编译时按“相邻点最短方向”连续化（可超出 ±180），洞环锚定到所属外环；渲染时按 `360° × s` 的整数倍平移复制世界副本（仅保留与视口相交的副本，最多 16 个）。国家按索引奇偶合成两条 path 并以深浅两种陆地色填充，`fill-rule="evenodd"` 正确镂空内湖/洞。
- 描边：不依赖 `vector-effect` 的浏览器支持，而是在世界副本组上设置 `stroke-width = 0.75 / s`（局部单位），保证任何倍率下约 0.75 CSS px。
- 性能：国家轮廓（756KB JSON）只在启动时编译一次；平移/缩放每帧只更新世界副本的 `transform`、经纬网 path、覆盖层属性与读数文本，不重建底图 path 字符串。

### 7.2 精度圈换算

```
cosLat = max(cos(lat), 0.01)                    // 极地附近显示上限：东西向最多放大 100 倍
rxPx = accuracyM / (111320 × cosLat) × s
ryPx = accuracyM / 110574 × s
```

- 地面上的正圆在等距圆柱投影下变成东西向拉宽的椭圆，所以用 `ellipse(rx, ry)` 而不是 `circle`。例如北纬 23.13° 时 `rx/ry ≈ 1.080`。
- 换算用的是经纬度每度的近似长度（赤道经度 111,320 m、纬度 110,574 m），不是椭球大地线的最精确算法；仅作参考显示。
- 真实手机的 5–20 m GPS 精度在区域尺度（如 3° 视野、约 220 px/°）下只有约 0.02–0.04 px，**肉眼不可见是正确结果**，不是漏画。放大到 65536 px/° 时 20 m 约 12 px，才可观察。开发演示把示例精度设为 15 km 只是为了在区域视图里看清精度圈；真实数据如何传入由调用方决定。
- 屏幕绘制半径上限为 1,000,000 px（再大也会被视口裁掉，限幅仅为了避免极端数值）。
- 精度值的统计含义由调用方决定（通常为 68% 水平精度半径）；组件不会把圆画成“保证范围”。

### 7.3 方位向量

```
bearing 0° = 屏幕正上方（北），90° = 右（东），180° = 下（南），270° = 左（西）
dx = sin(bearing) × length,  dy = −cos(bearing) × length
```

箭头为 `line + polygon`（尖端 + 两翼）；线段终点缩到箭头底边，避免线头戳出尖端。方向只表示角度，长度固定（航迹 48px、航向 36px）。

### 7.4 经纬网

- 可选步长（度，升序）：`0.001, 0.002, 0.005, 0.01, 0.02, 0.025, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 45, 60, 90`；选择第一个满足 `step × s ≥ 56px` 的步长（都不满足时退回 90°）。
- 经度线位置按相对视图中心的连续经度计算，再映射为屏幕 x（跨日界线时 x 单调递增、无 ±360 跳跃）；经度标签归一化后用于测试。
- 平行圈只取 [-90, 90] 内的整步长；经线 y 范围夹在南北极投影线之间并裁到视口。

### 7.5 初始视野与边界（数值）

- 默认跟随视野：横向 3°（`followZoomDegrees = 3`）；实际屏幕宽度为 `width − 2×边框`。实测桌面演示舞台 657.09×428 px → 约 219.03 px/°，横向经度跨度 3.0°；手机 390×844 下舞台 350×265.5 px → 约 116.67 px/°。
- 初始无定位：整世界适配 `min(W/360, H/180)`；桌面演示的占位地图舞台 394.91×195.5 px → 最小缩放约 1.086 px/°；桌面主地图 657.09×428 px → 最小缩放约 1.825 px/°；手机主地图 350×265.5 px → 最小缩放约 0.972 px/°。
- 缩放硬上限：`MAX_PX_PER_DEGREE = 65536`。该倍率下 1° 经度约 6.5 万 CSS px，足以看几十米的精度圈；但底图仍只有国家/海岸轮廓，不会出现街道。
- 默认 `followZoomDegrees` 与 `MAX_PX_PER_DEGREE` 均可通过选项调整（后者不能超过硬上限）。

---

## 8. 底图数据、许可与署名

### 8.1 数据来源

- 包：`world-atlas@2.0.2`（node_modules/world-atlas/LICENSE、package.json）。
- 文件：`world-atlas/countries-50m.json`（756,414 字节；gzip 约 232.9 KB）。
- 上游：Natural Earth 4.1.0 的 **Admin 0 – Countries**，1:50m（中比例尺）矢量数据；由 world-atlas 转为 TopoJSON。
- 运行时转换：`topojson-client@3.1.0` 的 `feature(topology, objects.countries)` → GeoJSON；`compileWorld` 再把每个外环/洞环连续化。
- 编译结果（实测）：241 个国家/地区要素、1,616 个多边形、1,629 个环、97,910 个顶点（已去掉闭合重复点；坐标有效性与纬度范围均在编译时校验）。`WORLD_PATHS` 生成 `even` / `odd` 两条 path 字符串。
- 渲染方式：底层矢量填充（海洋/陆地深色）→ 可选卫星 canvas → 顶层矢量描边/经纬网/自机与方向覆盖；卫星不是地形图，也没有高程着色。
- **可选本地卫星包**：`public/map-tiles/eox2025/`，EOxCloudless 2025，CC BY-NC-SA 4.0。2026-12-30 实测 2,980 个文件（2,957 JPEG + 23 个 EOX 无影像纯白 PNG 占位）、42,437,896 B（40.47 MiB）；覆盖 global z0–4、中国 bbox z5–8、广州/珠三角 bbox z9–12。文件与 manifest 由 `scripts/fetch_satellite_tiles.py` 下载，`.gitignore` 排除、不入仓库；没有本地包时地图只有矢量层。详见 [satellite-map.md](satellite-map.md)。

### 8.2 运行时离线

- `countries-50m.json` 通过静态 `import` 进入 Vite 打包产物；矢量部分无运行时网络请求。卫星层仅对本机/同源 manifest 与瓦片 `/map-tiles/eox2025/{z}/{x}/{y}.jpg` 发 GET；不请求任何在线 EOX 服务、字体、图标、脚本或样式，跨源 URL 一律拒绝。
- 没有 `manifest.json`（未运行下载脚本、CI、干净克隆）时完全不请求瓦片，`data-satellite="unavailable"`，矢量底图照常；`satelliteManifestUrl: null` 时为 `disabled`。
- 有卫星包时，当前视野的瓦片由单个 canvas 绘制（LRU 64 张解码图、失败 URL 一次后不重试、占位瓦片在规划阶段剔除、不创建逐瓦片 DOM）；map 层只保留 `map-svg`/`map-satellite`/`map-overlay-svg` 三块图形层。清单/瓦片加载异步完成后仅重绘卫星 canvas 与署名，不重建矢量 path。
- 主应用由 `vite-plugin-pwa` 预缓存构建产物后，断网时矢量地图照常加载；卫星包存在时 2,980 个本地瓦片也预缓存（本机实测最终构建 SW 共 3,073 条 / 约 48.8 MiB（49,964 KiB），含原有资源、机场点 JSON、新应用图标与 `includeAssets`/glob 的少量重复条目；其中地图瓦片 2,980 个唯一 URL）。断网重载后卫星层仍可用；没有瓦片包时仅预缓存原有资源。
- 构建体积（含卫星包的实测）：`dist` 约 3,040 个文件、52,114,100 B；`sw.js` 约 256 KB（预缓存清单随地图包增长）。不含瓦片时保持原有约 8–9 MB 构建。`base: './'` / `--base` 子路径下，manifest 与瓦片按 `document.baseURI` / manifest 所在目录解析。

### 8.3 署名

组件底部内置（始终可见，`data-testid="map-attribution"`）。无卫星（未安装瓦片包、禁用或当前视野无覆盖）时：

> 底图：Natural Earth（公有领域）· world-atlas © 2013–2019 Michael Bostock（ISC）· TopoJSON client © 2012–2019 Michael Bostock（ISC）· 仅作位置参考，非导航地图

有卫星瓦片被当前视野规划到时（包括加载中，`data-satellite` 为 `loading`/`ready`/`active`），在基础文案后原样追加：

> · 卫星影像：EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)

EOX 署名只在卫星层生效时出现（缺失/禁用/无覆盖时不会误挂 EOX），且显示时始终伴随地图；因此包含卫星影像的截图、录屏也带有署名。主界面原先在卡片下方另有自己的说明文字（由主界面维护），现在按严格可见范围隐藏；组件内署名仍保证组件被单独复用/截图时随图携带。地图上的“离线底图”徽标文字保持不变，卫星状态通过 `data-satellite` 查询，不新增可见控件。

### 8.4 许可文本

**Natural Earth**：数据属于公有领域（public domain），可自由使用、修改与分发；自然地球不背书本应用。参考：<https://www.naturalearthdata.com/about/terms-of-use/>。world-atlas 的 README 说明其数据来自 Natural Earth。

**world-atlas@2.0.2（ISC）**：

```text
Copyright 2013-2019 Michael Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

**topojson-client@3.1.0（ISC）**：

```text
Copyright 2012-2019 Michael Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

**EOxCloudless 2025（CC BY-NC-SA 4.0，可选本地卫星包）**：EOxCloudless 2025 (Sentinel-2 cloudless)，© EOX IT Services GmbH，许可见 <https://creativecommons.org/licenses/by-nc-sa/4.0/>。地图显示影像时的必需署名为 `EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)`（当前 EOX FAQ 形式；旧版 2016 表述同时记录在许可文件中）。EOX 要求署名在影像显示时可见，并嵌入包含影像的截图/视频/导出；也要求遵守 Fair Use、不把原始瓦片作为独立 GIS 数据集再分发。本项目只把下载的 2,980 个瓦片作本地嵌入式离线底图、`.gitignore` 排除；完整说明见 [satellite-map.md](satellite-map.md)、`public/licenses/EOxCloudless-2025.txt` 与 `THIRD_PARTY_NOTICES.md`。

发布提示：以上许可/署名文本应随源码与分发包保留（本文件 + 组件底部署名 + node_modules 中的 LICENSE）；不要把 Natural Earth 或 EOX 表述为对本应用的认可。国界/地区名称与划分采用 Natural Earth 数据集原有表达，本项目不对其政治立场作任何判断。

---

## 9. 与真实导航地图的差异（已知限制）

1. **不是导航级**：没有航路、机场、导航台、空域、地形、障碍物、街道、POI、门牌、地名标注、比例尺；不能用于真实导航、飞行或任何安全关键决策。底部署名与占位文案都明确写明“非导航”。
2. **底图只有国家/海岸轮廓**：1:50m 矢量经过制图综合，小岛、狭窄海峡、海岸细节可能被简化或省略；最大缩放 65536 px/° 下也只是轮廓线的线性放大，不会出现更细的矢量数据。城市内部通常只有深色陆地填色，没有街道可看。
3. **卫星是本地可选包，且有覆盖/清晰度限制**：只有运行 `scripts/fetch_satellite_tiles.py` 并重新构建后才有影像；仓库不含瓦片。EOxCloudless 2025 是 2025 年影像的静态无云拼图，非实时；全球 z0–4、中国 z5–8、广州/珠三角 z9–12，覆盖外/放大后只能上采样或回退矢量。23 个 z3/z4 纯海洋/极区瓦片是 EOX 无影像占位，地图跳过并显示矢量海洋。没有道路、地名、机场、障碍物等标注；许可/署名见 §8 与 [satellite-map.md](satellite-map.md)。
4. **等距圆柱投影的变形**：高纬地区东西向/面积明显拉伸（格陵兰、斯瓦尔巴、南极等会显得宽大），精度圈变成椭圆，方向与距离不能用屏幕尺量；经线只在南北极之间绘制；极区之外的视口区域是空白海洋底色。等角/等积投影（如 Web 墨卡托、兰伯特等角圆锥）不在本次范围内。卫星层把 Web Mercator 瓦片按水平条带重采样到等距圆柱画布，高纬有比例/形状近似；两者不是精确量测底图。
5. **精度圈可见性**：如实按米到像素换算，真实 GPS 精度（数米到数十米）在国家级/区域级缩放下是亚像素，看不见属正常；不是 bug。极地附近的换算用 `cos(lat)` 下限 0.01 做显示保护。
6. **跨日界线**：显示通过多个 360° 世界副本 + 连续经度环实现；真实的跨日界线国界/专属经济区划分未表达；经度标签在 ±180 处会同时出现 180°W/E（同一经线）。
7. **方位与航迹**：组件不推断方向；`trackDeg`/`headingDeg` 由调用方提供（可能是 GPS 航迹、设备航向或演示值）。箭头固定屏幕长度，不是速度/距离向量。两者都缺失时自机只画圆环+圆点。
8. **位置来源**：组件不读取 GPS、不判断数据新鲜度、不做卡尔曼/平滑；位置过期/错误由调用方（主界面的 GPS 管线）负责过滤。组件只清洗单次输入（NaN、纬度越界、类型错误）。
9. **离线后的自机在视野外**：自由浏览时自机可能离开视口，此时标记被 SVG 裁掉且没有边缘指向箭头；读数仍显示其经纬度，“回到自机”按钮可一键恢复。后续可考虑增加边缘指示。
10. **默认缩放的语义**：首次定位会从世界概览自动放大到约 3° 视野，这是产品选择，不是地理数据限制；可用 `view.pxPerDegree`、`followZoomDegrees` 或 `following:false` 调整。
11. **无障碍**：画布内的自机/箭头对屏幕阅读器不可见（`aria-hidden`）；位置/方向信息通过读数文本、隐藏状态播报区与外部主界面的 `map-status` 区域提供。图形化地图本身无法被纯语音完整替代；高对比/强制颜色模式做了基本适配（按钮边框、焦点轮廓）。
12. **浏览器**：依赖 ES2022、SVG、Pointer Events、ResizeObserver、`Element.closest`、CSS `@container`（仅用于矮容器的占位排版，不支持时回退居中布局）。不支持旧版 IE；旧浏览器缺少 `ResizeObserver` 时有 `window.resize` 回退。CDP 触摸核验在 Edge（Chromium）下完成，未在真实 iOS Safari/Firefox 实机上逐项验证；指针捕获与双指逻辑使用标准 Pointer Events，理论上兼容支持该 API 的移动浏览器。
13. **性能**：世界副本与静态 path 字符串在模块加载时编译（约数十毫秒，取决于设备）；每次平移/缩放同步重绘，未做 rAF 节流。典型桌面/手机可用；极端宽高比且缩到最小缩放时会生成较多世界副本（上限 16 个）。如需进一步减包，可预生成 path 模块。
14. **数据更新**：Natural Earth 1:50m 与 world-atlas 2.0.2 是静态版本；如需更新，升级 `world-atlas` 并重跑单测（顶点数/要素数断言可能需同步调整）。
15. **共享契约与集成**：本模块不要求修改 `src/main.ts`、`src/types.ts` 或全局 CSS；卫星层默认自动发现本地 manifest（可用 `satelliteManifestUrl` 关闭/覆盖），地图 DOM 中新增 `map-satellite`/`map-overlay-svg`/`map-world-fill`，图层顺序与状态属性见 §5。PWA 的 `globPatterns` 由项目配置包含 `jpg/jpeg`；瓦片下载与构建步骤见 [satellite-map.md](satellite-map.md)。

---

## 10. 可访问性细节

- 根元素：`role="region"` + `aria-label`（可由 `ariaLabel` 覆盖）。
- 画布：`role="group"`、`aria-label="地图画布"`、`tabindex="0"`、`aria-describedby` 指向操作说明；`:focus-visible` 有 2px 亮色内描边。
- 按钮：原生 `button`，有 `aria-label` + `title` + 可见文本/符号；禁用用原生 `disabled`；`:focus-visible` 2px 青色外描边，`offset: 2px`。
- 占位：`role="status"`，文案“等待 GPS 位置…”；有定位时 `hidden`。
- 状态播报：`role="status" aria-live="polite"`（`map-a11y-status`）只在有/无定位切换时更新，避免 GPS 高频更新骚扰读屏。
- SVG 装饰层全部 `aria-hidden="true"`、`focusable="false"`；读数文本、徽标、署名均是可读 DOM 文本。
- 动效：自机光环仅做 2.8s 透明度呼吸；`prefers-reduced-motion: reduce` 时关闭动画与按钮过渡。
- 强制颜色（`forced-colors: active`）：按钮/读数/徽标使用系统颜色并保留可见边框，焦点使用 `Highlight`。
- 触控尺寸：缩放按钮 34×34，回到自机至少 32px 高、最小宽度约 88px（含可见文本“回到自机”）。
- 字体：只用系统字体栈（`Segoe UI` / `Microsoft YaHei` / `PingFang SC` / `Noto Sans SC` / `system-ui`），不加载外部字体或图标字体；图标是组件内联 SVG。

---

## 11. 验证与测试

### 11.1 单元测试（Node / Vitest）

```powershell
cd gps-pfd
npx vitest run tests/map.test.ts tests/map-satellite.test.ts
#  Test Files  2 passed (2)
#       Tests  93 passed (93)
```

覆盖内容：

- 经度归一（含 180、540、−190、720 等）、最短经度差（跨日界线）、角度归一；位置清洗（合法/非法/可选字段）；haversine（赤道 1°、跨日界线、极点、无效输入）；精度圈（赤道换算值、纬度拉宽比例、倍率/精度单调性、极点有限值、无效输入零半径）；方位向量（四个基准方向、45°、未归一化角度、非法输入）；格式化（纬度/经度/方位角/范围/精度选择）。
- 等距圆柱投影（中心、方向、跨日界线、未归一化经度）、反投影与往返、无效输入 NaN；`viewBounds`（普通、跨日界线、全球覆盖、极地夹取、无效视图）；`formatViewRange`（多场景精确文本）；`buildGraticule`/`graticulePath`（区域、整世界、跨日界线、极高缩放、南北极、自定义间距、无效视图、非有限坐标过滤）。
- `MapModel`：无位置/有位置初始化；`setPosition` 首次/后续；跟随中缩放不变；拖拽退出跟随；自由浏览更新位置不动视图；`recenter` 的“拉近但不缩小用户缩放”；`zoomAt` 锚点不变性（非跟随 vs 跟随）；缩放夹取与无效倍率；`panBy` 方向、日界线环绕、极点夹取；极地定位；`clearPosition` 与恢复；非法位置循环；选项/别名/优先级；`followZoomDegrees`/`maxPxPerDegree`；`setSize` 夹取；`setLayers`；快照深拷贝；`destroy` 幂等与后续空操作。
- 底图编译：真实 `world-atlas/countries-50m.json` 的要素/多边形/环/顶点点数与关键国家（China、USA、Fiji、France、Antarctica）；坐标有限性、纬度合法、经度跨度 ≤360°；`WORLD_PATHS` 无 NaN/Infinity、每个环一个 `M` 子路径、两条填充组非空；合成的跨日界线多边形（两个洞环分别锚定 175–178 与 184–187）exact path；MultiPolygon/缺 id/缺 name/NaN/越界/空要素的健壮性；奇偶分组。
- 选择器契约：`MAP_TEST_IDS` 唯一、ASCII、短标识，且包含 `map-root`、`map-recenter`、`zoom-in`、`zoom-out` 等。
- `tests/map-satellite.test.ts`（36 个）：manifest 字段/错误 schema 回退、占位字段与多种路径写法、默认相对发现/子路径/跨源拒绝、Web Mercator 数学、真实范围 2980 (`global 341 + china 2078 + guangzhou 561`)、DPR/Z 选择、分层 clamp 与叠放、bbox 与跨日界线裁剪、占位瓦片零规划、署名原文拼接与真实 manifest 的署名断言。

`npx tsc --noEmit`：2026-12-29 全项目复跑 0 错误；完整 Vitest/Playwright 结果记录在 [testing.md](testing.md) 与 [satellite-map.md](satellite-map.md)。卫星纯函数测试不访问真实瓦片，CI 无瓦片包时照常运行；真实 manifest/瓦片由 Edge 无头与可选 E2E 在本地验证。

### 11.2 Edge 无头真实浏览器核验

**2026-12-29 卫星层新增核验**：Edge 无头对合成 manifest/瓦片做了 13 项检查（子路径自动发现、canvas 尺寸=舞台×DPR、占位区域透明且零请求、Z=4 只用 global z4、Z=5 叠 china z5、Z=12→14 最高 z12、单瓦片 404 只请求一次不破坏地图、缺失/坏 JSON/错 schema 回退、`null` 禁用、销毁、DPR=2 叠 guangzhou z9、拖拽/缩放/回中、0 外部请求与 0 console error），全部通过；对真实 manifest 与真实瓦片又验证了默认广州视野 8 张瓦片、放大后累计 26 张（z4/z8/z9/z10），以及拖拽/回中后仍全部成功、0 外部请求、0 错误、署名含 EOx 原文。正式主界面构建产物的 E2E（可选卫星用例与离线 PWA 断言）在本机瓦片包存在时 10/10 通过；纯函数/回退的完整矩阵见 [satellite-map.md](satellite-map.md) §验证记录与 `tests/e2e/app.spec.ts`。

开发期在 Windows 沙箱用 Edge 无头做过 28 项真实交互核验（局部 harness，非正式主界面）；临时脚本和日志不随仓库提交。以下保留当时的结果摘要：

- 页面加载、两张地图挂载；主地图初始 self/精度/航迹/航向/占位/读数/署名；无定位地图的占位、禁用态、世界轮廓双色填充。
- 按钮可访问名称、`type=button`、尺寸；画布 `tabindex`/`aria-describedby`/`role`；SVG `aria-hidden`；说明文本；组件无标题元素；状态区 `role=status`。
- SVG `viewBox` 与舞台/容器尺寸 1:1 对齐；桌面 1280×900 与移动 390×844 截图（`map-desktop.png`、`map-main-regional.png`、`map-placeholder-world.png`、`map-mobile.png`、`map-main-mobile.png` 等）。
- 缩放按钮 ×1.6/还原；缩到整世界时 `zoom-out` 禁用、多世界副本可见；`recenter` 拉回 3° 跟随视野并居中。
- 滚轮上下缩放（跟随不取消、自机居中）；拖拽平移（退出跟随、像素位移精确、缩放不变）；`setPosition` 不重置自由浏览的视图/缩放、recenter 后继续跟随且缩放保留；精度圈 `rx/ry` 与公式断言。
- 清空定位（占位/隐藏覆盖层/读数/禁用按钮/视图不变/可恢复）；非法位置与 `null`（返回 false、占位、视图不变、不抛错）；图层开关（精度/航迹/航向/经纬网分别隐藏/恢复；仅航向、无方向、`accuracyM=0` 等分支）。
- 键盘：方向键平移 48px、`+`/`-` 缩放、`Home`/`0` 回到自机、按钮 Enter 触发；双击 ×2 且双击点地理坐标不变（按 Chromium 整数鼠标坐标断言）。
- 跨 180° 经线（斐济附近）：`bounds.spansAntimeridian`、双副本连续、范围读数含“跨日界线”、自机居中（`map-main-antimeridian.png`）；近极地 89.9°N：北界夹到 90、精度圈有限且显著东西向拉宽、经纬网有限（数值断言），另在斯瓦尔巴截图（`map-main-polar.png`）。
- 隐藏容器初始挂载：先用默认宽度（120 px/°），真实显示（500px 宿主 → 498px 舞台）后自动校正为 3° 跟随视野（166 px/°）。
- `ResizeObserver` 视口从 1280→1000→1280 时 `viewBox`/模型宽度自动跟随。
- 网络（卫星层加入前的记录）：全部本地、仅 document/script/stylesheet、外部请求 0；无在线瓦片/字体/图标/脚本/图片。加入本地卫星层后改为同源 GET manifest/瓦片，2026-12-29 的 E2E 已验证仍为 0 外部请求。
- 销毁占位地图：DOM 移除、容器清空、按钮禁用、再次 destroy 幂等、销毁后 `setPosition` 返回 false；桌面无控制台错误。
- 移动端：390×844 无横向溢出、地图填满容器、按钮 ≥30px 可点、无控制台错误；CDP **真实双指触摸** 36px→76px 捏合，约 2.1× 放大并退出跟随、点击“回到自机”恢复、点按放大按钮 ×1.6（`map-mobile-pinched.png`）。

### 11.3 正式主界面集成（记录）

- 正式构建成功；页面中 `[data-testid=map-root]` 恰有 1 个，地图卡宿主 342×360 时组件正常填充；实时模式（无头环境无定位权限）显示占位；`map-status`（主界面）1 个、`map-a11y-status`（组件）1 个，无重复；按钮可访问名称齐全。
- 点击主界面“进入 A320 程序演示”后，组件通过主界面调用 `setPosition` 显示自机 `23.3924°N · 113.2988°E`、`航迹 263° · 航向 263°`，自机可见、占位隐藏；页面无 `pageerror`/控制台错误。
- 最终主界面截图由 `npm run screenshots` 生成到 `screenshots/`（见 README），演示模式地图卡在桌面和手机截图中可见。

### 11.4 复现注意

- 开发期 artifacts 已清理并加入 `.gitignore`；正式主界面回归见 `tests/e2e/app.spec.ts` 与 [testing.md](testing.md)。`tests/map.test.ts` 本身不需要浏览器，Playwright 用例默认在 Windows 使用 Edge、其它平台使用自带 Chromium。

---

## 12. 设计取舍与后续可选改进

- **为什么矢量用 SVG、卫星用单个 Canvas**：覆盖层元素少（自机、精度、两条箭头、经纬网、少量世界副本），SVG 便于 CSS 主题、可访问文本、E2E 的 `data-testid` 与目视调试；底图 path 只生成一次并以 `<g transform>` 复用。卫星瓦片数量多且每帧可能变化，全部画进一个 canvas（无逐瓦片 DOM），并用 LRU 图片缓存和条带重采样控制内存/CPU；两者叠放由 DOM 顺序与 z-index 固定，覆盖层始终在卫星之上。
- **为什么预编译 path 而不是每帧重算**：世界底图约 9.8 万顶点，逐帧字符串拼接在移动端会成为瓶颈；当前方案把 `WORLD_PATHS.even/odd` 生成一次，平移/缩放只用 transform 与少量属性更新。
- **为什么等距圆柱**：不依赖 d3-geo 等投影库、公式可在文档中完整写出、经纬网/精度椭圆数学简单、跨日界线处理直观；代价是高纬变形（见 §9）。若面向高纬航线，可增加等角圆锥/等积投影作为可选模式。
- **可选的后续工作**（未在本次实现）：底图 path 模块预生成以减小启动解析；区域高精矢量包（离线下载）；自机在视野外的边缘指示；“比例尺”提示；夜间/白昼配色主题；自定义资源注入的底图；按需加载 world-atlas 110m 作为小屏回退；更多语言。

---

## 13. 关键不变量（维护者速查）

1. `setPosition` 永不修改 `pxPerDegree`；`following` 时只改 `centerLat/centerLon`。
2. 用户 `panBy`/拖拽会令 `following=false`；缩放（按钮/滚轮/键盘/双击/捏合）不改变 `following`。
3. `recenter` 只可能把缩放**拉近**到 `followScale`，绝不会把已放大的视图缩小。
4. 中心经度始终归一化到 [-180, 180)，中心纬度夹在 [-90, 90]，缩放夹在 `[fitWorldScale, maxPxPerDegree≤65536]`。
5. 任何非有限的数值、越界纬度、错误类型都不得进入渲染：清洗函数返回 `null`/NaN/零半径，组件不抛异常（仅构造时对无效容器/非浏览器环境抛错）。
6. 世界底图环的经度必须连续（相邻点差 ≤180°），洞与外环处于同一 360° 副本；风挡/读数不出现 NaN。
7. 组件只允许请求同源的本地卫星 manifest/瓦片（默认 `map-tiles/eox2025/`）；禁用/无清单时零瓦片请求。绝不加载跨源字体/图标/脚本/地图服务，不向 `public/` 或全局 CSS 写入内容（瓦片由独立下载脚本生成）。
8. 无定位时：占位可见、覆盖层隐藏、`map-recenter` 禁用；有定位时反向。
