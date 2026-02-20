# 测试与验收记录

本文件说明项目怎样验证、验证到什么程度，以及哪些内容**不能**由当前沙箱替代。它不是适航或飞行安全认证。

## 1. 一键命令

在 `gps-pfd/` 下：

```powershell
npm install
npm test               # Vitest 单元/集成
npm run test:e2e       # 先 tsc + vite build，再 Playwright 生产预览
npm run test:all       # 两套一起跑
```

`npm run test:e2e` 会启动 `vite preview`（127.0.0.1:4173）。Windows 上 Playwright 默认用系统 Microsoft Edge（`channel: msedge`）；其它平台使用 Playwright 自带 Chromium，首次需 `npx playwright install chromium`。单个测试文件/用例可用 `npx playwright test --grep "..."` 运行，但只有在 `dist/` 已是最新构建时才能省去 build。

## 2. 最近一次本机结果

- `npx tsc --noEmit`：0 错误。
- `npm test`：**19 个测试文件；422 passed | 1 skipped（423）**。跳过项是 geo 中依赖真实下载 Terrarium 瓦片、需手动设置 `GEO_REAL_TILE=1` 的可选联网用例。实时相关新增：`tests/a320-live-modes.test.ts` 18 项（20 kt 加速度起飞与 45 kt 兜底、FMA 全部阶段含 `CLB`/`DES`/`HDG`/`AP1`/`ALT`/`ALT CRZ`/`LAND`/`FLARE`/`ROLL OUT`、持续下降进入 DES、远离低所选高度下降的 DES、高高度巡航抖动回差、5 s 白框、失联与复位）、`tests/pipeline.test.ts` 11 项（V/S 短窗与正常拉平无 SINK RATE、SRS `V2+10` 目标、10 s 速度趋势与清空）、`tests/speed-trend.test.ts` 4 项（速度趋势估计器的加速/减速/恒定噪声/过期/乱序/限幅）、`tests/advisories.test.ts` 8 项（正常 800 fpm / 50 ft 不告警）与 `tests/live-glide-path.test.ts` 5 项（LS 开时合成 3° G/S）。`tests/pfd-tapes-audit.test.ts` 73 项（含 V/S 指针不越零线、|V/S|<200、过量琥珀色、选定高度随带滚动；实时 QNH/STD 高度基准标签；V1/Vr/V2 与目标 bug 几何；动态 VMAX/VLS 条带随速度/构型移动；速度趋势箭头长度/方向/隐藏）、`tests/orientation.test.ts` 竖直/近竖直校准与 RA 原生三段取整测试、`tests/heading-stabilizer.test.ts` 6 项（指南针时间滤波/趋势跟踪/回绕/1° 迟滞显示）均通过。
- `npm run test:e2e`：在本机 `public/map-tiles/` 卫星包存在时 **37 passed**（Microsoft Edge 无头；`app.spec.ts` 15 + `pfd-attitude-audit.spec.ts` 7 + `pfd-runtime-audit.spec.ts` 12 + `live-modes-sequence.spec.ts` 1 + `live-glide-path.spec.ts` 1 + `live-landing-modes.spec.ts` 1；约 6+ 分钟）。没有瓦片包时可选卫星用例自动跳过、离线 PWA 用例跳过瓦片断言，其余 36 项照常（CI 行为）。
- 真机性能/指南针采样（MIX 2S，Mi Browser WebView，经 CDP）：合成 15 Hz 快速姿态压测（含大角速度）从 **10.8 fps / 12 个长任务**改善到 **51 fps / 0 个长任务**（android 屏幕 60 Hz 上限），静态 8 s CPU TaskDuration 约 **2.99→1.93 s**；地图 DOM 变更 943→83 次/8 s。同一套合成运动证明原来仅隐藏地图就能恢复 52–58 fps，因此根因是航向变化导致地图整层重绘，而非缺少 GPU。详见 [`mobile-performance.md`](mobile-performance.md)。真机还验证了 QNH STD 关 → `QNH 1013`、切 inHg → `QNH 29.91`、再切回 hPa 的实时 PFD 基准标签联动（数值高度仍为 GPS MSL；静态/合成姿态不是实飞数据）。
- 真机复核（独立子智能体，MIX 2S root）：在新增两页设置/新默认值之前，用户两个科目及地图/触屏双击/底部信息/选中高度/V-S/遮罩追加检查全部通过；报告见 开发记录（未随公开仓库分发）。本轮新设置功能以最新构建的自动 E2E 与手机视口截图验证，未重新做真机触摸验收。
- `npm run build`：成功（有卫星包时约 28 秒）；PWA 生成 service worker，本机含 2,980 个地图文件时预缓存 **3,073 条 / 约 48.8 MiB（49,964 KiB，2026-12-30 最终构建）**；不含瓦片包时仍约 8–9 MB。
- 截图：先 `npm run preview`，再 `npm run screenshots`；脚本会等卫星首帧（无包则回退矢量），`screenshots/` 只保存当前可见 UI 的实时模式截图（合成 GPS 流，非真实机舱数据；卫星影像含地图下方可见的 EOX 署名）。

测试日期：2026-12-30（首轮真机记录为 2026-12-29/30）；自动化环境：Windows 沙箱、Node 26.15、npm 11.21、Microsoft Edge（Playwright `channel: msedge`）。另有真实 Xiaomi MIX 2S 人工/CDP 测试，见第 6 节、开发记录（未随公开仓库分发） 与 开发记录（未随公开仓库分发）；自动化 Playwright 不连接该手机。

## 3. 自动化覆盖

### 3.1 单元/集成（Vitest）

| 文件 | 覆盖重点 |
| --- | --- |
| `tests/scenario.test.ts`（19） | 内部 A320 程序状态机：32 步自动/人工分支；初始 FMA 五列；A/THR 第 5 列；TOGA/FLX；100 kt/V1/VR/离地/30 ft 白框/100 ft AP；THR RED/ACC ALT；200/180/160/150 kt 襟翼阈值与 6 kt 回差；QNH→STD；ALT*→ALT/ALT CRZ；VDEV；APPR/LOC/G/S；CAT3/DH/DME；RA cue 不重复；自动/人工着陆差异；PULL UP 与解除；`LVR CLB`/`DECELERATE`/`MORE DRAG` 消息；LS 关闭与恢复；reset/暂停；dt 细分与大步长一致性。**它不是可见 UI 的数据源。** |
| `tests/geo.test.ts`（61，含 1 跳过） | 数据产物大小/几何/清单/校验和；EGM96 与 DEM 采样；`MSL=h−N`、`AGL=MSL−DEM`；无效输入返回 null；经度环绕/边界；精细 Terrarium PNG 解码；IndexedDB/内存存储；原子下载/重试/取消/清除；节点测试与真实浏览器结果 |
| `tests/audio.test.ts`（38） | manifest 与 25 文件校验；单声道优先级队列；抢占/去重/间隔/TTL/隐藏/禁用/解锁；管理器状态/重入/shutdown；合成 `cchord`/`100_kt`；mock Web Audio 解码缓存、失败与释放 |
| `tests/map.test.ts`（57） | 世界数据编译、投影/边界/跨日界线、精度圈、跟随不重置用户缩放、清空/非法位置、图层、DOM 控制 |
| `tests/map-satellite.test.ts`（36） | 可选本地卫星层：manifest 校验与缺失/坏 JSON/跨源回退、占位瓦片列表（`placeholderTiles`/`placeholderCount`）与多种路径规范化、相对 `document.baseURI` 自动发现与子路径/禁用覆盖、Web Mercator 瓦片数学、DPR/Z 选择、Z 分层 clamp/叠放顺序、bbox 裁剪与跨日界线、可见瓦片规划不越界、占位在规划阶段跳过、EOX 署名原文拼接；不读取真实瓦片 |
| `tests/pfd-tapes-audit.test.ts`（73） | 独立验证审计（Node fake host 驱动真实 `PfdRenderer`）：速度标记/目标 bug 几何与全带裁剪/底部标签避让、动态 VMAX/VLS 包线条带随速度与襟翼构型移动、黄色 10 s 速度趋势箭头长度/方向/限幅/隐藏、高度连续滚动鼓轮、主数字及新前导轮进位（1000/10000 ft）、负值与上限刻度标签钳位、VSI 刻度与对称取整、航向 10°/北向 360→36、FMA 列宽与文字、LS 刻度/导航块随 LS 开关显隐（制导指针另需有源）、演示滑行/进近/复飞相关状态、实时推断 FMA/FD/目标速度与 LS 安全边界；并锁定审计修复的边界缺陷 |
| `tests/pipeline.test.ts`（11） | 实时 GPS 海拔/RA/GS/航迹/V-S；**低高度下降的 V/S 短窗混合，比 6 s 长窗更接近拉平真实下降率**；5 s 过期清空；内置粗 DEM 同样驱动高度喊话与 PULL UP（`ra_2500`、`terrain_pull_up`）；精细地形高度事件；PULL UP 滞回、只发一次、退出；无 GPS 不触发；**正常 800 fpm 进近在 50 ft 拉平不触发 SINK RATE/PULL UP**；**实时含 V/S 回归驱动 A320 推断构型与 VLS/VFE/VMAX/VAPP 标记、减速升级到 FLAPS 4；失联后清空标记、FMA 变为琥珀 lost-data 且 FD/目标清空**；起飞滑跑/初始爬升/推力收减的 SRS 目标为 `V2+10`（修改 V2 后跟随变化）；GPS 地速加速/减速得到 ±预测趋势，reset/过期清空 |
| `tests/airports.test.ts`（4） | 内置 OurAirports 机场点：来源/许可/8,055 个带 4 位 ICAO 的点覆盖与主要中国机场、最近机场选择、大圆距离→海里换算、无效位置/空列表、坏数据拒绝与坏行跳过、注入 fetch 的成功/HTTP 失败 |
| `tests/speed-trend.test.ts`（4） | 最近约 3 s GPS 地速最小二乘斜率：+2 kt/s → +20 kt/10 s、−1.5 kt/s → −15 kt；最小跨度不足返回 null；恒定带噪速度趋势接近 0；过期/乱序时间戳拒绝；加速度 ±6 kt/s 与显示 ±40 kt 限幅 |
| `tests/orientation.test.ts`（13） | W3C 欧拉角→四元数、设备旋转、屏幕角补偿、四元数平均、倾斜安装校准、再抬头读出 +5°、偏航安装不串入滚转、**竖直（beta 90°）与近竖直（88°）手机校准、以屏幕法线为前向参考、后倾/前倾对应抬头/低头及屏幕法线轴滚转**；仅无效样本才拒绝 |
| `tests/settings.test.ts`（13） | 字段范围/格式、V 速顺序、QNH hPa/inHg 换算、FL 与数字英尺、长目的地标签、事务式校验、旧存档迁移与损坏存储恢复、localStorage 异常降级、GS 距离递减、暂停/隐藏冻结、重置与到零 |
| `tests/display.test.ts`（10） | 20 ft 取整、五位数高度、选中高度、FL 格式、航向标签/环绕、VSI 标度与钳位、带内投影、角度工具；无线电高度按 APK 原生三段取整（>50 ft 最近 10 ft、10–50 ft 最近 5 ft、≤10 ft 最近 1 ft）、负数/NaN 归零、三段逐英尺扫描显示序列（只改变显示，不改内部 AGL/告警） |
| `tests/advisories.test.ts`（8） | 高度喊话下降穿越/上升回差/首个样本不误报、粗数据清除/使用；低高度大下降率 PULL UP 包线、滞回、退出、gpws 开关；正常 800 fpm 进近/50 ft 拉平不触发低高度 caution，−950 fpm 仍触发 |
| `tests/a320-model.test.ts`（6） | A320 机型派生常量：m/s→kt 换算、VFE/VFE-next/1+F、VMO/VMAX、60 t/ISA 名义 VLS 公式与 VFE−5 上限、VAPP/参考速度、OptimumSpeed 备选表不默认启用、F/S/greenDot 不参与 |
| `tests/live-a320-inference.test.ts`（28） | 实时推断状态机：200/180/160/150 kt 与 6 kt 回差、0.9/1.0 s 驻留边界、级联、EMA 启动与衰减、地面进出迟滞、爬升/下降/水平、AGL 10000/2500 边界、AGL 缺失、GPS 重获 2 s 确认、reset、重复/无效帧、VAPP 全构型/无爬升、config4 无 VFE、VMAX 随构型取 350.1/230/200/185.1/177.1、爬升离场固定 CONF 1+F（VMAX 215/VLS 143.1/VFE 200，不在 150–180 kt 显示进近 2/3/4）、激活即显示 1+F 不留 clean 过渡帧、206 kt 收为光洁；markers 与 `targetSpeedKt` 规则 |
| `tests/a320-live-modes.test.ts`（18） | 实时 FMA/FD/目标速度状态机：初始 ground、20 kt 且 2 s 加速度窗≥3 kt/s（或 45 kt 兜底）起飞、慢速滑行不误触发、加速中的起飞不被接地复位误清、离地 40 ft + 1 s（横向 HDG）、THR CLB 320 ft、AP1、CLB 1000 ft、SPEED/ALT* 捕获窗、持续下降进入 SPEED/DES 与改平恢复、远离低所选高度下降时进入 DES、低高度 ALT 捕获/保持、高高度 ALT→ALT CRZ、±350 ft/−650 fpm 巡航抖动保持 ALT CRZ 与越出 ±400 ft 后重捕获、5 s 白框精确边界、GPS 失联、接地 2 s 复位与重新起飞、空中打开；**400 ft LAND → 50 ft FLARE → 1 ft ROLL OUT（清空 A/THR、FD、目标）→ ground、爬升不进 LAND、600 ft 爬回恢复 SPEED/ALT***；输出文案、颜色、FD 目标、目标速度 |
| `tests/live-glide-path.test.ts`（5） | 实时 LS 3° 合成 G/S：名义高度计算、居中/高于/低于剖面偏差、±1.5 饱和；GPS 失效/缺 RA/零距离/未下降门控；LS 开/关、RA 显示门控、平飞/爬升/失联的 pipeline 集成 |
| `tests/orientation-source.test.ts`（13） | 真实方向事件适配：相对/绝对两路事件并集、主样本 `alpha=0` 纯重力帧、绝对事件磁航向缓存与屏幕角换算、5 s 航向新鲜边界、过期回退、仅相对/仅绝对事件、iOS webkitCompassHeading 路径、最少 3 样本/2 样本拒绝、稀疏事件下采样自动延长、stop 移除两路监听 |
| `tests/heading-stabilizer.test.ts`（6） | 指南针时间低通：初始/大角快速响应、稀疏交替抖动抑制、跨北回绕、持续转向时间常数缩短、无效输入复位、1° 显示量化与 0.7° 迟滞 |

### 3.2 浏览器端到端（Playwright，对生产构建）

`tests/e2e/` 共 **36** 个用例：`app.spec.ts` 14 个（含竖直手机校准、新两页设置/V 速与可选本地卫星包）、`pfd-attitude-audit.spec.ts` 7 个（姿态/地平线/坡度/RA/遮罩独立审计）、`pfd-runtime-audit.spec.ts` 12 个（实时/演示数据链与失效独立审计）、`live-modes-sequence.spec.ts` 1 个（传感器驱动的地面→起飞→爬升→改平→接地全流程）、`live-glide-path.spec.ts` 1 个（LS 开时用实时手动距离合成 G/S 并验证关闭 LS 后隐藏）、`live-landing-modes.spec.ts` 1 个（800 fpm/137 kt 进近的 LAND/FLARE/ROLL OUT 全流程与无 50 ft SINK RATE 误报）。`app.spec.ts` 的 14 个用例覆盖原主流程、两页设置与 V 速、最近机场距离与 ICAO、竖直手机校准与可选卫星包；移动布局用例额外断言地图信息位于页面最底部且无“回到自机”按钮。

1. **实时 GPS**：通过 `page.addInitScript` 替换浏览器 Geolocation API，但使用真实 `BrowserGpsSource`、`LivePfdPipeline` 和 GeoModel。注入广州附近、下降 2 m/s、150 kt、90° 航迹样本；断言海拔、RA 粗地形来源、地速、航迹、V/S 数值范围；地图 `data-has-position=true`、“你的位置（离线地图）”标题存在；停止数据 5.7 s 后全部读数清空并出现 GPS 过期，不出现 PULL UP；全程请求只到本地 4173。
2. **水平面校准**：注入安装倾角 20° 的方向样本（两路方向事件均派发，beta=20）。校准前 `uncalibrated`；点击“校准平面”后（通过隐藏状态行轮询）读到“已校准”，状态为 `ATT IMU`、俯仰/滚转约 0、磁航向约 0；再令 beta=25°，俯仰 +5°（±0.6°）、滚转近 0；校准写入 localStorage，刷新后 `getCalibration()` 仍非空；最后重新打开设置，确认 `.settings-card` 可见且按钮仍为“校准平面”。当前 E2E 不执行“清除校准”（界面也没有清除按钮），只验证校准与持久化。校准现在要求至少 3 个样本，基础采样 2.5 s、不足时最多延长到 4 s。
3. **两页设置、V 速/QNH、校验、持久化、恢复默认与作者**：打开设置后焦点先落在设置面板容器本身（避免手机软键盘自动弹出）；Shift+Tab 进入主设置页最后一个可聚焦控件 `settings-more`，Tab 进入首个字段 `setting-alt`；`by: DTKMmetro` 文本与 `aria-label="作者：DTKMmetro"`；主设置页改 ALT=`FL120`/`12000`、ICAO=`ZGGG 01R`、LS FREQ=109.30、距离=3.2、关 LS；断言选中高度与应用状态值更新并持久化；**LS 关闭时 `#pfd-nav-info` 为空、`#pfd-ls-scale circle` 为 0；重新开启 LS 后实时页无源但仍显示手动配置的导航信息块与 10 个白色刻度点，不生成偏差指针**；提交越界 ALT、非法 ICAO、频率/距离，断言内联错误且不覆盖上一份有效值。更多设置页断言 V1≤Vr≤V2（越界/顺序错误报错）、V1=140/Vr=147/V2=152、QNH 从 1008 hPa 切到 inHg 再切回、QNH STD 默认开且 QNH 输入/切换单位按钮仍可用、GPWS 开关、`github` 链接的 href/target/rel；关闭 QNH STD 后实时 PFD 高度基准显示 `QNH 1008`，切 inHg 显示 `QNH 29.77`，重新打开 STD 显示 `STD`（高度数值来源仍是 GPS ALT）；`返回` 应用并回到主设置页；`恢复默认` 恢复新默认值（ALT `FL300`/30000、`ZGGG 01R`、109.30、0.0、V 速 140/147/152、QNH 1013 hPa、LS/GPWS/QNH STD 开）并保留校准；刷新后仍在。隐藏的 `settings-close` 不在焦点循环内。
3a. **最近机场距离与 ICAO 自动填写**：新用例在无 GPS 时点击 `最近`，断言 `.toast-error` 提示“没有有效 GPS 定位”、距离字段仍为 `0.0`；随后注入广州白云机场正北 0.1° 的 GPS 点（23.4924, 113.2990，约 6.0 NM），再点 `最近`，断言距离输入为 `6.0`、成功 toast 含 `ZGGG` 与 `6.0 NM`、设置状态/LS 距离/localStorage 均为 6.0 NM，目的地仍为 `ZGGG 01R`（同一 ICAO 保留跑道后缀）、LS FREQ 仍为 `109.30`；随后注入深圳宝安定位（22.639474, 113.803262）再点 `最近`，目的地更新为 `ZGSZ`、距离为 `0.0`、toast 含 `ZGSZ` 与 `0.0 NM`、LS FREQ 不变，localStorage `destinationIcao=ZGSZ`。数据来自本地 `data/airports.json`（PWA 预缓存），不访问外部网络。

4. **响应式布局、严格可见范围与设置皮肤**：在 360×760 下断言标题 `GPS-A320PFD`、“你的位置（离线地图）：”、蓝色 `#009fe3` 外壳、无水平溢出；断言内部模式条、安全提示、控制条、DEMO 横幅、PFD 外读数/控制台、地图脚注、信息面板、页脚在可见界面中均隐藏；打开设置后卡片白底、零圆角，主设置页的 `by: DTKMmetro`、`校准平面`、`更多设置` 可见，切换到更多设置页后 `恢复默认`、`github`、`返回` 可见，`settings-close`、离线数据折叠区、状态行均隐藏；Tab 连续多次始终留在面板内；Escape 关闭并把焦点还给菜单按钮；844×390 与 1280×900 也无水平溢出。
5. **参考版式与进近 FMA**：在 Playwright WebDriver 环境中用 `?demo=1`（必须同时满足 `navigator.webdriver === true`）+ `window.__pfd.setDemoRunning(false)` + `advanceDemo(345)` 到达确定性的进近画面（**普通浏览器访问相同 URL 也不会进入，不是产品 UI 入口**）。断言 FMA 含 `SPEED/G/S/LOC/CAT3/DUAL/AP1+2/1 FD 2/A/THR` 且不含 DH；**动态包线层 `#pfd-speed-barbers` 已挂载（不再断言固定 8 个保护条矩形）**、LS 有源时白色 LS 刻度环 10、高度窗框 9、黄色飞机参考括号 2、两侧绿色坡度限制标记 4 条、绿色待选航向环存在；`pfd-horizon` 含 5 条 `data-horizon-tick="true"` 的下垂短刻度与 8 个随俯仰移动的绿色俯仰限制矩形（+30°/−15°，不再有屏幕固定 `#pfd-fixed-green`）；顶部黄色倒三角 `#pfd-bank-index` 不在旋转组 `#pfd-bank-pointer` 内，旋转组仅含下方 2 个坡度指针路径；PFD 内没有 `pfd-mode-badge`；高度基准为 QNH 1013（aria-label 与数值）。**在该演示进近态再把设置里的 LS 关闭：刻度点 10→0、`#pfd-nav-info` 清空、`#pfd-ls-pointers` 只余闪烁琥珀 `ILS` 提醒**。演示 RA 文本符合原生三段取整。
6. **普通浏览器不挂载夹具**：在测试中把 `navigator.webdriver` 覆盖为 `false`，再访问 `/?demo=1`；断言 `getMode() === 'live'`、PFD 可见、DEMO 控制台/横幅隐藏、PFD 不含进近 FMA `CAT3`。这锁定了“UI 之外没有隐藏演示入口”的产品边界。
7. **PWA 离线**：首次联网加载后等待 Service Worker 接管（有本地卫星包时会先下载完整预缓存，本机实测约 32–41 秒；该用例超时提到 240 s）；检查 `caches.match` 能找到 `500.mp3`、`dem-5min.bin.gz`、`egm96-15.bin.gz`、`icon-192.png`。若本地 `manifest.json` 为 `complete=true`，额外断言缓存中有全部 `totalTiles`（2,980）个 `/map-tiles/eox2025/**/*.jpg` 条目（含 33 个占位文件）且包含 `8/208/110.jpg`。切离线并重载，页面仍显示、地理数据就绪；离线状态下注入实时 GPS 流，PFD 实时数据与离线地图仍工作，`raQuality='coarse'`，信息面板/演示控制台仍隐藏；有卫星包时离线地图必须 `data-satellite='active'`、canvas 可见且署名含 EOX 原文；所有请求 host 仅为本地 4173。
8. **内置 DEM 实时 PULL UP**：不打开任何 terrain/download UI（可见界面也没有），直接注入低高度、约 −1969 fpm 的大下降率 GPS 流；断言 `mode='live'`、`raQuality='coarse'`、状态消息出现 `pull-up` / `PULL UP`、PFD 告警层实际出现 `PULL UP` 与底部橙红色 `#pfd-gpws-arrow`（按录屏外观近似）、`data-ra-quality='coarse'` 且粗 DEM 来源记录在状态/消息，隐藏 `.ref-inline` 仍不显示。
9. **实时 A320 推断、速度带与游戏式方式**：连续发送 179 kt、下降 2 m/s 的模拟 GPS 流，等待 2 s 确认 + 1 s 驻留后通过 `__pfd.getInference()` 断言 `active=true`、`phase='descent'`、`flapConfig=2`；`speedMarkers` 含 `vls≈139.7`、`vfe≈185.1`、`vmax≈200`、`vapp=135`，DOM `#pfd-speed-markers` 含标记且动态红色超速条已出现；持续下降后 FMA 变为推断的 `SPEED / DES / HDG`，`AP1`/`1 FD 2`/`A/THR`，`targetSpeedKt=209`、FD 俯仰目标 2.5°。随后在同一高度序列中把速度降到 145 kt，轮询至 `flapConfig=4`（EMA+回差+驻留），断言 `vls≈129.7`、`vmax≈177.1`、`vapp=135`、无 `vfe`；停止 GPS 后自动清空 markers 并把推断状态重置为 `unavailable`。整个用例约 21 s。
9a. **起飞 V 速、SRS 目标与速度趋势箭头**：`app.spec.ts` 的起飞用例在 GZ 探测地面高度后以 10 ft AGL/150 kt 进入 `takeoff_roll`，配置 `V1=144、Vr=151、V2=155`，断言 V1 文本/线 y=144、Vr 空心圆 y=151、V2 空心三角 y=155、目标 bug（右侧窄四边形）y=165=`V2+10`、`targetSpeedKt=165`，并断言没有第二个大三角叠在 V2 上；再将高度抬到 1500 ft AGL 进入 `climb`，断言三个 V 速符号全部消失、目标回到 209。另一用例以 0.25 s 间隔注入先 +2 kt/s 后 −2 kt/s 的 GPS 速度流，等待 `speedTrendKt>12` 后断言黄色趋势箭头向上（`y2<428.5`、长度≈趋势×5.2 px/kt 的比例），再等待 `speedTrendKt<-12` 断言箭头反向向下；并检查 `#pfd-speed-trend line/path` 的 x、颜色和线宽。这两个用例使用真实生产构建与浏览器 Geolocation mock，不是内部演示夹具。
10. **可选本地卫星层**：仅当本地 `map-tiles/eox2025/manifest.json` 返回 200 且 `complete=true` 时运行（嵌套 `describe`，`serviceWorkers: 'block'` 以隔离预缓存竞争；CI/无瓦片包自动跳过）。注入广州附近 GPS 流，断言地图 `data-has-position=true`、`data-satellite='active'`；`map-satellite` canvas 可见且读取到的像素非空、颜色有变化；`map-svg`、`map-overlay-svg` 都在；DOM 子元素顺序为 base SVG → satellite canvas → overlay SVG；`map-ownship` 可见、`map-world` 有 country path；署名同时含 `Natural Earth` 和完整 EOxCloudless 2025 原文；至少发出一个本地 `/map-tiles/eox2025/**/*.jpg` 请求，全部请求 host 仅为 `127.0.0.1:4173`。

独立审计 spec（由子团队编写、lead 复核后纳入回归，全部 `serviceWorkers: 'block'`）：

- **`pfd-attitude-audit.spec.ts`（7）**：以真实生产构建 + 模拟方向/GPS 驱动 `window.__pfd`，验证 RA 原生 10/5/1 ft 三段量化边界；校准后俯仰 ±10° 地平线平移方向与刻度；右/左 20° 坡度时地平线与移动坡度指针同向旋转、固定顶部指标/白色刻度/飞机符号不动；俯仰梯度数量/宽度、8 个绿色限制矩形、5 条短刻度与球外裁剪像素采样；顶部/底部遮罩为贯穿球径的白边直线、随滚转不随俯仰平移，并用像素对比证明遮住刻度；RA 在俯仰下不动、随滚转绕球心倾斜且不越过底部遮罩；live RA 16 个边界值（含 2500 ft 门控、0..12 ft、−50 ft 以下无效）、**<400 ft 琥珀 / ≥400 ft 绿**；demo RA 同一三段取整与 400 ft 颜色规则。
- **`pfd-runtime-audit.spec.ts`（12）**：真实 `BrowserGpsSource`/`BrowserOrientationSource`、`LivePfdPipeline` 与 DOM。校准后俯仰/左右坡度/磁航向符号；绝对航向 5 s 过期回退 TRK；姿态过期→`GPS EST`→双源失联→恢复；GPS 失联时 FMA 全琥珀 `GPS LOST/GS ---/HDG ---/ALT ---/RA ---`、FD/目标清空、保留 IMU/MAG；RA 23 点逐值与 2500 ft 门控（原生三段取整与 400 ft 颜色）；高于 2500 ft RA 隐藏但推断用原始 AGL、下穿恢复；AGL >10000 ft/地面清空推断标记；后台隐藏与重获 GPS 的 2 s 确认；粗 DEM 低空大下降触发/退出 PULL UP 与本地 `terrain_pull_up` 请求；demo FD/LS/绿色 RA 与 live 隔离；地图交互不触发 PFD 重绘/姿态扰动；**iOS `webkitCompassHeading` 横屏屏幕角只加一次（123+90=213）**。
- **`live-modes-sequence.spec.ts`（1）**：用真实生产管线与可控 GPS 高度/速度流 + 校准后的模拟方向事件，逐步验证 `ground→takeoff_roll→initial_climb→thrust_reduction→climb→descent→ground`；断言每阶段 FMA 文案/颜色/5 s 白框（含 `A/THR` 5 s 框、`HDG`/`AP1` 外观、`THR CLB`→`CLB`、持续下降后的 `SPEED/DES`）、地面无 `A/THR`/FD、FD 俯仰目标、`targetSpeedKt` 地面 150、起飞/初始爬升/推力收减阶段 `V2+10`（默认 V2=152 → 162）与 `CLB` 后 209、FD 2 条绿杆、目标 bug 在爬升/改平时位于带内、RA 颜色（爬升时绿色、接地时琥珀）以及接地 2 s 复位。
- **`live-landing-modes.spec.ts`（1）**：真实生产管线 + 可控 GPS 高度/速度流，以稳定 800 fpm、137 kt 从 450 ft AGL 下降到接地；验证 400 ft 进入 `SPEED/LAND/HDG + AP1/1 FD 2/A/THR`、50 ft 进入 `FLARE` 且状态/DOM 无 `SINK RATE`/`PULL UP`、1 ft 进入 `ROLL OUT`（清空 A/THR、AP1、FD、目标）、≤40 kt 持续 2 s 后回 `ground`。

### 3.3 手动/真机步骤（本沙箱无法替代）

1. 用真实手机在户外测试 GPS：冷启动、首次定位、速度/航迹方向、高度变化；无信号与切飞行模式时观察 5 s 过期行为。
2. 在真实浏览器授权方向/运动权限；按 README 的校准步骤，用已知水平状态与受控倾斜检查俯仰/滚转符号，转 90°/180° 检查航向与屏幕旋转；记录设备/OS/浏览器。**2026-12-29 已在 Xiaomi MIX 2S 上完成一轮，见第 6 节。**
3. 实际听音：在页面首次点按/触摸/按键解锁音频（界面没有独立“启用语音”按钮）；检查各高度 cue、优先抢占、GPWS 关闭、退后台、恢复；检查手机静音开关/音量/蓝牙/耳机路由。
4. 在真实机舱/靠近窗户验证 GNSS 接收；**若接收不到，当前可见界面没有模拟替代源，不要期待自动演示**。这项必须在现场前确认。
5. 关闭自动锁屏/保持充电并测试 PWA 安装、启动图标、离线重载；记录 iOS Safari 与 Android Chrome 的差异。
6. 接受粗 DEM 限制：现场 RA、高度喊话、PULL UP 可能由 5′ 粗地形引发误报/漏报；粗 DEM 来源记录在状态 `raQuality`/消息/隐藏诊断中。没有可见的精细地形下载入口。
7. 用 `npm run screenshots` 重新生成 `screenshots/` 并人工核对 UI：标题/菜单、黑色 PFD 版式、地图标题、设置白底黑框、主设置页（ALT高度/LS航向道显示/目的地ICAO/LS FREQ/距离、作者、`校准平面`、`更多设置`）与更多设置页（V1/Vr/V2、QNH内嵌单位切换、QNH STD、GPWS外放、`返回`、`github`、`恢复默认`），并确认没有任何多余区块。合成 GPS 仅用于截图，不能当作真机验证。
8. 在真实手机上移到户外/低空（或可控的模拟环境）观察减速时的速度带 `VFE/VLS/VAPP` 是否按构型变化、红/琥珀包线条带是否随 VMAX/VLS 移动、地面时推断标记与低速条是否消失；记录 GPS 地速与真实 IAS 的差值。**机型推断不是实际襟翼位置/真实 VLS**，不能用它来判断真实飞机构型或速度限制。2026-12-30 的短真机检查（合成 GPS，`_device_test/phone-spd-check.mjs`）已覆盖：125 kt 时 V1/Vr/V2 位于设置值（140/147/152）、目标 V2+10（162）、黄色趋势箭头向上、起飞后全部隐藏；FLAPS 2 时 VMAX=200/VLS=139.7、红/琥珀条对齐；145 kt 减速时趋势向下（−40 kt）；FLAPS 4 时 VMAX=177.1/VLS=129.7 并移动约 58/125 px；证据在 `_device_test/spd_verify/`，之后已恢复真实定位/原设置/真实 GPS 页面。
9. 在目标手机/浏览器验证离线卫星层：先联网安装带瓦片包的构建（首次需下载完整 PWA 预缓存），看到真实地景、EOX 署名与自机/边界覆盖层；再切飞行模式或移除网络后正常重载，确认仍显示卫星和署名；同时检查没有向任何外网主机发请求。移动网络下首次安装可能超过一分钟，不要在未接管完成时就断网。

## 4. 不能由自动化证明的事

- GPU/手机屏幕上的真实像素渲染与色彩可读性、不同 DPR 下字体栅格化；
- 真实 GNSS 在机舱内的可用性、定位精度、高度准确度与冷启动；
- 传感器校准在其它真实磁环境中的质量、磁干扰与手机壳影响（MIX 2S 上验证了静止稳定与姿态变化响应，但未做角度计量或磁干扰测试）；
- 真实扬声器播放、不同浏览器音频焦点/静音/蓝牙行为、首次手势解锁的浏览器差异；
- 设备真实旋转/后台冻结/锁屏/存储配额与隐私模式行为；
- 数据与音频的公开再分发许可；
- 任何适航、飞行安全或真实飞机系统符合性。

## 5. 测试实现说明

- 浏览器测试**不访问真实亚马逊 S3**；原本的 Terrarium 下载相关单元测试可选用 `GEO_REAL_TILE=1`，默认跳过；可见 UI 不包含下载入口。
- Internet/Geolocation/DeviceOrientation 由 `page.addInitScript` 替换浏览器 API 入口或派发合成事件；应用的 `BrowserGpsSource`、`BrowserOrientationSource`、GeoModel、实时管线、SVG 渲染、Service Worker 均走真实代码。
- `window.__pfd.advanceDemo` 是只用于审查与自动化的确定性快进函数（最多 900 s/次，循环以 25 ms 子步推进），**仅 WebDriver + `?demo=1` 的内部测试夹具**使用；它不清除正常模式的任何实时数据。可见页面没有进入该路径的按钮/链接，普通浏览器也不会挂载该夹具。
- 参考版式测试第 5 条用隐藏演示夹具冻结 A320 进近状态；该夹具在正常页面不显示 DEMO 标识或控制台（它们已被严格隐藏），因此**不能**把它的截图当作产品实时截图或真实飞行数据。仓库 `screenshots/` 不含这类截图。
- 截图 `screenshots/app-live-*.png`、`pfd-live-closeup.png`、`settings-drawer-mobile.png` 来自生产构建；脚本把浏览器 Geolocation 替换为合成 GPS 样本，并对等待页屏蔽 Service Worker，避免旧缓存污染。图中 PFD 的 FMA、FD 绿杆与目标速度是传感器推断的游戏式外观（非认证），不是实际自动飞行方式。
- 截图脚本的合成流为 146 kt、600 m 海拔、下降 2 m/s，并等待推断器确认后显示 FLAPS 4 构型的 `VLS/VAPP` 标记；截图不代表真实机舱数据或实际襟翼位置。脚本等待 `__pfd.getInference()`，不是演示夹具。
- 可选卫星层的真实数据由 `scripts/fetch_satellite_tiles.py` 下载到本地 `public/map-tiles/eox2025/`（不入 Git）；单测只用合成清单/fixture。E2E 的卫星断言只在本地 manifest 完整时运行，并在 `serviceWorkers:'block'` 下隔离；离线 PWA 用例在瓦片包存在时额外检查 2,980 条预缓存和离线层状态。
- `tests/a320-model.test.ts`、`tests/live-a320-inference.test.ts` 与 `tests/a320-live-modes.test.ts` 是纯 Node 测试；`pipeline.test.ts` 用固定时钟/高度/速度序列喂给真实 `LivePfdPipeline`。`getInferenceState()` / `getModePhase()` / `window.__pfd.getInference()` / `window.__pfd.getModePhase()` 只读、不可见、不产生 DOM。
- 快进会产生并丢弃演示 cue（`drainCues`），因此快进自动化不断言扬声器实际发声；音频队列/优先级由单元测试与真实运行流程覆盖。

## 6. 真机验证（2026-12-29）

> 本节为历史构建的真机记录（当时 FMA 仍为数据源标签、RA 为全段 5 ft、Vitest 366 项）；最新实时 FMA/FD/目标速度、RA 三段取整与当前测试计数以本文件第 2–3 节和 [live-a320-modes.md](live-a320-modes.md) 为准。

在 Xiaomi MIX 2S（Android 10、root/Magisk、Mi Browser Chromium 135）上完成了真机验证，细节、设备数据、修复和截图见 开发记录（未随公开仓库分发）。关键结果：

- 真实 IMU：修复绝对事件稀疏导致的校准失败/stale。同时监听相对与绝对事件（并集）、纯重力帧计算 pitch/roll；绝对事件仅提供 ≤5 s 新鲜的磁航向。真机斜放校准 18 个样本成功；25 s 内 25/25 次姿态有效；物理改变姿态后输出变化；校准跨重载保留。
- 真实触摸：首次触摸解锁音频；打开设置不自动弹软键盘（焦点容器修复）；真实点按“恢复默认”后校准仍保留。
- 真实 GPS：室内只有网络定位（±40 m），无 altitude/speed；因此用合成的浏览器 Geolocation 流在同一台真机上完整走通 179→145 kt（FLAPS 2→4）、速度带标记与失联清空。真实卫星 GNSS 高度/速度未测。
- 离线：飞行模式 + 移除 `adb reverse` 后用正常重载从 Service Worker 缓存加载，真实 IMU 仍有效；离线状态下合成 GPS 的 A320 推断亦通过。
- 离线卫星地图：最终构建含本地 2,980 个地图瓦片，手机新 Service Worker 安装后缓存 3,033 条（唯一预缓存 URL）。在线与飞行模式离线（移除 `adb reverse`、普通重载）下，注入广州合成 GPS 后地图 `data-satellite='active'`、canvas 1011×504 全不透明（509,544 像素，颜色丰富）、EOX 原文署名完整，PFD 146 kt 与真实 IMU `valid / MAG` 同时工作；更新时只清 SW/cache、保留 localStorage 校准。手机 WebView 的 CDP 截图不包含 canvas 合成层，证据图改用 `adb shell screencap` 物理截图；详见 开发记录（未随公开仓库分发） 第 5 节。
- 竖直手机校准：用户反馈“手机朝向过于竖直无法校准”后，`calibrateLevel()` 在顶边水平投影 <0.25 时改用屏幕法线（指向屏幕内）为前向参考；`tests/orientation.test.ts` 新增 beta 90°/88° 校准、后倾 +10° 抬头与屏幕平面滚转 +10° 断言；`app.spec.ts` 新增竖直手机（beta 90°）浏览器校准与 beta 100° 抬头用例。最终手机构建已同步该修复。
- PULL UP/音频：真实触摸解锁后，合成低空快下降数据触发 `PULL UP`；音频路径请求了 `terrain-terrain-pull-up.mp3`、`sink-rate.mp3`，实际扬声器听感/音量未验证。无 console error。
- 已知兼容性：该机旧系统 WebView 83 的 Via 无法渲染本页；需要现代 Chromium，并关闭 Android 浏览器的“访问电脑版/桌面版网站”站点设置（否则显示为缩小的桌面视口）。
