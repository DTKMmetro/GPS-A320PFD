# 实时 A320 机型数据推断与 PFD 呈现设计

> 状态：**已实现**（2026-12-29）。实现位于 `src/a320/index.ts`、`src/live/a320-inference.ts`，接入 `src/live/pipeline.ts` 与 `src/main.ts`；测试位于 `tests/a320-model.test.ts`、`tests/live-a320-inference.test.ts`、`tests/pipeline.test.ts` 及 `tests/e2e/app.spec.ts`。范围：用手机 GPS 的 **GS、MSL 高度（经 DEM 得到 AGL/RA）、V/S** 驱动一个项目自有的 A320 构型/速度参考推断，把结果放到现有实时 PFD 的速度带标记上。
>
> **后续范围变更（以本文件顶部为准）**：用户后来选择“实时 PFD 也按传感器推断显示游戏式 FMA/FD/目标速度”。该显示层由独立模块 `src/live/a320-modes.ts` 实现，规则见 [`live-a320-modes.md`](live-a320-modes.md)，并已写入 `PfdState.fma`、`flightDirector`、`targetSpeedKt`。本文关于“实时 FMA 只显示数据来源”“`targetSpeedKt` 恒为 null”“`flightDirector` 恒为 null”“实时页不出现 SRS/SPEED/1 FD 2/A-THR”等表述，只描述 **`a320-inference` 模块自身**的历史边界，已不再代表当前实时 PFD 的整体行为；第 5.2、5.3、6.1、7.3、7.4 节的旧断言也按此理解。2026-12-30 后续又对 SPD 包线、速度趋势与起飞 CONF 1+F 做了修正；除本页顶部说明外，文中较早的历史断言以源码和最新测试为准。
>
> 数值精度说明：最终实现中 `speedMarkers` 的 VLS/VFE/VMAX/VAPP 数值保留 1 位小数（例如 139.7、185.1、350.1）；渲染器只显示标记标签。下方第 7 节验证矩阵的某些示例仍沿用设计讨论时的整数取整（如 140、185），以 `src` 代码和实际测试断言为准。
>
> **SPD 修正（2026-12-30）**：V1/Vr/V2 是显示层按“更多设置”追加的起飞阶段用户标记（ground/takeoff_roll/initial_climb 显示，之后隐藏），V2 不再作为第二个三角；`vmax` 改为 `min(VMO, 当前襟翼 VFE)` 并驱动动态红/黑超速条；`vfe` 仍是下一构型限制；`vls` 驱动琥珀/黑低速条。新增黄色 10 s 速度趋势箭头（`PfdState.speedTrendKt`，由 GPS 地速斜率估计，地面/失联时会清空）。**起飞爬升离场不再套用进近襟翼表**：爬升阶段构型上限为 CONF 1+F（`onePlusF=true`，VMAX 215、VLS 143.1、VFE NEXT 200 kt），206 kt 后收为光洁；进近 2/3/4 档不会在起飞爬升出现。详见 `settings.md` 与 `live-a320-modes.md`。
>
> 安全声明：这是非认证的、仅供演示/参考的推断，不是真实飞机的 A320 PFD，不是 Aerofly 或 SamToki GPS-PFD 的复刻，不接入也不代表任何真实航电/自动飞行系统，不得用于真实飞行、训练或运行决策。
>
> 节点：本文只写设计与可照做的实现规格；实现阶段的文件清单见第 8 节。文中出现的 `_apk_research/...` 路径是工作区内部调研索引，不随产品分发。

## 0. 结论摘要（先看这里）

1. **进近/下降与平飞默认采用用户明确提出的档位：GS ≤ 200 / 180 / 160 / 150 kt 时依次推断 FLAPS 1 / 2 / 3 / 4；收回用同一档位 + 6 kt 回差（206 / 186 / 166 / 156 kt）。** 6 kt 与 `src/scenario/constants.ts` 的 `FLAP_HYSTERESIS_KT` 一致。**爬升阶段另按起飞 CONF 1+F 假设**：构型上限为 1（1+F），仅保留 1→0 的 206 kt 收回，不在起飞爬升显示进近 2/3/4 档。
2. **为什么不是机型 `OptimumSpeed`（约 210/200/180/150/140 kt）直接当阈值**：经核算，`copilot.tmc` 的 `FlapInfo.OptimumSpeed` 恰好等于默认 60 t 质量下由 `LiftCoefficientMaximum` 反算的 **1g 失速速度**（误差 ≤ 0.2 kt）；`MinimumSpeed` 则是 60 t 用 `CL_opt` 反算的参考升力速度——**二者都不是 VLS，也不是选翼速度表**。实时 `vls` 改用性能报告 §2.3 的派生公式（`CL_low_speed` 0.85/1.43/1.5/1.65/1.74，60 t、ISA、无减速板，与 VMCL 113 kt 取大、与 VFE_next−5 取小）→ **185.6 / 143.1 / 139.7 / 133.2 / 129.7 kt**；`vfe` 用 **VFE_NEXT**（config 0..3 = 230 / 200 / 185.1 / 177.1 kt，config 4 无）；`vmax` 用 `min(VMO, 当前襟翼 VFE)`（光洁 350.1 kt；襟翼 1/2/3/4 为 230/200/185.1/177.1 kt）；`vapp` = 135 kt 在 approach 类（descent/level）对所有构型显示、爬升不显示。机型 OptimumSpeed 阈值表（`[200, 180, 150, 140]`）仍保留为单常量备选、默认不启用；默认仍用用户 200/180/160/150，切换只需一行，见第 3 节。
3. **本模块自身只产生速度带上的 `VLS / VFE / VMAX / VAPP` 标记**，不新增控件、面板、切换、提示条、音频/告警，也不产生 FMA/FD/目标速度。**但实时 PFD 后来已接入独立的 `a320-modes.ts`**，由它产生游戏式 FMA（含 `HDG`、`AP1`、`ALT` 捕获、低高度 `LAND/FLARE/ROLL OUT` 外观近似）、FD 绿杆与地面 150 kt、起飞 SRS `V2+10`、爬升/进近 209 kt（着陆后段为空）的目标速度；这些是传感器推断外观，不是实际 AP/FD/A-THR/FCU/自动着陆状态，也不包含真实 LOC/CAT。实时 LS 的合成 3° G/S 由 `pipeline.ts` + `glide-path.ts` 生成，同样不是真实 ILS。
4. **可信边界**：只在“GPS 新鲜且已确认 ≥ 2 s、非地面（含爬升/水平/下降）、AGL 已知且 ≤ 10 000 ft”时输出标记与推断构型。**爬升也参与推断，但按 SOP 起飞构型 CONF 1+F 处理**：离地后进入 climb 时直接按 1+F（`onePlusF=true`）显示 VMAX 215 / VLS 143.1 / VFE NEXT 200 kt，206 kt 后收为光洁；爬升中不会出现进近 2/3/4 档。下降/平飞进近仍按 200/180/160/150 kt 依次放出 1/2/3/4，按 206/186/166/156 kt 收回（覆盖进近与复飞以外场景）。地面、GPS 过期/缺失、无 AGL 或 AGL > 10 000 ft、未确认、后台恢复时隐藏标记（地面/未确认同时清零构型）。引擎的 `OptimumSpeed` 等只是静态机型参数；没有重量、风、迎角、推力、真实襟翼位置输入。
5. **不可推断、绝不伪造**：实际 AP/FD/A-THR 接通、真实管理/选择方式、CAT II/III、DH、ILS 偏差/识别、实际襟/缝翼与起落架位置、真实 VLS/VAPP/VFE（随重量变化）、FCU 目标速度。本模块只驱动 `PfdState.speedMarkers`；`a320-modes.ts` 的 FMA/FD/目标字样只是游戏式外观推断，不声称上述真实状态。
6. **实现落点**：新增纯模块 `src/live/a320-inference.ts`（无 DOM、无时钟副作用、可注入选项），由 `LivePfdPipeline.snapshot(nowMs)` 每帧调用 `update()`；`resetTransient()` 同时 `reset()`；新增只读调试钩子 `LivePfdPipeline.getInferenceState()`（以及 `window.__pfd.getInference`，仅测试/诊断，不可见）。
7. **Aerofly 关系**：APK 原生确有 `a320_flap_selector`（含 `SpeedAutomaticFlapRetraction` / `SpeedCruiseLock`）和可开关的 `assistance_flaps`，但阈值/滞回不在可读 TMD/TMC 中；官方 Wiki 只记载 1+F→1 在 210 KIAS 自动收。故本功能是**项目自定推断**，不得称 Aerofly AutoFlaps 复刻；210 KIAS 1+F→1 规则也**不实现**（见 2.4）。

---

## 1. 目标、非目标与约束

### 1.1 目标

- 实时页在手机 GPS 驱动下，用机型速度数据给出 A320 风格的构型/速度参考，随减速自动变化。
- 飞行状态机是**条件驱动**的（速度、V/S、AGL、GPS 新鲜度），不是按时间播放。
- 不改变用户指定的极简 UI 和 PFD 参考图版式；实时页原本没有任何襟翼/目标速度显示。
- 输出可单元测试、可在 E2E 中观察、文档可复核。

### 1.2 非目标（明确不做）

- 本模块自身不接入或模拟自动飞行/自动油门/飞行指引/ILS/自动着陆；当前实时页的 FD 绿杆与游戏式 FMA/目标速度由独立的 `a320-modes.ts` 推断（非真实系统），`vdevFt = null`、`ls.sourceAvailable = false`、`ls.guidanceVisible = false` 保持不变。
- 不驱动音频、不新增 GPWS 告警（例如不因 VFE/VLS 触发 `overspeed`、`too_low_flaps`）；`AudioCue` 列表不因推断改变。速度趋势箭头只改变显示，不产生音频或告警。
- 不推断/显示起落架、刹车、扰流板、推力、迎角、重量、燃油、发动机。
- 不把 `A320Scenario`（demo 状态机）接入实时页：它依赖动作脚本和大量 demo 常量，demo 仍只在演示模式使用。实时推断器是独立、更小的模块，两者只共享数值一致性（测试保证）。
- 不新增设置项（没有“自动襟翼辅助”开关）。行为始终开启，仅在满足可信条件时输出标记。
- 不实现 Aerofly 的 1+F→1 @ 210 KIAS 自动收翼规则。

### 1.3 必须保持的 UI 约束

- 可见界面为：标题/菜单、PFD、地图、主设置页（ALT高度/LS/目的地/LS FREQ/距离及右侧`最近`按钮 + byline + `校准平面`/`更多设置`）与更多设置页（V1/Vr/V2、QNH 与单位切换、QNH STD、GPWS、`返回`/`github`/`恢复默认`）；PFD 参考图版式不动。实时 V1/Vr/V2 是“更多设置”的用户配置值，由显示层在起飞阶段（ground/takeoff_roll/initial_climb）追加，离地后隐藏；它们和 `V2+10` 的 SRS 目标速度不属于本推断模块的 VLS/VFE/VMAX/VAPP 结果。
- 初始实现无需改 `pfd.ts` / `styles.css` / `types.ts`；2026-12-30 的 SPD 修正已改 `src/ui/pfd.ts` 与 `src/types.ts`，加入动态 VMAX/VLS 包线条带、每秒 10 s 速度趋势箭头与 `speedTrendKt`，详见第 5 节和 `settings.md`。
- 不新增可见文案。若要加“EST/FLAP”指示，需要动 PFD 图层和参考图，成本高且违背“极简”，**默认避免**。

---

## 2. 机型数据核对（已从 TMC 原文核对）

核对状态：`_apk_research/reports/performance-report.md`（task-8）已生成；本节数值由作者读取 `_apk_research/copilot.tmc`、`_apk_research/a320.tmc` 换算，并与报告 §2.2 / §2.3 / §3.2 交叉核对。另参考 `_apk_research/reports/code2-report.md`（task-9）。

### 2.1 值得进入项目的数值

换算：**1 m/s = 1.9438444924406 kt**。下表全部为“原始字段（文件:行）→ kt”。

| 原始字段 | 原始值（m/s 或 kg 等） | 换算/结果 | 本项目用途 | 语义/置信度 |
|---|---|---|---|---|
| `FlapInfo[Flap0..FlapFull].MinimumSpeed`（copilot.tmc:32,43,56,67,80） | 85.7 / 66.9 / 66.8 / 65.8 / 56.59 | 166.6 / 130.0 / 129.8 / 127.9 / 110.0 kt | **不作 VLS；仅记录/对照** | 报告 §2.3 验证 1：= 60 t、ISA 下用 `CLopt`（1.055/1.731/1.736/1.789/2.419）反算的 1g 参考升力速度（最大差约 0.007 m/s）；不是任意重量下的 VLS |
| `FlapInfo[Flap0..FlapFull].OptimumSpeed`（:33,:44,:57,:68,:81） | 108.0 / 102.8 / 92.5 / 77.16 / 72.02 | **209.9 / 199.8 / 179.8 / 150.0 / 140.0 kt** | 仅阈值对照/论证；备选阈值表（不默认启用） | 等于 60 t 用 `LiftCoefficientMaximum`（0.664/0.733/0.905/1.301/1.494）反算的 1g 失速速度（2.2 节）；不是选翼速度表 |
| `FlapInfo[Flap0..FlapFull].MaximumSpeed`（:34,:45,:58,:69,:82） | 180.0 / 118.3 / 102.9 / 95.2 / 91.1 | **349.9 / 230.0 / 200.0 / 185.1 / 177.1 kt** | 取 Flap1..FlapFull 的 230/200/185.1/177.1 作 **VFE_NEXT 标记**（config 0..3 显示下一构型 VFE；config 4 无）；Flap0 349.9 属 VNE/VMO 类；实时 VMAX 标记在光洁时用 VMO 350.1，襟翼 1..4 时用当前构型 VFE（见 vmaxKt()） | 报告 §2.3 验证 2：Flap1/2/3/FULL 精确对应 system VFE 1/2/3/FULL；Flap0 对应 VNE 349.9；VMO 350.1 |
| **派生 VLS**（性能报告 §2.3；system.tmd `CL_low_speed` + 公式，非 TMC 原值） | CL_low_speed 0.85 / 1.43 / 1.5 / 1.65 / 1.74 | **185.6 / 143.1 / 139.7 / 133.2 / 129.7 kt**（config 0..4；60 t、ISA、无减速板；与 VMCL 113 kt 取大、与 VFE_NEXT−5 kt 取小） | **VLS 标记** | 派生值，中高；真实 VLS 随重量/减速板/襟翼物理位置变化，本项目固定 60 t 无减速板 |
| `FlapPosition`（:31,:42,:55,:66,:79）及 `FlapSettings`（a320.tmc:136） | 0..4；`(0,0)(0.25,1)(0.5,2)(0.75,3)(1,4)` | 构型索引 0..4 | `flapConfig` 定义 | 高 |
| `LiftCoefficientMaximum`（:35,:46,:59,:70,:83）+ `DefaultGrossMass` 60000 kg（:5）+ `WingArea` 124 m²（:8） | 0.664 / 0.733 / 0.905 / 1.301 / 1.494 | 反算 1g 失速 **210.0 / 199.9 / 179.9 / 150.0 / 140.0 kt** | 解释 OptimumSpeed；派生 VLS 另行使用 `CL_low_speed` | 高（用于解释，不作为直接显示数值） |
| `ApproachSpeed`（copilot.tmc:13） | 69.45 | **135.0 kt** | **VAPP 标记**：approach 类（descent/level、AGL ≤ 10 000 ft）下**所有构型**显示 135 kt；爬升不显示 | 中；报告 §3.2：实际管理 VAPP 随 VLS/计划顶风变化（+5–15 kt），135 kt 是声明默认/近似值 |
| `MarginVREF`（:28） | 2.57 | 5.0 kt | 仅说明 `ApproachSpeed − MarginVREF` = 66.88 m/s = **130.0 kt**（VREF 量级） | 中；不显示 |
| `MarginV2`（:27） | 5.14 | 10.0 kt | 不用于实时 | — |
| `MaximumAirspeed`（a320.tmc:120） | 180.1 | **350.1 kt** | VMO；VMAX 取 min(VMO, 当前襟翼 VFE) | 高；报告：VMO 180.1 m/s = 350.1 kt（VNE 180.0 m/s = 349.9 kt） |
| `FlapAirspeedRange`（a320.tmc:133） | 53.4 .. 118.3 | **103.8 .. 230.0 kt** | 合理性检查：用户档位 150..200 及机型档位 140..200 都在此范围内 | 高；不直接显示 |
| `PatternSpeed`（copilot.tmc:14） / `InitialClimbSpeed`（:15） | 92.6 / 77.16 | **180.0 / 150.0 kt** | 本期不用；记录备查 | 中 |
| `NormalAirspeedRange` / `CautionAirspeedRange` / `MaximumMachNumber` / `CruiseMachNumber` / `MaximumGlideRatio` | 72.0–128.6 m/s / 128.6–180.1 m/s / 0.82 / 0.78 / 17.0 | 140–250 kt / 250–350 kt | 本期不用（无静压/温度/Mach 输入） | — |
| `MaximumGearExtensionSpeed`（copilot:17） | 128.6 | 250.0 kt | 本期不用（无起落架状态，不推断） | — |
| 质量：`MaximumTakeoffMass` 77000 / `MaximumLandingMass` 66000 / `DefaultGrossMass` 60000（kg） | — | — | 60 t 是 FlapInfo 升力速度与派生 VLS 的**假定质量**；不是实际重量 | 高 |

### 2.2 关键发现：`FlapInfo` 的速度是 60 t 升力速度；VLS 必须另行派生

公式（ISA 海平面，恒定质量）：

```
V(m/s) = sqrt( 2 · m · g / (ρ · S · CL) )
m = 60000 kg（DefaultGrossMass；不是实际重量）
g = 9.80665 m/s²；ρ = 1.225 kg/m³；S = 124 m²（WingArea）
V_kt = V × 1.9438444924406
```

- `MinimumSpeed`：代入 `CL_opt`（1.055/1.731/1.736/1.789/2.419）得 85.69/66.90/66.80/65.81/56.59 m/s，与 TMC 值最大差约 0.007 m/s（报告 §2.3 验证 1）。**它也是 60 t 参考升力速度，不是 VLS。**
- `OptimumSpeed`：代入 `LiftCoefficientMaximum`（0.664/0.733/0.905/1.301/1.494）得 108.04/102.82/92.54/77.18/72.02 m/s = 210.0/199.9/179.9/150.0/140.0 kt，与 TMC 换算值 209.9/199.8/179.8/150.0/140.0 kt **逐一吻合（差 ≤ 0.2 kt）**。示例 Flap0：`sqrt(2×60000×9.80665/(1.225×124×0.664)) = 108.0 m/s ≈ 210 kt`。

结论：

- `MinimumSpeed` / `OptimumSpeed` 都是 Aerofly 在**默认 60 t**下的参考升力速度，不是“该构型下最佳巡航/等待速度”，更不是“何时选下一档襟翼”的程序速度表；真实 VLS 也随重量、减速板、襟翼物理位置变化，两者都不能直接当 VLS。
- **VLS 派生公式**（报告 §2.3 / `system.tmd` L3428–L3483）：

```
VLS = min( VFE_next − 5 kt, max( lift_speed(CL_low_speed, mass), VMCL ) × speedbrake_factor )
CL_low_speed = 0.85 / 1.43 / 1.5 / 1.65 / 1.74（config 0..4）
mass = 60000 kg（假定）；VMCL = 58.13 m/s = 113 kt；speedbrake_factor = 1.0（无减速板）
VFE_next：config 0..3 = 230 / 200 / 185.1 / 177.1 kt；config 4 无下一档（不设上限）
```

  代入得 **185.6 / 143.1 / 139.7 / 133.2 / 129.7 kt**（config 0..4）。这是**派生值**，不是 TMC 原值；`VFE_next − 5` 上限在本组 60 t 数值下未触发（VLS 均低于上限），但实现保留该上限以符合报告公式。
- 因此把 `OptimumSpeed` 当阈值、把 `MinimumSpeed` 当 VLS 都只是**本项目的工程映射**（且后者与报告公式不符）；文档与 UI 不得宣称它们是认证 A320 速度。

### 2.3 采用 / 不采用

采用（进入 `src/live/a320-inference.ts` 的模型常量）：

- **派生 VLS**：`CL_low_speed`（0.85/1.43/1.5/1.65/1.74）+ `DefaultGrossMass` 60 000 kg + `WingArea` 124 m² + `VMCL` 113 kt + `VFE_next − 5 kt` 上限（无减速板）→ VLS 表 [185.6, 143.1, 139.7, 133.2, 129.7] kt（→ `vls` 标记）。
- `FlapInfo` 的 `MaximumSpeed`（Flap1..Full 的 230/200/185.1/177.1 → `vfe` 标记的 **VFE_NEXT**，config 0..3；config 4 无）、`OptimumSpeed`（→ 仅作阈值对照与备选表）、`FlapPosition`（构型索引）。`MinimumSpeed` **只记录，不作为 VLS**。
- `ApproachSpeed` 69.45 m/s（→ VAPP = 135 kt，approach 类相位下**所有构型**显示；爬升不显示）。
- `MaximumAirspeed` 180.1 m/s（→ VMO/VMAX = 350.1 kt）。
- `DefaultGrossMass`、`WingArea`、`LiftCoefficientMaximum`（→ 解释 OptimumSpeed 与升力速度的来源；固定 60 t 假定）。

不采用/明确说明：

- `a320.tmc ApproachAirspeed` 72.53 m/s（141 kt）与 copilot `ApproachSpeed` 69.45 m/s（135 kt）不能混用（报告结论）；141 kt 不直接当 VAPP。VAPP 固定用 135 kt（与 FlapInfo 同文件，且有 `MarginVREF` 支撑 VREF≈130 kt）；两值差 6 kt 记录在案。
- `PatternSpeed`、`InitialClimbSpeed`、`Normal/CautionAirspeedRange`、`MaximumMachNumber`、`MaximumGlideRatio`、起落架/轮胎速度：不进入实时推断，不推断起落架/起飞/爬升方式。
- **F-speed / S-speed / green dot**：TMC 没有成品字段；报告 §3.2 给出按质量的派生公式（F = CL 1.43 → 60 t 约 143.1 kt；S = CL 0.85 → 约 185.6 kt；green dot 60 t 海平面约 200.2 kt）。本项目**实时模式不显示 `f`、`s`、`greenDot` 标记**：它们同样是名义值，真实随重量/高度变化；用户本期只要求构型推断，且这些标记会与 VLS/VAPP 重叠。**不得把派生值标成真实 F/S/green dot**；若未来需要，列入 P2 单独评审（各自公式、明确标注名义值）。demo 继续使用 `src/scenario/constants.ts` 的常量。
- 不用 `FlapInfo.Takeoff / Landing / AirBrake` 布尔量来做阶段门控（它们是机型/手柄特性，不是实时状态；误用会把“选翼”当成“已放襟翼”）。

### 2.4 与 Aerofly 原生“自动襟翼”的关系（边界）

据 `_apk_research/reports/code2-report.md`（task-9）：

- 原生库存在 `a320_flap_selector` 类，输入包括襟翼手柄、空地、空速、迎角、实际襟/缝翼位置；属性含 `SpeedAutomaticFlapRetraction`、`SpeedCruiseLock`、`FlapPosition*`、`SlatPosition*` 等，但**阈值、默认开关、单位、滞回均不出现在可读 TMD/TMC 文本中**。
- 另有可开关的 Copilot 辅助 `assistance_flaps`；其规则不在文本资产中。
- 外部官方 Wiki 记载：起飞选 1+F 后，构型在 **210 KIAS 自动收为 1**；正常进近/着陆的 Flaps 1/2/3/Full 仍由飞行员手动选择。
- 因此：TMC/TMD 提供的是性能参数与输入接线，**不能推出完整的自动襟翼/方式算法**。本设计是“由 GS/AGL/VS 驱动的项目自定推断”，不叫 AutoFlaps、不声称与 Aerofly 行为等价。**不实现 210 KIAS 1+F→1 的 Aerofly 原生自动收翼**：它需要知道真实起飞构型、缝翼状态和 AoA。2026-12-30 按用户 SOP 要求的“起飞襟翼 1”加入了**简化展示假设**：爬升阶段按 CONF 1+F 显示，并在 206 kt 收为光洁；这不是原生 AutoFlaps，也不读取真实襟翼手柄。

### 2.5 版权与分发边界

- 只引用必要数值与字段名；不把 TMC/TMD、APK 解包文件、Aerofly 素材复制进 `gps-pfd/`（`_apk_research/` 只在工作区内部）。
- 新模块中的数值是本项目重新编写的常量，附来源注释（文件名 + 字段 + 数值），不包含 Aerofly 的代码、文案表、注释或原始文件。
- 实现时建议在 `THIRD_PARTY_NOTICES.md` 加一条说明：实时推断的参考速度来自用户提供的 Aerofly A320 机型参数（仅作行为/参数参考，非认证数据）；并保留本文的安全声明入口（README 链接）。

---

## 3. 襟翼阈值决策

### 3.1 决策

**默认（本设计推荐并已按此写死常量）：**

| 选择动作 | 触发条件（平滑后的 GS，`speedKt`） | 说明 |
|---|---|---|
| 推断 FLAPS 1 | `speedKt ≤ 200` | 用户档位 1 |
| 推断 FLAPS 2 | `speedKt ≤ 180` | 用户档位 2 |
| 推断 FLAPS 3 | `speedKt ≤ 160` | 用户档位 3 |
| 推断 FLAPS 4 | `speedKt ≤ 150` | 用户档位 4 |
| 收回 FLAPS 4 → 3 | `speedKt ≥ 150 + 6 = 156` | 回差 6 kt |
| 收回 3 → 2 | `speedKt ≥ 160 + 6 = 166` | 回差 6 kt |
| 收回 2 → 1 | `speedKt ≥ 180 + 6 = 186` | 回差 6 kt |
| 收回 1 → 0 | `speedKt ≥ 200 + 6 = 206` | 回差 6 kt |

边界取等：**≤ 选择阈值即进一档；≥ 选择阈值 + 6 即退一档**。死区为 (150,156)、(160,166)、(180,186)、(200,206) kt，处在死区时保持既有构型（历史相关）。连续减速时可在一次评估中级联：例如 150 kt 从 0 直接得到 4；从 4 在 166 kt 直接得到 2。

> **爬升例外（2026-12-30，对照 A320 简易 SOP“起飞襟翼调 1”）**：上表用于进近的 `descent`/`level`。`phase='climb'` 时目标构型被限制为 ≤1，并标记为 `onePlusF=true`（CONF 1+F，起飞/离场假设）：VLS 143.1、VMAX 215（1+F VFE，不是光洁襟翼 1 的 230）、VFE NEXT 200 kt；速度达到 206 kt 且驻留 1 s 后收为 0。爬升不再显示 156/166/186 kt 的 FLAPS 3/2/1 收回，也不显示 150 kt 的 FLAPS 4。该假设不读取真实襟翼手柄，也不适用于进近/复飞的真实构型判断。

**备选（不默认启用）：** `FLAP_EXTENSION_SPEEDS_MODEL_KT = [200, 180, 150, 140]`（`FlapInfo.OptimumSpeed` 取整），回差同为 6 kt → 收回 206/186/156/146。若后续决定严格贴 `OptimumSpeed`，把推断器选项 `extensionSpeedsKt` 设为该常量即可；状态机、标记、管道相同。

### 3.2 为什么保留用户档位（对比与理由）

| 下一构型 | 用户档位（默认） | 机型 OptimumSpeed（=60 t 1g 失速，参考） | 所在构型硬上限 VFE（MAX）/ 裕度 | 当前构型显示的 VFE_NEXT | 新构型派生 VLS / 阈值高于 VLS |
|---|---|---|---|---|---|
| FLAPS 1 | 200 | 210 | 349.9 / +149.9 | 230 | 143.1 / +56.9 |
| FLAPS 2 | 180 | 180 | 230.0 / +50.0 | 200 | 139.7 / +40.3 |
| FLAPS 3 | 160 | 150 | 200.0 / +40.0 | 185.1 | 133.2 / +26.8 |
| FLAPS 4 | 150 | 140 | 185.1 / +35.1 | 177.1 | 129.7 / +20.3 |

（单位 kt。“所在构型硬上限 VFE”是选择下一档之前所在构型的 `MaximumSpeed`；“VFE_NEXT”是所选阈值对应的实时速度带 `vfe` 标记值；“新构型派生 VLS”按 2.2 节公式。）用户档位相对 OptimumSpeed 的差依次为 −10 / 0 / +10 / +10 kt。

理由：

1. **`OptimumSpeed` 不是选翼阈值**（2.2 节）：它只是 60 t 默认质量下的 1g 失速速度。用户档位与机型档位都落在 `FlapAirspeedRange` 103.8–230.0 kt 内；每一步选择阈值都低于所在构型硬上限 ≥ 35 kt、低于显示的 VFE_NEXT ≥ 20 kt，并高于新构型派生 VLS ≥ 20 kt。两者都可用，没有“机型表更权威”的依据。
2. **用户明确要求 200/180/160/150**；产品行为不应在未获确认时被静默改写。既有 demo 的 `FLAP_EXTENSION_SPEEDS_KT` 也正好是这组值，实时/演示的可见档位一致，便于理解和测试。
3. **3/4 档比 OptimumSpeed 高 10 kt（更早放襟翼）对 GS 代理 IAS 更保守**：本功能用 GS（不是 IAS），低空静风下 TAS ≈ IAS × 1.06（约 3000 ft），再加风分量；例如 GS 200 kt 约对应 IAS 189 kt。固定 GS 阈值本身有 10 kt 量级的系统偏差，档位 +10 kt 带来的“更早构型”增加低速裕度，也避免在噪声下拖到更低速度才进构型。
4. **Aerofly 没有可引用的进近放襟翼速度表**（2.4 节）：只有 1+F→1 @ 210 KIAS 的外部文档值与不可读的原生阈值。不存在“照 APK 就应取 150/140”的结论。
5. 切换成本低：机型表作为常量 + 专门测试保留；如果 lead/用户更希望“数值全部锚定 OptimumSpeed”，改一行选项即可，VLS/VFE/VMAX/VAPP/回差/验证矩阵不变。

> 不要把本节的档位称为“A320 襟翼收放速度表”。它只是本应用在 GS 上的推断规则。

---

## 4. 推断器设计

### 4.1 模块位置与 API

新文件 `src/live/a320-inference.ts`（纯 TypeScript，可在 Node/Vitest 导入；不读 DOM、不读 `Date.now()`、不读文件）。对外导出：

```ts
export type FlapConfig = 0 | 1 | 2 | 3 | 4;
export type A320InferredPhase = 'unavailable' | 'ground' | 'climb' | 'level' | 'descent';

export interface A320InferenceInput {
  nowMs: number;                 // 由 pipeline.snapshot(nowMs) 传入，测试用假时钟
  gpsFresh: boolean;             // 与 pipeline 的 gpsFresh 相同（≤ 5000 ms）
  groundSpeedKt: number | null;  // 与 pipeline 的 speedKt 相同（GS，非 IAS）
  aglFt: number | null;          // pipeline 已校验的 raFt（见 6.1），单位 ft
  verticalSpeedFpm: number | null;
}

export interface A320InferenceOptions { /* 见 4.2，均有默认值，测试可覆盖 */ }

export interface A320InferenceState {
  phase: A320InferredPhase;
  flapConfig: FlapConfig;        // 当前认定构型；unavailable/ground 时为 0
  active: boolean;               // 是否对外显示 speedMarkers
  scheduleTarget: FlapConfig;    // 纯速度表目标（未含驻留的调试值）
  smoothedSpeedKt: number | null;
  speedMarkers: SpeedMarker[];   // active=false 时为空数组
}

export function liveFlapSchedule(
  current: FlapConfig,
  speedKt: number,
  allowExtension: boolean,
  allowRetraction: boolean,
  extensionSpeedsKt?: readonly number[],
  hysteresisKt?: number,
): FlapConfig;

export function liftSpeedKt(cl: number, massKg?: number): number;               // 默认 60 t
export function derivedVlsKt(config: FlapConfig, massKg?: number): number;      // 60 t、无减速板

export class A320Inference {
  constructor(options?: A320InferenceOptions);
  update(input: A320InferenceInput): A320InferenceState; // 推进一帧并返回状态
  snapshot(): A320InferenceState;                        // 只读当前状态，不推进
  reset(): void;                                         // 清空全部内部状态
}
```

约定：

- `update()` **每帧只调用一次**，时间基准是 `nowMs`；同一 `nowMs` 重复调用（`dt = 0`）不会重复推进。
- `snapshot()` 只返回当前状态（`speedMarkers` 是新建数组，调用方可以安全持有）。
- 所有阈值集中在模块顶部并导出，便于测试与文档引用；不 import `src/scenario/**`、`src/ui/**`、`src/geo/**`。

### 4.2 常量（全部具体值）

```ts
export const KT_PER_MPS = 1.9438444924406;

/** 60 t / ISA 假定与限速（性能报告 §2.3 / §3.2）。 */
export const A320_MODEL = {
  assumedMassKg: 60000, // DefaultGrossMass；假定质量，不是实际重量
  wingAreaM2: 124,
  gMps2: 9.80665,
  rhoKgM3: 1.225,
  vmclKt: 113.0,        // a320.tmc MinimumAirspeed 58.13 m/s
  vmoKt: 350.1,         // a320.tmc MaximumAirspeed 180.1 m/s（VMO；VNE 349.9）
  vappKt: 135.0,        // copilot.tmc ApproachSpeed 69.45 m/s（声明/名义值）
} as const;

/** CL_low_speed（system.tmd；性能报告 §2.3），config 0..4。 */
export const A320_CL_LOW_SPEED = [0.85, 1.43, 1.5, 1.65, 1.74] as const;

/** VFE_NEXT：config 0..3 = 下一构型 VFE（Flap1..Full 的 MaximumSpeed 230/200/185.1/177.1）；config 4 无。 */
export const A320_VFE_NEXT_KT = [230.0, 200.0, 185.1, 177.1, null] as const;

/** 升力速度 sqrt(2·m·g/(ρ·S·CL))（m/s → kt）；默认 60 t。 */
export function liftSpeedKt(cl: number, massKg: number = A320_MODEL.assumedMassKg): number {
  const vMps = Math.sqrt(
    (2 * massKg * A320_MODEL.gMps2) / (A320_MODEL.rhoKgM3 * A320_MODEL.wingAreaM2 * cl),
  );
  return vMps * KT_PER_MPS;
}

/** 派生 VLS（60 t、无减速板）：min(VFE_next − 5, max(lift_speed(CL_low_speed), VMCL))。 */
export function derivedVlsKt(config: FlapConfig, massKg: number = A320_MODEL.assumedMassKg): number {
  const base = Math.max(liftSpeedKt(A320_CL_LOW_SPEED[config], massKg), A320_MODEL.vmclKt);
  const vfeNext = A320_VFE_NEXT_KT[config];
  return vfeNext === null ? base : Math.min(vfeNext - 5, base);
}

/** 派生 VLS 表 ≈ 185.6 / 143.1 / 139.7 / 133.2 / 129.7 kt（供测试/文档引用；实时用 derivedVlsKt）。 */
export const A320_VLS_KT: readonly [number, number, number, number, number] = [
  derivedVlsKt(0), derivedVlsKt(1), derivedVlsKt(2), derivedVlsKt(3), derivedVlsKt(4),
];

/** FlapInfo 原始值换算（仅记录/对照；MinimumSpeed 不作 VLS，OptimumSpeed 仅作阈值备选）。 */
export const A320_FLAP_INFO_KT = [
  { config: 0, minimumKt: 166.6, optimumKt: 209.9, maximumKt: 349.9 },
  { config: 1, minimumKt: 130.0, optimumKt: 199.8, maximumKt: 230.0 },
  { config: 2, minimumKt: 129.8, optimumKt: 179.8, maximumKt: 200.0 },
  { config: 3, minimumKt: 127.9, optimumKt: 150.0, maximumKt: 185.1 },
  { config: 4, minimumKt: 110.0, optimumKt: 140.0, maximumKt: 177.1 },
] as const;

export const FLAP_EXTENSION_SPEEDS_KT = [200, 180, 160, 150] as const;       // 默认：用户档位
export const FLAP_EXTENSION_SPEEDS_MODEL_KT = [200, 180, 150, 140] as const; // 备选：OptimumSpeed 取整
export const FLAP_HYSTERESIS_KT = 6;
```

推断器默认选项（`A320InferenceOptions` 的可省略字段）：

| 选项 | 默认值 | 含义 |
|---|---|---|
| `extensionSpeedsKt` | `[200, 180, 160, 150]` | 选择 FLAPS 1..4 的 GS 阈值 |
| `hysteresisKt` | `6` | 收回回差，加到对应选择阈值上 |
| `smoothingTauS` | `2` | GS 指数平滑时间常数（秒）；`0` 关闭（仅测试用） |
| `dwellS` | `1` | 目标构型变化需持续的驻留时间（秒）；`0` 关闭 |
| `freshConfirmS` | `2` | （重新）获得 GPS 后需连续新鲜的确认时间（秒） |
| `maxExtensionAglFt` | `10000` | 允许推出构型与显示标记的最大 AGL（ft）；也是 `active` 的高度上限 |
| `groundEntryAglFt` | `50` | AGL ≤ 此值判为地面进入条件 |
| `groundExitAglFt` | `200` | 离开地面需 AGL > 此值并持续 |
| `groundExitDwellS` | `1` | 离开地面的确认时间（秒） |
| `taxiMaxSpeedKt` | `30` | GS < 此值直接判地面；也是离地候选的最小 GS |
| `climbThresholdFpm` | `300` | V/S > +300 为爬升、< −300 为下降，其余为水平 |

> 这些是本项目自定的启发式参数，不是从 APK 提取的常量。`maxExtensionAglFt = 10000` 用于挡住高空减速（例如 FL200 减到 180 kt 不应显示襟翼 2）；`groundEntryAglFt/Exit` 用于有迟滞的空地判定。

### 4.3 状态与转换

#### 4.3.1 内部状态

- `lastMs: number | null`：上次有效更新时间。
- `freshSinceMs: number | null`：本轮连续有效数据的起点（失联/无效即清空）。
- `smoothedKt: number | null`：GS 指数平滑值（EMA）。
- `config: FlapConfig`：当前认定构型（默认 0）。
- `pendingTarget: FlapConfig | null`、`pendingSinceMs: number | null`：驻留计时。
- `ground: boolean`、`groundExitSinceMs: number | null`：地面判定及离地迟滞。
- `phase`、`active`、`scheduleTarget`：输出缓存。

#### 4.3.2 每帧处理顺序

1. **有效性**：`gpsFresh !== true`、`groundSpeedKt === null`、非有限数、负数、或 `nowMs` 非有限 → `reset()` 并返回 `unavailable` 状态。**不复用上一帧的构型/标记。**
2. **推进**：`dt = clamp((nowMs − lastMs)/1000, 0, 1)` 秒；`lastMs = nowMs`；若 `freshSinceMs === null` 则设为 `nowMs`。
3. **GS 平滑**：`tau <= 0` 时 `smoothed = raw`；`smoothed === null` 时取 raw；否则 `alpha = 1 − exp(−dt / tau)`，`smoothed += alpha × (raw − smoothed)`。
4. **地面判定（带退出迟滞）**：
   - 已在地面时：若 `smoothed ≥ 30` 且（AGL 未知 或 `AGL > 200`）持续 `groundExitDwellS` → `ground = false`；否则保持。
   - 不在地面时：若（AGL 已知且 `AGL ≤ 50`）或 `smoothed < 30` → `ground = true`（立即）。
   - AGL 用管线已校验的 `raFt`（`< −50 ft` 已无效、`−50..0` 已归零）。AGL 未知时只能靠 GS < 30 进地面；离地条件中的 AGL 项视为满足。
5. **确认与相位**：`confirmed = nowMs − freshSinceMs ≥ freshConfirmS × 1000`。
   - 未确认：`phase = 'unavailable'`。
   - 已确认且 `ground`：`phase = 'ground'`。
   - 已确认且 `verticalSpeedFpm > +300`：`phase = 'climb'`。
   - 已确认且 `verticalSpeedFpm < −300`：`phase = 'descent'`。
   - 其余（包括 `verticalSpeedFpm === null`）：`phase = 'level'`。
6. **构型更新**：
   - 未确认或 `phase === 'ground'`：`config = 0`，清空驻留，`scheduleTarget = 0`。
   - 其余（`climb` / `descent` / `level` 任一空中相位）：`allowExtension = AGL 已知 && AGL ≤ 10000`；`allowRetraction = true`。即**所有空中相位都可推断与收回**；推出只受 AGL 窗口限制（避免高空减速误推），收回不受 AGL 上限限制（可用于爬升/复飞收构型）。
     `target = liveFlapSchedule(config, smoothedKt, allowExtension, allowRetraction)`；`scheduleTarget = target`。
     - `target === config` → 清空驻留。
     - `target !== config` 且与 `pendingTarget` 不同 → `pendingTarget = target; pendingSinceMs = nowMs`。
     - `target !== config` 且与 `pendingTarget` 相同且持续 ≥ `dwellS` → `config = target`，清空驻留。
     - （因此：单帧毛刺不会改构型；一次驻留后直接跳到该目标，允许级联。）
7. **输出**：`active = confirmed && (phase === 'climb' || phase === 'level' || phase === 'descent') && AGL 已知 && AGL ≤ 10000`。
   `speedMarkers = active ? buildSpeedMarkers(config) : []`。
   `phase`、`config`、`scheduleTarget`、`smoothedKt` 按上述值输出。

#### 4.3.3 相位与可见性表

| phase | 条件（按优先级） | 允许推出 | 允许收回 | `active` / 标记 | 说明 |
|---|---|---|---|---|---|
| `unavailable` | 无效数据，或新鲜数据未满 2 s | 否 | 否 | 否 / `[]` | 全部状态清零；标记不冻结 |
| `ground` | 已确认，地面标志为真（进：AGL ≤ 50 或 GS < 30；出：GS ≥ 30 且 AGL > 200 持续 1 s） | 否 | 否 | 否 / `[]` | `config → 0`；起飞滑跑、着陆滑跑、滑行均隐藏 |
| `climb` | 已确认，非地面，V/S > +300 fpm | 是（仅 AGL ∈ [0, 10000]） | 是 | 是 / 标记 | 起飞离地/复飞：按 CONF 1+F 假设显示 1（VMAX 215），206 kt 后收为光洁 0；见 4.3.4 |
| `descent` | 已确认，非地面，V/S < −300 fpm | 是（仅 AGL ∈ [0, 10000]） | 是 | 是 / 标记 | 进近主场景 |
| `level` | 已确认，非地面，其余（含 V/S 未知） | 是（仅 AGL ∈ [0, 10000]） | 是 | 是 / 标记 | 平飞减速也适用（用户“减速时”） |

#### 4.3.4 为什么爬升也推断，以及如何避免地面/起飞前误判

- 用户要求“自动收放”，既包括进近减速时放襟翼，也包括加速时收襟翼；若爬升不推断，就无法表现起飞后/复飞后的收构型，内部 `config` 还会停在旧值，直到改平才显示。
- `climb` 与其他空中相位不同：按用户提供的 A320 简易 SOP（起飞检查单“襟翼调 1”）和 A320 正常起飞构型，爬升阶段假定为 **CONF 1+F**，构型上限 1、`onePlusF=true`；不会在离地后 150–160 kt 套用进近的 FLAPS 4/3。**当 climb 首次激活且当前 config=0、速度未到 206 kt 时，直接立即置为 1（1+F），不再先显示 1 s 的光洁 config 0 / VLS 185.6 过渡画面。**速度达到 206 kt 并驻留 1 s 后收为 0。
- `descent` / `level` 仍统一适用进近速度表：低速时按表得到较高构型（≤160 kt → 3，≤150 kt → 4），加速到 156/166/186/206 kt 依次收回；减速时反之。这是**按当前速度折算的构型**，不是从手柄或真实襟翼位置读到的。
- 地面/起飞前的误判由地面状态机挡住：AGL ≤ 50 ft 或 GS < 30 kt 立即进入 `ground`；`ground` 时 `config = 0`、`active = false`、无标记；起飞滑跑 AGL ≈ 0 → 全程 ground；离地后还要 AGL > 200 ft 且 GS ≥ 30 kt 持续 1 s 才退出 ground。因此滑跑和起飞前不会推出襟翼，离地后才开始按速度折算。
- 高空门控：推出与显示都要求 AGL ≤ 10 000 ft；爬到该高度以上后不再显示，也不会在高空减速时错误推出（收回仍可在内部进行）。
- 残余局限：爬升阶段的 1+F 是依据 SOP 的**固定展示假设**，并不读取真实襟翼手柄；真实起飞构型也可能是 2 或 3（短跑道）。低空平飞/下降的低速段仍会按进近速度表显示 3/4 档，因此不能仅凭标记判断飞机实际构型。

### 4.4 平滑、回差、驻留、级联、趋势

- **EMA τ = 2 s**：手机 GPS 的 GS 通常已经由平台滤波，但仍有 1–2 kt 级抖动；τ = 2 s 在 250 ms 采样下约 8 个样本时间常数，既能压住抖动，又不至于让 1 kt/s 的减速明显滞后（2 s τ 对线性减速的稳态滞后 = τ × 减速率 = 2 kt）。**不做额外中值/滑窗。**
- **6 kt 回差**：只作用于收回（选择阈值 + 6）；相邻目标的死区宽度 6 kt。回差与 demo 常量一致。
- **1 s 驻留**：目标必须持续 1 s 才落地，用于压住单帧毛刺/确认前后的瞬态；驻留与 EMA 叠加后，噪声需要造成 ≥ 10 kt 级别的持续偏移才会切换。
- **级联**：一次评估从当前构型连续推进/收回直到不再满足条件（见 `liveFlapSchedule` 的循环），所以从 0 在 150 kt 得到 4，从 4 在 166 kt 得到 2；不会出现“每帧只动一档”的卡顿。
- **速度趋势**：**不作为硬门控**。理由：(a) 地面状态机 + AGL ≤ 10 000 窗口 + 阈值表已挡住滑跑/起飞前与高空减速的误推断；爬升离场固定按 CONF 1+F 假设显示并在 206 kt 收为 0，下降/平飞按进近速度表（见 4.3.4），不需要趋势再设门控；(b) 若要求“正在减速”，在稳定进近中途打开应用会长期显示 0 构型，反而不符合观察；(c) 趋势需要再引入一层导数/窗口，抖动大且增加测试复杂度。用户要求的“减速时自动收放”由**阈值穿越 + 回差**实现；加速时自然触发收回。V/S 仅用于 climb/descent/level 相位。
- **不使用 weight/风/AoA/IAS**：无法从手机传感器得到；VLS 与 FlapInfo 参考速度按 60 t 假定派生，VAPP 是固定 135 kt 的声明值；均不随实际重量/风变化。

### 4.5 参考实现（可直接照此落盘）

```ts
// src/live/a320-inference.ts
// 项目自有的实时 A320 构型/速度参考推断。非认证、非 Aerofly 复刻、非真实航电。
// 参考数值来自用户提供的 Aerofly A320 copilot.tmc / a320.tmc（仅参数/行为参考，未复制原文件）。
import type { SpeedMarker } from '../types';

export const KT_PER_MPS = 1.9438444924406;

export type FlapConfig = 0 | 1 | 2 | 3 | 4;
export type A320InferredPhase = 'unavailable' | 'ground' | 'climb' | 'level' | 'descent';

/** 60 t / ISA 假定与限速（性能报告 §2.3 / §3.2）。 */
export const A320_MODEL = {
  assumedMassKg: 60000, // DefaultGrossMass；假定质量，不是实际重量
  wingAreaM2: 124,
  gMps2: 9.80665,
  rhoKgM3: 1.225,
  vmclKt: 113.0,        // a320.tmc MinimumAirspeed 58.13 m/s
  vmoKt: 350.1,         // a320.tmc MaximumAirspeed 180.1 m/s（VMO；VNE 349.9）
  vappKt: 135.0,        // copilot.tmc ApproachSpeed 69.45 m/s（声明/名义值）
} as const;

/** CL_low_speed（system.tmd；性能报告 §2.3），config 0..4。 */
export const A320_CL_LOW_SPEED = [0.85, 1.43, 1.5, 1.65, 1.74] as const;

/** VFE_NEXT：config 0..3 = 下一构型 VFE（Flap1..Full 的 MaximumSpeed 230/200/185.1/177.1）；config 4 无。 */
export const A320_VFE_NEXT_KT = [230.0, 200.0, 185.1, 177.1, null] as const;

/** 升力速度 sqrt(2·m·g/(ρ·S·CL))（m/s → kt）；默认 60 t。 */
export function liftSpeedKt(cl: number, massKg: number = A320_MODEL.assumedMassKg): number {
  const vMps = Math.sqrt(
    (2 * massKg * A320_MODEL.gMps2) / (A320_MODEL.rhoKgM3 * A320_MODEL.wingAreaM2 * cl),
  );
  return vMps * KT_PER_MPS;
}

/** 派生 VLS（60 t、无减速板）：min(VFE_next − 5, max(lift_speed(CL_low_speed), VMCL))。 */
export function derivedVlsKt(config: FlapConfig, massKg: number = A320_MODEL.assumedMassKg): number {
  const base = Math.max(liftSpeedKt(A320_CL_LOW_SPEED[config], massKg), A320_MODEL.vmclKt);
  const vfeNext = A320_VFE_NEXT_KT[config];
  return vfeNext === null ? base : Math.min(vfeNext - 5, base);
}

/** 派生 VLS 表 ≈ 185.6 / 143.1 / 139.7 / 133.2 / 129.7 kt（供测试/文档引用；实时用 derivedVlsKt）。 */
export const A320_VLS_KT: readonly [number, number, number, number, number] = [
  derivedVlsKt(0), derivedVlsKt(1), derivedVlsKt(2), derivedVlsKt(3), derivedVlsKt(4),
];

/** FlapInfo 原始值换算（仅记录/对照；MinimumSpeed 不作 VLS，OptimumSpeed 仅作阈值备选）。 */
export const A320_FLAP_INFO_KT = [
  { config: 0, minimumKt: 166.6, optimumKt: 209.9, maximumKt: 349.9 },
  { config: 1, minimumKt: 130.0, optimumKt: 199.8, maximumKt: 230.0 },
  { config: 2, minimumKt: 129.8, optimumKt: 179.8, maximumKt: 200.0 },
  { config: 3, minimumKt: 127.9, optimumKt: 150.0, maximumKt: 185.1 },
  { config: 4, minimumKt: 110.0, optimumKt: 140.0, maximumKt: 177.1 },
] as const;

export const FLAP_EXTENSION_SPEEDS_KT: readonly [number, number, number, number] = [200, 180, 160, 150];
export const FLAP_EXTENSION_SPEEDS_MODEL_KT: readonly [number, number, number, number] = [200, 180, 150, 140];
export const FLAP_HYSTERESIS_KT = 6;

export interface A320InferenceInput {
  nowMs: number;
  gpsFresh: boolean;
  groundSpeedKt: number | null;
  aglFt: number | null;
  verticalSpeedFpm: number | null;
}

export interface A320InferenceOptions {
  extensionSpeedsKt?: readonly number[];
  hysteresisKt?: number;
  smoothingTauS?: number;
  dwellS?: number;
  freshConfirmS?: number;
  maxExtensionAglFt?: number;
  groundEntryAglFt?: number;
  groundExitAglFt?: number;
  groundExitDwellS?: number;
  taxiMaxSpeedKt?: number;
  climbThresholdFpm?: number;
}

export interface A320InferenceState {
  phase: A320InferredPhase;
  flapConfig: FlapConfig;
  active: boolean;
  scheduleTarget: FlapConfig;
  smoothedSpeedKt: number | null;
  speedMarkers: SpeedMarker[];
}

/** 纯函数：按档位/回差表求从 current 出发的级联目标构型。 */
export function liveFlapSchedule(
  current: FlapConfig,
  speedKt: number,
  allowExtension: boolean,
  allowRetraction: boolean,
  extensionSpeedsKt: readonly number[] = FLAP_EXTENSION_SPEEDS_KT,
  hysteresisKt: number = FLAP_HYSTERESIS_KT,
): FlapConfig {
  let config: FlapConfig = current;
  if (!Number.isFinite(speedKt)) return config;
  for (let guard = 0; guard < 16; guard += 1) {
    let next: FlapConfig = config;
    if (allowExtension && config < 4 && speedKt <= extensionSpeedsKt[config]) {
      next = (config + 1) as FlapConfig;
    } else if (allowRetraction && config > 0 && speedKt >= extensionSpeedsKt[config - 1] + hysteresisKt) {
      next = (config - 1) as FlapConfig;
    }
    if (next === config) break;
    config = next;
  }
  return config;
}

function buildSpeedMarkers(config: FlapConfig, phase: A320InferredPhase): SpeedMarker[] {
  const markers: SpeedMarker[] = [
    { kind: 'vls', valueKt: Math.round(derivedVlsKt(config)) },
    { kind: 'vmax', valueKt: Math.round(A320_MODEL.vmoKt) },
  ];
  const vfeNext = A320_VFE_NEXT_KT[config];
  if (vfeNext !== null) markers.push({ kind: 'vfe', valueKt: Math.round(vfeNext) });
  // VAPP：approach 类（descent/level、AGL 窗口内）对所有构型显示；爬升不显示。
  if (phase === 'descent' || phase === 'level') {
    markers.push({ kind: 'vapp', valueKt: Math.round(A320_MODEL.vappKt) });
  }
  return markers;
}

export class A320Inference {
  private readonly opts: Required<A320InferenceOptions>;
  private lastMs: number | null = null;
  private freshSinceMs: number | null = null;
  private smoothedKt: number | null = null;
  private config: FlapConfig = 0;
  private pendingTarget: FlapConfig | null = null;
  private pendingSinceMs: number | null = null;
  private ground = false;
  private groundExitSinceMs: number | null = null;
  private phase: A320InferredPhase = 'unavailable';
  private active = false;
  private scheduleTarget: FlapConfig = 0;

  constructor(options: A320InferenceOptions = {}) {
    this.opts = {
      extensionSpeedsKt: options.extensionSpeedsKt ?? FLAP_EXTENSION_SPEEDS_KT,
      hysteresisKt: options.hysteresisKt ?? FLAP_HYSTERESIS_KT,
      smoothingTauS: options.smoothingTauS ?? 2,
      dwellS: options.dwellS ?? 1,
      freshConfirmS: options.freshConfirmS ?? 2,
      maxExtensionAglFt: options.maxExtensionAglFt ?? 10000,
      groundEntryAglFt: options.groundEntryAglFt ?? 50,
      groundExitAglFt: options.groundExitAglFt ?? 200,
      groundExitDwellS: options.groundExitDwellS ?? 1,
      taxiMaxSpeedKt: options.taxiMaxSpeedKt ?? 30,
      climbThresholdFpm: options.climbThresholdFpm ?? 300,
    };
  }

  reset(): void {
    this.lastMs = null;
    this.freshSinceMs = null;
    this.smoothedKt = null;
    this.config = 0;
    this.pendingTarget = null;
    this.pendingSinceMs = null;
    this.ground = false;
    this.groundExitSinceMs = null;
    this.phase = 'unavailable';
    this.active = false;
    this.scheduleTarget = 0;
  }

  snapshot(): A320InferenceState {
    return {
      phase: this.phase,
      flapConfig: this.config,
      active: this.active,
      scheduleTarget: this.scheduleTarget,
      smoothedSpeedKt: this.smoothedKt,
      speedMarkers: this.active ? buildSpeedMarkers(this.config, this.phase) : [],
    };
  }

  update(input: A320InferenceInput): A320InferenceState {
    const { nowMs } = input;
    const rawSpeed = input.groundSpeedKt;
    if (
      !input.gpsFresh ||
      rawSpeed === null ||
      !Number.isFinite(rawSpeed) ||
      rawSpeed < 0 ||
      !Number.isFinite(nowMs)
    ) {
      this.reset();
      return this.snapshot();
    }

    const agl = input.aglFt !== null && Number.isFinite(input.aglFt) ? input.aglFt : null;
    const vs =
      input.verticalSpeedFpm !== null && Number.isFinite(input.verticalSpeedFpm)
        ? input.verticalSpeedFpm
        : null;

    const dt = this.lastMs === null ? 0 : Math.min(1, Math.max(0, (nowMs - this.lastMs) / 1000));
    this.lastMs = nowMs;
    if (this.freshSinceMs === null) this.freshSinceMs = nowMs;

    // GS 指数平滑（τ 秒）；只使用有效数据。
    if (this.smoothedKt === null || this.opts.smoothingTauS <= 0) {
      this.smoothedKt = rawSpeed;
    } else if (dt > 0) {
      const alpha = 1 - Math.exp(-dt / this.opts.smoothingTauS);
      this.smoothedKt += alpha * (rawSpeed - this.smoothedKt);
    }
    const speed = this.smoothedKt;

    // 地面：进入立即，退出需迟滞，避免跑道噪声造成标记闪回。
    if (this.ground) {
      const above = speed >= this.opts.taxiMaxSpeedKt && (agl === null || agl > this.opts.groundExitAglFt);
      if (above) {
        if (this.groundExitSinceMs === null) this.groundExitSinceMs = nowMs;
        if (nowMs - this.groundExitSinceMs >= this.opts.groundExitDwellS * 1000) {
          this.ground = false;
          this.groundExitSinceMs = null;
        }
      } else {
        this.groundExitSinceMs = null;
      }
    } else if ((agl !== null && agl <= this.opts.groundEntryAglFt) || speed < this.opts.taxiMaxSpeedKt) {
      this.ground = true;
      this.groundExitSinceMs = null;
    }

    const confirmed = nowMs - this.freshSinceMs >= this.opts.freshConfirmS * 1000;
    let phase: A320InferredPhase;
    if (!confirmed) phase = 'unavailable';
    else if (this.ground) phase = 'ground';
    else if (vs !== null && vs > this.opts.climbThresholdFpm) phase = 'climb';
    else if (vs !== null && vs < -this.opts.climbThresholdFpm) phase = 'descent';
    else phase = 'level';

    if (phase === 'ground' || !confirmed) {
      this.config = 0;
      this.pendingTarget = null;
      this.pendingSinceMs = null;
      this.scheduleTarget = 0;
    } else {
      // 所有空中相位（climb/descent/level）都可推断：推出要求 AGL 在窗口内；
      // 收回不设 AGL 上限（在爬升/复飞中随加速收构型）。
      const allowExtension =
        (phase === 'climb' || phase === 'descent' || phase === 'level') &&
        agl !== null &&
        agl <= this.opts.maxExtensionAglFt;
      const target = liveFlapSchedule(
        this.config,
        speed,
        allowExtension,
        true,
        this.opts.extensionSpeedsKt,
        this.opts.hysteresisKt,
      );
      this.scheduleTarget = target;
      if (target === this.config) {
        this.pendingTarget = null;
        this.pendingSinceMs = null;
      } else if (this.pendingTarget !== target) {
        this.pendingTarget = target;
        this.pendingSinceMs = nowMs;
      } else if (
        this.pendingSinceMs !== null &&
        nowMs - this.pendingSinceMs >= this.opts.dwellS * 1000
      ) {
        this.config = target;
        this.pendingTarget = null;
        this.pendingSinceMs = null;
      }
    }

    this.phase = phase;
    this.active =
      confirmed &&
      (phase === 'climb' || phase === 'level' || phase === 'descent') &&
      agl !== null &&
      agl <= this.opts.maxExtensionAglFt;
    return this.snapshot();
  }
}
```

实现说明：

- `liveFlapSchedule` 中 `extensionSpeedsKt[config]` 是“选择当前构型的下一档”的阈值（`config = 0` 用索引 0 = 200 选 FLAPS 1）；收回时 `extensionSpeedsKt[config − 1] + hysteresis` 是退档阈值（例如 `config = 4` 用 `150 + 6 = 156` 退到 3）。
- 最终实现的标记值保留 1 位小数（渲染器只显示 `VLS/VFE/VMAX/VAPP` 标签，不显示数值）：`vls` = 185.6 / 143.1 / 139.7 / 133.2 / 129.7；`vfe` = 230.0 / 200.0 / 185.1 / 177.1（构型 0..3）；`vapp` = 135.0；`vmax` = min(VMO, 当前襟翼 VFE)：光洁 350.1、襟翼 1/2/3/4 为 230.0 / 200.0 / 185.1 / 177.1；`vapp` = 135.0。比较阈值始终用常量原值。下方 §4.5“参考实现”展示的是算法结构，实际落盘代码在 `src/a320/index.ts` / `src/live/a320-inference.ts`（以该代码和测试为准）。
- 类型不需要改 `src/types.ts`：`SpeedMarkerKind` 已含 `'vls' | 'vmax' | 'vfe' | 'vapp'`。`A320InferenceState` 新增 `onePlusF: boolean`，仅在 active 且 `phase='climb' && config=1` 时为 true；`buildSpeedMarkers` 用它在 1+F 时取 VMAX 215。

### 4.6 典型输出（默认阈值；下表为下降/水平进近，爬升按 CONF 1+F 假设另见下文）

| 平滑 GS（kt） | 推断构型 | 可见 `speedMarkers`（kt，下降/水平） | 备注 |
|---|---|---|---|
| > 206 | 0 | VLS 185.6、VFE 230、VMAX 350.1、VAPP 135 | 从 1 回收完；VAPP 在 approach 类相位始终显示 |
| (200, 206) | 1（若从 0 刚下来仍为 0） | 0→VLS 185.6、VFE 230、VMAX 350.1、VAPP 135；1→VLS 143.1、VFE 200、VMAX 230、VAPP 135 | 死区，历史相关 |
| 200 → (180, 186) | 1 | VLS 143.1、VFE 200、VMAX 230、VAPP 135 | 200 kt 触发选 1 |
| (180, 186) | 2（从下方上来时可能仍为 1） | 2→VLS 139.7、VFE 185.1、VMAX 200、VAPP 135 | 180 kt 触发选 2 |
| 180 → (160, 166) | 2 | VLS 139.7、VFE 185.1、VMAX 200、VAPP 135 | |
| (160, 166) | 3（从下方上来时可能仍为 2） | 3→VLS 133.2、VFE 177.1、VMAX 185.1、VAPP 135 | 160 kt 触发选 3 |
| 160 → (150, 156) | 3 | VLS 133.2、VFE 177.1、VMAX 185.1、VAPP 135 | |
| (150, 156) | 4（从下方上来时可能仍为 3） | 4→VLS 129.7、VMAX 177.1、VAPP 135（无 VFE） | 150 kt 触发选 4 |
| ≤ 150 | 4 | VLS 129.7、VMAX 177.1、VAPP 135（无 VFE） | |

在 AGL > 10 000 ft、地面、未确认、AGL 未知时：`active = false`，`speedMarkers = []`（`flapConfig` 仍可能在内部随收回变化；但地面/未确认会清零）。**爬升不是隐藏条件**：爬升且 AGL ≤ 10 000 ft 时正常显示标记，但使用上文的 **CONF 1+F 假设**（1+F VMAX 215 / VLS 143.1 / VFE 200），超过 206 kt 收为光洁；不进近 2/3/4 档。上表是下降/水平进近的输出。

> 表中是下降/水平（approach 类）的标记。爬升时使用 CONF 1+F 假设：150–206 kt 为 config=1 / `onePlusF=true` → VLS 143.1、VMAX **215**、VFE 200；>206 kt 为光洁 → VLS 185.6、VMAX 350.1、VFE 230；爬升**没有 `vapp`**。`vfe` 是 **VFE_NEXT**（下一构型限制），config 4 没有下一档所以无 `vfe`。

### 4.7 重置矩阵

| 事件 | `phase` | `flapConfig` | `active` / `speedMarkers` | 内部计时/平滑 | 说明 |
|---|---|---|---|---|---|
| 初始（从未更新） | `unavailable` | 0 | false / `[]` | 全空 | `snapshot()` 可安全调 |
| `gpsFresh = false`（GPS 过期 > 5 s 或从未有） | `unavailable` | 0 | false / `[]` | 全清 | 管线传入的 `speedKt` 此时也为 null |
| `groundSpeedKt = null` / 非有限 / 负 | `unavailable` | 0 | false / `[]` | 全清 | 不保留旧标记 |
| 地面进入（AGL ≤ 50 或 GS < 30） | `ground`（确认后） | 0 | false / `[]` | 保留 `freshSince`、EMA（用于离地判断） | 起飞滑跑/着陆滑跑/滑行不显示 |
| 地面中 | `ground` | 0 | false / `[]` | 离地候选计时 | 离地需 GS ≥ 30 且 AGL > 200 持续 1 s |
| 爬升（V/S > +300，非地面，AGL ≤ 10 000） | `climb` | 按 CONF 1+F 假设（上限 1），206 kt 收为 0 | true / 标记 | 保留 | 起飞离地后显示 1+F（VMAX 215/VLS 143.1/VFE 200），超过 206 kt 收为光洁；不再显示进近 2/3/4 档 |
| 爬升且 AGL > 10 000 | `climb` | 只可能收回（不推出） | false / `[]` | 保留 | 高空不显示、不推出 |
| AGL 未知（altimetry 缺失或 RA 无效） | 由 V/S 决定，但 `active=false` | 只可能收回（不推出） | false / `[]` | 保留 | 不靠猜测显示 |
| AGL > 10 000 ft | descent/level 等 | 只可能收回（不推出） | false / `[]` | 保留 | 高空减速不推断进近构型 |
| `resetTransient()` / 页面隐藏 / 模式切换 / `reset()` | `unavailable` | 0 | false / `[]` | 全清 | 回到前台后重新 2 s 确认 + 1 s 驻留 |
| 失联后重新获得 GPS | 先 `unavailable` ≥ 2 s，再按地/相位 | 0 → 目标（驻留后） | 2 s 后可能显示 | EMA 从首样本重新起算 | 不沿用失联前构型 |
| `setSettings()`（含 selectedAltitudeFt 变化） | 不变 | 不变 | 不变 | 不变 | 推断不使用 selectedAltitudeFt |

### 4.8 不使用的输入与理由

- **selectedAltitudeFt**：用户输入的 FCU 选择高度只用于高度带的目标高度标记，不进入推断；如果拿它推断“下降/进近”，等于伪造 FMS 状态。
- **航迹/磁航向/姿态**：与构型档位无关；不用于门控。
- **GPS 水平精度**：管线已有 `gps-accuracy` 提示；推断只依赖 5 s 新鲜度。若想更保守可在 `gpsFresh` 之外加门控，但本期不加（避免与现有提示重复）。
- **气压高度/Mach**：只有 GPS MSL 与 DEM AGL；没有静压、温度，无法可靠算 Mach/IAS。

---

## 5. 输出与 PFD 呈现

### 5.1 `speedMarkers` 映射

| 标记 kind | 取值 | 何时出现（`active = true` 时） | 渲染（现有 `pfd.ts`） | 语义/边界 |
|---|---|---|---|---|
| `vls` | **派生 VLS**（60 t、ISA、无减速板；2.2 公式）：0:185.6, 1:143.1, 2:139.7, 3:133.2, 4:129.7 kt | 始终（active 时） | 琥珀色横线 + “VLS” 标签 + 从 VLS 到带底的琥珀/黑 barber 条 | `min(VFE_NEXT − 5, max(lift_speed(CL_low_speed, 60 t), VMCL 113))`；名义值，**不是实际重量/认证 VLS**，不直接用 `MinimumSpeed` |
| `vfe` | **VFE_NEXT**（下一构型 VFE）：config 0:230, 1:200, 2:185.1, 3:177.1 kt；config 4 无；爬升 1+F 使用 config 1 的 200 kt | 构型 0..3（active 时） | 琥珀色矩形 + “VFE” | 语义为“下一档襟翼的限速”（例如 config 1 显示 200 kt = FLAPS 2 的 VFE；爬升 1+F 同样显示 200）；渲染器标签固定为 “VFE”；不减速度修正/重量 |
| `vmax` | `min(VMO, 当前襟翼 VFE)`：0:350.1、1:230、2:200、3:185.1、4:177.1 kt；**爬升 1+F 时 config=1 但 `onePlusF=true`，取 1+F 的 215 kt**（VMO 来自 `a320.tmc MaximumAirspeed` 180.1 m/s） | 始终（active 时） | **动态红色/黑色 barber 条带**，锚定到 VMAX；不再画红色矩形或 VMAX 文字标签 | 随襟翼构型移动的包线近似；1+F 是固定起飞假设；VLS 以下琥珀条锚定 VLS；VMO 作为无推断时的兜底 |
| `vapp` | 135 kt（copilot `ApproachSpeed` 69.45 m/s，声明/名义值） | active 且 `phase ∈ {descent, level}`（approach 类），**所有构型** | 品红三角 + “VAPP” | 与 demo 在 descent 就显示 VAPP 一致；真实 VAPP = VLS + 风修正，固定 135 不是实际值；爬升不显示；`a320.tmc ApproachAirspeed` 141 kt 不混用 |
| `f` / `s` / `greenDot` | 不输出 | 永不（实时） | — | TMC 无成品字段；报告有 60 t 派生公式（F≈143.1、S≈185.6、green dot≈200.2 kt），不标成真实 F/S/green dot（demo 保持原常量） |
| `v1` / `vr` / `v2` | 不输出 | 永不（实时） | — | 需要重量/机场/起飞性能，无法推断 |
| `selected` | 不输出 | 永不（实时） | — | 无速度选择输入 |

标记的排序与屏幕裁剪由现有 `speedMarkersHtml` 处理（按 y 排序、帧内过滤、标签避让），无需修改。可见的只有速度带上位于当前速度 ±46 kt 窗口内的标记。

### 5.2 `targetSpeedKt`：本模块不设置（历史边界）

- **后续变更**：当前实时页的 `targetSpeedKt` 由 `a320-modes.ts`（并经 `pipeline.ts` 与用户 V2 组合）设为地面 150、SRS `V2+10`、爬升/进近 209 kt（着陆后段为空），不再是 `null`；本节仅说明 `a320-inference` 自己不产生目标速度。
- `targetSpeedKt` 在现有渲染里画出青色右侧小空心四边形目标 bug（`pfd-speed-target`，A32NX 风格、位于速度带右侧），不是品红色 V2 三角；其显示语义是推断目标速度，不是 FCU 选择/管理速度。
- 本应用没有速度选择输入，也不能从 GPS 得知管理速度；把“下一档襟翼阈值”画成目标三角会让用户以为是真实速度目标/引导。
- 所以：`a320-inference` 模块自身**不设置 `targetSpeedKt`，不设置 `selected` 标记**。PFD 另有独立的黄色 10 s 速度趋势箭头层（`pfd-speed-trend`），由 `speedTrendKt` 动态绘制，不是固定位图。

### 5.3 FMA 与不可推断项（历史边界，当前 FMA 见 `live-a320-modes.md`）

**后续变更**：旧的 `buildLiveFma` 已被移除，当前实时 FMA 由 `a320-modes.ts` 生成游戏式方式；下表只是本模块设计时对旧数据源 FMA 的记录，已不代表当前实时页。实时页仍不输出 `AP2`/真实 AP、真实 LOC、CAT3、NAV、VDEV 或真实 ILS；`1 FD 2`/`A/THR`/FD 绿杆/目标速度以及后续加入的 `HDG`/`AP1`/`ALT`、低高度 `LAND/FLARE/ROLL OUT` 与合成 G/S 都是推断外观。

| 列 | 正常显示 | 说明 |
|---|---|---|
| 0 | `GPS`（绿）/ `GPS LOST` 或 `GPS ---`（琥珀） | 数据源 |
| 1 | `GS` / `GS ---` | 地速（不是 IAS） |
| 2 | `MAG` / `TRK` / `HDG ---` | 航向来源 |
| 3 | `GPS ALT` / `ALT ---` | GPS 海拔 |
| 4 | `RA FINE` / `RA COARSE` / `V/S GPS` / `RA ---` | 高度来源 |

实时页当前仍不输出、或不由本模块与 `a320-modes` 推断的内容：

- FMA/自动飞行：`AP2`/真实 AP、`LOC/LOC*`、真实 `G/S/G/S*`、`CAT3 DUAL`、`DH`、`RETARD`、`NAV`、`APPR`、`VDEV`。由 `a320-modes` 推断的 `MAN TOGA/SRS/THR CLB/CLB/SPEED/DES/SPEED/ALT*/ALT/ALT CRZ/RWY/HDG/AP1/LAND/FLARE/ROLL OUT/1 FD 2/A/THR` 只是游戏式外观，不是真实方式；`CLB`/`DES`/`ALT CRZ` 是 GPS/DEM/V-S 趋势推断，不代表真实 NAV/FMS 管理方式；`LAND/FLARE/ROLL OUT` 触发阈值为 400/50/1 ft AGL，`AP1` 为 THR CLB 后的显示推断，不读取真实 LOC/G/S/AP。
- PFD：飞行指引杆现由 `a320-modes` 的俯仰/滚转目标驱动（推断外观，不是实际 FD 指令）；VDEV 仍为 `vdevFt = null`；真实 ILS 偏差/指针/识别/频率距离没有信号源，实时 `ls.sourceAvailable` 仅在 LS 开启、RA 显示、下降且手动距离有效时由 3° 合成 G/S 置真，`guidanceVisible` 同时受 LS 开关控制；此时 G/S 菱形移动、黄色水平参考条固定，并画一个始终居中的 LOC 占位菱形与固定黄色竖线（无横向偏差来源）；不生成可移动 LOC 偏差指针或航道针；设置里的识别/频率/距离仍只作静态显示和手动距离递减。
- 任何襟翼角度/构型文字（`FLAPS 1` 等）、`EST`/`SIM` 标签、新提示条、toast、设置项。
- 声音/告警（`AudioCue`）：不因推断或 VFE/VLS/VAPP 越界产生 `overspeed`、`too_low_flaps`、`sink_rate` 等新 cue。
- 地图：不因推断改变（仍只按 GPS 定位/航迹）。

数据来源的诚实性由以下现有元素承担：速度带是 `GS GPS`、`speedSourceLabel = 'GS GPS'`、FMA 的 `GPS/GS/TRK/GPS ALT/RA …`、文档与 README 的说明。推断标记在视觉上是普通的 A320 速度参考标记；文档必须明确它们是估算值。

### 5.4 UI 范围与可见变化清单

- 可见变化：速度带上的 `VLS / VFE / VMAX / VAPP` 标记（随推断构型变化）、动态红/黑与琥珀/黑包线条带、以及由 GPS 地速斜率驱动的黄色速度趋势箭头。没有新增按钮、输入、面板、开关或新的可见文案。
- 不新增文本消息。若未来产品要求“明显提示这是推断”，需要单独评审（例如在 README/文档/旁白，而非 PFD 内新增 EST/FLAP 行）；本期默认不做。
- 参考图版式基本不变；`pfd-speed-barbers`、`pfd-speed-trend` 已改为动态图层（E2E 不再断言固定 8 个 rectangle）。

---

## 6. 接入点

### 6.1 `LivePfdPipeline` 的改动

- 新字段：`private readonly a320Inference = new A320Inference();`
- `snapshot(nowMs)` 在算出 `speedKt`、`raFt`（经现有 `< −50 ft` 无效化与 `−50..0` 归零处理后的局部变量）、`vsFpm` 之后、组装返回值之前调用推断器，并在返回对象里只替换 `speedMarkers`：

```ts
const inference = this.a320Inference.update({
  nowMs,
  gpsFresh,
  groundSpeedKt: speedKt,
  aglFt: raFt,                    // 用局部 raFt；>2500 ft 时仍保留真实 AGL，不因 showRa=false 变 null
  verticalSpeedFpm: vsFpm,
});
// ...
return {
  ...base,
  speedKt,
  speedMarkers: inference.speedMarkers,
  targetSpeedKt: null,
  // ...其余字段保持现状；fma 不变
};
```

要点：

- **不要**传 `altimetry.aglFt` 的未校验原值（可能为很大的负值）；用 `raFt`（`< −50` 已置 null，`−50..0` 已归零）。
- `raFt` 在 `altimetry === null` 时为 null，推断自然禁用推出并隐藏标记。
- 推断器的 `nowMs` 用 `snapshot(nowMs)` 的入参（主循环传 `Date.now()`，测试传假时间），不要用 GPS fix 时间戳，也不要自己再取 `Date.now()`。
- 调用顺序：在 `const showRa = ...` 附近（`vsFpm`、`raFt` 已就绪）即可，返回前结果相同。
- `resetTransient()` 追加 `this.a320Inference.reset();`（与 `vsEstimator.reset()` 等并列）。`setSettings()` **不**重置推断（selectedAltitudeFt 不参与）；`pushGps()`/`setGeo()` 不直接调用推断器。
- 新增只读方法：

```ts
getInferenceState(): A320InferenceState {
  return this.a320Inference.snapshot();
}
```

  该方法不推进时间，仅用于测试/诊断；未先调用 `snapshot()` 时返回初始 `unavailable` 状态。

- （历史接线说明，已被后续的 `a320-modes` 接入扩展）本模块返回的 `speedMarkers` 之外，当前 `pipeline.ts` 还会填入 `a320-modes` 的 `fma`、`flightDirector`、`targetSpeedKt`；`speedSourceLabel` 仍为 `'GS GPS'`，本模块自身不新增 `messages`。

### 6.2 `window.__pfd` 测试钩子（仅开发/自动化，不可见）

在 `src/main.ts` 的 `window.__pfd` 对象增加（类型声明同步）：

```ts
getInference: () => livePipeline.getInferenceState(),
```

- E2E 可直接读到 `{ phase, flapConfig, active, scheduleTarget, smoothedSpeedKt, speedMarkers }`，用于精确断言构型与门控；同时 `__pfd.getState().speedMarkers` 已经是公开的 `PfdState` 字段，可断言最终呈现。
- 不新增任何 DOM 元素；该钩子不显示在 UI 中。若不愿改 `main.ts`，E2E 也可只用 `__pfd.getState()` 的 `speedMarkers` + `#pfd-speed-markers` 文本，构型可由 VFE 值反推（见 7.4）。

### 6.3 生命周期

- 页面隐藏：`main.ts` 已调用 `livePipeline.resetTransient()` → 推断器 `reset()`；回前台后需要 2 s 新鲜确认 + 1 s 驻留才重新出标记，避免后台期间/恢复瞬间的过期状态。
- GPS 过期：`snapshot` 中 `gpsFresh=false` → `speedKt=null` → 推断器 `reset()`；与现有“清空 GPS 派生值”一致。
- 模式切换（live ↔ demo）：demo 用自己的 `scenario.snapshot()`，不经过 `livePipeline`；来回切换时实时侧由下一次 `snapshot`/`resetTransient` 处理（现有模式切换逻辑已调用 `resetTransient` 的地方不必额外改）。
- 更改设置（选择高度、LS、地图、GPWS）：不重置推断；GPWS 开关与推断无关。
- 地形包从 base 切到 fine：AGL 变化直接进入下一帧判断；不重置构型（但可能改变是否越过 10 000 ft / 地面阈值；有迟滞和驻留吸收）。

---

## 7. 验证矩阵

建议新增 `tests/live-inference.test.ts`；在 `tests/pipeline.test.ts` 追加用例；E2E 在 `tests/e2e/app.spec.ts` 追加用例并扩展 `tests/e2e/mocks.ts`（增加连续发送“高度-速度”脚本的辅助函数）。测试全部用**假时钟/固定序列**，不依赖真实时间与网络。

### 7.1 纯函数 `liveFlapSchedule`（无时间）

| # | 输入 current / speed / allowExt / allowRet | 期望 | 断言目的 |
|---|---|---|---|
| 1 | 0 / 200.1 / true / true | 0 | 阈值上方不推出 |
| 2 | 0 / 200.0 / true / true | 1 | 等于阈值推出 |
| 3 | 0 / 180 / true / true | 2 | 级联 |
| 4 | 0 / 160 / true / true | 3 | 级联 |
| 5 | 0 / 150 / true / true | 4 | 级联到底 |
| 6 | 0 / 149.9 / true / true | 4 | 低于 150 仍为 4 |
| 7 | 1 / 205.9 / true / true | 1 | 回差内保持 |
| 8 | 1 / 206.0 / true / true | 0 | 等于 206 收回 |
| 9 | 2 / 185.9 / true / true | 2 | 回差内保持 |
| 10 | 2 / 186.0 / true / true | 1 | 收回 |
| 11 | 3 / 165.9 / true / true | 3 | 回差内保持 |
| 12 | 3 / 166.0 / true / true | 2 | 收回 |
| 13 | 4 / 155.9 / true / true | 4 | 回差内保持 |
| 14 | 4 / 156.0 / true / true | 3 | 收回 |
| 15 | 4 / 250 / true / true | 3 | 从 4 一次级联：250≥156→3；250≥166→2；250≥186→1；250≥206→0 → 实际为 **0**（见注） |
| 16 | 0 / 120 / false / true | 0 | 禁止推出（高空/AGL 门控由状态机传入 false；爬升本身在 AGL ≤ 10 000 时传入 true） |
| 17 | 4 / 120 / true / false | 4 | 禁止收回 |
| 18 | 0 / 200 / true / true（机型表 [200,180,150,140]） | 1 | 备选表 |
| 19 | 0 / 149 / true / true（机型表） | 3 | 备选表：149→1→2→3（不满足 ≤140） |
| 20 | 0 / 140 / true / true（机型表） | 4 | 备选表 |
| 21 | 1 / NaN | 1 | 非有限速度不变 |
| 22 | 1 / 205.9 / true / true，hysteresis 0 | 1？ | 只用于确认回差来自参数（`1/205.9` 仍 < 206 即使 0 回差阈值 200 → 会收回；此用例可省略） |

> 注：第 15 行按循环级联，4→3→2→1→0 全部满足，期望为 **0**。这正是“级联”的意图（250 kt 不可能是襟翼 4）。写测试时不要误写为 3。可把“一步 4→3”改用 `speed = 156` 验证（第 14 行）。

### 7.1b 派生 VLS / VFE 常量（新增 `tests/live-inference.test.ts`）

| # | 断言 | 期望 |
|---|---|---|
| F1 | `A320_VLS_KT` 五个值（`derivedVlsKt(0..4)`） | 分别 ≈ 185.58 / 143.08 / 139.70 / 133.20 / 129.71 kt（容差 0.1；即文档 185.6 / 143.1 / 139.7 / 133.2 / 129.7） |
| F2 | `derivedVlsKt(0)` 的约束 | ≥ `A320_MODEL.vmclKt` 113；≤ `A320_VFE_NEXT_KT[0] − 5 = 225`；等于 `liftSpeedKt(0.85)` |
| F3 | `derivedVlsKt(4)` | 无 VFE_next 上限，等于 `liftSpeedKt(1.74)` ≈ 129.7（**不是** `A320_FLAP_INFO_KT[4].minimumKt` 110.0） |
| F4 | `liftSpeedKt(1.74, 66000)` | ≈ 136.0 kt（质量参数可用；实时固定 60000 kg 假定） |
| F5 | `A320_VFE_NEXT_KT` | `[230, 200, 185.1, 177.1, null]`；`A320_MODEL.vmoKt` = 350.1 |
| F6 | `derivedVlsKt` 传入质量 66000 的整表（可选） | ≈ [194.6, 150.1, 146.5, 139.7, 136.0] kt（与报告 §2.3 的 66 t 列一致，说明公式按 √m 缩放） |

**标记取整速查（`active = true` 时）**：

| config | `vls`（派生） | `vfe`（VFE_NEXT） | `vmax`（min(VMO, 当前 VFE)） | `vapp`（仅 descent/level） |
|---|---|---|---|---|
| 0 | 186 | 230 | 350.1 | 135 |
| 1 | 143 | 200 | 230（爬升 1+F 时 215） | 135 |
| 2 | 140 | 185 | 200 | 135 |
| 3 | 133 | 177 | 185.1 | 135 |
| 4 | 130 | —（无 VFE） | 177.1 | 135 |

（值单位 kt；`vapp` 在 `climb` 相位不显示。表中 config1 的 VMAX 230 适用于下降/平飞的进近襟翼 1；爬升的 CONF 1+F 使用 VMAX 215，见前文。）

### 7.2 状态机 `A320Inference`（默认选项，步长 100 ms 的假时钟）

| # | 场景与输入序列 | 关键断言 |
|---|---|---|
| S1 初始/无效 | 构造后直接 `snapshot()`；再 `update({ nowMs: 100, gpsFresh: false, ... })` | `phase='unavailable'`、`flapConfig=0`、`active=false`、`speedMarkers=[]` |
| S2 确认 + 驻留 | 从 t=0 起每 100 ms：GS=180、AGL=3000、VS=−1000 | t=1900：`unavailable`/0/inactive；t=2000：`active=true`、`phase='descent'`、`config=0`、`scheduleTarget=2`；t=2900：仍 0；t=3000：`config=2`；标记 `vls 140, vfe 185, vmax 350, vapp 135` |
| S3 级联 | 同上但 GS=150 | t=3000：`config=4`；标记 `vls 130, vmax 350, vapp 135`（无 `vfe`） |
| S4 回差 | `smoothingTauS: 0`；先 175 kt 到 t=3000 → 2；160.1 kt 到 t=3600 → 仍 2；160.0 kt 到 t=4600 → 3；165.9 到 t=5700 → 3；166.0 到 t=6700 → 2 | 每步 config 如左 |
| S5 爬升中推断与收回（`smoothingTauS: 0`） | 先 GS=150、AGL=3000、VS=−1000 到 t=3000 → 4；随后改 VS=+800：GS=155 持续 1 s → CONF 1+F；再依次 156/166/186 保持 1+F，最后 206 持续 1 s → 0 | 全程 `phase='climb'`、`active=true`；3100–4100 后 `config=1`、`onePlusF=true`，标记 `vls 143.1, vfe 200, vmax 215`；156/166/186 kt 不再升级为 2/3/4，也不变成光洁进近襟翼 1（VMAX 230）；206 kt 驻留 1 s 后 `config=0`、`onePlusF=false`，标记 `vls 185.6, vfe 230, vmax 350.1`；爬升无 `vapp` |
| S6 起飞离地后 CONF 1+F 与收回（`smoothingTauS: 0`） | t=0–3000：GS=150、AGL=0、VS=0（地面）；t=3100–4100：GS=150、AGL=300、VS=+1500（离地候选满 1 s）；t=4200–5000 同前；t=6200 后 GS=206、AGL=300、VS=+1500，驻留 1 s 后光洁 | t=3000：`ground / 0 / inactive / []`；**t=4100：`climb / 1 / onePlusF / active`（立即显示 CONF 1+F，不出现 config0 或光洁 VLS 185.6）**，标记 `vls 143.1, vfe 200, vmax 215`（爬升无 `vapp`）；t=6200 起 `scheduleTarget=0`，驻留 1 s 后 `config=0`，标记 `vls 185.6, vfe 230, vmax 350.1` |
| S6b 空中重获后爬升也推断（`smoothingTauS: 0`） | 从 t=0 起 GS=160、AGL=500、VS=+1500 持续 5 s（模拟打开应用时已在爬升） | t=3000：`phase='climb'`、`active=true`、`config=1`、`onePlusF=true`；标记 `vls 143.1, vfe 200, vmax 215`（无 `vapp`） |
| S7 地面 | 先 145 kt/AGL=400/VS=−1000 到 t=3000 → 4；随后 GS=140、AGL=20、VS=0（t=3100 起） | t=3200：`phase='ground'`、`config=0`、`active=false`、`speedMarkers=[]`；AGL=100 仍 ground；AGL=201 持续 0.8 s 仍 ground；满 1 s 后 `level`、active、`config=0`；再 1 s 后 `config=4` |
| S8 起飞滑跑/着陆滑跑不显示 | 从新鲜数据起 GS=140、AGL=0、VS=0 持续 5 s | `phase='ground'`、`active=false`、`config=0`、`speedMarkers=[]`（AGL ≤ 50 无论速度） |
| S9 失联重置 | S2 达到 `config=2` 后，`update` 传 `gpsFresh=false` | `phase='unavailable'`、0、inactive、`[]`；之后重新新鲜：2 s 后 confirmed、再 1 s 后回 2 |
| S10 AGL 门控 | GS=180、AGL=12000、VS=−1000 持续 5 s | `phase='descent'`、`active=false`、`speedMarkers=[]`、`config=0`、`target=0`；AGL 改 9000 持续 2 s → 1 s 后 `config=2` |
| S11 AGL 未知 | GS=180、AGL=null、VS=−1000 持续 5 s | `active=false`、`speedMarkers=[]`、`config=0`（不推出）；`scheduleTarget=0` |
| S12 噪声抑制 | 默认选项；GS=190、AGL=3000、VS=−1000 到 t=3000 → `config=1`；之后每 2 s 交替 GS=180/190（到 20 s） | 全程 `config=1`，无变化（τ=2 s 的 EMA 均值 185 > 180） |
| S13 噪声对照 | 同 S12 但 `smoothingTauS: 0` | 出现多次 1↔2 切换（证明 S12 的稳定性来自 EMA；数值以实测为准，≥ 2 次变化即可） |
| S14 V/S 未知 | GS=180、AGL=3000、VS=null 持续 3 s | `phase='level'`、active、`config=2`；标记 `vls 140, vfe 185, vmax 350, vapp 135`（V/S 未知按水平处理；level 属 approach 类，显示 VAPP） |
| S15 reset | S2 后 `reset()` | 立即 `unavailable`/0/false/`[]`；下一帧需重新 2 s 确认 + 1 s 驻留 |

（S2–S15 的时间均为相对 t=0 的毫秒；`update` 每次 100 ms。S7 的“0.8 s/满 1 s”以 `groundExitSinceMs` 的判定为准。）

### 7.3 Pipeline 测试（`tests/pipeline.test.ts` 追加）

测试辅助：`stubGeo(0, 'fine')`，每 500 ms `pushGps` 一次，`snapshot(t)` 用同一 t；高度从 2000 ft 起以 2 m/s 下降（VS ≈ −394 fpm → descent；AGL 在 2500 ft 内，`showRa = true`），GS 固定。

| # | 场景 | 断言 |
|---|---|---|
| P1 | GS=180 kt，持续 12 s（当前实时管线） | `state.speedMarkers` 含 `vls≈139.7`、`vmax≈200`、`vfe≈185.1`、`vapp=135`；`targetSpeedKt === 209`；`getInferenceState()` 为 `active=true, flapConfig=2, phase='descent'`；游戏式 FMA 为 `SPEED / DES / HDG / (空) / AP1 + 1 FD 2 + A/THR`；`flightDirector` 为 `{pitchDeg: 2.5, rollDeg: 0}`、`vdevFt === null`、`ls.guidanceVisible === false` |
| P2 | 接 P1，改成 GS=145 kt 再 12 s | `speedMarkers` 含 `vls 130`、`vapp 135`、`vmax 177.1`，**不含 `vfe`**；`flapConfig=4` |
| P3 | 把 GPS 停 6 s 后再 `snapshot`（不再 push） | `speedKt === null`、`saved speedMarkers` 为 `[]`；`getInferenceState().phase === 'unavailable'` |
| P4 | 接 P1 后 `resetTransient()`，立即 `snapshot` | `speedMarkers` 为 `[]`；2 s 内仍无标记（需重新确认），之后（继续喂新鲜样本）恢复 |
| P5 | 高空：ellipsoidAltM 使 AGL ≈ 15000 ft，GS=180，持续 10 s | `speedMarkers === []`；`getInferenceState().active === false` |
| P6 | 接 P1 后 `setSettings({ ...DEFAULT_SETTINGS, selectedAltitudeFt: 3000 })` | `speedMarkers` 与 `flapConfig` 不变（只有 `selectedAltitudeFt` 变） |
| P7 | 地面：AGL ≈ 0（stubGeo 地形=高度），GS=140，持续 5 s | `speedMarkers === []`；`phase === 'ground'` |
| P8 | 爬升（AGL≈3000 ft 起，高度每秒 +4 m，VS≈+787 fpm），GS=160，持续 12 s | `phase === 'climb'`、`active=true`、`flapConfig=1`、`onePlusF=true`；`speedMarkers` 含 `vls 143.1`、`vfe 200`、`vmax 215`，**不含 `vapp`**；不得出现 133/139/177/185/200（进近 2/3 档） |

注意：旧设计里 P1 的 FMA 第 5 列曾是 `RA FINE/RA COARSE/V/S GPS`，现已被游戏式 FMA 取代；RA 来源改由 `state.raQuality`/`messages` 表达。`snapshot(t)` 的 `t` 必须与 GPS 时间戳同步推进，否则 5 s 后 `gpsFresh` 会变 false。

### 7.4 E2E 可观测断言（`tests/e2e/app.spec.ts` 追加）

浏览器 mock 已能注入 `navigator.geolocation` 与方向事件（`tests/e2e/mocks.ts`）。需要新增（或本地写）一个连续发送辅助：保持高度连续下降（避免重启流时高度跳变导致 VS 变正），按阶段改变 `speedMps`；每 250 ms 发送一次，持续 8–12 s。建议在 `mocks.ts` 加 `startGpsScheduled(page, [{ seconds, speedKt, descentMps, startAltitudeM }])` 之类的生成器，返回/清理定时器。

| # | 步骤 | 断言 |
|---|---|---|
| E1 | 加载实时页，等 geo ready；发送 GS=180 kt、下降 2 m/s、起始高度使 AGL≈600–1000 ft 的连续流 ≥ 8 s | `expect.poll(() => window.__pfd.getState().speedMarkers)` 出现 `vfe≈185.1`（config 2 的 VFE_NEXT）、`vls≈139.7`、`vapp=135`；`__pfd.getInference()` 为 `flapConfig=2`、`active=true`；`#pfd-speed-markers` 文本含 `VFE` 与 `VLS`；推断 FMA 为 `SPEED/DES/HDG`（含 `AP1`、`1 FD 2`、`A/THR`；低于 400 ft 后为 LAND），不含 `FLAPS`、`AP2`、`CAT3`、`LOC`、真实 `G/S` |
| E2 | 同一连续流把 GS 改为 145 kt，再等 8 s | `speedMarkers` 含 `vls 130`、`vapp 135`、`vmax 177.1`，**不含 `vfe`**；`flapConfig=4`；`#pfd-speed-markers` 含 `VAPP` 与 `VLS` |
| E3 | 停止发送，等 > 5 s | `speedMarkers === []`；`#pfd-speed-markers` 文本为空；`getInference().phase === 'unavailable'`；`#pfd-fma` 变成全琥珀 `GPS LOST / GS --- / HDG --- / ALT --- / RA ---`，FD 与目标速度清空 |
| E4 | 全程检查 FMA | `#pfd-fma` 文本不含 `AP2`、`CAT3`、`LOC`、真实 `G/S`、`VDEV`；`1 FD 2`、`A/THR`、`SPEED`、`SRS`、`THR CLB`、`CLB`、`DES`、`ALT*`/`ALT`/`ALT CRZ`、`HDG`、`AP1`、`LAND`、`FLARE`、`ROLL OUT` 可出现，均为推断外观；`GPS`/`GS` 等旧来源标签不再出现在 FMA |
| E5 | 现有极简 UI 断言 | 现有按钮/字段数量断言继续通过；新增不可见钩子不产生 DOM；没有新的 `data-testid` |
| E6 | 高空不显示 | 起始高度使 AGL≈15000 ft、GS=180、下降；等 8 s：`speedMarkers === []`、`#pfd-speed-markers` 为空 |
| E7（建议） | 连续流：AGL≈2000 ft、高度上升、GS=160，持续 8 s（同一 `setInterval` 内上升，不重启流） | `getInference().phase === 'climb'`、`flapConfig=1`、`onePlusF=true`；`speedMarkers` 为 `vls 143.1`、`vfe 200`、`vmax 215`；`#pfd-speed-markers` 含 `VFE`、`VLS`；把 GS 提到 206 以上等 8 s → 光洁 `flapConfig=0`、VMAX 350.1、VLS 185.6、VFE 230 |

E2E 实现细节：

- 现有 `startGpsStream` 每次调用会重置 `tick=0` 和起始高度；E2 若直接“停旧流再起新流”会造成高度上跳 → VS 变正 → 误入 climb → 可能触发构型收回/显示变化。因此 E2/E7 必须用连续高度/速度脚本，或在同一 `setInterval` 内按时间切换速度与高度方向。
- 广州（23.3924, 113.2988）附近基础 DEM 的地形高度不是 0；AGL 用 `raFt`（DEM 估算），给起始高度留足够余量（如 ellipsoid 220 m 时 AGL 约数百 ft，见现有 E2E）。粗 DEM 的机场误差可能使 AGL 波动，但 10000 ft 门限很宽，不受影响；地面/150 ft 附近才敏感，E2E 不依赖那个边界。
- E2E 通过轮询等待 EMA + 确认 + 驻留（约 3–4 s）完成，超时给 ≥ 15 s；不要用固定 sleep 断言瞬时状态。
- 在 `expect.poll` 中读取 `window.__pfd.getState()`；`getInference` 若未加，可用 `speedMarkers` 中的 VFE_NEXT 值推断构型（230→0、200→1、185→2、177→3、无 VFE→4）。

### 7.5 截图与文档

- 截图（`gps-pfd/screenshots/`）：实时页在 GS=180、low AGL 的稳定状态（`live-inference-180.png`）；GS=145 完整构型（`live-inference-145.png`）。人工核对：只有速度带标记变化，版式/其他图层未动；与参考图对比（`pfd-reference.png`）只允许速度带多出标记。
- 文档更新（实现阶段）：
  - `README.md`：实时功能说明、推断的边界与“非认证/非 Aerofly 复刻”声明、指向本文；强调实时 FMA 仍是数据源标签。
  - `docs/aerofly-apk-findings.md` 第 6 条：更新为“实时模式除数据源值外，仅增加由机型参数派生的速度参考标记（VLS/VFE/VMAX/VAPP，项目自定推断）；仍不显示 AP/FD/A-THR/ILS 方式”。
  - `docs/testing.md`：新增测试说明。
  - `THIRD_PARTY_NOTICES.md`：补充 Aerofly A320 性能参数的参考来源说明（只列数值/字段，无素材）。
  - 本文第 2 节已与 `performance-report.md` §2.2 / §2.3 / §3.2 交叉核对；若报告后续更新，以 TMC 原文 + 报告为准修订。

### 7.6 与既有测试/常量的兼容性

- `tests/scenario.test.ts`、`tests/display.test.ts` 等 demo 测试不受影响（不共享运行时状态）。
- 新增一致性测试（可在 `tests/live-inference.test.ts`）：

```ts
import { FLAP_EXTENSION_SPEEDS_KT, FLAP_HYSTERESIS_KT } from '../src/live/a320-inference';
import { FLAP_EXTENSION_SPEEDS_KT as DEMO_EXT, FLAP_HYSTERESIS_KT as DEMO_HYST } from '../src/scenario/constants';
expect(FLAP_EXTENSION_SPEEDS_KT).toEqual(DEMO_EXT.slice(1));
expect(FLAP_HYSTERESIS_KT).toBe(DEMO_HYST);
```

（不把 scenario 模块 import 进实时模块，仅测试保证数值一致。）

---

## 8. 分阶段实现建议

| 阶段 | 内容 | 涉及文件 | 验收 |
|---|---|---|---|
| P0 核心（必须） | 新增推断模块（常量/纯函数/类/标记）；接入 `LivePfdPipeline`；`resetTransient`；`getInferenceState`；`__pfd.getInference`；单测与 pipeline 测试 | 新增 `src/live/a320-inference.ts`、`tests/live-inference.test.ts`；修改 `src/live/pipeline.ts`、`src/main.ts`（仅钩子）、`tests/pipeline.test.ts` | `npx vitest run tests/live-inference.test.ts tests/pipeline.test.ts` 全绿；`npx tsc --noEmit` 无新增错误 |
| P1 可观测/文档（必须） | E2E 脚本发送 + 断言；截图；README/APK findings/testing/third-party notices 更新；与 performance-report 交叉核对 | `tests/e2e/mocks.ts`、`tests/e2e/app.spec.ts`、`screenshots/*.png`、文档 | E2E 新增用例通过；截图人工核对；`npx playwright test`（或现有 E2E 入口）全绿 |
| P2 可选（默认关闭/不做） | 机型阈值表切换（若 lead 决定）、质量参数化（需要重量输入，无 UI 来源，本期不做）、F/S/green dot（报告有 60 t 派生公式，但本期实时不显示，另评审）、Aerofly 1+F→1 @ 210 精确自动收翼（不实现；当前只做爬升 1+F 展示假设并在 206 kt 收为光洁）、可见的 EST/FLAP 文本（成本高，默认避免） | — | 需单独评审 |

实现顺序建议：先纯函数与类单测（7.1/7.2）→ pipeline 接入（7.3）→ E2E（7.4）→ 文档截图（7.5）。P0 预计新增 ~300 行实现 + ~250–400 行测试；不触碰 `src/ui/pfd.ts`、`src/types.ts`、`src/scenario/**`、样式、audio、地图、settings。

---

## 9. 风险与缓解

| 风险 | 表现 | 缓解 |
|---|---|---|
| 误推断（非进近场景的低空减速，如等待、观光、慢飞） | 低空平飞/下降 160 kt 也显示 FLAPS 3 标记 | 仅作速度参考标记，不发声、不报警、不称“实际襟翼”；AGL ≤ 10 000 门控 + 地面状态机；文档明示启发式；可调阈值/门控集中常量。爬升阶段已按 1+F 假设封顶，不再显示 2/3/4 |
| 起飞爬升按固定 1+F 假设 | 离地后按 CONF 1+F 显示（VMAX 215/VLS 143.1/VFE 200），不读取真实襟翼手柄；真实起飞也可能是 2 或 3 | 按用户提供的 A320 简易 SOP（起飞襟翼调 1）实施的展示假设；起飞前/滑跑由 `ground` 状态挡住；只在 AGL ≤ 10 000 ft 显示；文档声明不代表真实起飞襟翼；爬升不再显示进近 2/3/4 档 |
| GS ≠ IAS（风/高度） | 阈值触发点与真实 IAS 相差 10 kt 量级；静风低空约 +6% | 阈值以 GS 定义并标注；用户档位比 OptimumSpeed 更早，留低速裕度；不宣称精确 A320 速度；README 明示 |
| 粗 DEM AGL 误差 | 门控/地面判定偏移，机场附近 ±数百 ft | 10 000 ft 门限远离噪声；地面进入 ≤50 ft 有迟滞，且地面判定还有 GS<30 兜底；fine 包可选改善；不依赖 AGL 做告警 |
| 手机 GPS GS 抖动/失锁 | 构型抖动、标记闪烁 | EMA τ=2 s + 6 kt 回差 + 1 s 驻留 + 2 s 新鲜确认；失联立即清空；S12 噪声测试 |
| 用户误以为是真实 A320 构型/AP | 把标记当实际襟翼、把推断当认证信息 | FMA 不出现任何方式词；文档/README 声明；不新增“自动襟翼”命名；必要时未来只做非 PFD 的说明文案（需评审） |
| 机型数值与 `performance-report` 不一致 | 说明表/常量需修订 | 已与报告 §2.2/§2.3/§3.2 交叉核对；常量与测试集中在一处（F1–F6） |
| 可维护性（与 demo 常量漂移） | 实时档位与 demo 档位不一致 | 一致性测试（7.6）；阈值只在推断模块引用 |
| 可访问性/UI 范围回退 | 误加控件或文本 | 实现不改 `pfd.ts`/`main.ts` DOM；E2E 检查无新 `data-testid`；评审 diff 严格限定文件 |

---

## 10. 附录

### A. 单位换算与公式

- 1 m/s = 1.9438444924406 kt；1 kt = 0.514444444444 m/s；1 ft = 0.3048 m。
- 升力速度（1g，ISA 海平面）：`V = sqrt(2·m·g/(ρ·S·CL))`；`g=9.80665 m/s²`、`ρ=1.225 kg/m³`、`S=124 m²`、`m=60000 kg`（假定）。`CL=LiftCoefficientMaximum` 得 `OptimumSpeed`（如 FlapFull `CL=1.494` → `sqrt(2·60000·9.80665/(1.225·124·1.494)) = 72.02 m/s = 140.0 kt`）；`CL=CL_opt` 得 `MinimumSpeed`；两者都不是 VLS。
- 派生 VLS：`min(VFE_next − 5 kt, max(lift_speed(CL_low_speed, 60000), VMCL 113 kt) × 1.0)`（无减速板）；`CL_low_speed = 0.85/1.43/1.5/1.65/1.74` → **185.6 / 143.1 / 139.7 / 133.2 / 129.7 kt**（config 0..4）；`VFE_next` = 230/200/185.1/177.1/无。
- VREF 量级：`(ApproachSpeed − MarginVREF) = 69.45 − 2.57 = 66.88 m/s = 130.0 kt`。

### B. 来源索引（工作区内，不随产品分发）

- `_apk_research/copilot.tmc`：`FlapInfo` 块（当前文件 L29–89，五个构型的 Minimum/Optimum/Maximum/LiftCoefficient* / 用途布尔）；`ApproachSpeed` L13；`PatternSpeed` L14；`InitialClimbSpeed` L15；`MaximumGearExtensionSpeed` L17；`VelocityMinimumControl*` L24–26；`MarginV2` L27；`MarginVREF` L28；`DefaultGrossMass` L5；`WingArea` L8；`AutoPilot*`/`AutoThrottle*`/`AutoLandingElevation`/`AutoVAPP` 等特性 L107–126。
- `_apk_research/a320.tmc`：`ApproachAirspeed` L113；`CruiseAirspeed` L114；`CruiseMachNumber` L115；`MaximumAirspeed` L120；`MaximumMachNumber` L121；`MaximumSpeed` L122；`MaximumGlideRatio` L127；`FlapAirspeedRange` L133；`NormalAirspeedRange` L134；`CautionAirspeedRange` L135；`FlapSettings` L136；`FlapQualifier` L137。
- `_apk_research/reports/code2-report.md`：`a320_flap_selector`、`SpeedAutomaticFlapRetraction`/`SpeedCruiseLock`、`assistance_flaps`、官方 Wiki 210 KIAS 1+F→1 的旁证与“不在 TMD/TMC 中”的结论。
- `_apk_research/reports/performance-report.md`：§2.2（FlapInfo 速度换算）、§2.3 验证 1/2/3 与派生 VLS 表、§3.2（VLS/VAPP/F/S/green dot 的 system.tmd 公式与行号：VLS L3428–L3483、VAPP L3527–L3613、F L3228–L3253、S L3255–L3262、green dot L3264–L3311）。
- 代码上下文：`gps-pfd/src/live/pipeline.ts`（`LivePfdPipeline.snapshot`、`resetTransient`、`buildLiveFma`）；`gps-pfd/src/ui/pfd.ts` 的 `speedMarkersHtml`/`speedTargetHtml`；`gps-pfd/src/types.ts` 的 `SpeedMarkerKind`/`PfdState`；`gps-pfd/src/scenario/constants.ts` 的 `FLAP_EXTENSION_SPEEDS_KT`/`FLAP_HYSTERESIS_KT`；`gps-pfd/src/main.ts` 的 `window.__pfd` 钩子与 `resetTransient` 调用点。

### C. 待确认/后续

1. 已与 `performance-report.md` §2.2 / §2.3 / §3.2 核对：`MinimumSpeed` 是 60 t `CL_opt` 升力速度、不作 VLS；VLS 采用派生公式；`ApproachSpeed`（135 kt）与 `ApproachAirspeed`（141 kt）不混用。报告若再更新，按 TMC 原文 + 报告修订。
2. 阈值已由 lead 对齐确认：默认用户档位 200/180/160/150 kt、回差 6 kt；机型 OptimumSpeed 表仅作单常量备选、不启用。
3. VAPP 已定为 135 kt，在 approach 类（descent/level）对所有构型显示；不采用 `a320.tmc ApproachAirspeed` 141 kt。
4. 是否给实时推断加一个非 PFD 的说明性文案（例如 README 内），本期不做任何新可见文本。
5. E2E 的连续流辅助函数是否放入 `tests/e2e/mocks.ts` 或测试文件内局部实现（不影响产品代码）。
