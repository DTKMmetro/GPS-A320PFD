# 机场距离与 ICAO 自动填写（最近机场）

设置主页面“距离”输入框右侧有 **`最近`** 按钮（`data-testid="setting-nearest"`）。点击后：

1. 使用当前有效 GPS 位置（实时模式，`latestGpsFix` 距当前 ≤5 s），在内置离线机场点数据中
   找最近的机场；
2. 按大圆直线距离（haversine，平均地球半径 `6371008.8 m`）换算海里（`1 NM = 1852 m`），
   四舍五入到 `0.1 NM` 填入“距离”；
3. **把该机场的 4 位 ICAO 填入“目的地ICAO”**：如果目的地原本已经是同一 ICAO（可能带
   跑道/标识后缀，如 `ZGGG 01R`），保留原后缀；如果目的地是其它机场或为空，则替换为
   最近机场 ICAO（如 `ZGSZ`）。

`LS FREQ` 不会被自动修改。填入距离后沿用原有距离计数器：有效 GPS 时随空速递减，无 GPS/
页面隐藏时冻结，手动编辑会重置。每次点 `最近` 都会重新按当前定位计算；应用不会持续在
后台重算。

成功或失败通过页面已有的短暂 toast 提示，不新增常驻面板。成功示例：

`已按当前位置填入最近机场 ZGGG 的 ICAO 与直线距离 6.0 NM。`

无有效定位时提示“当前没有有效 GPS 定位，无法计算最近机场距离。”且不修改字段。若最近机场
距离超过输入上限 `999.9 NM`，不填入并提示；不会截断成 `999.9`。机场数据加载失败时也
提示且保留原距离/目的地。其他字段校验失败时不应用本次自动填入，恢复原距离和原 ICAO，
并提示先修正其他字段。

## 数据来源与范围

- 文件：`public/data/airports.json`（约 444 KB），随 PWA 预缓存，离线可用（不需要网络）。
- 来源：**OurAirports** [airports.csv](https://davidmegginson.github.io/ourairports-data/airports.csv)，
  [Open data 页面](https://ourairports.com/data/) 声明全部数据为 **Public Domain**。
  许可/署名记录在 `public/licenses/THIRD_PARTY_NOTICES.txt` 与数据文件的
  `source`/`license`/`snapshot` 字段中；快照日期 2026-12-30。
- **只收录带有效 4 位 ICAO 代码的机场**（`icao_code` 必须匹配 `[A-Z0-9]{4}`），这样每次
  `最近` 的机场都有可填入“目的地ICAO”的代码。范围：中国大陆/香港/澳门/台湾的
  large/medium/small 机场与水上飞机基地（带 ICAO 的）；全球所有 large/medium 机场及带
  IATA 代码的机场（带 ICAO 的）。排除直升机场、关闭机场、气球港以及没有有效 4 位 ICAO 的
  记录。去重/筛选后共 **8,055** 个点（中国含港澳台 323 个）。
- 每行是紧凑的 `[icao, name, latitude, longitude]`；坐标为机场参考点（经纬度，6 位小数），
  不是跑道入口/阈值坐标。
- 数据只用于“最近机场”按钮的 ICAO 与距离计算，不查询/不改变 LS 频率，不构造跑道、ILS、
  DME 或真实导航数据库。

## 实现

- 纯模块 `src/airports.ts`：
  - `parseAirportData` 校验数据格式（每行首项必须是 4 位 ICAO），跳过无效行，空数据集/
    格式错误抛错。
  - `nearestAirport(position, airports)` 遍历机场点，用现有的
    `haversineDistanceMeters` 算大圆距离；返回 `{airport, distanceMeters, distanceNm}`，
    同距离按机场 ICAO 字典序稳定取一个；无效坐标/空列表返回 `null`。
  - `loadAirportData(url, fetchImpl)` 只请求本地同源 `data/airports.json`（由
    `document.baseURI` 解析，适配 `./` base 与离线 PWA 缓存）。
- `src/main.ts` 的 `fillNearestAirportDistance()` 只在按钮点击时懒加载一次数据；成功后
  写入距离与目的地 ICAO（同 ICAO 保留跑道后缀），调用 `applyAllFormFields(false)` 走与
  手动编辑完全相同的校验、字段应用、持久化、`runtimeDistanceNm`/`LiveDistanceCounter`
  重置与 pipeline 设置更新。其他字段已验证无效时不会应用，恢复原输入并提示先修正其他
  字段。

## 边界与限制

- **机场参考点不是跑道阈值**：大圆直线距离只适合“我离最近机场大约多远”的情境感知，
  不能当作 DME、ILS 距离、最后进近航段距离或真实运行数据；不要用于真实飞行/导航/进近
  决策。
- 只计算到最近机场**点**的直线距离，不沿航路/进场程序计算，也不考虑跑道方向、地形、
  空域、滑行或绕飞；距离 >999.9 NM 时拒绝填入。
- `最近` 是**一次性填写**：之后距离仍按现有地速递减逻辑变化，应用不会持续用 GPS 重算
  最近机场或自动覆盖用户输入；需要重新计算时再点一次。
- 最近机场只在上述带 ICAO 的筛选点集中选择，不含直升机场/关闭机场/气球港/无 ICAO 的
  小型场地；在极少数只有这类场地附近，最近“有机场 ICAO 的机场”可能比实际最近起降点远。
- 不按用户手输的目的地 ICAO 查找距离，也不自动改 `LS FREQ`；距离和目的地 ICAO 只由
  `最近` 按钮一起填写或用户手动输入。ICAO 自动填写只填 4 位机场代码（保留同 ICAO 的
  已有跑道后缀），不推断跑道号。
- 目的地 ICAO 目前仍是显示/情境感知字段，不驱动真实 ILS 调谐或导航数据库查询；LS 的
  3° G/S 仍是 RA + 距离的合成几何近似。

## 测试

- `tests/airports.test.ts`（4 项）：数据集来源/许可/8,055 点覆盖/全部 4 位 ICAO/主要
  中国机场、最近机场选择与大圆 NM 换算（广州白云、正北 0.1°≈6.0 NM、深圳宝安、香港
  赤鱲角）、无效坐标/空列表、坏数据拒绝/坏行跳过、注入 fetch 的成功/HTTP 失败。
- `tests/e2e/app.spec.ts` 的“nearest-airport button…”：无 GPS 点击显示错误且不改字段；
  注入广州白云以北 0.1° 定位后点击，距离为 `6.0`、toast 含 `ZGGG` 与 `6.0 NM`、状态/
  LS 距离/localStorage 同步为 6.0 NM，目的地仍为 `ZGGG 01R`（同 ICAO 保留跑道后缀）、
  LS FREQ 不变；随后注入深圳宝安定位再点 `最近`，目的地变为 `ZGSZ`、距离为 `0.0`、toast
  含 `ZGSZ` 与 `0.0 NM`、LS FREQ 仍不变。
- **真机验证（2026-12-30）**：`_device_test/phone-airport-check.mjs` 在同步了该构建的
  Xiaomi MIX 2S 上使用合成 GPS 验证两次：广州白云以北 0.1° 点击 `最近` 后按钮可见且未
  挤出主设置页（约 45.6×32 CSS px），距离=6.0、目的地保持 `ZGGG 01R`（同 ICAO 保留跑道
  后缀），导航块 `ZGGG 01R 109.30 6.0 NM`；随后移动到深圳宝安（22.639474, 113.803262）
  再点，目的地变为 `ZGSZ`、距离=0.0、LS FREQ 仍 109.30，导航块 `ZGSZ 109.30 0.0 NM`。
  两次点击的 toast、状态 `lsDistanceNm`、localStorage 均同步；物理截图
  `_device_test/airport_verify/nearest_button_after_click_physical.png`、
  `_device_test/airport_verify/nearest_button_zgsz_physical.png`，日志
  `_device_test/airport_verify/run.log`（`PHONE_AIRPORT_CHECK_PASS`）。结束后恢复原
  localStorage、真实定位页面、`stay_on=0` 并移除 9222 forward（保留 4173 reverse）。
