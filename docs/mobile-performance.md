# 真机指南针稳定与渲染性能记录（2026-12-30）

设备：Xiaomi MIX 2S（root，Android 10，Mi Browser WebView），CSS 视口 392 × 640、DPR 2.75，
通过本机 `http://127.0.0.1:4173` 的生产构建验证。自动测试不连接手机；这里的数据来自
WebView DevTools/CDP 采样和工作区 `_device_test/` 下的临时脚本/日志（非仓库运行依赖）。

## 现象与根因

1. **静态时正常**：页面不动时 rAF 约 59–60 fps，但每 8 s 的 CPU TaskDuration 约 2.99 s；
   PFD 隐藏层每秒仍有多次重绘（PFD DOM 变更 343 次/8 s），其中不少是隐藏的诊断和
   外部读数被 22 Hz 重写。
2. **航向/姿态变化时掉到约 10 fps**：合成 15 Hz 转动压测下，rAF 10.8 fps、平均帧间隔
   94 ms、P95 267 ms，出现 12 个约 50 ms 的长任务；8 s 内 map DOM 记录 943 次变更。
3. **隔离实验定位到地图**：同一运动压测下隐藏整个地图恢复约 52–58 fps；只隐藏 PFD
   仍是约 10–13 fps；临时冻结所有 `pfd-*` 的 innerHTML 写入也不能恢复。地图内部采样的
   变更目标包括 `map-svg/map-overlay-svg viewBox`、`map-world-fill/copy`、`map-graticule`、
   自机/精度圈/航向线等：每次航向变化都走进了地图完整 `render()`，重新计算世界轮廓并
   重画卫星 canvas。
4. 根因链：**绝对磁航向抖动/变化 → 实时地图位置键变化 → `setPosition()` 全量地图渲染 →
   SVG/卫星 canvas 重绘 → 掉帧**。不是单纯缺 GPU 加速；用 CSS `contain: layout paint` 或
   `will-change: transform` 等合成层实验没有改善（部分更慢），因此没有作为修复上线。

## 修复

### 指南针

- `src/live/heading-stabilizer.ts` 的 `HeadingStabilizer`：只在已校准的实时陀螺/磁航向
  进入显示链路时做自适应时间低通。初始样本直接采用；误差 ≥30° 或帧间隔 ≥0.5 s 时
  直接对齐；普通小误差用约 1.2 s 时间常数；连续两次同方向变化后改用约 0.22 s
  时间常数；TRK 回退/失效时复位，下一次 MAG 直接对齐。
- `HeadingDisplayQuantizer`：PFD 航向带以 1° 分辨率显示，0.7° 迟滞，避免亚度滤波噪声
  反复重写航向带 DOM；`__pfd.getState().headingDeg` 仍是时间滤波后的数值。
- 指南针仍会按 5 s 新鲜度在 MAG/TRK 间切换；校准不修正手机磁力计本身的硬铁偏差。

### 地图与 PFD 热路径

- 实时/演示地图位置更新上限为 1 Hz（`MAP_MIN_RENDER_INTERVAL_MS = 1000`），
  航向/航迹传入地图前取整到 1°；地图状态文本只在内容变化时写入。
- `OfflineMap.render()` 用场景签名（视图尺寸/中心/倍率、图层开关、卫星状态/清单、
  DPR）判定是否需要重画世界轮廓、经纬网和卫星 canvas；仅位置/航向变化时只更新
  自机/精度圈/航向等 overlay，并跳过昂贵的背景重画。
- overlay 属性、根元素状态、PFD host `data-mode`/`data-ra-quality` 和 aria 标签均
  改为“值变化才写”。隐藏的 PFD 外部读数、数据与安全状态文字以 1 Hz 更新，不再
  在每帧重建隐藏 DOM。
- 未引入新依赖，也不改变 PFD 图层/图形的既有外观或点击/地图交互行为。

## 测量结果

同一台手机、同一 15 Hz 合成转动压测（含约 40°/s 的大角速度与高频抖动）：

| 指标 | 修复前 | 修复后 |
| --- | ---: | ---: |
| rAF 帧率 | 10.8 fps | 51.0 fps |
| 平均帧间隔 | 94 ms | 19.7 ms |
| P95 帧间隔 | 267 ms | 33.5 ms |
| 长任务（>50 ms） | 12 个/8 s | 0 个/8 s |
| 地图 DOM 变更 | 943 次/8 s | 83 次/8 s |

静态 8 s 采样：

- CPU `TaskDuration` 从约 **2.99 s** 降到 **1.93 s**（约 −36%）；`ScriptDuration` 从
  约 0.62 s 降到 0.39 s。
- PFD DOM 变更从 343 次/8 s 降到 21 次/8 s；静态 rAF 约 58 fps；65 个采样点中
  相邻采样的最大航向变化 0.008°、范围 0.022°（静止桌面上的真实传感器噪声样本，
  用于确认没有显示自激）。

注意：合成转动用于放大原问题，不代表真实手持运动；真实磁干扰/铁磁物体附近仍可能
出现 `MAG` 跳变。该修复以显示稳定和可交互为目标，不是适航或真实航向系统。

## QNH/STD 与高度基准

- `QNH STD` 打开时 PFD 高度基准显示 `STD`；关闭时显示 `QNH <值>`，例如 1013 hPa
  显示 `QNH 1013`，切 inHg 后显示 `QNH 29.91`（29.92 inHg 对应 1013.25 hPa）。
- 该标签只是高度基准显示；数值仍由 **GPS MSL** 提供（`altitudeSourceLabel` 仍为
  `GPS ALT`），不读取气压计、不改变高度数值或 RA。详见 `docs/settings.md`。

## 验证

- `npx tsc --noEmit`：0 错误。
- `npm test`：19 个文件，**422 passed / 1 skipped（423）**；新增
  `tests/heading-stabilizer.test.ts`（6 项）。
- Playwright：**37 passed**（`app.spec.ts` 15 + 其余套件 22）；其中实时 PFD 设置流程
  断言 QNH STD/单位与 `#pfd-alt-ref` 的联动。
- MIX 2S 真机：同步最新构建后采样到 51 fps 压测结果；切换 QNH STD 关闭后 PFD 显示
  `QNH 1013`，切 inHg 显示 `QNH 29.91`，再切回 hPa 恢复 `QNH 1013`，切换单位按钮
  仍可用；QNH 高度基准查询和截图均保留在 `_device_test/` 证据中。
