# 实时 A320 风格 FMA / FD / 目标速度推断

> 非认证、仅供学习与展示。实时模式没有推力手柄、FCU、真实 AP/FD/A-THR、ILS、气压高度或迎角输入；下面的方式、FD 绿杆、目标速度与 `1 FD 2`/`A/THR` 字样都是**由 GPS 与手机传感器推断的显示层**，不是实际飞机系统状态，不得用于真实飞行、训练或运行决策。`LAND`/`FLARE`/`ROLL OUT` 以及 `HDG`/`AP1`/`ALT` 同样是显示近似：`AP1` 不代表真实自动驾驶接通，`HDG` 不代表真实航向选择，`LAND`/`FLARE` 不代表真实自动着陆。

## 1. 实现位置与接线

- 纯状态机：`src/live/a320-modes.ts`（无 DOM、无真实时钟，全部时间来自 `nowMs`）。
- 接线：`LivePfdPipeline.snapshot()` 用 GPS GS、DEM/GPS AGL、GPS V/S、GPS MSL 高度、设置里的所选高度调用 `A320LiveModes.update()`，输出 `PfdState.fma`、`flightDirector`、`targetSpeedKt`。传入的 V/S 在下降且 AGL≤500 ft 时会混入 2.5 s 短窗回归（≤200 ft 全部用短窗），所以拉平/接地附近的 FMA 判定比旧版 6 s 窗口更快。
- 只读调试钩子：`LivePfdPipeline.getModePhase()` / `window.__pfd.getModePhase()`（不显示在 UI）。
- 速度带上的 `VLS/VFE/VMAX/VAPP` 仍由独立的 `src/live/a320-inference.ts` 生成，与本 FMA 状态机互不驱动；`pipeline.ts` 在起飞滑跑/初始爬升/推力收减阶段把 SRS 目标速度覆盖为 `settings.v2Kt + 10`。PFD 的红色/黑色超速条（VMAX=min(VMO, 当前襟翼 VFE)）、琥珀/黑色 VLS 条及黄色 10 s 速度趋势箭头由 `pfd.ts` 根据这些标记/R 目标速度/GPS 地速趋势动态绘制。
- 用户提供的新素材（2026-12-30 两份 MSFS/FBW A320 座舱录屏）的时序与抽帧见 开发记录（未随公开仓库分发）。

## 2. 输出规则（工程实现）

阶段按顺序推进；GPS 失效时 FMA 显示 `GPS LOST`（或初态 `GPS ---`）、`GS ---`、`HDG ---`、`ALT ---`、`RA ---`（全琥珀），FD 与目标速度清空，但内部阶段保留供短暂掉线恢复。超过 5 s 的实时数据过期仍按项目 GPS 失效规则清空数值。`LAND`/`FLARE` 中若爬回 600 ft AGL 以上会恢复 `SPEED/ALT*`（不是真实复飞逻辑）。

| 阶段 | 判据（工程近似） | 第 1 列（推力） | 第 2 列（垂直） | 第 3 列（横向） | 第 5 列（AP/FD） | FD 俯仰目标 | 目标速度 |
|---|---|---|---|---|---|---|---|
| ground | 初始或接地复位后；GS≤12 kt 重新允许起飞判定 | — | `ALT` 蓝预位 | — | `1 FD 2` 白（无 `A/THR`，无 FD 杆） | 无（`null`） | 150（地面选择值，低速时三角被速度带窗口裁剪） |
| takeoff_roll | 地面，AGL≤150 ft；GS≥20 kt 且 2 s 地速窗口内加速度 ≥3 kt/s（至少 0.8 s 跨度），或 GS≥45 kt | `MAN TOGA` 白（持续白框） | `SRS` 绿 + `ALT` 蓝 | `RWY` 绿（5 s 框） | `1 FD 2` 白、`A/THR` 蓝 | 12° | V2+10（默认 162 kt） |
| initial_climb | AGL≥40 ft 且 V/S>0 持续 1 s | `MAN TOGA` 白（持续白框） | `SRS` 绿 + `ALT` 蓝 | `HDG` 绿（5 s 框） | `1 FD 2` 白、`A/THR` 蓝 | 15° | V2+10（默认 162 kt） |
| thrust_reduction | AGL≥320 ft | `THR CLB` 绿（5 s 框） | `SRS` 绿 + `ALT` 蓝 | `HDG` 绿 | `AP1` 白（进入该阶段 4 s 后出现，5 s 框）、`1 FD 2` 白、`A/THR` 白（5 s 框） | 15° | V2+10（默认 162 kt） |
| climb | AGL≥1000 ft | `THR CLB` 绿 | `CLB` 绿 + `ALT` 蓝（`CLB` 5 s 框） | `HDG` 绿 | `AP1` 白、`1 FD 2` 白、`A/THR` 白 | 10° | 209 kt |
| descent | 在 climb/thrust_reduction 或 altitude 中，持续下降（V/S<−300 fpm 持续 1 s）；未捕获时排除正在向所选高度捕获的下降；从起落航线低高度进入时同样适用 | `SPEED` 绿（5 s 框） | `DES` 绿（5 s 框） | `HDG` 绿 | `AP1` 白、`1 FD 2` 白、`A/THR` 白 | 2.5° | 209 kt |
| altitude（捕获中） | 在 climb/thrust_reduction 中进入所选高度下方 1000 ft 捕获窗，或改平（\|V/S\|≤300 fpm 持续 2.5 s）；在 descent 中改平（\|V/S\|≤300 fpm 持续 2.5 s）后也回到本阶段。未捕获时在所选高度 ±250 ft 且 \|V/S\|≤300 fpm 连续 1 s 才捕获 | `SPEED` 绿（进入时 5 s 框） | `ALT*` 绿（5 s 框） | `HDG` 绿 | `AP1` 白、`1 FD 2` 白、`A/THR` 白 | 2.5° | 209 kt |
| altitude（已捕获） | 捕获后保持在所选高度 ±400 ft 且 \|V/S\|≤800 fpm（回差带）；所选高度 ≥10000 ft 时，从 `ALT` 确认起 3 s 进入 `ALT CRZ` | `SPEED` 绿 | `ALT` 绿（5 s 框）；高高度巡航为 `ALT CRZ` 绿 | `HDG` 绿 | 同上 | 2.5° | 209 kt |
| landing | altitude / descent / initial_climb / thrust_reduction 中，AGL≤400 ft 且 V/S≤−100 fpm | `SPEED` 绿 | `LAND` 绿（5 s 框） | `HDG` 绿 | `AP1` 白、`1 FD 2` 白、`A/THR` 白 | 2.5° | 209 kt |
| flare | landing 中 AGL≤50 ft 且 V/S≤0；或直接进入低高度下降时 AGL≤50 ft | `SPEED` 绿 | `FLARE` 绿（5 s 框） | `HDG` 绿 | `AP1` 白、`1 FD 2` 白、`A/THR` 白 | 2.5° | 209 kt |
| rollout | landing / flare 中 AGL≤1 ft 且 V/S≤0（接地） | — | — | `ROLL OUT` 绿（5 s 框） | `1 FD 2` 白（无 `A/THR`、无 `AP1`） | 无（`null`） | 空（`null`） |

- **新方式白框**：由进入该阶段起保持 **5.0 s**；`MAN TOGA` 的白框在起飞阶段持续保留。`SRS`/`RWY` 从起飞滑跑开始计时，`HDG` 从离地开始计时，`THR CLB`/`A/THR`/`CLB`/`SPEED`/`DES`/`ALT*`/`ALT`/`LAND`/`FLARE`/`ROLL OUT`/`AP1` 各自从出现计时（`AP1` 若在“空中打开应用”首帧直接呈现，不补白框）。进入 `descent` 时 `SPEED` 与 `DES` 同时亮框；离开 `descent` 后再次进入会重新计时。
- **起飞滑跑触发的加速度窗**：保留最近 2 s 的地速样本，从窗口中最早样本算 `ΔGS/Δt`；至少积累 0.8 s 才判定。GS≥20 kt 且加速度≥3 kt/s 时即进入起飞（不再要求先到 30 kt）；45 kt 以上即使没有加速度趋势也作为兜底进入。加速中的 `takeoff_roll` 不会被执行中的接地复位（AGL≤40 ft 且 GS≤40 kt 持续 2 s）误清掉；中止起飞减速后仍会按该规则复位。
- **起飞前与接地后**：只显示 `ALT`（蓝预位）和 `1 FD 2`；没有 `A/THR`、`AP1`、`HDG`，不画 FD 杆（`flightDirector=null`）。
- **接地复位**：正常接地后先进入 `rollout`（`ROLL OUT`，无 `A/THR`/`AP1`/FD/目标）；当 AGL≤40 ft 且 GS≤40 kt 持续 2 s 后回到 ground（`ALT`+`1 FD 2`，目标回到 150 kt，FD 清空为 `null`）；GS 再降到 ≤12 kt 后重新具备起飞判定。若接地时已经 ≤40 kt，2 s 后同样复位。
- **应用在空中打开**：若首次有效 GPS 即 AGL>150 ft 且 GS≥60 kt，直接进入相应爬升阶段（不补亮“新方式”白框）。若开始于 `climb`/`altitude` 或后续进近，`AP1` 以“已接通”显示且不补白框；低高度下降可按条件进入 `LAND`/`FLARE`。
- **横向方式**：起飞滑跑保留项目旧有 `RWY`（来自 Aerofly 录屏）；离地后直接显示 `HDG`（不再显示 `RWY TRK`），对应新素材中起飞后出现的 `HDG` 白框。它只是外观推断，没有真实航向预选或航向道控制。
- **AP1**：在 `thrust_reduction` 中 4 s 后出现（白字、5 s 白框），或更早进入 `climb` 时在进入帧出现；`descent`/`LAND`/`FLARE` 期间保持，`ROLL OUT` 与地面不显示。它是显示近似，不代表 AP1 实际接通/断开。`1 FD 2` 始终存在（除失效旗标）；`A/THR` 在进入 `thrust_reduction` 时由蓝（预位）变白并带 5 s 框，`ROLL OUT` 后不再显示。
- **升降与改平**：在 `thrust_reduction` 与 `climb` 阶段，持续下降（V/S<−300 fpm，1 s）且不在高于/接近所选高度的捕获过程时进入 `SPEED/DES`；持续平飞（\|V/S\|≤300 fpm，2.5 s）进入 `SPEED/ALT*`。这覆盖未到 1000 ft 就开始下降的录屏情形，同时把管理下降显示为 `DES` 而不是 `ALT*`。
- **管理下降 `DES`**：`descent` 是新增的独立阶段（内部 `phase='descent'`），不是实际 FCU 方式。从 `climb` 或已捕获的 `altitude`（ALT/ALT CRZ）开始持续下降 1 s 后显示 `SPEED/DES`（两者 5 s 白框）；下降确认前那一帧保持原来的 `CLB` 或 `ALT/ALT CRZ`，避免瞬时垂直速度噪声造成 `ALT*` 闪跳。在 `descent` 中改平 2.5 s 后回到 `altitude` 的 `ALT*`，随后按捕获判据进入 ALT/ALT CRZ；AGL≤400 ft 且仍在下降则进入 `LAND`。在 `descent` 中不会显示 `ALT*`，持续下降时保持 `DES` 直至 `LAND`。在 `altitude` 尚未捕获时，只有高度位于所选高度 ±250 ft 捕获带内、且下降指向该高度时才视为“接近捕获中的下降”；远在所选高度之上（例如所选 200 ft、从 1250 ft 下降）持续下降 1 s 进入 `DES`，避免长期停在 `ALT*`。
- **高度捕获与巡航 `ALT CRZ`**：进入 `altitude` 后，在所选高度 ±250 ft 且 \|V/S\|≤300 fpm 连续 1 s 才显示 `ALT`（5 s 白框）。**捕获后**的保持带放宽为 ±400 ft 和 \|V/S\|≤800 fpm，用于吸收 GPS 高度/V-S 的轻微抖动：保持带内不闪回 `ALT*`，也不会重置巡航计时。所选高度 ≥10000 ft 时，从 `ALT` 确认的瞬间开始计 3 s，稳定保持达 3 s 后由 `ALT` 变为 `ALT CRZ`；过渡 ±350 ft/−650 fpm 的轻微抖动不退出，持续下降 <−300 fpm 达 1 s 则进入 `DES`。离开 ±400 ft 保持带（或超出 ±800 fpm）才回到 `ALT*` 并重新等待 1 s 捕获、3 s 巡航。低高度（如 3000 ft）稳定后只保持 `ALT`，不显示 `ALT CRZ`。10000 ft 与各驻留/回差值是工程假设，不是 A320 认证阈值。
- **进近/着陆外观阶段**：`LAND`（AGL≤400 ft 且下降）→ `FLARE`（AGL≤50 ft）→ `ROLL OUT`（AGL≤1 ft 接地）由 GPS/AGL/V/S 推断；不要求 LS 开关或真实 LOC/G/S/AP，也不代表实际自动着陆。若在 `landing`/`flare` 中爬回到 AGL>600 ft，恢复到 `altitude`（`SPEED/ALT*`）而不是真实复飞方式。`ROLL OUT` 没有推力/垂直方式，也没有 `AP1`/`A/THR`；`LAND`/`FLARE` 保留 `SPEED`、`HDG`、`AP1`、`1 FD 2`、`A/THR`。
- **目标速度**：地面 150 kt；起飞滑跑/初始爬升/推力收减阶段为 `V2+10`（V2 取“更多设置”，默认 152 → 162 kt）；`CLB` 起 209 kt；`SPEED/DES`/`SPEED/ALT*`/`ALT`/`ALT CRZ`/`LAND`/`FLARE` 时目标保持 209，`ROLL OUT` 为空；接地复位回 150。150 kt 目标在低速地面时通常位于可见速度带之外（被裁剪），但状态中仍存在；这与录屏速度带左上角的 150 选择值相符。209 kt 在最终进近通常也在速度带之外。

- **V1/Vr/V2 显示门控**：实时 PFD 仅在 `ground`、`takeoff_roll`、`initial_climb` 三个相位显示用户配置的 V1（青色 `1`）、Vr（青色空心圆）、V2（品红空心三角）；进入 `thrust_reduction` 及以后阶段立即隐藏。它们不属于 `a320-modes` 的输出，而是 `main.ts` 按 `getModePhase()` 追加到显示状态；`__pfd.getState()` 不包含这些显示层标记。
- **速度趋势箭头**：`pipeline.ts` 用最近约 3 s 的 GPS 地速回归斜率预测 10 s 后的速度变化，写入 `PfdState.speedTrendKt`（限幅 ±40 kt；1/2 kt 回差；无样本/GPS 过期/后台恢复时清空）。`pfd.ts` 从当前速度指针向上（加速）或向下（减速）画黄色箭头，长度与预测变化成正比；这不是惯性/ADC 数据。
- **起飞构型（1+F）**：实时 `A320Inference` 在 `phase='climb'` 时不再套用进近 2/3/4 襟翼表，而是按用户提供的 A320 简易 SOP（起飞检查单“襟翼调 1，前缘缝翼”）假定为 **CONF 1+F**：`flapConfig=1`、`onePlusF=true`，VMAX=215、VLS=143.1、VFE NEXT=200 kt；速度到 206 kt 并驻留 1 s 后收为光洁（VMAX 350.1、VLS 185.6、VFE 230）。该假设不读取真实襟翼手柄；进近下降/平飞仍按 200/180/160/150 kt 推算 1/2/3/4，因此不能用标记判断真实构型。内部隐藏 `A320Scenario` 的固定 FLAPS 3 夹具只属于演示状态机/测试，不参与实时起飞推断。
- **录屏中的短暂 `MAN MCT`/`MAN THR`**：本应用没有油门杆位/推力输入，故不推断；旧录屏的手动 `MAN MCT` 直接近似为 `MAN TOGA → THR CLB`，新素材开始的 `MAN THR` 也不单独显示。
- **未接入**：`MAN FLX`、`NAV`、`LOC`、真实 `G/S` 方式、`CAT3 DUAL`、真实 `AP2`、自动着陆/复飞逻辑、`VDEV` 都不在实时 FMA 中；实时 LS 的合成 G/S 见 `ls-glide-path.md`。

## 3. 证据等级

### 3.1 APK 原生代码（`_apk_research/reports/native-fma-logic.md`、`native-pfd-render.md`、`apk-full-sweep.md`）

- `mode_annunciator_a320` 与 `autopilot_advanced` 是原生 C++ 对象；`display_a320_pfd` 的第二段把内部 token 映射为 FMA 文案。可核实 `TAKEOFF→SRS`、`CLB→THR CLB`（推力列）/`OP CLB`（纵向列）、`RWY_TRK→RWY TRK`、`ALT_CAPT→ALT*`、`ALT_CRZ`、`G/S*`、`LOC*`、`LAND`、`FLARE`、`ROLLOUT` 等。
- FMA 列 token 变化才会触发 `EventModeChangeThrottle/Lateral/Vertical`；A320 的 `system.tmd` 把这三个事件做成 **5.0 s event_pulse** 送入 PFD。因此本实现把新方式白框定为 5 s。
- `THR RED` / `ACC ALT` 由 FMS 输出给 `autopilot_advanced`；录屏的 `THR CLB @330 ft` 是手动收杆结果。传感器看不到杆位，本实现仍用 320 ft 工程近似，不能称为 Aerofly 自动 THR RED 值。
- `autopilot_advanced` 进入 TAKEOFF/CLB/ALT_CAPT/G/S_CAPT/FLARE 的精确条件未完整解出；按钮/FCU 方式、AP 接通、CAT 能力也不能由手机传感器得知。
- 原生层在 RA<400 ft 时会把 `G/S+LOC` 改显为 `LAND`、并处理 `FLARE`/`ROLLOUT`；这需要真实 ILS/AP 状态。本项目实时层只用 AGL+下降/接地做 `LAND`/`FLARE`/`ROLL OUT` 的显示近似，不读取或伪造真实 LOC/G/S 截获与 AP 状态。

### 3.2 游戏/座舱录屏

- **第一条 Aerofly A320（起飞至坠毁）**：起飞前只有 `ALT`（蓝预位）和 `1 FD 2`；`MAN TOGA` 带常驻白框、`SRS`、`A/THR` 蓝、`RWY`→`RWY TRK` 约在 RA 35–40 ft；`THR CLB` 约在 RA 330 ft（手动收杆），`A/THR` 变白并带 5 s 框；`OP CLB` 约在 RA 1000 ft；随后 `SPEED/ALT*`。该源显示 `RWY`/`RWY TRK`，`AP1`/`HDG` 只见于 2026-12-30 的新素材。
- **第二条 Aerofly A320neo 完整飞行（27:26）**：起飞 `MAN TOGA/SRS/RWY`，随后 `RWY TRK`、`THR CLB/OP CLB`；约 12:40 稳定巡航 `SPEED/ALT CRZ/NAV`；进近 `SPEED/G/S/LOC*/CAT3 DUAL`，后 `LOC`、`LAND`、`FLARE`、`ROLLOUT`；约 21:00 后地面 `NAV/1 FD 2`。该机显示 `NAV`、`AP1`、`CAT3 DUAL`，这些依赖真实航电与飞行员操作，不由本实时层推断。
- **2026-12-30 用户提供的两份 MSFS/FBW A320 座舱录屏**（非本项目应用）：
  - `到达目标速度高度状态.mp4`（61 s）：`THR CLB / OP CLB + ALT（蓝）/ HDG / AP1 / 1 FD 2 / A/THR` → 约 t=14 s 进入 `SPEED / ALT*`（两者 5 s 白框）→ 约 t=48 s `ALT`（5 s 白框）→ 白框消失，后续保持 `ALT`（本段没有 `ALT CRZ`）。
  - `起飞-接 AP 收襟翼.mp4`（73 s）：地面只有 `ALT`+`1 FD 2`；t≈1 s `MAN THR`+`SRS` 白框、`A/THR` 蓝；t≈2 s `MAN TOGA`+`SRS` 白框；之后 `MAN TOGA` 常驻白框、`SRS` 绿；t≈29 s `HDG`（5 s 白框）；t≈37 s `THR CLB`（5 s 白框）且 `A/THR` 变白并带框；t≈40 s `AP1`（5 s 白框）；t≈66 s `OP CLB`（5 s 白框）替代 `SRS`。
  - 这两份素材确认了 `HDG`、`AP1`、`ALT` 捕获白框的显示时序；它们不是本项目飞行数据，数值 264 kt、3000 ft 等是该模拟器的 FCU 设置，不直接等于本应用的目标速度/所选高度。
- 两条旧 Aerofly 录屏与新 MSFS/FBW 录屏有差异（例如旧起飞显示 `RWY`/`RWY TRK`，新素材横向列起步为空白后 `HDG`；旧巡航显示 `ALT CRZ`，新素材低高度捕获显示 `ALT`）。本实现保留旧起飞滑跑 `RWY`、起飞后改用 `HDG`，并用“所选高度 ≥10000 ft 且稳定保持”近似 `ALT CRZ` 的巡航场景。

### 3.3 2026-12-30 根据用户 A320 截图与公开资料修订

- 用户提供 A320 真机风格 FMA 截图（`MAN TOGA / SRS / RWY`）并要求：上升把 `OP CLB` 改为 `CLB`，开始下降时出现 `DES`，巡航（允许轻微抖动误差）显示 `ALT CRZ`。公开资料对照：
  - FlyByWire A32NX 的第二列方式说明把 `CLB`/`DES` 列为管理爬升/管理下降，把 `OP CLB`/`OP DES` 列为 open climb/open descent；`ALT CRZ` 是“高度方式已接通且保持 Cruise Flight Level”时的绿色显示。见 [Vertical Mode Annunciations](https://docs.flybywiresim.com/pilots-corner/a32nx/a32nx-briefing/pfd/second-column/)。
  - FlyByWire 的管理纵向方式文档说明 `CLB` 在加速高度自动接通并沿 FMS 管理路径/约束爬升；`DES` 需要 FMS 横向计划与有效纵向路径，由机组在 FCU 上选择较低高度并推入 ALT 旋钮启动；真实 `ALT` 与 `ALT CRZ` 的区分取决于 FMGS 巡航高度。见 [Managed Vertical Modes](https://docs.flybywiresim.com/pilots-corner/a32nx/a32nx-advanced-guides/flight-guidance/vertical-guidance/managed-modes/)。
- 本项目没有 FCU、MCDU、横向 NAV 或有效 FMS 纵向路径，因此只改善**外观推断**：爬升阶段显示 `CLB`（不再显示仅适用于 open climb 的 `OP CLB`）；持续下降后显示 `DES`（不是 `OP DES`）；高高度稳定保持时显示 `ALT CRZ`。真实 A320 的 CLB/DES 还受 NAV、航路高度/速度约束、FCU 选择与飞行阶段约束，本应用无法验证或复现这些条件，不能声称已实现真实管理引导。
- 抖动容差是为 GNSS/DEM/V-S 传感器噪声添加的工程回差：初始捕获仍需 ±250 ft/±300 fpm 并持续 1 s；捕获后的 ALT/ALT CRZ 保持带放宽至 ±400 ft/±800 fpm；巡航计时从 ALT 确认时开始，不被带内抖动重置；持续下降 <−300 fpm 1 s 仍进入 DES。真实 A320 的软高度/巡航容差取决于 FBW 与 FMS 逻辑，这里的数值不是 A320 数据。
- 该修订也更新了既有自动化中的预期：原“下降显示 SPEED/ALT*”的用例现验证 `SPEED/DES`，并新增高高度巡航穿过 ±350 ft、−650 fpm 抖动仍保持 `ALT CRZ`、越出 ±400 ft 后回到 `ALT*` 并重新捕获的用例。旧的 APK/录屏/真机报告记录的是当时构建的历史行为（例如 r7 里为 `OP CLB`/下降 `ALT*`），保留为证据，不代表最新显示。

### 3.4 仍是工程近似 / 未做的部分

- `20 kt` + `3 kt/s`（或 `45 kt` 兜底）、`320 ft`、`1000 ft`、`40 kt`、`1–3 s` 驻留、1000 ft 捕获窗、`±250 ft/±300 fpm` 初始捕获、`±400 ft/±800 fpm` 捕获后保持带、`400/50/1 ft` 的 `LAND/FLARE/ROLL OUT`、`1 s` 捕获进入、`3 s` CRZ、`10000 ft` 巡航阈值、`4 s` AP1 延迟，都是根据录屏或传感器噪声/需求做的工程值，不是从 APK 解出的 A320 阈值。
- 地面 150 kt / 爬升 209 kt 来自旧 Aerofly 录屏显示；起飞 SRS 的 `V2+10` 使用用户设置 V2；三者都不是 FCU 所选速度，也不是真实管理速度；`ROLL OUT` 无目标值只是显示层简化。
- FD 俯仰目标 12°/15°/15°/10°/2.5°（`LAND`/`FLARE` 同 2.5°，`ROLL OUT` 无）采用项目内部演示模型的简化值，并非 Aerofly/FBW 原生 FD 指令；实时层只把它作为“游戏式外观”显示。
- **仍不显示** `AP2/AP1+2`、`CAT3 DUAL`、真实 `G/S`/`LOC` 方式、`NAV`、`VDEV` 等依赖真实航电/飞行员操作的方式；`AP1` 与 `HDG` 是推断标签。实时 LS 的 G/S 菱形是 3° 几何合成（见 `ls-glide-path.md`），不是真实 ILS 截获；`LAND`/`FLARE`/`ROLL OUT` 是 AGL+下降推断的外观近似，不来自自动着陆系统。
- 不能推断真实油门、推力额定、FLX 温度、实际 AP/FD 开关、真实 A/THR 状态、真实 FCU 选择、空地电门、襟翼/起落架位置；也不能区分正常着陆与低空通场/复飞，只在爬到 600 ft 以上时退出 LAND/FLARE 外观。
- `ALT CRZ` 的 10000 ft 门槛是工程折中，真实飞机是否进入 CRZ 方式取决于 FMS、巡航高度与飞行员选择；低高度稳定只会显示 `ALT`。`CLB`/`DES` 也只是趋势推断，不等同于真实 NAV 条件下的管理方式。

## 4. 失败模式与测试

- GPS 失效（>5 s 或尚未获得）立即显示琥珀色 lost-data FMA，FD/目标速度清空；恢复后按当前有效数据继续。
- 页面切后台时 `resetTransient()` 清空速度/告警历史，但 FMA 阶段状态保留；恢复后需重新满足各阶段判据。需要重新开始时可在测试中创建新实例。
- `tests/a320-live-modes.test.ts`（18 项）覆盖全部阶段、5 s 白框边界、20 kt 加速度起飞与 45 kt 兜底、加速中的起飞不被接地复位误清、320/1000 ft 阈值、捕获窗/回落、`CLB`/`DES` 标签、`ALT*→ALT→ALT CRZ` 的 1 s/3 s 判据、持续下降进入 DES 与改平后恢复、低高度保持 `ALT`、高高度巡航抖动（±350 ft/−650 fpm）保持 `ALT CRZ` 及越出 ±400 ft 后的重捕获、远离低所选高度下降时进入 DES 而非长期 ALT*、`HDG`、`AP1`、GPS 失效、接地复位与重新起飞、空中打开，以及 `LAND→FLARE→ROLL OUT→ground`、爬升不误入 LAND、600 ft 爬回恢复 `SPEED/ALT*`。
- `tests/e2e/live-modes-sequence.spec.ts` 用真实生产构建 + 模拟 GPS/方向事件走 `ground→takeoff_roll→initial_climb→thrust_reduction→climb→descent→ground`，核对 `THR CLB → CLB`、`SPEED/DES`、新的 `HDG`/`AP1`、5 s 白框、FD 绿杆、目标速度 bug 与接地复位（起飞阶段 `targetSpeedKt` 为 `V2+10=162`）；`tests/e2e/live-landing-modes.spec.ts` 以稳定 800 fpm/137 kt 进近验证 `LAND→FLARE→ROLL OUT→ground`、低高度 V/S 与无 50 ft SINK RATE 误报。`tests/e2e/pfd-runtime-audit.spec.ts` 的实时 FMA 合法词表也更新为 `CLB`/`DES`，因此自动审计不会再接受旧的 `OP CLB`。
