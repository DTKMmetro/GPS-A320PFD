# GPS-A320PFD Android APK

本文说明 GPS-A320PFD 的 Android WebView 封装、构建、签名、安装与兼容边界。  
APK 随 [GitHub Releases](https://github.com/DTKMmetro/GPS-A320PFD/releases) 发布；源代码以 MIT License 开源。

## 包信息（V1.0.0）

| 项目 | 值 |
| --- | --- |
| 应用名 | GPS-A320PFD |
| 包名 | `DTKMmetro.A320GPS.PFD` |
| 版本 | `V1.0.0`（`versionCode=10000`） |
| 安装包 | `DTKMmetro.A320GPS.PFD-V1.0.0.apk` |
| 编译时简介 | `GPS-A320PFD 一个完全离线基于GPS的空客A320仿真仪表。By：DTKMmetro_` |
| 大小 | 51,438,234 字节（约 49.1 MiB） |
| SHA-256 | `42fbb97cf387d22f3627de7d04bafeed21a41ac1483cfbbb1e996ef0e35b401c` |
| SDK | `minSdkVersion=19`，`targetSdkVersion=34`，`compileSdkVersion=35` |
| 架构 | 无 `lib/` 原生库，不区分 ABI（32/64 位设备均可安装） |
| 启动组件 | `com.dtkmmetro.a320gpspfd.MainActivity` |
| 签名 | 本地自签名 release key；APK Signature Scheme v1/v2/v3 均通过 |
| 签名证书 SHA-256 | `c2e742138bbb0aff06274ae27426177db71b2c3e7054ce1cbdb7b9d15f4f60fe` |

文件创建/修改时间按发布要求设为 **2026-02-20 11:45:14**（本机交付副本与该文件属性一并保留；GitHub 服务器上的上传/发布时间由 GitHub 记录，不能由 APK 文件时间改变）。

## 容器实现

`android/src/main/java/com/dtkmmetro/a320gpspfd/MainActivity.java` 是一个不依赖 AndroidX/Gradle 的最小 `Activity`：

- 网页资源全部来自 APK 的 `assets/www/`，不访问外部站点、局域网服务器或在线瓦片。
- 通过 `WebViewClient`（API 21+ 使用 `WebResourceRequest`，API 19–20 使用旧签名）以及 API 24+ 的 `ServiceWorkerBridge` 拦截请求，在合成安全源 **`https://appassets.local/`** 下提供页面。这样 `navigator.geolocation`、相对路径 PWA 资源和 Service Worker 具备与 HTTPS 浏览器相同的安全上下文。
- API 19–23 不安装 Service Worker 桥；页面仍可由 `WebViewClient` 从 assets 直接提供，可离线使用，但没有 Service Worker 预缓存。
- `WebChromeClient.onGeolocationPermissionsShowPrompt` 只对 `https://appassets.local/` 授权；API 23+ 走系统运行时定位权限，API 19–22 由安装时权限模型处理。
- 外部链接交给系统浏览器；返回键优先在页面内后退。
- 禁止 file/content 访问和混合内容（API 21+），禁用缩放与多窗口；清单禁止明文流量。
- 最终 APK 关闭 WebView 远程调试；保留只读的 `onConsoleMessage`/页面加载日志到 logcat，不包含 JS Bridge、`evaluateJavascript` 或测试后门。
- 定位与姿态继续使用标准 WebView 接口（`navigator.geolocation` / `deviceorientation`），不是原生 GNSS/IMU 适配器。
- 清单权限：`INTERNET`、`ACCESS_FINE_LOCATION`、`ACCESS_COARSE_LOCATION`。
- 编译时简介：`GPS-A320PFD 一个完全离线基于GPS的空客A320仿真仪表。By：DTKMmetro_` 一方面写入 `<application android:description="@string/app_description">`（Android 应用描述资源），另一方面原样内嵌为 APK 的 `assets/intro.txt`。本版本没有新增应用内可见的简介界面。

## 构建

### 网页包

APK 使用单独的旧内核网页包，而不是现代 `dist/`：

```powershell
npx tsc --noEmit
npm run build:legacy
# vite build --outDir android/web-legacy --emptyOutDir --target chrome80
```

`npm run build` 生成的现代 `dist/` 仍用于 PWA/浏览器。现代包使用 `target: es2022`，实测无法被系统 WebView 83 解析；APK 必须使用 `android/web-legacy/`。

当前旧内核入口为 `android/web-legacy/assets/index-BU15SC8s.js`（约 1.02 MB）。构建 APK 时，`android/build_apk.py` 会把该目录复制到暂存 `assets/www/`，并注入 `android/web-compat.css`，用 `margin-right: 9px` 替代 WebView 83 不支持的 flex `gap`，修复页眉图标与标题间距。

### Android APK

需要 JDK 17、Android SDK platform `android-35` 与 build-tools `35.0.0`：

```powershell
python android/build_apk.py
```

脚本使用 `aapt2 compile/link` → `javac --release 8` → `d8 --min-api 19` → 加入 `classes.dex` → `zipalign` → `apksigner`（v1/v2/v3），不依赖 Gradle。它会：

- 在缺少 keystore 时生成本地自签名 release key，保存到 `android/keystore/`；
- 输出 `release/DTKMmetro.A320GPS.PFD-V1.0.0.apk` 与 `.sha256`；
- 把 `apksigner verify`、`aapt2 dump badging` 与摘要写入 `android/build/build-info.json`；
- 校验 `assets/www/index.html`、`sw.js`、页眉图标、`classes.dex` 等关键内容。

签名密钥是本地私钥，不随仓库分发；**后续更新必须使用同一密钥**。请自行备份 `android/keystore/`，不要公开。

## 安装

1. 下载 `DTKMmetro.A320GPS.PFD-V1.0.0.apk` 到手机并安装；或：
   ```powershell
   adb install -r DTKMmetro.A320GPS.PFD-V1.0.0.apk
   ```
2. 首次启动允许定位权限；也可通过 ADB 授予：
   ```powershell
   adb shell pm grant DTKMmetro.A320GPS.PFD android.permission.ACCESS_FINE_LOCATION
   adb shell pm grant DTKMmetro.A320GPS.PFD android.permission.ACCESS_COARSE_LOCATION
   ```
3. 在户外等真实 GPS 可用处打开；WebView 83 首次加载约需 9–10 秒，期间可能只显示蓝底。
4. 在应用内点 `校准平面` 完成姿态校准。方向传感器事件中断且没有足够 GPS 动态数据时，会显示 `ATT STALE`（数据过期，不显示旧值），这不是崩溃。
5. APK 不含模拟位置或演示开关；系统“选择模拟位置信息应用”只用于测试，不是产品功能。

## 兼容性边界

已做到：

- `minSdkVersion=19`、无原生库、v1/v2/v3 签名，安装包结构覆盖 Android 4.4–最新 Android 的 32/64 位设备；
- 在 Xiaomi MIX 2S（Android 10、系统 WebView 83.0.4103.101）上安装、启动、渲染并接收标准 WebView 定位事件；
- 网页包以 Chrome 80 为构建目标，并带有 WebView 83 的页眉 flex-gap 兼容样式。

未做到/未验证：

- **未在 Android 4.4 或 32 位真机上测试。** `minSdk 19` + 无原生库 + v1 签名只说明安装包结构覆盖这些设备，不等于页面能在 Android 4.4 上渲染。
- **Android 4.4 原装 WebView（Chromium 30/33）过旧，无法运行当前页面**：旧内核缺少当前页面使用的较新 JS/CSS/Web API 能力。要让 Android 4.4 运行，该机必须有足够新的系统 WebView（前端为 Chrome 80 语法档位），且仍需重新验证。原装 ROM 通常没有可独立更新的 WebView，本 APK 不内置浏览器引擎。
- 未在 WebView 80/81/82 或更早版本验证；唯一运行时证据是 WebView 83。
- 未验证 Android 5–9、各厂商 ROM、平板/分屏、横屏、32 位 WebView 引擎及更旧 WebView Provider。
- 不包含原生 GNSS/传感器适配器；机舱 GNSS/方向传感器可用性仍与浏览器 PWA 相同。

准确表述是：**APK 的 Android 版本、签名与架构范围覆盖 Android 4.4 及 32 位；旧 WebView 已做 Chrome 80 目标构建和 WebView 83 真机验证；Android 4.4 原装 WebView 尚不支持，未在 Android 4.4 或 32 位真机验证。**

## 真机验证摘要

- **V1.0.0**：在同一台 Xiaomi MIX 2S（Android 10 / WebView 83）上安装并启动验证；新包名 `DTKMmetro.A320GPS.PFD`、应用名 `GPS-A320PFD`、版本 `V1.0.0` 均正确，页面正常渲染。
- **同核心预发布构建**：发布前，在包名 `com.dtkmmetro.a320gpspfd` 的同核心预发布 APK 上，通过 Android `LocationManager` 测试 provider（每 100 ms 写入模拟 `gps` 位置）完成过一次完整的正常飞行剖面：地面加速 → 2,200 fpm 爬升至 15,000 ft → 20 s 巡航保持 → 1,300/800 fpm 下降 → 进近减速 → 800 fpm 到 RA 50 ft → 拉平 → 接地 → 20 s 减速到 0 kt，全程约 21 分 52 秒。页面通过标准 `navigator.geolocation` 读取系统模拟位置，没有向页面注入 JS 或使用 CDP 注入。
- 预发布构建的实测 PFD 观察结果包括 `THR CLB / SRS / HDG`、`THR CLB / CLB / ALT / HDG`、`SPEED / ALT CRZ / HDG`（约 14,980 ft）、`SPEED / DES / HDG`、`SPEED / LAND / HDG`、`SPEED / FLARE / HDG`、`ROLL OUT` 和地面 `ALT / 1 FD 2`。这些均为非认证外观推断，不是实际自动飞行状态。
- 模拟定位辅助程序只用于测试，不是 APK 的组成部分；测试结束后已卸载，系统模拟位置设置已关闭。

**验证范围限制**：V1.0.0 更改了应用名、包名、版本、许可与发布元数据并重新构建签名。V1.0.0 本身做了安装与启动验证；完整 21 分钟模拟飞行是在 V1.0.0 前的同核心预发布构建上完成的，未在 V1.0.0 上重跑整个长剖面。旧包 `com.dtkmmetro.a320gpspfd` 的详细验收截图和日志保留在本地开发工作区，不随公开仓库分发。

## 第三方资源与许可

源代码以 **MIT License** 发布（见仓库根 `LICENSE`）。随 APK 打包的第三方资源不因此变为 MIT：

- EOxCloudless 2025 卫星影像：**CC BY-NC-SA 4.0**（非商业）；APK 中保留了地图署名。商业用途需另行取得 EOX 许可。
- 地形/高程/大地水准面/机场与矢量地图数据、字体（Noto Sans Mono / SIL OFL 1.1）、npm 库等分别遵循其自身许可，见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 与 `public/licenses/`。
- `public/audio/gpws/` 的 25 条录音由项目作者提供，项目作者已确认拥有随本项目公开再分发这些录音的权利；详见 `THIRD_PARTY_NOTICES.md` 的 Audio 一节。录音不属于 MIT 许可范围；`cchord` 与 `100_kt` 提示音为本地合成。

本项目非认证，不得用于真实飞行操纵、导航、进近或着陆决策。
