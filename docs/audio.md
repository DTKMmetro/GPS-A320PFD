# 本地 GPWS 音频引擎

> 面向“GPS-A320PFD”的离线音频层。所有告警含义、阈值和优先级都是演示用途的**工程设计**，不是 Airbus/GPWS 认证逻辑，也不能用于真实飞行。本文档描述 `gps-pfd/src/audio/**` 的实现、接口、生命周期与素材授权说明。
>
> **当前可见 UI 范围**：页面严格按 UI 草图收敛，**没有**独立的“启用语音”按钮、锁定/待播状态行或音量控制。`src/main.ts` 的全局首次 `pointerdown`/`keydown` 监听调用 `handleFirstGesture()` → `unlockAudio()` → `manager.unlock()`（打开 `GPWS外放` 时也尝试解锁），PFD 内的 `PULL UP` 等视觉告警仍由渲染层负责。下文第 2–6 节中关于“UI 应展示解锁状态/提供按钮”的建议是音频模块的通用集成契约；若未来添加这些控件，须另行符合可见功能范围。

## 1. 结论速览

- **27 个 `AudioCueId`**：25 个本地 MP3 素材 + 2 个 Web Audio 振荡器合成提示音（`cchord`、`100_kt`）。没有第 28 个 cue，也没有用高度喊话 MP3 冒充 `100_kt` 或 `cchord`。
- **25 个 MP3 原样复制**：从 `安卓软件需求素材/gpws/` 复制到 `gps-pfd/public/audio/gpws/`，文件名、字节、ID3 标签全部未改；共 558,808 字节。构建时 Vite 将 `public/` 原样发布到 `dist/audio/gpws/`，`vite.config.ts` 的 PWA `includeAssets` / workbox glob 已包含 `audio/gpws/*.mp3`（本次未改 vite 配置）。
- **不使用任何第三方音频库**：仅使用浏览器 Web Audio API（`AudioContext`、`decodeAudioData`、`AudioBufferSourceNode`、`OscillatorNode`、`GainNode`）；不联网、不请求外部音效站。
- **Node 可测**：`CueScheduler` 是零 DOM、零定时器、零网络依赖的纯状态机；`AudioManager` 可注入 `AudioBackend`；默认 `WebAudioBackend` 可在测试中注入假的 `AudioContext`、`fetch`、解码器。
- **生命周期完整**：单声道；高优先级抢占；去重与最小重复间隔；GPWS 总开关立即停止并清空；页面隐藏立即停止并清空、恢复不补播；`AudioContext` 需用户手势解锁；异常 MP3/HTTP 失败/解码失败/后端抛错均不崩溃；`shutdown()` 释放节点、缓存与上下文。
- **素材授权**：25 个 MP3 中有 **11 个**的 ID3 `TIT2` 为 `101soundboards.com`。项目作者已向维护者确认拥有随本项目仓库、PWA 与 APK 公开再分发这些录音的权利；录音不适用 MIT，详见第 8 节与 `THIRD_PARTY_NOTICES.md`。

主要文件：

| 文件 | 作用 |
|---|---|
| [`src/audio/manifest.ts`](../src/audio/manifest.ts) | 27 个 cue 的素材映射、URL 解析、优先级/最小间隔/TTL 表 |
| [`src/audio/scheduler.ts`](../src/audio/scheduler.ts) | 纯优先级队列/状态机 `CueScheduler`（Node 可直接测） |
| [`src/audio/backend.ts`](../src/audio/backend.ts) | 可注入后端接口 `AudioBackend`、`PlaybackRequest/Result` |
| [`src/audio/webaudio-backend.ts`](../src/audio/webaudio-backend.ts) | 默认 Web Audio 后端：本地 MP3 解码缓存、振荡器合成、取消/释放 |
| [`src/audio/manager.ts`](../src/audio/manager.ts) | 供主界面使用的高层门面 `AudioManager` |
| [`src/audio/index.ts`](../src/audio/index.ts) | 桶导出 |
| [`public/audio/gpws/`](../public/audio/gpws/) | 25 个原始 MP3（文件名保持原样） |
| [`tests/audio.test.ts`](../tests/audio.test.ts) | 38 个 Vitest 用例（纯队列、Manager、mock Web Audio） |

## 2. 27 个 cue 映射表

`resolveCueAsset(cue, baseUrl?)`：素材 cue 返回 `<base>audio/gpws/<file>`；`cchord`/`100_kt` 固定返回 `null`（没有文件）。默认 base 取 Vite 的 `import.meta.env.BASE_URL`；本项目 `vite.config.ts` 使用 `base: './'`，因此默认生成 `./audio/gpws/500.mp3` 这样的相对地址，部署在子目录或离线 PWA 中同样可用。也可在 `new AudioManager({ baseUrl })` 中覆盖。

优先级数字越大越紧急；同级严格按请求顺序（`playNow` 的 urgent 标记会在同级内优先）。完整表：

| # | cue id | 文件 / 合成方式 | 含义（按素材清单推断） | 档位 / 优先级 | 最小重复间隔 | 队列 TTL |
|---:|---|---|---|---|---:|---:|
| 1 | `ra_2500` | `2500.mp3` | 2500 ft 高度喊话 | callout / 50 | 2500 ms | 8000 ms |
| 2 | `ra_1000` | `1000.mp3` | 1000 ft | callout / 50 | 2500 ms | 8000 ms |
| 3 | `ra_500` | `500.mp3` | 500 ft | callout / 50 | 2500 ms | 8000 ms |
| 4 | `ra_400` | `400.mp3` | 400 ft | callout / 50 | 2500 ms | 8000 ms |
| 5 | `ra_300` | `300.mp3` | 300 ft | callout / 50 | 2500 ms | 8000 ms |
| 6 | `ra_200` | `200.mp3` | 200 ft | callout / 50 | 2500 ms | 8000 ms |
| 7 | `ra_100` | `100.mp3` | 100 ft | callout / 50 | 2500 ms | 8000 ms |
| 8 | `ra_50` | `50.mp3` | 50 ft | callout / 50 | 2500 ms | 8000 ms |
| 9 | `ra_40` | `40.mp3` | 40 ft | callout / 50 | 2500 ms | 8000 ms |
| 10 | `ra_30` | `30.mp3` | 30 ft | callout / 50 | 2500 ms | 8000 ms |
| 11 | `ra_20` | `20.mp3` | 20 ft | callout / 50 | 2500 ms | 8000 ms |
| 12 | `ra_10` | `10.mp3` | 10 ft | callout / 50 | 2500 ms | 8000 ms |
| 13 | `ra_5` | `5.mp3` | 5 ft | callout / 50 | 2500 ms | 8000 ms |
| 14 | `retard` | `airbus-retard.mp3` | RETARD（约 20 ft 人工 / 10 ft 自动，二选一由场景决定） | callout / 60 | 3000 ms | 6000 ms |
| 15 | `terrain_pull_up` | `terrain-terrain-pull-up.mp3` | TERRAIN, TERRAIN, PULL UP | **critical / 100** | 1500 ms | 15000 ms |
| 16 | `sink_rate` | `sink-rate.mp3` | SINK RATE | warning / 85 | 2500 ms | 8000 ms |
| 17 | `bank_angle` | `bank-angle-bank-angle.mp3` | BANK ANGLE, BANK ANGLE | warning / 80 | 5000 ms | 8000 ms |
| 18 | `stall` | `airbus-stall-warning.mp3` | 失速警告 | high / 95 | 5000 ms | 10000 ms |
| 19 | `overspeed` | `md-80-overspeed.mp3` | OVERSPEED（文件名带 md-80，内容未逐条试听） | high / 90 | 5000 ms | 10000 ms |
| 20 | `too_low_gear` | `too-low-gear.mp3` | TOO LOW GEAR | warning / 80 | 3000 ms | 8000 ms |
| 21 | `too_low_flaps` | `too-low-flaps.mp3` | TOO LOW FLAPS | warning / 80 | 3000 ms | 8000 ms |
| 22 | `whoop_whoop` | `gpws-whoop-whoop.mp3` | whoop whoop 告警音 | warning / 80 | 2500 ms | 8000 ms |
| 23 | `autopilot_off` | `airbus-autopilot-off.mp3` | AUTOPILOT OFF | caution / 65 | 2500 ms | 8000 ms |
| 24 | `minimums` | `minimums.mp3` | MINIMUMS | caution / 65 | 3000 ms | 8000 ms |
| 25 | `approaching_minimums` | `approaching-minimums.mp3` | APPROACHING MINIMUMS | caution / 65 | 3000 ms | 8000 ms |
| 26 | `cchord` | **合成**：C5/E5/G5 正弦三和弦（523.25/659.25/783.99 Hz，约 0.75 s） | C 和弦提示音（演示场景巡航改平等） | prompt / 30 | 1500 ms | 4000 ms |
| 27 | `100_kt` | **合成**：1174.66 Hz（0.10 s）+ 880 Hz（0.12 s）双音短提示 | 100 节提示（素材中没有 100 kt 音频） | prompt / 30 | 3000 ms | 4000 ms |

说明：

- 13 个数字高度喊话全部设为**同一优先级 50**，这样连续高度事件（例如 500 → 100 → 50 → 30）会按 FIFO 依次播放，而不会互相抢占/吞掉。`terrain_pull_up`（100）可以抢占任何高度喊话、`retard` 和合成提示音；反过来不行。
- 当前表中 `stall`(95)、`overspeed`(90)、`sink_rate`(85)、warning(80) 等都高于高度喊话；具体档位是为演示定义的安全排序，可集中修改 [`manifest.ts`](../src/audio/manifest.ts) 的 `CUE_SPECS`，**不要分散到 UI**。
- 最小重复间隔按“上一次开始播放的时间”计算；关闭再打开 GPWS、隐藏再显示、`stopAll()` 都**不会**重置它。`{ force: true }` 只跳过最小重复间隔，不跳过“同 cue 已在播/已在排队”的去重。
- TTL 是 cue 在 pending 队列里能等待的最长时间；超时按 `expired` 丢弃并计入统计。即使浏览器定时器被后台节流，解锁/开始下一条时也会先清理过期项。
- 名称含义来自需求文档与文件名推断，未做逐条试听/声纹核对；`overspeed` 用了名为 `md-80-overspeed.mp3` 的原始文件；内容与授权说明见第 8 节。

## 3. 调度语义（纯状态机 `CueScheduler`）

`CueScheduler` 不碰 DOM、不创建定时器、不读文件；每个改变状态的方法都接收调用方的毫秒时间戳 `nowMs`，并返回需要应用到后端的 `SchedulerEffect[]`（`play` / `stop`）。`AudioManager` 只是把 effect 接到 `AudioBackend`。

### 3.1 单声道、抢占与队列顺序

- 任意时刻最多一个 `active` cue（单声道）。同一批 effect 中最多一个 `play`，需要抢占时顺序为 `stop(旧) → play(新)`。
- 新请求（或 `playNow` 提升后的 pending cue）只有在优先级**严格大于**当前 active 时才能抢占；同优先级或更低优先级只排队，绝不打断正在播放的告警。
- `terrain_pull_up` (100) 可以抢占所有高度喊话 (50)、`retard` (60)、合成提示 (30)，以及 warning/caution/high 档位的告警（包括 `stall` 95、`overspeed` 90、`sink_rate` 85）；它不能抢占另一个正在播放的 `terrain_pull_up`（会被去重）。这里的优先级是项目自定义，不是适航标准。
- 被抢占的 active cue 直接丢弃（计入 `stats.preempted`），**不会**在其后恢复播放；已经在 pending 里的其他 cue 保留，terrain 播完后继续按顺序播。
- pending 顺序：优先级降序 → 同优先级 `urgent=true` 先 → 请求序号升序。`enqueue` 总是非 urgent；`playNow` 设为 urgent。所有 `ra_*` 同为 50，所以连续高度喊话按到达顺序。
- 队列上限默认 32（`maxQueue` 可配）。满时把新项按上述规则插入并排序，再淘汰排序末位；如果被淘汰的就是新项则拒绝并返回 `queue_full`。因此满队时低优先级新 cue 会被拒绝，而同优先级 urgent 的 `playNow` 可能挤掉末尾的非 urgent 项。
- `playNow` 不会越过更高优先级的 active 或更高优先级的 pending cue；它只保证在本优先级内优先。若相同 cue 已在 pending，则将其标为 urgent 并前移（返回 `outcome: 'promoted'`），不会重复入队。

### 3.2 去重、最小重复间隔、TTL

- 同一 cue id 已 `active` 或已在 `pending`：`enqueue`/`playNow` 返回 `{ accepted: false, outcome: 'dropped', reason: 'duplicate' }`，不改变队列。
- 距该 cue 上一次开始不足 `minRepeatMs`：返回 `reason: 'repeat'`（`{ force: true }` 例外）。`lastStartedAt` 在开始播放时记录；失败或被打断的 cue 也已记录，避免失败循环里高频重试。
- `enqueue`/`playNow` 被 `enabled=false`、`hidden=true`、`shutdown` 拒绝时会分别记入 `disabled`/`hidden`/`shutdown`，且**不会**进入队列。
- 未知/原型链键（`__proto__`、`toString` 等）由 `isAudioCueId` 显式判断，返回 `reason: 'invalid'`，不抛错。
- TTL 在 `tick()`、开始下一条（`startNext`）、`setUnlocked(true)` 时清理；Manager 另有定时器在最早到期时调用 `tick()` 更新待播列表。`getState()` 返回的 pending 也可能在极端节流场景下短暂包含待清理项，直到下一次 tick/操作。

### 3.3 `CueScheduler` 状态与统计

`getState()` 返回深拷贝快照：

```ts
interface SchedulerState {
  enabled: boolean;
  hidden: boolean;
  unlocked: boolean;
  shutdown: boolean;
  maxQueue: number;
  active: ActiveCue | null;       // { cue, priority, tier, token, startedAt, urgent, text? }
  pending: PendingCue[];          // 已按下一播放顺序排序
  lastStartedAt: Partial<Record<AudioCueId, number>>;
  stats: {
    started: number; completed: number; failed: number;
    preempted: number;            // 被更高优先级抢占
    stopped: number;              // 被 disable/hidden/stopAll/shutdown/失去解锁停止
    dropped: Record<'disabled'|'hidden'|'shutdown'|'invalid'|'duplicate'|'repeat'|'expired'|'queue_full'|'stopped', number>;
  };
}
```

每个 `play` effect 带唯一递增 `token`。`playbackEnded(token, now)` / `playbackFailed(token, now)` 只接受当前 active 的 token；旧音频（被抢占/停止）迟到的 `ended`/`failed` 不会误结束新 cue。`playbackEnded` 完成当前项后从 pending 取下一条（`reason: 'advance'`）；`playbackFailed` 记 `failed` 后直接推进队列，不自动重试该 cue。

`getState()` 包含 `lastStartedAt` 等内部字段；`AudioManager.getState()` 只暴露界面需要的信息（见第 5 节）。

### 3.4 关闭、隐藏、上锁、停止

| 事件 | 对队列的影响 | 重新打开/恢复时 |
|---|---|---|
| `enabled=false`（GPWS 总开关，含全部语音和合成音） | 立即 `stop(active)`；清空 pending（计入 `dropped.disabled`）；之后请求被拒绝 | `setEnabled(true)` 只恢复接收新请求，**不补播**；需玩家/场景重新发出 cue |
| `setHidden(true)`（页面/应用不可见） | 立即 `stop(active)`；清空 pending（计入 `dropped.hidden`）；之后请求被拒绝 | `setHidden(false)` 只恢复接收新请求，**不补播**；过期的旧 cue 已不在队列 |
| `unlocked=false`（浏览器未解锁，或 AudioContext 被系统挂起/来电打断） | 首次上锁时 `stop(active)`（计入 `stats.stopped`）；pending **保留**并按 TTL 过期；请求仍可进入 pending | 再次成功 `unlock()` 后，按优先级播放仍未过期的 pending（`reason: 'flush'`）；被打断的 active 不恢复 |
| `stopAll()` | 立即停止 active；清空全部 pending（计入 `dropped.stopped`） | 之后可接受新请求；同 cue 仍受最小重复间隔约束 |
| `shutdown()` | 立即停止 active、清空 pending（计入 `dropped.shutdown`）、置 `unlocked=false`；之后一切入口安全拒绝 | 不可恢复；应重新创建 Manager |

`enabled=false` 与 `setHidden(true)` 的区别只在统计 reason 和触发来源；两者都会在调用瞬间停声。场景里如果 GPWS 开关由设置面板控制，应调用 `audio.setEnabled(...)`，不能只隐藏 UI 或只把音量调 0。

## 4. 解锁（autoplay policy）与“锁定期间的 cue”

浏览器的 Web Audio 自动播放策略要求首次输出发生在用户手势中。`AudioManager` 构造时默认 `unlocked=false`，`WebAudioBackend` 直到第一次 `unlock()` 才创建 `AudioContext`：

1. **锁定时 `enqueue(cue)` / `playNow(cue)`**：在 `enabled=true && hidden=false` 的前提下会被接受并进入 pending（`outcome: 'queued'`；若已有更高优先级 pending 先播放，新 cue 仍排队），**不会**调用后端 `play()`，也不会静默丢弃。队列受 TTL 约束，Manager 会定时清理过期项。
2. **必须在用户手势回调里同步调用 `unlock()`**（`click`/`keydown`/`touchend` 的第一行或 `async` 回调的第一个 `await` 之前调用均可，只要 `AudioContext.resume()` 在同一手势任务里发起）。不要用 `setTimeout`、`visibilitychange` 或页面加载完成来自动解锁；浏览器会拒绝或返回 suspended。
3. `unlock()` 内部：`ensureContext()` → `resume()` → 可选的 1-sample 静音 buffer 预热（兼容旧 iOS Safari）→ 读取 `ctx.state === 'running'` → 成功则通知调度器 `setUnlocked(true)` 并立即 flush 尚未过期的 pending（`reason: 'flush'`）。返回 `true`/`false`。
4. **解锁失败**：保持锁定与 pending，`lastError` 写入提示（`音频输出尚未解锁…`），返回 `false`。UI 应提供可点击的“启用提示音/点按解锁”入口并展示锁定状态（`getState().unlocked`、`outputState`、`pending` 数量），而不是假设会出声。
5. **解锁成功后**：若 `enabled=false` 或 `hidden=true`，仍然不会播放；需要开关恢复并重新发 cue。解锁本身不改变 GPWS 开关语义。
6. **锁定期间没有任何 cue 会绕过安全策略播放**——包括 `terrain_pull_up`。在无法出声的阶段，界面必须用视觉 PULL UP 告警等承担提示（由主界面/场景层保证），音频层会保留可播放的 cue 并在解锁后按优先级补发未过期部分，同时用 `state.pending` 暴露积压。完全静默丢弃的只有显式被 `disabled`/`hidden`/`shutdown`/过期/重复规则拒绝的请求，且都计入统计。

**关于“未解锁时不要静默吞掉真实告警以外的提示”**：本实现对 27 个 cue 采用**一致策略**——锁定期间全部进入 pending，全部受同一 TTL 规则约束，全部在解锁后按优先级 flush；`terrain_pull_up` 并没有特殊绕过能力，也没有让低优先级合成提示优先播放。区别只来自优先级（terrain 先播）和 TTL（terrain 可等 15 s，合成提示等 4 s）。这样行为可预测、可测试，也避免“真实告警”定义依赖 UI 文案而产生分歧。

## 5. 高层 API：`AudioManager`

从 `src/audio/index.ts` 导入：

```ts
import {
  AudioManager,
  CueScheduler,
  WebAudioBackend,
  CUE_SPECS,
  ALL_AUDIO_CUES,
  resolveCueAsset,
  type AudioManagerState,
  type CueRequestResult,
  type AudioBackend,
} from './audio';
```

### 5.1 构造

```ts
const audio = new AudioManager({
  // 可选；默认取 import.meta.env.BASE_URL（本项目为 './'）
  baseUrl: './',
  // 可选：注入后端；默认创建 WebAudioBackend
  // backend: myFakeBackend,
  // 仅默认后端生效：
  // fetch, createAudioContext, volume: 0.85, synthEnabled: true,
  enabled: true,       // GPWS 总开关初始值，默认 true
  maxQueue: 32,
  // 测试用确定性时钟，默认 () => Date.now()
  // now: () => fakeClock,
  // 可选：注入可见性适配器；默认在浏览器自动监听 document.visibilitychange
  // visibility: { isHidden(), subscribe(listener) },
  autoVisibility: true,
  // 可选：等价的初始状态监听；也可稍后 onStateChange(listener)
  // onStateChange(state) {},
});
```

`AudioManager` 在浏览器里默认自动监听 `document.visibilitychange`；在 Node 中没有 `document` 时自动跳过。页面隐藏会调用与 `setHidden(true)` 相同的逻辑（停声+清空）。如果主界面已经自己监听，仍可重复调用 `audio.setHidden(...)`，幂等安全。

### 5.2 方法

| 方法 | 返回值 | 语义 |
|---|---|---|
| `unlock()` | `Promise<boolean>` | 在用户手势里调用；成功恢复输出后 flush 未过期 pending。并发调用会复用同一 Promise；失败返回 `false`，不抛错。`shutdown` 后恒为 `false` |
| `setEnabled(enabled)` | `void` | GPWS 总开关；关闭时立即停声+清空；打开不补播。`shutdown` 后无效果 |
| `enqueue(cue, options?)` | `CueRequestResult` | 常规入队。`options: { force?: boolean; text?: string }` |
| `playNow(cue, options?)` | `CueRequestResult` | 紧急入队，同级优先；仍需遵守严格更高优先级抢占、去重、TTL、开关/可见性。`force` 只绕过最小重复间隔 |
| `stopAll()` | `void` | 停止当前并清空 pending（不影响 enabled/unlocked/hidden 标志） |
| `setHidden(hidden)` | `void` | 页面/应用不可见生命周期；隐藏立即停声+清空，恢复不补播 |
| `getState()` | `AudioManagerState` | 状态快照（见下） |
| `onStateChange(listener)` | `() => void` | 订阅状态变化；返回取消订阅函数。监听器抛错会被隔离，不影响音频 |
| `shutdown()` | `Promise<void>` | 幂等；停声、清队列、解绑可见性/状态监听、`backend.dispose()`（关闭 AudioContext、清缓存）。之后所有入口安全拒绝 |

`CueRequestResult`：

```ts
interface CueRequestResult {
  accepted: boolean;
  outcome: 'started' | 'queued' | 'promoted' | 'dropped';
  reason?: 'disabled' | 'hidden' | 'shutdown' | 'invalid' | 'duplicate'
         | 'repeat' | 'expired' | 'queue_full' | 'stopped';
}
```

`outcome: 'started'` 表示调度器已为它发出 `play` effect；`outcome: 'promoted'` 仅出现在 `playNow` 把已有 pending 同 cue 提前的场景。后端解码失败不会让 `enqueue` 返回 rejected/抛错，而是之后异步计入 `stats.failed`。

`AudioManagerState`：

```ts
interface AudioManagerState {
  enabled: boolean;
  hidden: boolean;
  unlocked: boolean;
  shutdown: boolean;
  active: { cue, priority, tier, token, startedAt, urgent, text? } | null;
  pending: Array<{ cue, priority, tier, queuedAt, expiresAt, seq, urgent, text? }>;
  stats: { started, completed, failed, preempted, stopped, dropped: {...} };
  outputState: 'running' | 'suspended' | 'closed' | 'unavailable';
  lastError: string | null;       // 最近一次音频错误，不会被自动清除
}
```

注意：`enqueue` 返回 `accepted:true, outcome:'queued'` 不保证它最终会播放（可能之后被禁用/隐藏/过期/更高优先级抢占）；界面别把接受等同于已播出。`stats` 和 `active` 是诊断/调试用的真实结果。

### 5.3 主界面集成示例

```ts
import { AudioManager } from './audio';

const audio = new AudioManager(); // 默认相对 base + 浏览器自动可见性监听

const unlockBtn = document.querySelector<HTMLButtonElement>('#enable-audio')!;
const gpwsToggle = document.querySelector<HTMLInputElement>('#gpws-toggle')!;

const render = (state = audio.getState()): void => {
  const locked = !state.unlocked;
  unlockBtn.hidden = !locked;
  unlockBtn.textContent = locked ? '点按启用提示音' : '提示音已启用';
  unlockBtn.disabled = state.shutdown;
  gpwsToggle.checked = state.enabled;
  // 可选：把 state.pending.length / state.lastError 展示在调试区
};

audio.onStateChange(render);
render();

// 必须在用户手势回调内直接调用；不要在 setTimeout / 页面加载事件中调用。
unlockBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  void audio.unlock().then((ok) => {
    if (!ok) {
      // 可提示用户再次点击；AudioContext 仍处于锁定状态
      console.warn('音频仍未解锁', audio.getState().lastError);
    }
    render();
  });
});

// GPWS 外放：与设置项绑定；关闭时全部语音/合成音立即停止并清空。
audio.setEnabled(gpwsToggle.checked);
gpwsToggle.addEventListener('change', () => {
  audio.setEnabled(gpwsToggle.checked);
});

// 场景事件（demo）或实况告警监控：
// - 高度喊话、retard、minimums 等常规事件用 enqueue；排队按顺序播放。
// - terrain_pull_up / stall 等紧急事件可用 playNow（仍受安全优先级与重复规则约束）。
for (const cue of scenario.drainCues()) {
  audio.enqueue(cue.id, { text: cue.text });
}

// 例：实况告警监控触发的最高优先级事件
// if (pullUpActive) {
//   audio.playNow('terrain_pull_up', { text: 'TERRAIN, PULL UP' });
// }

// 单页应用卸载时释放资源；如页面仅隐藏，默认的 visibilitychange 逻辑已处理。
window.addEventListener('pagehide', () => {
  void audio.shutdown();
});
```

集成注意：

- 主界面应在首次用户交互时展示解锁入口（按钮/遮罩）。如果直接在全局 `pointerdown` 上调用 `audio.unlock()` 也行，但必须确保这是可信用户手势，并在失败后保留入口。
- 设置面板的“GPWS外放”必须调用 `setEnabled`；不要只改音量或让场景停止发送事件，否则正在播的 cue 不会停。
- 场景层应只发出素材中真实存在的 cue（`cchord`/`100_kt` 除外，它们是本模块的合成 cue）；`drainCues()` 的消费应只执行一次。重复调用 `enqueue` 会按去重/最小重复间隔处理，不会双播。
- 高度喊话连续排队时，`terrain_pull_up` 可能抢占当前 active；如果业务希望 terrain 结束后继续播剩余高度喊话，这正是当前行为。若希望 terrain 触发时清掉所有高度喊话，请由场景层先调用 `stopAll()` 再 `playNow('terrain_pull_up')`（这会丢弃其余 pending），不要修改音频队列的通用规则。
- `playNow` 不是“无视优先级强制插队”：低优先级 `playNow` 不会打断 terrain/stall，也不会越过更高优先级的 pending。真正需要“即使同级也要立刻重播”时用 `{ force: true }` 仍只能在当前无更高优先级 active 时立即播放。
- 若同时存在其他 `AudioContext` 的页面音乐，本模块不负责混音/闪避/音频焦点；Web Audio 默认输出到系统默认媒体设备。移动端来电/切后台主要依靠 `visibilitychange` 与 AudioContext 的 `statechange`；来电是否中断、何时恢复由浏览器/系统决定。
- 主界面不要复用 `AudioCue` 的 `text` 作为业务判断依据；`text` 只是诊断标签。`AudioManager` 的 cue id 类型取自 `src/types.ts`，本次没有修改该文件。

## 6. 默认 Web Audio 后端（`WebAudioBackend`）

```ts
new WebAudioBackend({
  fetch,                 // 默认 globalThis.fetch；只请求本地相对路径
  createContext,         // 默认 globalThis.AudioContext ?? webkitAudioContext；Node 中为空
  volume: 0.85,          // 主增益 0..1
  synthEnabled: true,    // false 时 cchord/100_kt 明确 failed，不创建振荡器
});
```

- **延迟创建**：构造时绝不 `new AudioContext()`；第一次 `unlock()` 才创建并 `resume()`。Node 或缺少 Web Audio 的环境里 `unlock()` 返回 `false`、`getOutputState()` 为 `unavailable`，不会在模块加载/构造时报错。
- **本地 MP3 路径**：`AudioManager` 把 `resolveCueAsset(cue, baseUrl)` 的结果作为 `request.url` 交给后端；后端 `fetch(url)` → `arrayBuffer()` → `decodeAudioData`（同时兼容 Promise 与回调两种浏览器签名）→ 按 URL 缓存 `AudioBuffer`。不发起 `http(s)` 外部请求、不解析 ID3、不改写文件。
- **失败语义**：HTTP 非 2xx、空文件、网络异常、`decodeAudioData` 拒绝/抛出、解码后上下文不再 running、节点 `start()` 抛错，全部转换为 `{ status:'failed', error }`，不 reject handle、不抛出 `play()`。失败的解码结果**不缓存**，后续请求可重试；成功解码的 buffer 会缓存到 `dispose()`。
- **单声道与取消**：每次 `play()` 先取消当前节点并递增 generation；`stop()` 也递增 generation 并取消当前节点/使仍在进行的 fetch-decode 失效（解码返回后不会偷偷开始播放旧 cue）。`AudioManager` 用调度器 token 再兜底一次，忽略迟到的 ended/stopped/failed。
- **播放结束**：`AudioBufferSourceNode.onended` 正常触发 `ended`；被取消的 handle 直接 settle 为 `stopped`，之后迟到的 `onended` 不会二次 settle。
- **合成**：`cchord` = 三个正弦振荡器（C5 523.25 Hz、E5 659.25 Hz、G5 783.99 Hz），每个经独立包络（~0.75 s，指数衰减）→ 主增益 → destination；`100_kt` = 1174.66 Hz 0.10 s 与 880 Hz 0.12 s 两个短音，中间间隔约 0.04 s（总 ~0.27 s）。均不调用 fetch，不读取/复用任何 MP3。`synthEnabled:false` 可用于明确关闭这两个提示音（场景可先判断 `CUE_SPECS[id].source === 'synth'` 后跳过，避免记一次失败）。
- **上下文状态**：监听 `AudioContext.statechange`，向 `AudioManager` 报告 `running` / `suspended` / `closed` / `unavailable`。系统把上下文挂起（后台、来电等）时 Manager 会重新置为锁定、停止当前 cue 并保留 pending 至 TTL；再次用户手势 `unlock()` 成功后恢复。`statechange` 也是 `outputState` 的来源。
- **dispose**：停止并断开所有当前节点、清空 buffer 缓存与 inflight 记录、移除状态/状态变化监听、`ctx.close()`（忽略已关闭错误）。`dispose()` 幂等；dispose 后 `play()` 返回失败、`unlock()` 返回 false、`getOutputState()` 为 `closed`。
- **预热**：`unlock()` 时若上下文支持，会启动一个 1-sample 的静音 buffer（best-effort，失败忽略），不占用单声道队列（不进入 `current`），也不播放任何可听声音。

### 可注入后端接口

`AudioManager({ backend })` 接受任何实现 [`AudioBackend`](../src/audio/backend.ts) 的对象，用于测试或替换输出端：

```ts
interface AudioBackend {
  unlock(): Promise<boolean>;
  play(request: PlaybackRequest): PlaybackHandle; // { result: Promise<PlaybackResult> }，不得 reject
  stop(): void;                                   // 幂等，取消当前及未完成的 fetch/decode
  getOutputState(): 'running' | 'suspended' | 'closed' | 'unavailable';
  setOutputStateListener?(listener: (state) => void): () => void;
  dispose(): void | Promise<void>;
}
```

后端只要如实实现 `play` 取消/结束语义，Manager 的优先级/生命周期规则即可复用。测试中的 `FakeBackend` 就采用此接口。注意 `AudioManager.shutdown()` 会调用注入后端的 `dispose()`；如果后端由多处共享，需要在外层自行保证只在最后一次 shutdown 时释放（或传入一个包装器）。

## 7. 纯调度器 API（Node/测试直接使用）

```ts
import { CueScheduler } from './audio/scheduler';

const scheduler = new CueScheduler({ enabled: true, hidden: false, unlocked: false, maxQueue: 32 });
scheduler.enqueue('ra_500', 0);                 // 锁定：accepted, queued, effects []
const effects = scheduler.setUnlocked(true, 10); // [{ type:'play', cue:'ra_500', token:1, reason:'flush', ... }]
const token = effects[0].token;
scheduler.playNow('terrain_pull_up', 20);       // 抢占 ra_500：effects [stop, play(100,...)]
scheduler.playbackEnded(token, 30);             // token 已过期 → []
scheduler.tick(nowMs);                          // 清理 TTL；空闲且可播时启动下一条
scheduler.setEnabled(false, nowMs);
scheduler.setHidden(true, nowMs);
scheduler.stopAll(nowMs);
scheduler.shutdown(nowMs);
scheduler.getState();
```

完整方法列表：`enqueue(cue, nowMs, options?)`、`playNow(cue, nowMs, options?)`、`playbackEnded(token, nowMs)`、`playbackFailed(token, nowMs)`、`tick(nowMs)`、`setEnabled(enabled, nowMs)`、`setHidden(hidden, nowMs)`、`setUnlocked(unlocked, nowMs)`、`stopAll(nowMs)`、`shutdown(nowMs)`、`getState()`。所有返回的 effect 类型为 `PlayEffect`/`StopEffect`；`CueScheduler` 不会自行播放或定时。

## 8. 素材：来源与授权说明

### 8.1 本次复制与核验

- 25 个 MP3 从用户提供的 `安卓软件需求素材/gpws/` 原样复制到 `public/audio/gpws/`，保持文件名；复制后逐一比对 SHA-256，25/25 与源文件一致，总计 558,808 字节。
- 25 个文件均带 ID3v2 头（测试中检查首字节 `ID3` 且非空；当前环境未安装 `@types/node`，因此测试通过 Vite `?raw` glob 读取，不依赖 Node 类型）。
- 测试用模拟的 AudioContext/decoder/fetch 验证了 Web Audio 后端的控制流、缓存和失败路径；**没有在真实手机/桌面浏览器里逐条试听解码结果**。上线前应在目标浏览器（尤其 iOS Safari）做一次实际发声冒烟测试。

### 8.2 11 个 ID3 Title 为 `101soundboards.com` 的文件

以下 11 个文件的 ID3 `TIT2`（Title）字段均为 `101soundboards.com`：

```text
airbus-autopilot-off.mp3
airbus-retard.mp3
airbus-stall-warning.mp3
bank-angle-bank-angle.mp3
gpws-whoop-whoop.mp3
md-80-overspeed.mp3
minimums.mp3
sink-rate.mp3
terrain-terrain-pull-up.mp3
too-low-flaps.mp3
too-low-gear.mp3
```

另外 14 个文件（13 个数字高度 `5.mp3`–`2500.mp3` + `approaching-minimums.mp3`）也有 ID3 头，但未带该 Title；这只能说明标签不同。需求总结也指出：25 个 MP3 中有 11 个的 Title 为 `101soundboards.com`，提示可能来自网络音效站。项目作者已向维护者确认其公开再分发权；ID3 标签保持原样。

### 8.3 授权确认与注意事项

- `101soundboards.com` 是第三方音效分享/收录站点；仅凭 ID3 无法判断上传者或项目的权利。项目作者已向维护者确认（2026-12-30）：其拥有随本项目公开仓库、PWA 与 APK 公开再分发这 25 条录音的权利。该确认基于项目作者陈述，未独立取得书面许可。
- 这 25 条录音不属于 MIT 许可范围，原始权利仍归各自权利人；如要在本项目之外单独复用录音，请自行确认授权（复制、修改、再分发、商用、署名要求）。
- 其余 14 个文件虽无该 Title，同属项目作者提供的素材；项目作者的上述确认覆盖这 25 条文件。
- 素材名称与内容的对应（如 `md-80-overspeed.mp3` 用于 `overspeed`、`airbus-stall-warning.mp3` 用于 `stall`）按需求文档和文件名推断，未逐条试听；如内容与标签不符，应换用正确素材而不是仅留下误导性名称。
- 本项目不含 Boeing/Airbus 等商标授权；UI/文档中保留“非认证、仅供模拟/学习”声明，不应用这些音频或页面暗示真实飞机告警系统。
- Vite PWA 的缓存配置会把 MP3 纳入离线缓存（见 `vite.config.ts`），APK 也会打包它们；公开版本依据项目作者的上述确认发布。

## 9. 测试与验证

```powershell
cd gps-pfd
npx vitest run tests/audio.test.ts
npx tsc --noEmit
```

- `tests/audio.test.ts`：**38 个用例全部通过**（Vitest 5 / Node 环境，无 jsdom、无真实浏览器播放）。
  - `manifest 与本地素材`（4）：27 个 id 全覆盖、25 个文件映射与 public 实际文件一致、MP3 非空且带 ID3 头、URL base 解析、原型键防护、优先级不变量。
  - `CueScheduler（纯状态机）`（12）：锁定排队/解锁 flush、同级 FIFO、terrain 抢占高度、`playNow` 提升与不越级、去重/最小间隔/force、关闭清空、隐藏清空与恢复不补播、TTL、失锁与恢复、失败推进/旧 token 忽略、stopAll/shutdown/非法 cue、队列上限与紧急淘汰。
  - `AudioManager（注入 FakeBackend）`（13）：解锁前不播放、unlock 失败保留 pending、unlock 状态监听器重入共享同一尝试、连续高度与 terrain 抢占、旧 stop 结果不结束新 cue、GPWS/隐藏自动停止与清空、初始隐藏、stopAll、后端 failed/同步抛错后继续、非法 cue、系统挂起时重新上锁、TTL 定时清理、shutdown 幂等与资源释放。
  - `WebAudioBackend`（9）：延迟创建与解锁幂等、resume 拒绝/创建失败、本地 MP3 fetch+decode 缓存、HTTP 404/空文件/网络异常/解码损坏不崩且失败不缓存、振荡器合成不 fetch、禁用合成、停止播放/取消未完成解码/新 cue 取消旧 cue、状态事件/dispose、默认 Manager 端到端 mock 接线。
- 本次运行环境：Node v26.15.0、项目现有 Vitest/Vite；未新增任何 npm 依赖，未改 `package.json`/`tsconfig`/`vite.config.ts`。
- `npx tsc --noEmit` 的本次最终结果：本次新增的 `src/audio/**` 与 `tests/audio.test.ts` 无类型错误；仅剩既有配置错误 `vite.config.ts(42,3): TS2769`（`test` 字段不在 `UserConfigExport` 类型中）。并行开发过程中还曾出现过其他模块的错误（如 `src/ui/pfd.ts` 的 `'yellow'` 不在 `PfdColor`、`src/geo/indexeddb.ts` 的一处 `never` 访问），均不属于音频范围，本模块没有修改它们。
- 已验证复制完整性（SHA-256 25/25 一致，合计 558,808 字节）；ID3 Title 检查结果见第 8 节。

## 10. 已知限制与后续

- 没有在真实浏览器中播放；目标设备（Android Chrome / iOS Safari / 桌面浏览器）实际解码、发声、来电打断、锁屏行为需真机/无头音频输出冒烟验证。Node 测试只能证明调度和 Web Audio 控制流正确，不能代替声学/解码兼容性验证。
- 这是 Web/PWA 实现，没有 Android `AudioManager` 的音频焦点、外放/听筒路由、免打扰联动等原生能力；浏览器策略可能让后台上下文被挂起，此时本模块按“失去解锁”处理（停止当前、pending 受 TTL 限制、需用户手势再 `unlock()`）。
- `AudioManager` 不提供暂停后从中间继续播放的 API：所有停止/抢占/隐藏都是“停止并丢弃当前”，不会从上次位置续播；这符合告警提示音“不补播过期内容”的安全目标。
- 队列 TTL 依赖应用层时钟；系统时钟大幅回拨/前拨会影响 `nowMs` 计算（测试用注入时钟避免）。在后台节流下 TTL 清理可能延迟到下一次 tick/解锁；隐藏时队列会被立即清空。
- 合成提示音的频率/时长/包络是演示设计，不是真实 C-chord/100 kt 录音的声学复刻；如产品要求原声，需要另行提供已授权素材并扩展后端。
- 当前可见界面没有独立的解锁按钮、锁定状态行或告警视觉提示（PFD 内由渲染层自行绘制 `PULL UP`/`sink-rate`）；主程序在全局首次手势和打开 GPWS 时自动尝试 `unlock()`。若将来添加 UI，请按第 4、5 节展示 `unlocked`/`pending`/`lastError`，并继续确保只在用户手势中调用 `unlock()`。锁定期间真正的安全提示仍由 PFD 内的视觉告警承担。

## 11. 验收对照

| 验收点 | 实现位置 / 测试 |
|---|---|
| 25 个 MP3 原名复制、可访问 | `public/audio/gpws/`；测试“25 个可访问的 MP3”；SHA-256 25/25 |
| 27 个 `AudioCueId` 映射 | `manifest.ts` 的 `CUE_SPECS`/`GPWS_AUDIO_FILES`；测试逐项核对 |
| `cchord`/`100_kt` 用 Web Audio 合成，不复用高度音频 | `WebAudioBackend.playSynth`；测试“振荡器合成，不 fetch 任何高度音频”与 `resolveCueAsset` 返回 `null` |
| 单声道、优先级抢占、terrain 抢占低优先级高度喊话 | `CueScheduler.reconcile/startNext`；调度器与 Manager 抢占测试 |
| 连续高度喊话按顺序；去重/最小间隔 | `comparePending`、`isWithinRepeat`；FIFO、重复/force、队列上限测试 |
| GPWS 关闭即停、不补播 | `scheduler.setEnabled`、`AudioManager.setEnabled`；关闭/重开测试 |
| 页面隐藏暂停/清空、恢复不补播过期 cue | `scheduler.setHidden`、默认 `visibilitychange` 适配器；纯调度器/Manager/初始隐藏测试；TTL 测试 |
| 高优先级 terrain_pull_up 抢占高度喊话 | 见上 |
| 首次播放需用户手势解锁，未解锁行为明确 | `AudioManager.unlock`、`WebAudioBackend.unlock`；未解锁排队、失败保留、成功 flush 测试 |
| 异常/损坏音频不崩 | `WebAudioBackend` failed 语义 + `AudioManager.finishPlayback` 推进；HTTP/空/网络/解码/同步抛错测试 |
| 可见性变化、当前音源、卸载清理 | `visibility` 适配器、`stop`/generation 取消、`shutdown`/`dispose` 测试 |
| 文档含 cue 表/授权风险/优先级/生命周期 | 本文件；27 行映射表；第 8 节授权风险 |
| 零第三方音频库、不改 types/package/vite | 仅用 Web Audio API；本次改动文件见下 |

本次写入范围（没有触碰 `src/types.ts`、`package.json`、Vite 配置、UI/场景/地图/地理模块，也没有制作 APK）：

```text
gps-pfd/src/audio/manifest.ts
gps-pfd/src/audio/scheduler.ts
gps-pfd/src/audio/backend.ts
gps-pfd/src/audio/webaudio-backend.ts
gps-pfd/src/audio/manager.ts
gps-pfd/src/audio/index.ts
gps-pfd/public/audio/gpws/*.mp3        (25 files, unchanged copies)
gps-pfd/tests/audio.test.ts
gps-pfd/docs/audio.md
```
