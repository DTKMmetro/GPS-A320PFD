# GPS-A320PFD

> **软件简介：** GPS-A320PFD 一个完全离线基于GPS的空客A320仿真仪表。By：DTKMmetro_

**一个离线优先、可直接在手机浏览器或 Android APK 中运行的 A320 风格主飞行显示器（PFD）。**  
它用手机 GPS、方向/姿态传感器和本地地形/地学数据，绘制速度带、高度带、姿态球、垂直速度、航向、FMA、速度参考、合成下滑道与离线地图。界面与实时方式为自制的、**非认证的教学/演示/情境感知实现**。

> **⚠️ 非认证 · 禁止用于真实飞行。**  
本项目不是经认证的飞行仪表，不连接飞机的大气数据、惯导、自动飞行或仪表着陆系统，不能用于真实飞机的操纵、导航、进近、着陆或任何安全关键决策。实时 FMA、FD、目标速度、速度包线和合成 LS 都只是根据手机传感器推断出的外观。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-V1.0.0-blue.svg)](https://github.com/DTKMmetro/GPS-A320PFD/releases)
[![Platform](https://img.shields.io/badge/Android%20APK-%E2%89%A5Android%204.4%20(minSdk%2019)-green.svg)](#android-apk-与兼容性)
[![PWA](https://img.shields.io/badge/PWA-offline-009fe3.svg)](#离线-pwa)

![GPS-A320PFD 实时界面](screenshots/app-live-desktop.png)

*截图在浏览器预览中用本地合成 GPS 数据驱动真实页面与管线生成，不是实际飞行数据。*

## 目录

- [简介](#简介)
- [功能特性](#功能特性)
- [下载与安装](#下载与安装)
- [使用方法](#使用方法)
- [截图](#截图)
- [从源码构建](#从源码构建)
- [测试](#测试)
- [项目结构](#项目结构)
- [文档](#文档)
- [安全边界与已知限制](#安全边界与已知限制)
- [许可证与第三方资源](#许可证与第三方资源)
- [制作与致谢](#制作与致谢)

## 简介

GPS-A320PFD 是一个用 TypeScript、SVG 与离线 Web 技术实现的 A320 风格 PFD：

- **手机/浏览器 PWA**：安装到主屏后可离线打开；定位、方向传感器与 Service Worker 在 HTTPS/localhost 下工作。
- **Android APK**：同一套网页被封装进一个极小的原生 WebView 容器；网页资源全部内置于 APK，不依赖任何服务器，也不需要 `adb reverse`。
- **本地地学数据**：内置 EGM96 大地水准面、全球 5′ DEM、机场点、Natural Earth 离线矢量底图；可选下载 EOxCloudless 2025 本地卫星瓦片并在原地离线显示。
- **零运行时网络依赖**：页面壳、字体、音频、地学数据和地图均在本地；第一次 PWA 安装需要联网加载，APK 可直接离线使用。

项目**不是** A320 航电或自动飞行系统的复刻，也不包含真实 FMS、IRS、ADC、AP、A/THR 或 ILS 信号源。它适合做飞行显示爱好者演示、情境感知展示、UI/传感器/离线地图实验与教学。

## 功能特性

### 1. PFD 仪表

- **速度带**：显示 GPS 地速（GS，**不是 IAS**）、目标速度 bug、速度趋势箭头、构型参考标记（`VLS`、`VFE`、`VMAX`、`VAPP`）以及红/琥珀速度包线条带。
- **高度带**：GPS 海拔经 EGM96 修正得到 MSL 高度；主数字 + 机械滚轮式连续数鼓，高度带显示所选高度括号；QNH 设置只影响基准标签显示（`STD` / `QNH ...`），不伪造气压高度源。
- **姿态球**：姿态来自校准后的设备方向传感器；方向传感器过期时，如果 GPS 动态足以推算，则明确降级为 `GPS EST`，否则显示 `STALE/不可用`，不会继续显示旧读数。
- **垂直速度**：对 GPS 高度做回归计算；低高度下降时自动混入更短时间窗，使拉平阶段更跟手。
- **无线电高度（RA）**：`AGL = 海拔 − 当前位置正下方 DEM 高程`；仅 2500 ft 及以下显示。内置 5′ DEM 只适合概览；可下载的精细地形包能改善低空估计。
- **航向带**：优先使用绝对方向传感器磁航向（`MAG`），否则使用 GPS 航迹（`TRK`）；带自适应低通与 1° 迟滞。
- **导航信息块**：手动设置的目的地 ICAO、LS 频率与距离（海里）；距离可随 GS 自动递减，也可用“最近”按钮从内置机场点中按当前位置直线距离填入。

### 2. A320 风格实时方式（非认证推断）

只根据 GS、AGL、GPS V/S、GPS 高度、所选高度和时间，推断并显示 A320 风格外观：

- 起飞/初始爬升：`MAN TOGA` / `THR CLB`、`SRS`、`RWY`、`HDG`；
- 爬升、巡航与下降：`CLB`、`SPEED/ALT*`、`ALT`、`ALT CRZ`、`SPEED/DES`；
- 进近/着陆：`LAND`、`FLARE`、`ROLL OUT`；
- `AP1`、`1 FD 2`、`A/THR` 与 FD 绿杆的显示推断；
- 约 5 秒方式变化白框、目标速度、FD 俯仰目标，以及高度/速度趋势。

这些**都不是实际自动飞行状态**，也不是真实 A320 逻辑；阈值、迟滞与阶段状态机见技术文档。它们的作用是让 GPS 数据驱动的显示更接近座舱视觉，而不是替代任何机载系统。

### 3. 合成 LS

实时模式没有真实 ILS 接收机：

- 当 `LS航向道显示` 开启、RA 已显示且在下降时，页面根据 **RA 与手动距离** 按固定 3° 几何计算并显示合成 G/S 菱形；
- LOC 菱形和黄色竖线仅为固定的居中占位外观，不生成真实航向道偏差或可移动航道针；
- 距离随 GS 自动递减，归零后保持；
- 真实 LOC/航道/自动进近仍需真实 ILS 源，本项目不伪造。

### 4. 离线地图

- **离线卫星影像**：可下载 EOxCloudless 2025（Sentinel-2 cloudless）局部瓦片包；覆盖全球 z0–4、中国 z5–8、广州/珠三角 z9–12。采用 **CC BY-NC-SA 4.0**，不得商用；影像署名显示在地图下方信息栏。
- **矢量回退**：没有本地瓦片时自动显示 Natural Earth 1:50m 深色矢量底图。
- 地图支持拖动、缩放、双击回到自机；自机位置、精度圈、航迹箭头与航向箭头叠加在底图之上。
- 卫星瓦片是本地下载的离线数据，不请求在线瓦片，也不是导航地图。

### 5. 音频与告警

- 内置 25 条 GPWS/高度喊话音频；提供优先级、去重、最小间隔与队列。
- 包含 `PULL UP` 红框/箭头与琥珀/红色告警；`GPWS外放` 可在设置中关闭。
- 浏览器需要一次用户手势解锁音频；APK 内同样遵循 WebView 自动播放策略。
- 音频**不是**真实 GPWS/TAWS，不能用于地形安全判断。

### 6. 设置与持久化

设置面板（汉堡菜单）支持：

- `ALT高度`：`FL300` 或 `30000` 等输入；用于所选高度外观与内部演示；
- `LS航向道显示` 开关、`目的地ICAO`、`LS FREQ`、`距离 nm` / `最近`；
- `校准平面`：保持手机固定后采集方向传感器样本，用于去除安装姿态；
- 更多设置：`V1/Vr/V2`、QNH 输入与 hPa/inHg 单位切换、`QNH STD`、`GPWS外放`、恢复默认、GitHub 链接；
- 全部设置只保存在本机 `localStorage`，不上传服务器。

## 下载与安装

### 下载 APK

前往 **[GitHub Releases](https://github.com/DTKMmetro/GPS-A320PFD/releases/latest)**，下载：

**`DTKMmetro.A320GPS.PFD-V1.0.0.apk`**

文件校验值会随 Release 一起提供（`.sha256`）：

```text
DTKMmetro.A320GPS.PFD-V1.0.0.apk
```

- 应用名：`GPS-A320PFD`
- 包名：`DTKMmetro.A320GPS.PFD`
- 版本：`V1.0.0`（versionCode 10000）
- 编译时简介：`GPS-A320PFD 一个完全离线基于GPS的空客A320仿真仪表。By：DTKMmetro_`（写入 Android 应用描述 `android:description`，同时内嵌为 APK 文件 `assets/intro.txt`）
- 签名：本地 release key，APK Signature Scheme v1/v2/v3
- 最低系统：Android 4.4（API 19）；目标 API 34；编译 API 35
- 架构：无原生 `lib/`，APK 不区分 ABI（32/64 位设备均可安装）

### Android APK 与兼容性

APK 是最小 WebView 容器：从 APK assets 中通过合成安全源 `https://appassets.local/` 提供网页，不连接外部服务器。

- 在 **Xiaomi MIX 2S / Android 10 / 系统 WebView 83.0.4103.101** 真机上，同核心的更早预发布构建曾安装、启动、渲染，并用系统级模拟 GPS 完成过一次完整正常飞行验证（滑跑 → 爬升 → ALT CRZ → 下降 → 进近 → 拉平 → 接地滑跑）。本版本重新设定了应用名、包名、签名和编译时简介；32 位/Android 4.4 及旧 WebView 的兼容边界没有变化，详见 [`docs/android-apk.md`](docs/android-apk.md)。
- **Android 4.4 原装 WebView（Chromium 30/33）过旧，不能运行当前页面。** 要在 Android 4.4 上使用，需要该机具备足够新的系统 WebView；本项目未在 Android 4.4 或 32 位真机上验证。
- APK 的旧内核网页包以 **Chrome 80** 为构建目标，并包含 WebView 83 缺少 flex `gap` 的页眉兼容补丁；实测 WebView 83 可正常运行。
- 未在 WebView 80/81/82 或更早版本上验证；测试范围仅限 Android 10 + WebView 83。
- 首次启动在 WebView 83 上可能需要约 10 秒完成加载，请耐心等待。
- 详细构建、签名与验证说明见 [`docs/android-apk.md`](docs/android-apk.md)。

> **权限说明**：APK 清单声明了网络、精确/粗略定位权限。页面只加载本地资源；网络权限为 WebView 标准能力保留。定位权限用于 `navigator.geolocation`。APK 不含原生 JS Bridge，最终发布包关闭了 WebView 远程调试。

### 安装步骤

1. 下载 APK 到手机。
2. 在系统设置中允许该浏览器/文件管理器“安装未知应用”。
3. 打开 APK 安装；首次启动时允许定位权限。
4. 打开应用后，在户外等待 GPS 定位；如需姿态显示，在设置中点 `校准平面`。

如使用电脑 ADB：

```powershell
adb install -r DTKMmetro.A320GPS.PFD-V1.0.0.apk
adb shell pm grant DTKMmetro.A320GPS.PFD android.permission.ACCESS_FINE_LOCATION
adb shell pm grant DTKMmetro.A320GPS.PFD android.permission.ACCESS_COARSE_LOCATION
```

### 离线 PWA

浏览器构建（`dist/`）是一个纯静态 HTTPS 站点：

```powershell
npm install
npm run build
npm run preview
# http://localhost:4173
```

浏览器要求现代 Chromium（本项目浏览器真机测试使用 Mi Browser 20.32.1021111 / Chromium 135）。直接通过 HTTP IP 打开时，定位/方向传感器/Service Worker 会被浏览器禁用；请使用 HTTPS 或 localhost。

## 使用方法

1. **获取定位**：在户外或窗口附近打开应用，等待 `GPS` / `GS` / `HDG` / `ALT` / `RA` 出现。GPS 超过 5 秒不更新会清空速度、高度、RA、V/S 与航向，避免显示冻结旧值。
2. **校准姿态**：在机体/车辆水平且手机固定时打开菜单 → `校准平面`，保持手机静止约 2.5 秒完成采样。改变支架或安装角度后需要重新校准。
3. **设置所选高度**：`ALT高度` 支持 `FL150` 或 `15000` 形式；该值只驱动选择高度外观，不改变 GPS 海拔读数。
4. **地图**：拖动查看离线底图，双击回到自机；底部保留 EOx/Natural Earth 署名。
5. **LS 外观**：`LS航向道显示` 默认开启；关闭后所有 LS 画面元素隐藏。实时合成 G/S 使用 RA 与手动距离的 3° 几何关系，仅供外观演示。
6. **音频**：首次触摸/点按页面后可解锁 GPWS 外放；手机静音、媒体音量与蓝牙路由会影响实际声音。
7. **省电与锁屏**：应用没有实现 Android Wake Lock；请保持手机充电/屏幕常亮，或接受切后台后 GPS/传感器暂停。

## 截图

| 实时页面（桌面宽度） | 实时页面（手机宽度） |
| --- | --- |
| ![实时 PFD 桌面](screenshots/app-live-desktop.png) | ![实时 PFD 手机](screenshots/app-live-mobile.png) |
| 设置主面板 | 更多设置 |
| ![设置主面板](screenshots/settings-drawer-mobile.png) | ![更多设置](screenshots/settings-more-mobile.png) |

![PFD 特写](screenshots/pfd-live-closeup.png)

> 截图使用浏览器预览环境中的合成 GPS 数据走真实 `BrowserGpsSource → GeoModel → LivePfdPipeline → SVG` 链路生成，不代表真实 GPS/姿态或真实飞行过程；地图为本地 EOxCloudless 离线卫星瓦片示例。

## 从源码构建

### 环境

- Node.js 22 或更新（本项目使用 Node 26 / npm 11 验证）
- Python 3.12（仅用于可选地学数据/地图瓦片下载与 APK 构建脚本）
- 构建 Android APK 还需要 JDK 17 与 Android SDK（platform `android-35`、build-tools `35.0.0`）

### Web / PWA

```powershell
git clone https://github.com/DTKMmetro/GPS-A320PFD.git
cd GPS-A320PFD
npm install
npm run dev          # http://127.0.0.1:5173
npm run build        # 生成 dist/
npm run preview      # 本地预览 dist/
```

### 可选：下载离线卫星瓦片

仓库不包含 EOx 原始瓦片；要在本地生成完整卫星底图，联网运行：

```powershell
python scripts/fetch_satellite_tiles.py
python scripts/fetch_satellite_tiles.py --verify
npm run build
```

瓦片受 CC BY-NC-SA 4.0 许可限制；没有瓦片包时页面会自动回退内置矢量底图。

### 构建 Android APK

```powershell
npm run build:legacy
# 等价于：vite build --outDir android/web-legacy --emptyOutDir --target chrome80

$env:JAVA_HOME = "<JDK 17 目录>"
$env:ANDROID_SDK_ROOT = "<Android SDK 目录>"
python android/build_apk.py
```

脚本使用 `aapt2` / `javac` / `d8` / `zipalign` / `apksigner`，不依赖 Gradle。生成：

```text
release/DTKMmetro.A320GPS.PFD-V1.0.0.apk
release/DTKMmetro.A320GPS.PFD-V1.0.0.apk.sha256
```

签名密钥由 `android/keystore/` 保存（已被 `.gitignore` 排除）。首次构建脚本会生成本地自签名密钥；**请自行备份并妥善保管**，未来更新 APK 必须使用同一密钥。不要公开私钥或 `keystore.properties`。

APK 采用 Android 4.4 兼容的 `minSdkVersion=19`、v1/v2/v3 签名与无原生库结构。更多构建细节与兼容边界见本地开发记录。

## 测试

```powershell
npm test             # Vitest 单元/集成测试
npx tsc --noEmit     # TypeScript 类型检查
npm run test:e2e     # Playwright + 生产构建（浏览器）
```

项目的测试覆盖传感器/高度/V-S/姿态数学、A320 实时方式推断、速度参考、LS 几何、地图、设置、UI 与离线行为。部分 Playwright 像素测试在特定环境下可能受 GPU/字体影响；如遇失败可单独重跑。

## 项目结构

```text
src/
  main.ts                 页面、设置、校准、音频、实时数据链
  ui/pfd.ts               SVG PFD 仪表渲染
  live/                   GPS/方向传感器、实时管线、A320 方式与速度推断
  core/                   单位、姿态、V/S、显示与告警数学
  geo/                    EGM96、DEM、地形缓存
  map/                    离线矢量/卫星地图
  a320/                   项目自有的 A320 派生参数
  audio/                  音频清单、调度、Web Audio
  scenario/               仅测试/内部演示用的程序状态机
public/
  data/                   EGM96、5′ DEM、geodata 清单
  audio/gpws/             本地 GPWS/高度喊话 MP3
  icons/                  PWA 图标
  licenses/               第三方许可与声明
  map-tiles/              本地下载的 EOx 卫星瓦片（.gitignore，不随仓库分发）
android/
  src/main/               最小 WebView Activity、Manifest、资源
  build_apk.py            无 Gradle 的 APK 构建脚本
  web-compat.css          旧 WebView 页眉兼容样式
scripts/                  地学/地图下载与截图脚本
tests/                    Vitest + Playwright
screenshots/              README 截图
```

## 文档

公开文档（随仓库）：

- [`docs/android-apk.md`](docs/android-apk.md)：Android APK 构建、签名、安装、旧 WebView 兼容边界与真机验证摘要。
- [`docs/settings.md`](docs/settings.md)：全部设置项的校验规则与行为。
- [`docs/audio.md`](docs/audio.md)：GPWS/高度喊话音频清单、优先级与使用限制。
- [`docs/satellite-map.md`](docs/satellite-map.md)：离线卫星瓦片、覆盖范围、归属与限制。
- [`docs/geodata.md`](docs/geodata.md)：EGM96/DEM 数据来源、生成与精度。
- [`docs/live-a320-modes.md`](docs/live-a320-modes.md)：实时 FMA/FD/目标速度推断规则。
- [`docs/live-a320-inference.md`](docs/live-a320-inference.md)：构型与速度参考推断。
- [`docs/airports.md`](docs/airports.md)：机场点与“最近”距离。
- [`docs/testing.md`](docs/testing.md)：单元/E2E 验证方法。
- [`docs/mobile-performance.md`](docs/mobile-performance.md)：移动端渲染与性能说明。
- [`docs/map.md`](docs/map.md)：离线地图组件与交互说明。
- [`docs/ls-glide-path.md`](docs/ls-glide-path.md)：实时 LS 合成 G/S 几何与限制。

## 安全边界与已知限制

**不要把本应用当作仪表或导航设备。** 主要限制：

1. 不是认证飞行仪表、EFB 或 GPWS/TAWS；不得用于真实飞行操纵、导航、进近或着陆。
2. 不读取真实气压高度、IAS、迎角、大气数据、IRS、FMS、AP、A/THR 或 ILS；FMA、FD、目标速度、速度标记和 LS 都是非认证推断/外观。
3. AGL 为当前位置正下方的 DEM 估计，不是前视地形；粗 DEM 可能误报或漏报。低高度下降率告警和 `PULL UP` 不是认证包线。
4. 手机 GPS 在机舱/飞行模式下可能不稳定；没有 GPS 时页面会显示失效/旗标，不提供假飞行数据。
5. 手机方向传感器可能受磁干扰、安装角度和事件节流影响；传感器过期时显示 `STALE`/`GPS EST`/不可用，不会继续使用旧姿态。
6. 页面切后台会暂停 GPS/传感器/动画；APK 也不提供 Wake Lock。
7. Android 4.4 原装 WebView 30/33 不能运行；仅较新的系统 WebView 上可能运行。未在 Android 4.4、WebView 80/81 或 32 位真机验证。
8. 离线地图是 EOxCloudless 影像 + Natural Earth 矢量，不是导航地图，不含实时路况/跑道/障碍物/高程安全保证。

## 许可证与第三方资源

### 源代码 MIT

本仓库的**原创源代码与文档**以 **MIT License** 发布，版权归 **DTKMmetro-羊角地铁狂迷**（2026）。完整文本见 [`LICENSE`](LICENSE)。

### 不属于 MIT 的第三方资源

以下随项目提供的第三方/外部素材**不在 MIT 许可范围内**，各自遵循其原始许可或权利人的条款：

- **EOxCloudless 2025 卫星影像**（CC BY-NC-SA 4.0；非商业；署名 `EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)`）。使用/再分发前请阅读许可；商业用途需向 EOX 取得许可。
- **地形、高程、大地水准面、机场与地图矢量数据**：Mapzen/AWS Terrain Tiles、NASA/NGA EGM96、Natural Earth 等；许可见 `THIRD_PARTY_NOTICES.md` 与 `public/licenses/`。
- **字体**：PFD Mono 是 Noto Sans Mono（SIL OFL 1.1）的改名/子集/修改版本；OFL 全文在 `public/licenses/` 与字体目录。
- **软件库**：Vite、TypeScript、Vitest、Playwright、vite-plugin-pwa、fflate、world-atlas、topojson-client 等；遵循各自 npm 包许可。
- **音频文件**：`public/audio/gpws/` 的 25 条录音由项目作者提供，项目作者已确认其拥有随本项目公开再分发这些录音的权利（详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 的 Audio 一节）。**这些录音不属于 MIT 许可范围**，原始权利仍属各自权利人；如在本项目之外单独复用或商用，请自行确认相应授权。`cchord`、`100_kt` 为应用本地合成提示音。
- **Aerofly 等外部参考**：项目仅参考公开行为/性能参数进行独立实现，不包含 Aerofly 的图片、字体、音频、代码或插件文件；详见 `THIRD_PARTY_NOTICES.md`。

任何上游提供方均未审阅或背书本项目；项目名称与第三方商标归各自权利人。

## 制作与致谢

- **作者 / 项目维护**：DTKMmetro（羊角地铁狂迷）
- **Bilibili**：[https://bilibili.com/1042699353](https://bilibili.com/1042699353)
- **软件制作**：**Deepseek v4.1 flash 1214 和 亿点token**
- **开源与反馈**：<https://github.com/DTKMmetro/GPS-A320PFD>（欢迎 Issue / Pull Request）
- **地理数据与开源社区**：感谢 EOX IT Services、Copernicus/ESA、NASA/NGA、Natural Earth、Mapzen/AWS、OpenStreetMap 贡献者及所有上游开源库作者。

---

**GPS-A320PFD · V1.0.0 · 2026**  
再次提醒：本软件仅用于学习、展示和情境感知，不是认证飞行仪表，不得用于真实飞行。
