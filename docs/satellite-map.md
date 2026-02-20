# 离线卫星地景底图（EOxCloudless 2025）

主界面的地图现在可以在**完全离线**时显示真实卫星影像，而不只是深色矢量轮廓。影像来自
**EOxCloudless 2025（Sentinel-2 cloudless）**，许可为 **CC BY-NC-SA 4.0**。本项目的离线包只下载了
中国及广州周边需要的瓦片；瓦片文件保存在本机 `public/map-tiles/eox2025/`，被 `.gitignore`
排除，不随 Git 仓库分发。仓库保留下载脚本、许可说明与地图渲染代码。

> 这不是导航级地图，也不用于飞行导航或安全决策。影像不提供道路名、地名、机场名、实时路况、
> 障碍物或高程等矢量标注；卫星影像的云量和拼接质量取决于 EOX 的 2025 版数据。

## 覆盖范围与实测体积

Web Mercator / XYZ 瓦片，按 `{z}/{x}/{y}.jpg` 保存；EOX 远端路径使用 `{z}/{y}/{x}.jpg` 顺序。
bbox 为 `[west, south, east, north]`，瓦片索引按四边取整，与 manifest 的 `layers` 一致。

| 图层 | 覆盖 bbox | 缩放级别 | 瓦片数 | 用途 |
| --- | --- | --- | ---: | --- |
| `global` | 全球 `[-180, -85.05112878, 180, 85.05112878]` | z0–4 | 341 | 世界/大洲视图的低清卫星底图 |
| `china` | 中国及邻近 `[73, 18, 135, 54]` | z5–8 | 2,078 | 中国全境区域级影像 |
| `guangzhou` | 广州/珠三角 `[112.8, 22.1, 114.3, 23.8]` | z9–12 | 561 | 本机所在区域的高清补充 |
| **合计** | | z0–12 | **2,980** | |

2026-12-30 在本机下载的实测结果：

- **2,980 / 2,980 个文件**（按层统计不重复：11.4% 在 global、69.7% 在 china、18.8% 在 guangzhou）；
- **2,957 张有效 JPEG**（实际影像，均为 256 × 256 RGB），**23 个 EOX 无影像占位**；
- 总字节 **42,437,896 B（40.47 MiB）**，加上 `manifest.json` 约 42.44 MB；
- 有效影像每张约 1.8–36.9 KB，中位数约 16.5 KB。全球层有 23 张纯海洋/极区瓦片没有卫星影像，
  EOX 返回 116 B 的 **256 × 256 不透明纯白 PNG 占位**（不是 JPEG，也不是透明图）。
  脚本把原始字节原样存于 `.jpg` 路径，并在 manifest 的 `placeholderTiles` 列出；地图**跳过**
  这些瓦片，不请求、不绘制，该处露出矢量海洋。不要直接用 JPEG 解码器读取这些文件。
- 渲染时按“低层先画、高层后画”叠加：全球 z4 → 中国 z5–8 → 广州 z9–12，各自在 bbox 内裁剪。
  例如显示缩放级别 Z=5 时使用 global z4 + china z5；Z=9 时使用 global z4 + china z8 +
  guangzhou z9；Z≥12 时中国层最高到 z8、广州层最高到 z12。

清晰度随覆盖层变化：

- 全球 z4 在世界视图可用；放大到中国之外时仅把 z4 上采样，会明显变糊，不会请求在线瓦片。
- 中国范围 z8 在约 100–150 km 宽的视野下较清晰；继续放大时依赖广州 z9–12 的局部高清。
- 广州/珠三角 z12 约 35 m/像素（北纬 23° 附近）；打开地图时还受设备 `devicePixelRatio` 影响。
- 覆盖边缘（广州 bbox 之外、中国 bbox 之外）会看到清晰度接缝或矢量回退；这是有意的离线体积控制。

## 数据来源、许可与署名

- 产品：**EOxCloudless 2025 (Sentinel-2 cloudless)**，<https://cloudless.eox.at/>。
- 许可：**Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International
  (CC BY-NC-SA 4.0)**，<https://creativecommons.org/licenses/by-nc-sa/4.0/>。依据 EOX WMTS
  GetCapabilities（2026-12-30 获取）中 `s2cloudless-2025_3857` 图层的声明。
- 每次显示卫星影像时，地图署名行必须以可见文字包含下面的原文（不改写）：

  > EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)

- **非商业（NonCommercial）**：影像不得主要用于商业利益或金钱报酬；本项目按个人、
  非商业的情境感知显示使用。商业用途需另行获得 EOX 许可（<https://cloudless.eox.at/>）。
- **相同方式共享（ShareAlike）**：如修改或基于影像创作，须以同一许可分发贡献部分。
  本项目分发未改动的瓦片及独立的覆盖层/代码；原始瓦片仍属 CC BY-NC-SA 4.0。
- **署名**：任何包含该影像的截图、视频或导出也必须把上面的署名直接嵌入画面。本项目
  把署名放在页面最底部的“地图信息”栏，始终可见。
- 公共瓦片端点没有 SLA，并适用 Fair Use；不要转售原始瓦片、不要作为独立 GIS 数据集
  或竞争性瓦片服务再分发。完整说明见 `public/licenses/EOxCloudless-2025.txt`。
- 原始瓦片**不进入 Git 仓库**（`.gitignore` 的 `public/map-tiles/`）。部署本应用时，
  请在构建机上运行下载脚本后再 `npm run build`，把生成的地图随应用包作为一个整体嵌入；
  不要把瓦片单独作为 GIS 数据集发布或用于二次分发。截图/演示同样必须保留 EOX 署名。
- EOX、ESA、Copernicus 或 Sentinel 数据提供方均未审阅、认可或认证本项目。

## 下载与校验

脚本：[`scripts/fetch_satellite_tiles.py`](../scripts/fetch_satellite_tiles.py)。只使用 Python 标准库；
Pillow 是可选依赖，仅用于末尾的图像内容抽样检查。

```powershell
cd gps-pfd
python scripts/fetch_satellite_tiles.py
npm run build          # 把 public/map-tiles/ 复制进 dist，并写入 Service Worker 预缓存清单
```

- 默认输出 `public/map-tiles/eox2025/`；**串行单连接**，每次请求至少间隔 120 ms（`--delay-ms`）。
  本机在 2.5 张/秒左右完成，耗时 20 分 41 秒；期间 2 次瞬时错误被指数退避自动重试，最终 0 失败。
  网络不同可能需要更久；不要并发启动多个下载进程。
- 可随时中断重跑：已有完整 JPEG 的瓦片自动跳过，占位 PNG 也计为已存在；最后才原子写入
  manifest 与完备状态。对 429/403/5xx/超时做指数退避并尊重 `Retry-After`，不会绕过服务限制。
- `--dry-run` 只计算范围和本地已有数量，不联网、不写 manifest；`--verify` 不联网校验
  2,980 个瓦片、类型与内容抽样；`--force` 重下（不建议日常使用）；`--limit N` 用于调试，
  会让 manifest 保持 `complete=false`。
- 完成后的 manifest 位于 `public/map-tiles/eox2025/manifest.json`，关键字段：
  `schema=a320-gps-pfd-satellite-tiles/1`、`id=eox2025`、`complete=true`、
  `totalTiles=2980`、`completedTiles=2980`、`missingTiles=0`、`totalBytes=42437896`、
  `jpegTiles=2957`、`placeholderTiles`（23 个相对路径）、`placeholderCount=23`，
  以及 `layers`、`tileUrlTemplate`、`tileScheme=xyz`、`tileSize=256`、`attribution`、`license`。
- 本机实测 `python scripts/fetch_satellite_tiles.py --verify` 退出码 0；三张抽样分别覆盖
  广州 z12、北京 z8、欧洲 z4，均为 256 × 256 JPEG 且通过内容方差检查。

## 界面与渲染行为

- `OfflineMap` 构造时默认自动发现相对于 `document.baseURI` 的
  `map-tiles/eox2025/manifest.json`，兼容 Vite `base: './'` 和 `--base` 子路径部署。
  不需要修改 `src/main.ts`。需要禁用或覆盖时可传入 `satelliteManifestUrl: null` 或同源地址。
- 图层顺序：**base SVG**（海洋渐变、陆地填充）→ **单个 canvas**（全部卫星瓦片）→
  **overlay SVG**（海岸线/国界描边、经纬网、精度圈、自机、航迹/航向箭头）。
  因此卫星显示时仍能看见自机、精度、方向和边界，地图的按钮/读数/占位提示不被遮挡。
- 地图根元素 `[data-testid="map-root"]` 新增 `data-satellite` 状态：
  `disabled | loading | unavailable | ready | active`。`active` 表示当前视野至少画出一张影像瓦片。
  新增 testid：`map-satellite`（canvas）、`map-overlay-svg`（顶层 SVG）、`map-world-fill`（底层填充）。
- 只请求当前视口及附近的瓦片；每个瓦片 URL 只尝试一次，404 后不重试，缺失处透出矢量底图。
  `placeholderTiles` 在规划阶段就被剔除，既不创建 `Image` 也不发请求。
  瓦片全部画进一个 canvas，没有逐瓦片 DOM；`Image` LRU 缓存上限 64 张。
- 显示缩放由地图的 px/°、`devicePixelRatio` 和 `tileSize` 计算；DPR=2 时会提高瓦片级别。
  Web Mercator 瓦片按水平条带重采样到现有等距圆柱投影；高纬仍有比例近似和拉伸。
- `manifest` 缺失、404、坏 JSON 或 schema 不符时静默回退：不请求任何瓦片，`data-satellite`
  变为 `unavailable`，底图、自机、交互和原有 Natural Earth 署名完全照常；不抛出未捕获异常。
  此时浏览器网络面板会出现一条本地 manifest 的 404（无法避免），但组件不会报错或添加可见提示。

## 离线、PWA 与构建

- `npm run build` 会把 `public/map-tiles/` 复制进 `dist/`，Workbox 的 `globPatterns` 已包含
  `jpg/jpeg`；本机实测一次含 2,980 张瓦片的构建约 28 秒，`dist` 约 3,040 个文件、
  52,114,100 B（约 49.7 MiB），Service Worker 预缓存 **3,073 条 / 约 48.8 MiB**
  （含 2,980 个唯一地图瓦片 URL、应用壳和原有地学/音频数据；清单中的重复条目来自原有的
  `includeAssets` 与 glob 重叠，不是重复下载地图文件）。
- 首次在 HTTPS/localhost 打开并安装 PWA 时需要联网（本地预览/`adb reverse` 也适用）；
  安装会拉取整个包。之后断网重载、Service Worker 缓存的地图、地学数据和音频均可离线使用。
  空白浏览器缓存首次安装实测约 30–40 秒（本地高速连接）；移动网络会更久。
- 没有瓦片包时构建产物仍可正常工作：地图显示原有 Natural Earth 离线矢量底图，
  Service Worker 只预缓存原有资源；这与 CI/未运行下载脚本时的行为一致。
  地图的 36 个纯函数单元测试不依赖真实瓦片；可选的 Playwright 卫星 E2E 在 manifest 缺失或
  `complete=false` 时自动跳过。离线 PWA E2E 在瓦片包存在时额外断言 2,980 条缓存与离线
  卫星层；不存在时沿用原断言。
- 仓库默认不包含瓦片；如果只拿到源码，需要先运行下载脚本再构建，才能得到卫星影像版本。
  运行 `npm run build` 后应确认 `dist/map-tiles/eox2025/manifest.json` 存在且 `complete=true`。

## 已知限制

1. **不是实时/最新影像**：2025 版 Sentinel-2 cloudless 由 2025 年的无云拼图制作；
   不能反映之后新建的道路、建筑或地形变化，也不适合作为导航/测绘依据。
2. **没有地图文字标注**：卫星图层不含道路、地名、机场、障碍物或空域信息；PFD 的
   `目的地ICAO`/`LS FREQ` 仍是手动配置，地图也不解析航路。
3. **清晰度有限**：全球仅 z4，中国 z5–8，仅广州/珠三角有 z9–12。放大后会有像素化和清晰度接缝；
   若演示地点改变，需要用同一脚本改范围生成新的高清包（修改脚本中的 `LAYERS`）。
4. **EOX 影像本身的云/拼接质量**：EOxCloudless 是无云拼图，但个别区域仍可能看到薄云、
   色差或拼接痕迹（如广州 z12 样本可见云）；这不是应用故障。
5. **投影近似**：Web Mercator 影像重采样到等距圆柱画布，在高纬有面积/比例误差；
   瓦片边界与矢量边界因 data 精度存在亚像素级错位；不能用于精确量测。
6. **海洋占位**：33 张 z3/z4 纯海洋瓦片不显示卫星，露出矢量海洋色，全球概览中可能看到拼缝。
7. **许可与再分发**：EOX 影像为 CC BY-NC-SA 4.0，署名和免责声明必须随影像保留；原始瓦片不能
   作为独立数据集再分发，不能提交到公共仓库。若在公共站点/视频中使用截图，请把署名嵌入画面。
8. **性能**：缓存 64 张解码图（约 16 MB 内存），低缩放时每个瓦片按条带重采样；当前桌面与
   手机尺寸未见卡顿，但极端尺寸/大量实例未压测。手机首次 PWA 安装会下载约 53.5 MiB 预缓存。

## 验证记录（2026-12-29）

- `python scripts/fetch_satellite_tiles.py --verify` → 2,980/2,980，退出码 0；
  独立审计全部 2,957 张 JPEG 可完整解码为 256 × 256 RGB，23 张占位均为 116 B、
  SHA-256 相同的 256 × 256 不透明纯白 PNG，并与 manifest 的 `placeholderTiles` 一致。
- `npm test` → **19 个文件，422 passed / 1 skipped（423）**；含 `tests/map-satellite.test.ts` 36 个与独立 PFD 逻辑审计 `tests/pfd-tapes-audit.test.ts` 73 个等（`tests/map.test.ts` 57 个 + 卫星 36 个 = 93 个地图用例）。
- `npx tsc --noEmit` → 0 错误。`npm run build` → 成功；`dist/sw.js` 含 2,980 个地图瓦片预缓存 URL。
- `npx playwright test` → **37 passed（约 6+ 分钟）**（15 个主流程 + 7 个姿态审计 + 12 个运行时审计 + 3 个 live 场景）；其中：
  - 可选卫星 E2E 通过：真实本地 manifest/瓦片，`data-satellite="active"`、canvas 有非纯色像素、
    三层顺序正确、EOX 原文可见、仅请求 `127.0.0.1:4173`；
  - 离线 PWA E2E 通过：首装 2,980 条地图文件全部进入 Workbox 预缓存，断网重载后卫星层仍
    `active` 且带 EOX 署名；
  - 其余 8 项既有回归全部通过；无瓦片包环境下可选卫星用例自动跳过（CI 行为）。
- 真机（Xiaomi MIX 2S，Mi Browser Chromium 135）的在线/离线卫星复测见
  开发记录（未随公开仓库分发） 的卫星更新小节与 `docs/real-device/` 随附截图。

## 安装/演示检查清单

1. `python scripts/fetch_satellite_tiles.py --verify` 返回 0；manifest 为 `complete=true`。
2. `npm run build`；确认 `dist/map-tiles/eox2025/manifest.json` 与 `dist/sw.js` 包含地图瓦片。
3. 打开本地预览，允许定位（或在测试中注入合成 GPS 到广州）：地图出现真实地景，
   `data-satellite="active"`，下方可见 EOxCloudless 原文和 Natural Earth 署名。
4. 首次联网打开等到 Service Worker 接管；切飞行模式/断网后正常重载：卫星层仍显示。
5. 截图/录屏保留地图下方完整署名；不要裁剪掉 EOX attribution。
