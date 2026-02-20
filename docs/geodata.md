# 离线高程数据与 GeoModel（gps-pfd）

本文说明 `gps-pfd` 的离线海拔 / 离地高（AGL，界面上的 RA 估计）数据链路：数据来源、格式、许可、生成方式、TypeScript API、采样算法、验证数值与精度限制。**本项目不是导航或飞行仪表，所有高度只是非认证的估算。**

> 状态：数据已由 `python scripts/build_geodata.py` 实际生成并保存在 `public/data/`；运行时不联网。
>
> **当前可见 UI 范围**：页面设置分主设置页（ALT高度、LS航向道显示、目的地ICAO、LS FREQ、距离及右侧`最近`按钮，作者行、`校准平面`、`更多设置`）与更多设置页（V1/Vr/V2、QNH 与内嵌单位切换、QNH STD、GPWS外放、`返回`、`github`、`恢复默认`）；没有离线地形预下载/覆盖状态/坐标输入面板。可选的精细地形包模块（`downloadAround/downloadTiles` 等）只作为程序 API/内部测试能力保留，不会被可见界面调用；普通用户在界面上只有内置 5′ DEM（`RA COARSE`）可用。

## 0. 产物清单

| 路径 | 内容 | 大小 |
| --- | --- | ---: |
| `public/data/egm96-15.bin.gz` | EGM96 15′ 大地水准面格网，gzip 压缩 int16 | 1,704,064 B（解压后 2,077,922 B） |
| `public/data/dem-5min.bin.gz` | 全球 5′ 基础 DEM，gzip 压缩 int16 | 4,311,147 B（解压后 18,662,400 B） |
| `public/data/geodata-manifest.json` | 版本、几何、来源、许可、attribution、SHA-256 | 8,731 B |
| `src/geo/**` | `GeoModel`、插值、Terrarium PNG 解码、瓦片数学、精细地形包 | — |
| `scripts/build_geodata.py` | 可重复的数据构建脚本 | — |
| `tests/geo.test.ts` | 单元/集成测试（不访问网络） | — |

三者合计 **6,023,942 B ≈ 6.02 MB**（5.75 MiB），低于 25 MB 目标。一次完整冷启动构建约 2 分钟（1024 个瓦片下载约 113 s），有缓存时数秒。

## 1. 数据来源、版本与许可

### 1.1 EGM96 15′ 大地水准面（`egm96-15`）

- 原始文件：`WW15MGH.GRD`（ASCII），本轮从
  <https://gpsmet.umd.edu/gps_pod/L1A_L1B_ExcessPhase_v1.3_20251216_addconfig2/TEC_EDP/geoids/WW15MGH.GRD>
  下载，大小 9,756,647 B，SHA-256 `4bcc2c8b2314528530de6d1dccbd0ff26cd15912c892d48a6ad38b3ed79bdbae`，下载日期 2026-12-29（见清单 `geoid.source`）。
- 格式：第一行 6 个浮点数（纬度范围 -90..90、经度范围 0..360、步长 0.25°），其后为 721×1441 个以空白分隔的浮点数。**实测数据行自北（+90°）向南，列自 0° 向东到 360°，首尾列重复**；脚本用伦敦、纽约、悉尼、广州、珠峰五个已知点自动判定行序，并校验首尾列一致。
- 版本 / ID：`egm96-15`；15 角分（0.25°）格网；1 cm 量化（int16）。
- 许可与署名：EGM96 由 NASA GSFC 与 NGA（原 NIMA）联合研制，属美国政府作品，不受美国版权保护，可免费使用（credit NASA GSFC / NGA）。推荐引用：
  Lemoine, F.G. et al. (1998), *The Development of the Joint NASA GSFC and the National Imagery and Mapping Agency (NIMA) Geopotential Model EGM96*, NASA/TP-1998-206861。
- 本仓库修改：浮点值先做双线性插值使用，再按 1 cm 四舍五入量化、gzip 压缩、重新打包成小端 int16（见清单 `geoid.notes`）。

### 1.2 基础 DEM（`terrarium-z5-5min`）

- 来源：**Mapzen / AWS Terrain Tiles（Terrarium）**，`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`（Registry of Open Data on AWS，bucket `elevation-tiles-prod`，us-east-1）。
- 版本 / 快照：zoom 5 的全部 32×32 = **1024 张 PNG**，2026-12-29 下载；上游没有语义化版本号，清单用 `tilesAggregateSha256`（按 `z/x/y.png` 排序后对路径与 PNG 字节的 SHA-256 聚合）`f0e41192b7ac4ea8fc35fde848b455b744233ec3a67aecbca173c25637959dc9` 固定本次快照。逐瓦片字节可从上游重新下载校验。
- 上游数据：按 Mapzen 文档，zoom 5 的陆地来自 **GMTED2010**，海洋来自 **ETOPO1**（见 <https://github.com/tilezen/joerd/blob/master/docs/data-sources.md>）。这些源数据混合了公共领域与 CC-BY 等条款，**上游要求 attribution**（见第 8 节）。
- 许可：没有单一的“本项目自有”许可；上游条款见 <https://github.com/tilezen/joerd/blob/master/docs/attribution.md> 与 <https://registry.opendata.aws/terrain-tiles/>。公开分发时必须保留完整 attribution。
- 本仓库修改：拼接 32×32 瓦片为 8192×8192 的 Web-Mercator 栅格；按 Terrarium 公式解码；**先把负高程钳到 0**；再双线性重采样到 2160×4320 的 5′ 等距圆柱格网（格点位于像元中心）；按 0.5 m 量化成 int16；gzip 压缩。详见清单 `dem.processing` 与 `dem.notes`。

> 说明：任务允许 zoom 4（256 瓦片）；脚本默认用 zoom 5（1024 瓦片），因为其 2.5′ 源像元对 5′ 目标格网略有余量、也能减轻混叠。需要更小体积时可用 `--zoom 4`，输出几何与格式不变（同样缩放到 5′）。

## 2. 产物格式

### 2.1 通用二进制格式

- `.bin.gz` = gzip 压缩的**小端 int16** 数组，行优先（row-major），**第 0 行是最北行**；物理值 `= int16 值 × scale`，单位米。
- 格点 (row, col) 的坐标（脚本与 `BinaryGrid` 均按此解释）：
  - 纬度 `lat = latRow0 + row × latStep`（`latStep < 0`）；
  - 经度 `lon = lonCol0 + col × lonStep`（向东递增）。
- `periodCols` 是一个 360° 周期的列数：经度采样按 `periodCols` 环绕，用于处理 0°/360° 与国际日期变更线。

### 2.2 两个格网的参数

| 字段 | geoid（`egm96-15`） | DEM（`terrarium-z5-5min`） |
| --- | --- | --- |
| 文件 | `egm96-15.bin.gz` | `dem-5min.bin.gz` |
| 行列数 | 721 × 1441（节点型，含边界） | 2160 × 4320（像元中心型） |
| 经度范围 | 0° → 360°（末列 1440 重复第 0 列） | 像元中心 -179.9583° … 179.9583° |
| `periodCols` | 1440 | 4320 |
| `latRow0` / `latStep` | 90° / -0.25° | 89.9583333° / -0.0833333°（-5′） |
| `lonCol0` / `lonStep` | 0° / 0.25° | -179.9583333° / 0.0833333°（5′） |
| `scale` | 0.01 m（1 cm） | 0.5 m |
| 值域 | -106.99 … 85.39 m | 0 … 6457.5 m（已把负值钳为 0） |
| 解压后字节 | 2,077,922 B | 18,662,400 B |
| 任务口径 | 大地水准面差距 N（大地水准面相对 WGS 84 椭球的高） | 正高近似（平均海平面以上，m） |

`geodata-manifest.json` 是唯一需要读取的入口：`schema = "gps-pfd-geodata/1"`、`version = 1`、`generatedAt`、`geoid`、`dem`、`files`（文件名/大小/sha256）、`attributionSummary`、`disclaimer`、`build`（Python/numpy/Pillow 版本与命令行）。所有几何、量化比例、来源、许可与校验和都在清单中；TypeScript 端不硬编码格网尺寸。

### 2.3 校验和

- `sha256`：对应 `.bin.gz` 文件本身的 SHA-256；
- `rawSha256`：对应解压后原始 int16 字节的 SHA-256。

本次构建（`generatedAt = 2026-12-29T06:53:47Z`）：

| 文件 | `sha256`（gzip） | `rawSha256`（解压后） |
| --- | --- | --- |
| `egm96-15.bin.gz` | `7099eea8c80212597fdb9a406e4bbfd854de4cbc74eb5dff2f2987a7d82efb83` | `15083637fa4f45905d20b3eaf442ab808a8549f6dd0f5c4c15d4456bd9cedfbc` |
| `dem-5min.bin.gz` | `31f5efb31b1ae3120881c914179e430280966ed70d9af7aa5804aa36606c91d0` | `6110398e098f624b283eed6a049aaaa22ca3b15fa6d551768d0d351ee4d02b59` |
| `geodata-manifest.json` | `d5ed3e8779cc7599dc3985c8f7e4f8be7c3e2672beb1753fcbf399a28b0597b2` | — |

重跑脚本时若上游内容未变，两个 `.bin.gz` 的 SHA-256 应保持不变（gzip 的 mtime 固定为 0）；`generatedAt` 会变，因此清单本身的哈希不作为数据完整性依据。

### 2.4 静态服务器注意：`.gz` 与 `Content-Encoding`

Vite 开发服务器（以及部分静态服务器）对 `.bin.gz` 会自动返回 `Content-Encoding: gzip`，浏览器 `fetch()` 会**透明解压**，`arrayBuffer()` 拿到的是解压后的原始 int16 字节；另一些服务器则把 `.gz` 当普通二进制下发。两种情形加载器都支持：

- `BinaryGrid.fromGzip`：若字节长度等于 `rawBytes`，按“已解压原始格网”使用；否则 gunzip 后再校验长度；
- `verifyChecksums: true` 时，接受 `sha256`（gzip 字节）或 `rawSha256`（已解压且长度等于 `rawBytes` 的字节）；两者都不匹配则抛出 `GeoDataError`。

## 3. 生成与复现

### 3.1 依赖与命令

脚本依赖：Python ≥ 3.9、**numpy**、**Pillow**（下载只用标准库 `urllib`；本次实测 Python 3.12.14、numpy 2.3.5、Pillow 12.3.0）。在本机安装：`python -m pip install numpy pillow`。运行时应用不需要 Python。

```powershell
cd gps-pfd
python scripts/build_geodata.py                 # 默认：zoom 5 基础 DEM + EGM96，写入 public/data/
python scripts/build_geodata.py --refresh       # 忽略缓存，强制重新下载
python scripts/build_geodata.py --zoom 4        # 仅 256 个瓦片，仍输出 5′ 格网（更快、体积相近）
python scripts/build_geodata.py --geoid-only    # 只重建大地水准面（调试）
```

常用参数：`--zoom`（默认 5，2–7）、`--grid-arcmin`（默认 5）、`--label`（输出文件名后缀，默认 `5min`）、`--workers`（默认 16）、`--retries`（默认 4）、`--timeout`（默认 60 s）、`--cache-dir`（默认系统临时目录下 `gps-pfd-geodata-cache`）、`--out-dir`（默认 `public/data`）、`--tile-url`、`--geoid-url`。

### 3.2 行为

1. 下载 `WW15MGH.GRD` 并解析；解析失败（网络损坏/格式变化）会自动重下一次后报错。对五个探针点做方向判定，与 EGM96 参考值不符或首尾列不一致则拒绝继续。
2. 并行下载 1024 张 Terrarium PNG（默认 16 并发）。每张先写临时文件再原子替换；已缓存的 PNG 用 Pillow 校验可读性，否则重下；每个下载最多尝试 `--retries` 次。**任一瓦片失败则脚本退出（exit 2）且不写 DEM 产物**，不会生成半成品。
3. 拼接、解码、负值归零、重采样、量化、gzip（`mtime=0`，级别 9）并原子写入；对最终格网做内置 sanity 检查（最大值 > 6000 m、珠峰地区 5000–9000 m、广州 0–300 m、伦敦 < 300 m、太平洋 0 m、死海 0 m）。
4. 写入 `geodata-manifest.json`。`retrievedAt` 取源文件（或缓存瓦片）的修改时间；`SOURCE_DATE_EPOCH` 环境变量可固定 `generatedAt`。

缓存目录不在仓库内（默认 `%TEMP%\gps-pfd-geodata-cache`）；缓存可安全删除。首次冷构建耗时约 2 分钟，有缓存时约数秒（重建 5′ 格网与写文件）。

## 4. TypeScript API（`src/geo/index.ts`）

所有导出均可从 `../src/geo`（桶导出）导入，浏览器与 Node 均可使用；纯函数和 `GeoModel` 不依赖 DOM。

### 4.1 `GeoModel`

```ts
import { loadGeoModel } from './geo';

const geo = await loadGeoModel();                  // 浏览器：相对 document.baseURI 的 ./data/
// 或：await loadGeoModel({ baseUrl: '/app/data/', fetchImpl, signal, verifyChecksums: true });

const n = geo.geoidUndulation(23.1291, 113.2644);  // number | null，米
const terrain = geo.terrainAt(23.1291, 113.2644);  // TerrainSample | null
const alt = geo.altimetry(500, 23.1291, 113.2644); // AltimetryResult | null
```

- `GeoModel.load(options?: string | { baseUrl?, fetchImpl?, signal?, verifyChecksums? })` / `loadGeoModel(...)`：只请求 `geodata-manifest.json` 与两个 `.bin.gz`。`baseUrl` 默认浏览器下为 `new URL('data/', document.baseURI).href`（配合 Vite `base: './'`）；**Node 环境必须传入 `baseUrl` 或 `fetchImpl`**（默认返回 `./data/`，相对 URL 在 Node 原生 `fetch` 下不可用）。`verifyChecksums` 默认 `false`，建议主界面开启（需 `crypto.subtle`，localhost/https 或 Node 均可用）。失败抛 `GeoDataError`（HTTP 状态、无效 JSON、manifest 不合法、gzip 损坏、长度不符、校验和不匹配等，消息为英文）。
- `GeoModel.fromGzip(manifest, geoidBytes, demBytes)`：同步构建（适合已拿到字节的测试/工具）；两个 payload 可以是 gzip 字节，也可以是已解压的原始字节。
- `geoidUndulation(lat, lon): number | null`：EGM96 N，米。`lat` 必须为有限数且 ∈ [-90, 90]；`lon` 可为任意有限数（按 360° 环绕到 [-180, 180)）；否则 `null`。
- `terrainAt(lat, lon, fine?: FineTerrainSource | null): TerrainSample | null`：
  `{ elevationM, source: 'base' | 'fine', cellSizeM, cellSizeDeg, resolutionLabel, zoom?, tileKey? }`。负高程一律按 0 m 返回。若传入精细源且 `sampleFine()` 返回有限值，则用精细源（`source: 'fine'`）；若其为 `null`、返回 `NaN` 或抛错，则回退基础 DEM（`source: 'base'`）。坐标无效返回 `null`。
- `altimetry(ellipsoidM, lat, lon, fine?): AltimetryResult | null`：见第 6 节字段。任一输入非有限、`|lat| > 90` 或数据不可用返回 `null`，**不会用 0 代替缺失**。
- `baseCellSizeM(lat)`：基础 DEM 格网在该纬度的大致东西向像元宽度（米），`111320 × cos(lat) × lonStep`。
- 只读属性：`manifest`、`geoid`（`BinaryGrid`）、`dem`（`BinaryGrid`）。

`BaseCellSizeM` 与 `cellSizeM` 是按纬度与经度步长的近似值；`coarseErrorM = baseCellSizeM(lat) / 2`，只在使用 base DEM 时出现，表示**半格水平位置误差尺度**，不是统计置信区间或垂直精度承诺；使用精细源时为 `null`。

`AltimetryResult`：

```ts
{
  lat, lon, ellipsoidM,
  geoidN, geoidSource: 'egm96-15',
  mslM, mslFt,                        // MSL = 椭球高 - N
  terrainM, terrainSource: 'base' | 'fine', terrain,
  aglM, aglFt,                        // AGL = MSL - 地形高（保留负值）
  belowTerrain,                       // aglM < 0
  coarseErrorM, coarseErrorFt         // 仅 base 时非 null
}
```

`FEET_PER_METRE = 3.280839895013123`（国际英尺）。

### 4.2 精细地形包 `FineTerrainPack`

```ts
import { FineTerrainPack, openFineTerrainPack, decodeTerrariumPng } from './geo';

const pack = await openFineTerrainPack();  // 仅读取 IndexedDB；此时不联网
// 或 new FineTerrainPack({ idbName, fetchImpl, decode, tileUrlTemplate, retries, concurrency }) + await pack.init()

// 必须由用户动作（点击“下载当前区域精细地形”）触发：
const summary = await pack.downloadAround(23.1291, 113.2644, 10, {
  zoom: 11,                 // 默认 11（约 76 m/px @赤道）；可传 12 等（不超过 maxTiles）
  maxTiles: 64,             // 默认 64；超限先报错，不发起任何下载
  concurrency: 4, retries: 2,
  onProgress: (p) => { /* p.phase: 'fetching'|'decoding'|'saving'|'done'|'error' */ },
  signal: abortController.signal,
});

const alt = geo.altimetry(500, 23.1291, 113.2644, pack); // 覆盖处 source='fine'
const usage = pack.getUsage();                            // { tileCount, zooms, elevationBytes, ... }
await pack.clear();                                       // 清除 IndexedDB 与内存
```

方法：

- `init(): Promise<void>`：从存储加载瓦片到内存；跳过结构不合法的记录并计入 `getUsage().invalidStoredTiles`；存储不可用（如隐私模式无 IndexedDB）时抛出 `FinePackError('storage-failed', ...)`，调用方可回退到只使用 base DEM。`sampleFine()` 在 `init` 之前返回 `null`。
- `sampleFine(lat, lon): FineTerrainSample | null`：完全离线；实现 `FineTerrainSource`，可直接传给 `GeoModel`。多 zoom 并存时优先最高 zoom 且覆盖该点的瓦片。
- `hasCoverage(lat, lon): boolean`。
- `getUsage(): { loaded, tileCount, zooms, tileCountByZoom, elevationBytes, estimatedStorageBytes, keys, invalidStoredTiles, downloading }`。`elevationBytes` 为内存中 Float32 高程负载（每瓦片 256×256×4 = 262,144 B）；`estimatedStorageBytes` 为负载 + 约 256 B/瓦片的元数据估计，非 IndexedDB 精确配额。
- `downloadAround(lat, lon, radiusKm, options?)`：以经纬度包围盒（非测地圆）计算 zoom 层瓦片，调用 `tilesForRegion`；超出 `maxTiles` 抛 `FinePackError('too-many-tiles')`，非法参数抛 `'invalid-region'`，不发起网络请求。高纬/极区经度跨度大，容易触发上限——这是有意的保护。
- `downloadTiles(tiles, options?)`：显式 `{z,x,y}[]`；去重；已保存的瓦片直接复用，不发请求；`options`：`onProgress`、`signal`、`retries`、`concurrency`。
- `clear()`：清空存储与内存（下载/清除进行中时再次调用会抛 `'busy'`）。
- `createMemoryFinePack(options?)`：内存版（测试/不想持久化时）；`MemoryTileStorage` 可注入多个实例共享。
- 默认瓦片 URL：`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`（`DEFAULT_TILE_URL_TEMPLATE`）；常量 `DEFAULT_FINE_ZOOM = 11`。

下载语义与错误处理：

- **仅在用户主动调用 `downloadAround/downloadTiles` 时联网**；`init/sampleFine/getUsage/clear/GeoModel.load` 都不联网（`GeoModel.load` 只读本地 `/data/` 文件）。下载时 `fetch` 以 `mode: 'cors'`、`credentials: 'omit'` 发起；已验证 AWS 桶返回 `Access-Control-Allow-Origin: *`。
- 每个新瓦片：下载 → 严格校验 PNG（`decodeTerrariumPng`，非 256×256 或非 PNG 直接拒绝）→ 高程 = `(R*256 + G + B/256) - 32768`，负值钳为 0，存为 Float32Array。默认每瓦片最多重试 `retries` 次（默认 2，即最多 3 次尝试），仅对网络异常、408、429、5xx 重试；404 等其它 4xx 与解码错误不重试；重试间隔 150 ms、300 ms…（可被 `AbortSignal` 中断）。
- **原子提交**：所有新瓦片都下载并解码成功后，才在**一个** IndexedDB 只读/读写事务（`readwrite`）中批量 `put`；之后才更新内存。任何失败/取消都会丢弃整批结果，旧地形包保持不变；失败前不写入任何新瓦片。成功回调顺序为 `fetching… → saving → done`；失败会发出一次 `error` 后 reject。
- 进度 `DownloadProgress`：`{ phase, total, completed, reused, downloaded, failed, bytes, currentKey?, error? }`；`completed` 单调不减，最终等于 `total`；`bytes` 是本次调用实际下载的 PNG 字节数。
- 错误类型 `FinePackError`：`code` ∈ `'invalid-region' | 'too-many-tiles' | 'invalid-tile' | 'download-failed' | 'decode-failed' | 'storage-failed' | 'aborted' | 'busy' | 'unavailable'`，另有 `tileKey?`。`signal` 预取消或中途取消均抛 `'aborted'` 且不改动存储。
- 存储格式：IndexedDB 数据库 `gps-pfd-geo`、对象仓库 `terrarium-tiles`（`keyPath: 'key'`），记录 `{ key: "z/x/y", zoom, x, y, width: 256, height: 256, elevations: Float32Array }`。`MemoryTileStorage` 读写都做防御性拷贝；`IndexedDbTileStorage` 延迟打开数据库，Node 无 `indexedDB` 时操作会以 `IndexedDB is not available in this environment` 拒绝（构造不抛错）。**多标签页不同步**：另一个标签页下载/清除后，当前标签页需重新 `init` 或重建实例；下载/清除互斥只限同一实例（跨标签无锁）。`IndexedDbTileStorage.close()` 可关闭连接。

### 4.3 其他导出（纯函数，便于测试与复用）

- `BinaryGrid`（通用双线性格网）、`decodeInt16LE`、`gunzipGridData`、`GeoDataError`、`validateGridMeta`。
- `decodePngToRgba`、`decodeTerrariumPng`、`crc32`、`PngDecodeError`（fFlate `unzlibSync` 解 zlib 流，支持 8-bit 非隔行 PNG 的颜色类型 0/2/3/4/6；不支持 16-bit/隔行）。`decodeTerrariumPng` 返回 `{ width, height, elevations: Float32Array }`。
- 瓦片数学：`wrapLongitude`、`positiveModulo`、`isValidLonLat`、`isFiniteLatitude`、`clampLatitude`、`tileKey`、`worldSizePx`、`lonLatToWorldPixel`、`lonLatToTile`、`tileBoundsDeg`、`latToMercatorY`、`mercatorYToLat`、`tilesForRegion`、`terrariumValue`、`terrariumPixelSizeM`、`sampleFineTileMap`、常量 `TILE_SIZE`、`MERCATOR_MAX_LAT`、`EQUATORIAL_CIRCUMFERENCE_M` 等。
- `IndexedDbTileStorage`、`MemoryTileStorage`、`isValidStoredTile`、`FINE_PACK_DB_NAME`、`FINE_PACK_STORE_NAME`。
- 类型：`GeodataManifest`、`GridMeta`、`GeoidMeta`、`DemMeta`、`TerrainSample`、`FineTerrainSample`、`FineTerrainSource`、`AltimetryResult`、`TerrariumTile`、`TileStorage`、`DownloadProgress`、`DownloadSummary`、`FinePackUsage` 等。

## 5. 采样与插值

### 5.1 格网（geoid 与 base DEM）

`BinaryGrid.sample(lat, lon)` 为双线性插值：

1. `lat` 非有限或超出 [-90, 90] → `null`；`lon` 非有限 → `null`；任意有限 `lon` 先环绕到 [-180, 180)。
2. 行坐标 `r = (lat - latRow0) / latStep`，夹到 `[0, rows-1]` 后取 `r0=floor(r)`、`r1=min(r0+1, rows-1)`、`fr=r-r0`。
3. 列坐标 `c = positiveModulo((wrap(lon) - lonCol0) / lonStep, periodCols)`；`c0=floor(c)`，`c1=(c0+1) mod periodCols`，`fc=c-c0`。geoid 的 `cols=1441, periodCols=1440`，所以 `c1=0` 等价于读取末列（源文件中与第 0 列相同的 360° 节点）；DEM 的 `cols=periodCols=4320`，在 ±180° 自然首尾相接。
4. 四角加权后 `× scale`。

纬度夹取语义：geoid 覆盖到 ±90°（极点行）；base DEM 的最外行中心为 ±89.9583°，`|lat|` 更大时取最近行（±90° 与 ±89.9583° 结果相同）。**基础 DEM 的源瓦片来自 Web Mercator，只在 ±85.0511° 内有真实数据**：超出部分（极点附近）实际上夹取到 ±85.05° 的源边缘值，不代表真实极地地形（见第 6 节）。精细包同样只覆盖 Web Mercator 的 ±85.0511°。

经度环绕示例：`geoidUndulation(lat, lon±360)`、`terrainAt(lat, lon±720)` 结果一致；`lon=180` 与 `lon=-180` 一致。经度在 0°/360°、-180°/180° 两处均无缝。

### 5.2 精细瓦片

- 定位：`lonLatToTile(lat, lon, z)` 按 Web Mercator 取包含该点的瓦片（`lon` 环绕，`lat` 夹到 ±85.0511°）。
- 采样：在瓦片像素中心坐标上做双线性（`gx = px - 0.5`, `gy = py - 0.5`）。如果四邻像素跨出当前瓦片边界，**相邻瓦片已下载**则用相邻瓦片像素；未下载则夹取到当前瓦片边缘像素（无缝但边缘有轻微不连续，属预期）。跨 180° 经线时相邻瓦片环绕到另一侧。纬度到 Web Mercator 边缘时夹取。
- 多 zoom：按 zoom 从高到低尝试；结构不合法的瓦片被跳过；全部未覆盖返回 `null`。
- 结果 `elevationM = max(0, 插值)`；`cellSizeM ≈ 40075016.686 × cos(lat) / (256 × 2^z)`（z11 赤道约 76.4 m，广州约 70.3 m）；`cellSizeDeg = 360 / (256 × 2^z)`。

## 6. AGL / RA 语义、验证数值与精度

### 6.1 公式与语义

```
MSL = 椭球高（GPS h） - N（EGM96 大地水准面差距）
AGL = MSL - DEM 高程（源负值已按 0 m 处理）
```

- **AGL 只是“当前位置正下方”DEM 估计高出多少，不是前视的地形越障裕度（不是 TAWS/EGPWS 的最小离地余度）。** 它不考虑航迹前方地形、建筑物、塔台、树木、障碍物、山峰的垂直剖面，也不含无线电高度表实测。
- GPS 垂直误差、EGM96 模型误差与 DEM 误差会 1:1 传入（GPS 垂直误差通常明显大于水平误差，城市/室内可更大）。GPS 椭球高必须来自可信的定位源；不要用到 MSL 转换的原始高度再减 N（会重复扣减）。
- 当 `MSL < DEM` 时 `aglM/aglFt` 为负并置 `belowTerrain = true`；这是数据异常、GPS 噪声或确实低于地形时的真实结果，**不要静默改成 0**。界面在显示 RA 时应自行选择钳到 0 或显示“---”，并保留 `terrainSource`、`coarseErrorM`（或“base/fine”徽标）提示质量。`emptyPfd()` 中 live 模式 `raQuality` 为 `'coarse'`，接入精细包覆盖后可用 `'fine'`。
- 推荐：`geo.altimetry(ellipsoidM, lat, lon, pack)`，其中 `pack` 在未初始化/未覆盖时返回 `null`，自动回退 base；不要由界面自行决定是否扣 N 或扣 DEM。

### 6.2 已实际验证的数值（2026-12-29，广州示例椭球高 500 m）

| 位置 | 纬度, 经度 | geoid N (m) | base DEM (m) | base AGL（椭球高 500 m） | 备注 |
| --- | --- | ---: | ---: | --- | --- |
| 广州 | 23.1291, 113.2644 | -7.0009 | 21.9195 | MSL 507.0009 m；AGL 485.081 m = 1591.47 ft；`coarseErrorM` 4265.51 | 浏览器实测精细 z11 地形 **15.652 m**，AGL 491.349 m = 1612.04 ft |
| 珠峰地区 | 27.9881, 86.9250 | -28.8652 | 6255.88 | 椭球高 9000 m → MSL 9028.87 m，AGL 2772.99 m（≈ 9097 ft） | 真实峰顶 8848.86 m；base 明显低估（见 6.3） |
| 伦敦 | 51.5, -0.12 | 45.9544 | 37.3361（51.5074,-0.1278） | — | geoid 与 DEM 均在合理量级 |
| 纽约 | 40.7, -74.0 | -32.774 | — | — | EGM96 参考约 -32.5 m |
| 悉尼 | -33.87, 151.21 | 22.4161 | 25.869（-33.8688,151.2093） | — | — |
| 撒哈拉 | 23.4162, 25.6628 | — | 843.873 | — | 高原沙漠合理 |
| 太平洋 | 0, -140 | — | 0（精确） | 椭球高 = N 时 AGL = 0 | 负水深已钳为 0 |
| 死海内部 | 31.5417, 35.4583 | — | ≈ 0（0.007 m 内） | — | 低于海平面陆地按 0 处理，AGL 会高估约 430 m |
| 南极点 / 高纬 | -90, 0 | -29.53 | 379.0（由 -89.9583° 行夹取） | — | **不可靠**：真实冰盖约 2835 m；见 6.3 |
| 北美 Aconcagua / Denali | -32.6532,-70.0109 / 63.0692,-151.007 | — | 4714.10 / 4067.76 | — | 真实约 6961 / 6190 m；base 严重低估高峰 |

geoid 其它验证：`(0°,0°)` 17.16 m；北极点 13.61 m、南极点 -29.53 m（极点处经度不敏感）；`lon=180/-180` 均为 21.15 m（赤道）。

### 6.3 精度与已知限制（必须向用户披露）

1. **非导航、非适航**：不能用于真实飞行、航海、进近或任何安全相关决策；没有适航认证、没有完整性监控。免责声明保留在数据清单的 `disclaimer`、项目 README 与安全说明中；当前可见 UI 没有说明面板。
2. **基础 DEM 很粗**：5′ ≈ 9.3 km（赤道）格网，来自 zoom 5 的 GMTED2010/ETOPO1 并再次重采样。地形起伏被平滑，**高峰系统性低估**（珠峰地区 6256 m vs 8849 m；Aconcagua 4714 m vs 6961 m；Denali 4068 m vs 6190 m）。在山区用 base 得到的 AGL 会偏乐观（显示的高度偏高），误差可达数百米到 2 km 以上，不可作为越障依据。
3. **负高程一律 0**：海洋、湖泊与低于海平面的陆地（死海约 -430 m、死亡谷等）都被钳为 0 m。在低于海平面的陆地上 AGL 会高估约等于洼地深度；近海/海岸像元为零。精细包同样在采样时把负 Terrarium 值钳为 0（ETOPO1 水深为负）。
4. **极地与高纬**：基础 DEM 由 Web Mercator 瓦片生成，只在 ±85.0511° 内有源数据；base 格网最外缘（±85.05°→±90°）只是边缘夹取。南极/格陵兰内陆等地区在 zoom 5 源数据中大面积接近 0 或显著偏低（如 (-80°,0°) 为 0、(-70°,0°) 为 0、Greenland (72.58,-38.46) 仅 254 m），**不要用于极地或冰盖区域的 AGL**。精细包在 ±85.05° 以外没有真实瓦片。
5. **EGM96 误差**：15′ 格网插值本身引入的误差很小（cm 级量化），但 EGM96 模型在资料稀疏区/山区相对现代似大地水准面的误差可达数十厘米到数米；不能用于测绘。GPS 椭球高的垂直误差通常远大于此。
6. **精细包（zoom 11）**：赤道约 76 m/px；陆地来源随地区不同（SRTM、GMTED、国家 DEM 等；海洋为 ETOPO1）。社区经验是 SRTM 垂直精度约 10–30 m，但植被、建筑、陡坡、数据空洞与拼接缝会带来更大误差；高纬与非美国地区可能更粗。它仍非测量级，只改善局部 AGL 估计，且只在下载覆盖范围内生效，范围外自动回退 base。
7. **`coarseErrorM`/`cellSizeM`** 是水平尺度提示（半格/像元宽），不是垂直误差界；base 的实际垂直误差（尤其山地）远大于格网 0.5 m 的量化步长。`valueRangeM` 只是存储值域。
8. **多标签/离线**：IndexedDB 不同步；清除后 base 仍可用（base 数据随应用静态缓存）。精细瓦片下载仍要求网络可达 AWS `elevation-tiles-prod` 且未超出 `maxTiles`；CORS 预检/网络策略、私有网络或 AWS 限流都可能导致失败（整批失败，不产生半成品）。
9. **AVX/地形数据更新**：Terrarium 桶无版本号，何时更新不可控；本快照由聚合 SHA-256 固定，重建发现哈希变化时应复查。geoid 镜像 URL 未来可能迁移，可用 `--geoid-url` 指向 NGA/NASA 包中的同格式 `WW15MGH.GRD`。

## 7. 测试与验证记录

```powershell
cd gps-pfd
python scripts/build_geodata.py
npx vitest run tests/geo.test.ts
npx tsc --noEmit

# 可选：用一张真实 AWS 瓦片验证 PNG 解码器（默认跳过）
$env:GEO_REAL_TILE = "C:\path\to\terrarium\11\1681\853.png"
npx vitest run tests/geo.test.ts
```

结果（本次构建后）：

- `npx vitest run tests/geo.test.ts`：**60 passed | 1 skipped（61 个用例）**；设置 `GEO_REAL_TILE` 后 **61 passed**（真实 Terrarium PNG 解码，256×256，高程有限且非负）。
- 测试覆盖：产物大小/几何/校验和/许可字段；GeoModel 加载（含注入 fetch、校验和不匹配、损坏 gzip、截断格网、传输层已解压的原始格网）；geoid 已知点/极点/经度环绕/NaN；DEM 已知点/全球非负/死海/纬度夹取/经度环绕/NaN；altimetry 公式、英尺换算、负 AGL、belowTerrain、无效输入、精细源回退；合成 `BinaryGrid` 插值与元数据；瓦片数学（经度环绕、跨 180°、极区上限、边界、非法参数）；PNG 5 种滤波器、灰度/灰度+Alpha/RGB/RGBA/调色板+tRNS、Terrarium 公式、损坏/不支持 PNG；`sampleFineTileMap` 接缝、经线环绕、zoom 优先级；`FineTerrainPack` 的 `downloadAround`/进度/持久化/复用/清除、404/解码失败整批不落盘、旧包更新失败保持原子性、重试与重试耗尽、AbortSignal、参数校验、注入解码器、损坏记录跳过；`MemoryTileStorage` 防御性拷贝；Node 下 `IndexedDbTileStorage` 明确报错。
- 测试不访问网络：精细包用注入的假 `fetch` 与测试内生成的 Terrarium PNG；真实数据通过 Node 读取 `public/data/`，不依赖 dev server。
- `npx tsc --noEmit`：`src/geo/**` 与 `tests/geo.test.ts` **无错误**。本次运行仍可见范围外/既有错误：`vite.config.ts(42,3): 'test' does not exist in type 'UserConfigExport'`（开始工作前即存在）与 `src/main.ts(12,30): Cannot find module './scenario'`（其他成员并行开发中的模块，不属于本任务范围）。

### 浏览器端实测（Vite dev + 无头 Edge）

在 `npx vite --host 127.0.0.1 --port 5199`（headless Edge / Playwright 1.66.1）中执行与主界面等价的调用：

- `loadGeoModel({ verifyChecksums: true })`（默认 `baseUrl` 解析到 `http://127.0.0.1:5199/data/`）成功；Vite 对 `.bin.gz` 返回 `Content-Encoding: gzip`，浏览器拿到解压后的字节，加载器按第 2.4 节正常处理。
- base：广州 geoid N = -7.00085 m，地形 21.91947 m，MSL 507.00085 m，AGL 485.08138 m / 1591.47434 ft，`coarseErrorM` 4265.51；珠峰 geoid -28.86523 m，地形 6255.87556 m。
- `new FineTerrainPack({ idbName })` → `init()`（0 瓦片）→ `downloadAround(23.1291, 113.2644, 10, { zoom: 11 })`：真实从 AWS 下载 **4 张 z11 瓦片**（`11/1667/888`、`11/1668/888`、`11/1667/889`、`11/1668/889`），共 **202,157 字节**，`requested=4, downloaded=4, failed=0`；进度依次出现 `fetching → saving → done`；IndexedDB 中 `elevationBytes=1,048,576`。
- 精细采样：广州 `sampleFine` = 15.65219 m（z11，`cellSizeM≈70.29`）；`altimetry(500,...)` 的 MSL 507.00085 m、AGL 491.34866 m / 1612.03629 ft，`terrainSource='fine'`、`coarseError=null`。
- 新建实例（`fetchImpl` 故意抛错以禁用网络）`init()` 从 IndexedDB 重新加载 4 张瓦片，采样值一致；再次 `downloadAround` 得到 `reused=4, downloaded=0, bytes=0`，未发请求。
- `clear()` 后当前实例与重新打开的实例均为 0 瓦片、0 字节；`sampleFine` 返回 `null`，`GeoModel.altimetry` 回退 `base`。

## 8. 公开 GitHub 前的 attribution 与合规注意

**必须做的事（公开仓库/演示前）**

1. 在应用“关于 / 数据来源”页面或 README 的显著位置展示 Terrain Tiles 的完整 attribution（不能只放在本文件或源码注释深处），并链接上游条款。建议文本（英文原文照录上游要求）：

```
Terrain data: Mapzen / AWS Terrain Tiles (Terrarium) — Mapzen, a Linux Foundation project.
* ArcticDEM terrain data DEM(s) were created from DigitalGlobe, Inc., imagery and
  funded under National Science Foundation awards 1043681, 1559691, and 1542736;
* Australia terrain data © Commonwealth of Australia (Geoscience Australia) 2017;
* Austria terrain data © offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich;
* Canada terrain data contains information licensed under the Open Government Licence – Canada;
* Europe terrain data produced using Copernicus data and information funded by the
  European Union - EU-DEM layers;
* Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration;
* Mexico terrain data source: INEGI, Continental relief, 2016;
* New Zealand terrain data Copyright 2011 Crown copyright (c) Land Information New Zealand
  and the New Zealand Government (All rights reserved);
* Norway terrain data © Kartverket;
* United Kingdom terrain data © Environment Agency copyright and/or database right 2015.
  All rights reserved;
* United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data
  courtesy of the U.S. Geological Survey.

Geoid: EGM96 (WW15MGH.GRD) courtesy of NASA GSFC / NGA.
```

   完整原文与“按地区所需来源”请以 <https://github.com/tilezen/joerd/blob/master/docs/attribution.md> 为准；本表是当前上游要求的照录，公开前请再次核对是否有更新。使用 zoom 11 精细包时同样需要该 attribution（它可能用到 SRTM、GMTED、ETOPO1 以及各国/地区 DEM，如美国 3DEP、加拿大、澳大利亚、欧洲 EU-DEM、奥地利、英国、挪威、新西兰、墨西哥 INEGI 等）。
2. EGM96 不是 Mapzen 数据：单独注明 “EGM96 geoid (NASA GSFC / NGA)” 并保留上面的引用；属美国政府作品，但不得暗示 NASA/NGA 对本项目背书。
3. 明确声明本仓库只做了**修改后的衍生格网**（裁剪/重采样/量化/负值归零/gzip 打包；详见清单 `processing`/`notes` 与本文）——GMTED2010 的使用条款要求修改者说明修改类型；不要把这些数据说成“本项目原创”或重新以排他许可授权。仓库代码可另用自身许可，但 `public/data/` 中的上游数据仍受各自条款约束。
4. **不得暗示背书**：Mapzen、Linux Foundation、AWS、NASA、NGA、USGS、NOAA、各国测绘机构均未审核或背书本项目。NOAA 对 ETOPO1 明确写有 “Not to be used for navigation”，本项目的非导航声明与之一致。
5. 保留 `geodata-manifest.json` 中的 `source`、`license`、`attribution`、`attributionSummary` 与 SHA-256；压缩/转换时不要剥离它们。
6. 若公开 GitHub Release/Pages，注意 6 MB 二进制可接受，但请检查 GitHub LFS/仓库大小策略；PWA 的 Workbox `globPatterns` 已覆盖 `gz/json`，首次访问会预缓存这些文件，请在产品隐私/离线说明中写明。
7. 这是工程估算与演示数据，不适合作为导航、飞行或生命安全产品的数据源；公开说明中应保留与清单 `disclaimer` 等价的免责声明，并明确 AGL 是“正下方 DEM 估计”，不是 GPWS/TAWS 地形越障告警。

本次只新增/修改了 `src/geo/**`、`scripts/build_geodata.py`、`public/data/**`、`tests/geo.test.ts`、`docs/geodata.md`；未改动 `src/types.ts`、`package.json`、Vite 配置或其它模块。
