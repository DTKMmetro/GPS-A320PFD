import './styles.css';
import { registerSW } from 'virtual:pwa-register';
import { AudioManager, type AudioManagerState } from './audio';
import { loadAirportData, nearestAirport, type AirportPoint } from './airports';
import { calibrateLevel, MIN_CALIBRATION_SAMPLES, sanitizeCalibration, type CalibrationData } from './core/orientation';
import { wrap360 } from './core/units';
import {
  collectOrientationBurst,
  BrowserGpsSource,
  BrowserOrientationSource,
} from './live/browser-sources';
import { LivePfdPipeline, type GpsFix } from './live/pipeline';
import { HeadingDisplayQuantizer } from './live/heading-stabilizer';
import type { A320InferenceState } from './live/a320-inference';
import { OfflineMap } from './map';
import { A320Scenario } from './scenario';
import {
  APP_AUTHOR,
  DEFAULT_SETTINGS,
  DistanceCounter,
  formatQnhInput,
  formatSelectedAltitudeInput,
  loadStoredSettings,
  parseSelectedAltitudeInput,
  qnhInputToHpa,
  saveSettings,
  SETTINGS_STORAGE_KEY,
  validateSettings,
  type AppSettings,
  type SettingsFieldErrors,
} from './settings';
import type { AudioCue, PfdState, ScenarioActionId } from './types';
import { emptyPfd } from './types';
import { PfdRenderer } from './ui/pfd';
import {
  DEFAULT_FINE_ZOOM,
  FineTerrainPack,
  GeoModel,
  loadGeoModel,
  type FinePackUsage,
} from './geo';

const CALIBRATION_STORAGE_KEY = 'a320-gps-pfd.calibration.v1';
const STORAGE_VERSION_KEY = 'a320-gps-pfd.storage-version';
const DEMO_LAT = 23.3924;
const DEMO_LON = 113.2988;
const TERRAIN_RADIUS_KM = 30;
const TERRAIN_MAX_TILES = 64;
const LIVE_STALE_MS = 5000;

function storageOrNull(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function clockTime(timestampMs: number | null): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return '--:--:--';
  const d = new Date(timestampMs);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) throw new Error('App root missing');

app.innerHTML = `
  <div class="app-shell" id="app-shell">
    <header class="app-bar">
      <div class="app-brand">
        <img class="app-icon" src="./icons/app-icon.png" alt="" width="46" height="47" decoding="async" data-testid="app-icon" />
        <h1 class="app-title">GPS-A320PFD</h1>
      </div>
      <div class="bar-actions">
        <span id="mode-chip" class="mode-chip" data-testid="mode-chip">实时 GPS</span>
        <button id="menu-button" class="icon-button" type="button" aria-label="打开设置" aria-controls="settings-drawer" aria-expanded="false" data-testid="menu-button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
        </button>
      </div>
    </header>

    <div class="safety-strip" role="note">
      <strong>非认证飞行仪表</strong> · 仅用于情境感知、学习与程序演示；不得用于真实飞行操纵、导航或进近决策。
    </div>

    <main class="app-main">
      <div class="control-bar">
        <button id="mode-toggle" class="btn btn-small" type="button" data-testid="mode-toggle">进入 A320 程序演示</button>
        <button id="audio-unlock" class="btn btn-small" type="button" aria-label="启用语音外放">启用语音</button>
        <p id="data-status" class="data-status" data-testid="data-status">正在初始化…</p>
      </div>

      <div id="demo-banner" class="demo-banner" role="note" data-testid="demo-banner" hidden>
        <div><span class="demo-tag">DEMO</span> 程序演示：读数、FMA、FD/LS 与告警均为本地模拟，不是 GPS、真实飞机状态或经认证的 A320 逻辑。</div>
        <button id="demo-exit" class="btn btn-small" type="button" data-testid="demo-exit">退出演示</button>
      </div>

      <section class="pfd-panel" aria-label="主飞行显示">
        <div id="pfd-host" class="pfd-host" data-testid="pfd-host"></div>
        <div id="pfd-readouts" class="pfd-readouts" data-testid="pfd-readouts" aria-label="PFD 外部数字速览"></div>
      </section>

      <div id="demo-console" class="demo-console" data-testid="demo-console" hidden>
          <div class="demo-summary">
            <div class="demo-phase">
              <span class="eyebrow">阶段</span>
              <strong id="demo-phase" data-testid="demo-phase">—</strong>
              <span id="demo-step" class="demo-step" data-testid="demo-step">步骤 —/—</span>
            </div>
            <div class="demo-controls">
              <button id="demo-play" class="btn btn-small btn-primary" type="button" aria-pressed="false" data-testid="demo-play">暂停</button>
              <button id="demo-step-once" class="btn btn-small" type="button" data-testid="demo-step-once">单步 +0.5 s</button>
              <label class="speed-select">倍速
                <select id="demo-speed" aria-label="演示倍速" data-testid="demo-speed">
                  <option value="0.5">0.5×</option>
                  <option value="1" selected>1×</option>
                  <option value="2">2×</option>
                  <option value="4">4×</option>
                  <option value="8">8×</option>
                </select>
              </label>
              <button id="demo-reset" class="btn btn-small" type="button" data-testid="demo-reset">重新开始</button>
            </div>
          </div>
          <p id="demo-prompt" class="demo-prompt" data-testid="demo-prompt"></p>
          <div id="demo-actions" class="demo-actions" data-testid="demo-actions" aria-label="演示动作"></div>
          <ol id="demo-log" class="demo-log" aria-label="阶段运行日志"></ol>
      </div>

      <section class="map-panel" aria-labelledby="map-section-title">
        <div class="map-heading">
          <h2 id="map-section-title">你的位置（离线地图）：</h2>
          <div id="map-coords" class="map-coords">--</div>
        </div>
        <p id="map-status" class="map-status" data-testid="map-status">等待 GPS 定位…</p>
        <div id="map-host" class="map-host" data-testid="map-host"></div>
        <p class="map-foot">
          内置 Natural Earth 矢量概览底图，仅为位置参考，不是导航/地形回避地图。不请求在线瓦片。
        </p>
      </section>

      <section class="info-panel" aria-labelledby="status-section-title">
        <div class="info-panel-head">
          <div>
            <h2 id="status-section-title">数据与安全状态</h2>
            <p class="subline">实时值与推算值均标出来源；失效时不保留冻结读数。</p>
          </div>
        </div>
        <div class="status-list">
          <div class="status-row">
            <span class="status-label">数据源</span>
            <div><strong id="diag-source">—</strong><p id="diag-source-detail"></p></div>
          </div>
          <div class="status-row">
            <span class="status-label">GPS</span>
            <div><strong>定位/速度/航迹</strong><p id="diag-gps" data-testid="diag-gps">—</p></div>
          </div>
          <div class="status-row">
            <span class="status-label">高度</span>
            <div><strong>GPS 海拔</strong><p id="diag-height" data-testid="diag-height">—</p></div>
          </div>
          <div class="status-row">
            <span class="status-label">RA</span>
            <div><strong>无线电高度</strong><p id="diag-ra" data-testid="diag-ra">—</p></div>
          </div>
          <div class="status-row">
            <span class="status-label">姿态</span>
            <div><strong>设备姿态 / GPS 降级</strong><p id="diag-att" data-testid="diag-att">—</p></div>
          </div>
          <div class="status-row">
            <span class="status-label">离线</span>
            <div><strong id="diag-connection" data-testid="diag-connection">—</strong><p id="diag-offline">—</p></div>
          </div>
          <div class="status-row author-row">
            <span class="status-label">作者</span>
            <div><strong>${escapeHtml(APP_AUTHOR)}</strong><p>开源项目 · 使用前请阅读 README 的安全与数据说明。</p></div>
          </div>
        </div>
      </section>

      <section id="map-info-bottom" class="map-info-bottom" data-testid="map-info-bottom" aria-label="地图读数与底图来源"></section>
    </main>

    <footer class="footer">
      <span>GPS-A320PFD · 作者 ${escapeHtml(APP_AUTHOR)}</span>
      <span>离线优先 · 无遥测上报 · 非认证仪表</span>
    </footer>
  </div>

  <div id="settings-drawer" class="drawer-backdrop" hidden data-testid="settings-drawer">
    <div class="drawer-align">
      <section class="drawer-panel settings-card" role="dialog" aria-modal="true" aria-labelledby="settings-title" tabindex="-1">
        <button id="settings-close" class="settings-close" type="button" aria-label="关闭设置" data-testid="settings-close">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>
        </button>
        <form id="settings-form" class="settings-form" novalidate>
          <h2 id="settings-title" class="sr-only">设置</h2>
          <div id="settings-page-main" class="settings-page" data-settings-page="main">

          <div class="ref-rows">
            <div class="ref-row">
              <label for="setting-alt">ALT高度：</label>
              <input id="setting-alt" name="selectedAltitudeFt" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="ALT 高度（英尺或 FL 飞行高度层）" data-testid="setting-alt" />
            </div>
            <p class="ref-error" id="err-selectedAltitudeFt" data-testid="err-selectedAltitudeFt"></p>

            <div class="ref-row">
              <label for="setting-ls">LS航向道显示</label>
              <label class="ref-switch" aria-label="LS 航向道显示开关">
                <input id="setting-ls" name="lsEnabled" type="checkbox" role="switch" data-testid="setting-ls" />
                <span class="ref-switch-track" aria-hidden="true">
                  <span class="ref-switch-on">on</span>
                  <span class="ref-switch-off">off</span>
                  <span class="ref-switch-thumb"></span>
                </span>
              </label>
            </div>

            <div class="ref-row">
              <label for="setting-icao">目的地ICAO：</label>
              <input id="setting-icao" name="destinationIcao" type="text" inputmode="text" maxlength="9" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="目的地 ICAO（4 位，可加空格和跑道标识，例如 ZGGG 01R）" data-testid="setting-icao" />
            </div>
            <p class="ref-error" id="err-destinationIcao" data-testid="err-destinationIcao"></p>

            <div class="ref-row">
              <label for="setting-freq">LS FREQ：</label>
              <input id="setting-freq" name="lsFrequencyMhz" type="number" inputmode="decimal" min="108" max="117.95" step="0.05" autocomplete="off" aria-label="LS 频率（兆赫）" data-testid="setting-freq" />
            </div>
            <p class="ref-error" id="err-lsFrequencyMhz" data-testid="err-lsFrequencyMhz"></p>

            <div class="ref-row ref-row-distance">
              <label for="setting-distance">距离：</label>
              <span class="ref-distance"><input id="setting-distance" name="distanceNm" type="number" inputmode="decimal" min="0" max="999.9" step="0.1" autocomplete="off" aria-label="距离（海里）" data-testid="setting-distance" /><span class="ref-unit">nm</span></span>
              <button id="setting-nearest" class="ref-nearest" type="button" data-testid="setting-nearest" aria-label="按当前 GPS 位置填入最近机场直线距离（海里）" title="按当前 GPS 位置计算最近机场的直线距离">最近</button>
            </div>
            <p class="ref-error" id="err-distanceNm" data-testid="err-distanceNm"></p>
            <p class="ref-note">（点“最近”填入最近机场ICAO与直线距离；之后随空速自动减）</p>
          </div>

          <div id="settings-save-note" class="save-note" role="status">修改通过校验后立即应用，并只保存在本机。</div>

          <div class="settings-main-footer">
            <div class="ref-buttons">
              <button id="calibrate-button" class="ref-btn" type="button" title="校准水平面（保持手机固定；平放或竖直放置均可）" data-testid="calibrate-button">校准平面</button>
              <button id="settings-more" class="ref-btn" type="button" data-testid="settings-more">更多设置</button>
            </div>
            <p class="ref-author" data-testid="author-line" aria-label="作者：DTKMmetro">by: <strong>${escapeHtml(APP_AUTHOR)}</strong></p>
          </div>

          <p id="calibration-status" class="ref-status" role="status" data-testid="calibration-status">—</p>
          <div class="ref-inline">
            <span>校准与水平面参考；安装位置改变后请重新校准。</span>
            <button id="clear-calibration" class="ref-link" type="button" data-testid="clear-calibration">清除校准</button>
          </div>

          <details class="settings-extra" id="settings-extra">
            <summary id="settings-extra-toggle" data-testid="settings-extra-toggle">离线数据、说明与关于</summary>
            <div class="ref-extra-body">
            <p class="ref-help">校准：把手机固定在支架或小桌板上，也可竖直握持/架设；平放或斜放时顶边朝向机头，竖直时屏幕朝向操作者。在机体水平时保持静止约 4–5.5 秒（先等待 1.5 秒，再采样 2.5 秒；样本稀疏时最多延长到 4 秒）。校准会记录当前安装姿态为基准并消除其俯仰/滚转偏差，不改变磁北，也不能修正磁干扰。</p>
              <p id="sensor-status" class="ref-hint"></p>

              <h3>离线数据</h3>
              <p id="geo-status" class="ref-status" data-testid="geo-status">—</p>
              <p class="ref-help">应用启动和飞行中不依赖网络。内置 EGM96 与全球 5′ DEM；可在家中联网下载约 60 km 范围的精细地形（z11），下载后同样完全离线。只有下载按钮会联网。</p>
              <div class="coord-grid">
                <label for="terrain-lat">中心纬度（可选）<input id="terrain-lat" type="number" inputmode="decimal" min="-90" max="90" step="0.0001" placeholder="留空用当前 GPS" autocomplete="off" data-testid="terrain-lat" /></label>
                <label for="terrain-lon">中心经度（可选）<input id="terrain-lon" type="number" inputmode="decimal" min="-180" max="180" step="0.0001" placeholder="留空用当前 GPS" autocomplete="off" data-testid="terrain-lon" /></label>
              </div>
              <p class="ref-hint">航路准备：可输入沿线坐标，每隔约 50 km 下载一块；留空则使用当前 GPS 位置。下载完成后飞行中不再需要网络。</p>
              <div class="ref-extra-buttons">
                <button id="download-terrain" class="ref-btn ref-btn-small" type="button" data-testid="download-terrain">下载精细地形（约 60 km）</button>
                <button id="clear-terrain" class="ref-btn ref-btn-small" type="button" data-testid="clear-terrain">清除精细地形</button>
              </div>
              <progress id="terrain-progress" class="terrain-progress" max="100" value="0" hidden></progress>
              <p id="terrain-status" class="ref-status" role="status" data-testid="terrain-status">—</p>

              <h3>说明</h3>
              <p class="ref-help">ALT高度只驱动选择高度；LS开关控制实时模式合成 3° G/S 菱形/黄色引导条、白色刻度点与导航信息块的显隐（没有真实 LOC/航道指针），手动配置的值本身不因开关改变；距离在实时模式按 GPS 地速递减并标为 EST。实时模式不接入真实 AP/FD/A-THR/ILS；FMA 方式（含低高度 LAND/FLARE/ROLL OUT）、FD 绿杆、目标速度与合成 G/S 仅为传感器推断的外观，MAN TOGA、1 FD 2、A/THR、LAND/FLARE 等不代表实际系统状态，也不输出 LOC/CAT/AP。</p>
              <p class="ref-help">GPWS 外放控制全部音频，关闭立即停止且不补播；首次播放需要一次点按解锁。实时高度喊话和 PULL UP 使用内置粗 DEM（RA COARSE）或精细地形（RA FINE），是简化非认证包线，粗 DEM 可能误报或漏报。</p>
              <p class="ref-hint" id="audio-state-note" data-testid="audio-state-note"></p>

              <h3>关于</h3>
              <p class="ref-help">GPS-A320PFD 是 GPS 与设备姿态传感器驱动的离线 Web/PWA 演示项目，不是认证飞行仪表，不得用于真实飞行操纵、导航或进近决策。实时 FMA/FD/目标速度与速度带参考标记都是非认证推断；内部程序演示是本地模拟，也不是经认证的 A320 逻辑。</p>
              <p class="ref-help">作者：<strong>${escapeHtml(APP_AUTHOR)}</strong>。数据来源与署名：EGM96（NASA GSFC / NGA）、Mapzen / AWS Terrain Tiles（Terrarium 及各上游 DEM）、Natural Earth / world-atlas / topojson-client、Noto Sans Mono（SIL OFL）。完整署名、许可与修改说明见离线文件 <a href="./licenses/THIRD_PARTY_NOTICES.txt" target="_blank" rel="noopener">第三方许可与来源</a>。</p>
            </div>
          </details>
          </div>

          <div id="settings-page-more" class="settings-page" data-settings-page="more" hidden>
            <h2 class="settings-more-title" tabindex="-1">更多设置</h2>
            <div class="ref-rows">
              <div class="ref-row ref-vspeed-row">
                <label for="setting-v1">V1速度：</label>
                <input id="setting-v1" name="v1Kt" type="number" inputmode="numeric" min="60" max="250" step="1" autocomplete="off" aria-label="V1 速度（节）" data-testid="setting-v1" />
                <span class="ref-unit">kt</span>
              </div>
              <p class="ref-error" id="err-v1Kt" data-testid="err-v1Kt"></p>

              <div class="ref-row ref-vspeed-row">
                <label for="setting-vr">Vr速度：</label>
                <input id="setting-vr" name="vrKt" type="number" inputmode="numeric" min="60" max="250" step="1" autocomplete="off" aria-label="Vr 速度（节）" data-testid="setting-vr" />
                <span class="ref-unit">kt</span>
              </div>
              <p class="ref-error" id="err-vrKt" data-testid="err-vrKt"></p>

              <div class="ref-row ref-vspeed-row">
                <label for="setting-v2">V2速度：</label>
                <input id="setting-v2" name="v2Kt" type="number" inputmode="numeric" min="60" max="250" step="1" autocomplete="off" aria-label="V2 速度（节）" data-testid="setting-v2" />
                <span class="ref-unit">kt</span>
              </div>
              <p class="ref-error" id="err-v2Kt" data-testid="err-v2Kt"></p>

              <div class="ref-row ref-row-qnh">
                <label for="setting-qnh">QNH气压：</label>
                <span class="ref-qnh">
                  <span class="ref-qnh-field">
                    <input id="setting-qnh" name="qnhHpa" type="number" inputmode="decimal" min="850" max="1100" step="1" autocomplete="off" aria-label="QNH 气压（hPa）" data-testid="setting-qnh" />
                    <button id="qnh-unit-toggle" class="ref-qnh-toggle" type="button" data-testid="qnh-unit-toggle" aria-label="切换 QNH 单位"><span>切换</span><span>单位</span></button>
                  </span>
                  <span id="qnh-unit-label" class="ref-unit ref-qnh-unit" data-testid="qnh-unit-label">hPa</span>
                </span>
              </div>
              <p class="ref-error" id="err-qnhHpa" data-testid="err-qnhHpa"></p>
              <p class="ref-error" id="err-qnhUnit" data-testid="err-qnhUnit"></p>

              <div class="ref-row">
                <label for="setting-qnh-std">QNH STD</label>
                <label class="ref-switch" aria-label="QNH 标准气压开关">
                  <input id="setting-qnh-std" name="qnhStd" type="checkbox" role="switch" data-testid="setting-qnh-std" />
                  <span class="ref-switch-track" aria-hidden="true">
                    <span class="ref-switch-on">on</span>
                    <span class="ref-switch-off">off</span>
                    <span class="ref-switch-thumb"></span>
                  </span>
                </label>
              </div>

              <div class="ref-row">
                <label for="setting-gpws">GPWS外放</label>
                <label class="ref-switch" aria-label="GPWS 外放开关">
                  <input id="setting-gpws" name="gpwsEnabled" type="checkbox" role="switch" data-testid="setting-gpws" />
                  <span class="ref-switch-track" aria-hidden="true">
                    <span class="ref-switch-on">on</span>
                    <span class="ref-switch-off">off</span>
                    <span class="ref-switch-thumb"></span>
                  </span>
                </label>
              </div>
            </div>

            <div class="ref-buttons settings-more-buttons">
              <button id="settings-back" class="ref-btn" type="button" data-testid="settings-back">返回</button>
              <a id="github-link" class="ref-btn ref-btn-link" href="https://github.com/DTKMmetro/GPS-A320PFD" target="_blank" rel="noopener noreferrer" data-testid="github-link" aria-label="在 GitHub 打开 GPS-A320PFD 仓库">github</a>
              <button id="reset-defaults" class="ref-btn" type="button" data-testid="reset-defaults">恢复默认</button>
            </div>
          </div>
        </form>
      </section>
    </div>
  </div>

  <div id="update-banner" class="update-banner" hidden role="status">
    <span>新版本已下载，准备好后可重新加载。</span>
    <button id="update-reload" class="btn btn-small" type="button">重新加载</button>
  </div>
  <div id="toast-region" class="toast-region" aria-live="polite" aria-atomic="false"></div>
`;

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as T;
}

// ------------------------------------------------------------------ controls
const appShell = byId<HTMLDivElement>('app-shell');
const modeChip = byId<HTMLSpanElement>('mode-chip');
const menuButton = byId<HTMLButtonElement>('menu-button');
const audioUnlockButton = byId<HTMLButtonElement>('audio-unlock');
const modeToggleButton = byId<HTMLButtonElement>('mode-toggle');
const demoExitButton = byId<HTMLButtonElement>('demo-exit');
const demoBanner = byId<HTMLDivElement>('demo-banner');
const demoConsole = byId<HTMLDivElement>('demo-console');
const pfdHost = byId<HTMLDivElement>('pfd-host');
const pfdReadouts = byId<HTMLDivElement>('pfd-readouts');
const dataStatus = byId<HTMLParagraphElement>('data-status');
const demoPhase = byId<HTMLElement>('demo-phase');
const demoStep = byId<HTMLSpanElement>('demo-step');
const demoPrompt = byId<HTMLParagraphElement>('demo-prompt');
const demoActions = byId<HTMLDivElement>('demo-actions');
const demoLog = byId<HTMLOListElement>('demo-log');
const demoPlay = byId<HTMLButtonElement>('demo-play');
const demoStepOnce = byId<HTMLButtonElement>('demo-step-once');
const demoReset = byId<HTMLButtonElement>('demo-reset');
const demoSpeed = byId<HTMLSelectElement>('demo-speed');
const mapHost = byId<HTMLDivElement>('map-host');
const mapStatus = byId<HTMLParagraphElement>('map-status');
const mapCoords = byId<HTMLDivElement>('map-coords');
const diagSource = byId<HTMLElement>('diag-source');
const diagSourceDetail = byId<HTMLParagraphElement>('diag-source-detail');
const diagGps = byId<HTMLParagraphElement>('diag-gps');
const diagHeight = byId<HTMLParagraphElement>('diag-height');
const diagRa = byId<HTMLParagraphElement>('diag-ra');
const diagAtt = byId<HTMLParagraphElement>('diag-att');
const diagConnection = byId<HTMLElement>('diag-connection');
const diagOffline = byId<HTMLParagraphElement>('diag-offline');
const drawer = byId<HTMLDivElement>('settings-drawer');
const drawerPanel = drawer.querySelector<HTMLElement>('.drawer-panel')!;
const settingsClose = byId<HTMLButtonElement>('settings-close');
const settingsForm = byId<HTMLFormElement>('settings-form');
const settingsSaveNote = byId<HTMLDivElement>('settings-save-note');
const altInput = byId<HTMLInputElement>('setting-alt');
const lsInput = byId<HTMLInputElement>('setting-ls');
const icaoInput = byId<HTMLInputElement>('setting-icao');
const freqInput = byId<HTMLInputElement>('setting-freq');
const distInput = byId<HTMLInputElement>('setting-distance');
const nearestAirportButton = byId<HTMLButtonElement>('setting-nearest');
const gpwsInput = byId<HTMLInputElement>('setting-gpws');
const v1Input = byId<HTMLInputElement>('setting-v1');
const vrInput = byId<HTMLInputElement>('setting-vr');
const v2Input = byId<HTMLInputElement>('setting-v2');
const qnhInput = byId<HTMLInputElement>('setting-qnh');
const qnhUnitToggle = byId<HTMLButtonElement>('qnh-unit-toggle');
const qnhUnitLabel = byId<HTMLSpanElement>('qnh-unit-label');
const qnhStdInput = byId<HTMLInputElement>('setting-qnh-std');
const settingsMainPage = byId<HTMLDivElement>('settings-page-main');
const settingsMorePage = byId<HTMLDivElement>('settings-page-more');
const settingsMoreButton = byId<HTMLButtonElement>('settings-more');
const settingsBackButton = byId<HTMLButtonElement>('settings-back');
const moreSettingsTitle = settingsMorePage.querySelector<HTMLElement>('.settings-more-title')!;
const fieldErrorIds: Record<string, string> = {
  selectedAltitudeFt: 'err-selectedAltitudeFt',
  destinationIcao: 'err-destinationIcao',
  lsFrequencyMhz: 'err-lsFrequencyMhz',
  distanceNm: 'err-distanceNm',
  v1Kt: 'err-v1Kt',
  vrKt: 'err-vrKt',
  v2Kt: 'err-v2Kt',
  qnhHpa: 'err-qnhHpa',
  qnhUnit: 'err-qnhUnit',
};
const fieldsForError: Record<string, HTMLInputElement> = {
  selectedAltitudeFt: altInput,
  destinationIcao: icaoInput,
  lsFrequencyMhz: freqInput,
  distanceNm: distInput,
  v1Kt: v1Input,
  vrKt: vrInput,
  v2Kt: v2Input,
  qnhHpa: qnhInput,
};
const calibrateButton = byId<HTMLButtonElement>('calibrate-button');
const clearCalibrationButton = byId<HTMLButtonElement>('clear-calibration');
const resetDefaultsButton = byId<HTMLButtonElement>('reset-defaults');
const calibrationStatus = byId<HTMLParagraphElement>('calibration-status');
const sensorStatus = byId<HTMLParagraphElement>('sensor-status');
const geoStatus = byId<HTMLParagraphElement>('geo-status');
const downloadTerrainButton = byId<HTMLButtonElement>('download-terrain');
const clearTerrainButton = byId<HTMLButtonElement>('clear-terrain');
const terrainLatInput = byId<HTMLInputElement>('terrain-lat');
const terrainLonInput = byId<HTMLInputElement>('terrain-lon');
const terrainProgress = byId<HTMLProgressElement>('terrain-progress');
const terrainStatus = byId<HTMLParagraphElement>('terrain-status');
const updateBanner = byId<HTMLDivElement>('update-banner');
const updateReloadButton = byId<HTMLButtonElement>('update-reload');
const toastRegion = byId<HTMLDivElement>('toast-region');

// -------------------------------------------------------------------- state
const params = new URLSearchParams(window.location.search);
let settings: AppSettings = loadStoredSettings(storageOrNull());
if (!storageOrNull()?.getItem(SETTINGS_STORAGE_KEY)) settings = { ...DEFAULT_SETTINGS };
let calibration: CalibrationData | null = loadCalibration();
let runtimeDistanceNm = settings.distanceNm;
const liveDistanceCounter = new DistanceCounter(runtimeDistanceNm);
  // The A320 procedure state machine is an internal fixture, not product
  // functionality.  Only WebDriver automation can mount it for the reference
  // layout test; a normal browser opening ?demo=1 still gets the real page.
  const automationFixture = params.get('demo') === '1' && navigator.webdriver === true;
  let mode: 'live' | 'demo' = automationFixture ? 'demo' : 'live';
let lastSnapshot: PfdState = emptyPfd(mode);
let latestGpsFix: GpsFix | null = null;
let gpsErrorMessage: string | null = null;
let airportPoints: readonly AirportPoint[] | null = null;
let airportLoadPromise: Promise<readonly AirportPoint[]> | null = null;
let nearestAirportBusy = false;
let geoModel: GeoModel | null = null;
let geoError: string | null = null;
let finePack: FineTerrainPack | null = null;
let finePackError: string | null = null;
let finePackUsage: FinePackUsage | null = null;
let terrainDownloading = false;
let calibrating = false;
let calibrationBusyText = '';
let sensorMessage: string | null = null;
let audioManager: AudioManager | null = null;
let audioLastState: AudioManagerState | null = null;
let offlineMap: OfflineMap | null = null;
let mapError: string | null = null;
let scenario: A320Scenario | null = null;
let scenarioRunning = false;
let scenarioPlayback = 1;
let demoComplete = false;
let scenarioWasRunningBeforeHidden = false;
let terrainSavePending = false;
let updateSW: ((reloadPage?: boolean) => Promise<void>) | null = null;
let swStatus = '离线缓存准备中';
let demoHeading = 0;
let lastMapPositionKey = '';
let lastDemoMapKey = '';
/** Map position/heading updates are capped to 1 Hz; map repaints are costly. */
const MAP_MIN_RENDER_INTERVAL_MS = 1000;
let lastMapRenderAtMs = 0;
let lastDiagnosticsRefreshMs = 0;
let lastDiagnosticsMode: PfdState['mode'] | null = null;
let lastFrameTs: number | null = null;
let lastRenderTs = 0;
let lastDistancePersistMs = 0;
// The live distance counter changes continuously but is persisted at most once
// per 5 s.  Remember an unsaved change so the final value is flushed even when
// the counter stops changing (in particular when it reaches exactly zero).
let distanceDirty = false;
let lastGpsUiUpdateMs = 0;
let hasUnlockedAudio = false;
let previousFocus: HTMLElement | null = null;
let toastTimer: number | null = null;

const pfdRenderer = new PfdRenderer(pfdHost);
const liveHeadingDisplay = new HeadingDisplayQuantizer();
const livePipeline = new LivePfdPipeline();
livePipeline.setSettings({ ...settings, distanceNm: runtimeDistanceNm });
livePipeline.setCalibration(calibration);

function loadCalibration(): CalibrationData | null {
  const storage = storageOrNull();
  if (!storage) return null;
  try {
    const raw = storage.getItem(CALIBRATION_STORAGE_KEY);
    if (!raw) return null;
    return sanitizeCalibration(JSON.parse(raw));
  } catch {
    return null;
  }
}

function persistCalibration(): void {
  const storage = storageOrNull();
  if (!storage) return;
  try {
    if (calibration) storage.setItem(CALIBRATION_STORAGE_KEY, JSON.stringify(calibration));
    else storage.removeItem(CALIBRATION_STORAGE_KEY);
    storage.setItem(STORAGE_VERSION_KEY, '1');
  } catch {
    // Storage can be unavailable in private mode; calibration still applies
    // for this session.
  }
}

function effectiveSettings(): AppSettings {
  return { ...settings, distanceNm: runtimeDistanceNm };
}

function persistSettings(): boolean {
  const storage = storageOrNull();
  if (!storage) return false;
  settings.distanceNm = runtimeDistanceNm;
  const saved = saveSettings(storage, settings);
  if (saved) distanceDirty = false;
  return saved;
}

function scheduleSettingsPersist(): void {
  if (terrainSavePending) return;
  terrainSavePending = true;
  window.setTimeout(() => {
    terrainSavePending = false;
    persistSettings();
  }, 1500);
}

function showToast(message: string, tone: 'info' | 'ok' | 'error' = 'info'): void {
  const node = document.createElement('div');
  node.className = `toast toast-${tone}`;
  node.textContent = message;
  toastRegion.appendChild(node);
  while (toastRegion.children.length > 3) toastRegion.firstElementChild?.remove();
  window.setTimeout(() => node.classList.add('toast-out'), 4200);
  window.setTimeout(() => node.remove(), 4800);
}

function setBusyButton(button: HTMLButtonElement, busy: boolean, busyLabel: string, idleLabel: string): void {
  button.disabled = busy;
  button.textContent = busy ? busyLabel : idleLabel;
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
}

// ------------------------------------------------------------ core pipeline
function updateLivePipelineSettings(): void {
  livePipeline.setSettings(effectiveSettings());
}

function applyGpsFix(fix: GpsFix): void {
  latestGpsFix = fix;
  gpsErrorMessage = null;
  livePipeline.pushGps(fix);
  gpsSourceLastFixAt = Date.now();
  refreshGeoUi();
  refreshMapFromLive(Date.now());
  refreshSettingsDerivedUi();
}

let gpsSourceLastFixAt: number | null = null;
let gpsSource = new BrowserGpsSource();
let orientationSource = new BrowserOrientationSource();

function startSources(): void {
  if (gpsSource.supported) {
    gpsSource.start({
      onFix: applyGpsFix,
      onError: (message) => {
        gpsErrorMessage = message;
        livePipeline.setGpsError(message);
      },
    });
  } else {
    gpsErrorMessage = '此浏览器不支持 GPS 定位';
    livePipeline.setGpsError(gpsErrorMessage);
  }

  if (orientationSource.supported) {
    orientationSource.start();
    orientationSource.subscribe((sample) => {
      livePipeline.pushOrientation(sample);
      refreshSensorStatus();
    });
  } else {
    sensorMessage = '此设备/浏览器未提供方向传感器，无法进行水平面校准。';
  }
}

// ------------------------------------------------------------------ geodata
async function initGeo(): Promise<void> {
  try {
    geoModel = await loadGeoModel({ verifyChecksums: true });
    livePipeline.setGeo({
      altimetry(ellipsoidM: number, lat: number, lon: number) {
        return geoModel ? geoModel.altimetry(ellipsoidM, lat, lon, finePack) : null;
      },
    });
    geoError = null;
  } catch (error) {
    geoError = error instanceof Error ? error.message : '无法加载离线地学数据';
    geoModel = null;
    livePipeline.setGeo(null);
  }
  refreshGeoUi();

  try {
    finePack = new FineTerrainPack();
    await finePack.init();
    finePackUsage = finePack.getUsage();
    finePackError = null;
  } catch (error) {
    finePack = null;
    finePackUsage = null;
    finePackError = error instanceof Error ? error.message : '无法读取精细地形包';
  }
  refreshGeoUi();
}

function refreshGeoUi(): void {
  if (geoStatus) {
    if (geoModel) {
      geoStatus.textContent = '基础地学数据已就绪：EGM96 15′ 大地水准面 + 全球 5′ DEM（gzip，随应用离线内置）。';
    } else if (geoError) {
      geoStatus.textContent = `基础地学数据加载失败：${geoError}`;
    } else {
      geoStatus.textContent = '正在加载本地基础地学数据…';
    }
  }
  if (!terrainStatus) return;
  if (terrainDownloading) return;
  if (!finePack || !finePackUsage) {
    terrainStatus.textContent = finePackError ? `精细地形包不可用：${finePackError}` : '精细地形包正在初始化…';
  } else {
    const covered = latestGpsFix ? finePack.hasCoverage(latestGpsFix.latitude, latestGpsFix.longitude) : false;
    terrainStatus.textContent = finePackUsage.tileCount > 0
      ? `已保存 ${finePackUsage.tileCount} 个精细瓦片${covered ? '，当前位置有精细覆盖' : '，当前位置暂无精细覆盖'}。`
      : '尚未下载精细地形；实时 AGL 使用内置 5′ DEM，自动高度喊话与 PULL UP 基于该粗估计（可能误报或漏报）。';
  }
  if (downloadTerrainButton) {
    downloadTerrainButton.disabled = terrainDownloading || !finePack || !geoModel;
    downloadTerrainButton.title = '下载约 60 km 范围的 z11 地形；可使用当前 GPS 位置或上方输入的中心坐标';
  }
  if (clearTerrainButton) clearTerrainButton.disabled = terrainDownloading || !finePack || !finePackUsage || finePackUsage.tileCount === 0;
}

async function downloadTerrain(): Promise<void> {
  if (terrainDownloading || !finePack) return;
  if (!geoModel) {
    showToast('基础地学数据尚未加载完成，请稍后重试。', 'error');
    return;
  }
  let centerLat: number;
  let centerLon: number;
  const manualLatRaw = terrainLatInput.value.trim();
  const manualLonRaw = terrainLonInput.value.trim();
  if (manualLatRaw !== '' || manualLonRaw !== '') {
    centerLat = Number(manualLatRaw);
    centerLon = Number(manualLonRaw);
    if (
      manualLatRaw === '' ||
      manualLonRaw === '' ||
      !Number.isFinite(centerLat) ||
      !Number.isFinite(centerLon) ||
      centerLat < -90 ||
      centerLat > 90 ||
      centerLon < -180 ||
      centerLon > 180
    ) {
      terrainStatus.textContent = '无法下载：请输入完整的中心纬度（-90～90）和经度（-180～180），或都留空使用当前 GPS。';
      showToast('地形下载坐标无效。', 'error');
      return;
    }
  } else if (latestGpsFix) {
    centerLat = latestGpsFix.latitude;
    centerLon = latestGpsFix.longitude;
  } else {
    terrainStatus.textContent = '无法下载：尚无有效 GPS 位置。请输入中心经纬度，或先获得一次 GPS 定位。';
    showToast('需要 GPS 位置或手动中心坐标。', 'error');
    return;
  }
  if (!finePack.isLoaded) {
    try {
      await finePack.init();
    } catch (error) {
      finePackError = error instanceof Error ? error.message : '精细地形包存储不可用';
      refreshGeoUi();
      showToast(finePackError, 'error');
      return;
    }
  }
  terrainDownloading = true;
  terrainProgress.hidden = false;
  terrainProgress.value = 0;
  terrainStatus.textContent = `准备下载中心 ${centerLat.toFixed(4)}°, ${centerLon.toFixed(4)}° 的精细地形…`;
  refreshGeoUi();
  try {
    const summary = await finePack.downloadAround(centerLat, centerLon, TERRAIN_RADIUS_KM, {
      zoom: DEFAULT_FINE_ZOOM,
      maxTiles: TERRAIN_MAX_TILES,
      onProgress: (progress) => {
        const percent = progress.total > 0 ? (progress.completed / progress.total) * 100 : 0;
        terrainProgress.value = Math.max(0, Math.min(100, percent));
        if (progress.phase === 'fetching') {
          terrainStatus.textContent = `正在下载并解码地形瓦片：${progress.completed}/${progress.total}（复用 ${progress.reused}，下载 ${progress.downloaded}）`;
        } else if (progress.phase === 'saving') {
          terrainStatus.textContent = '正在写入本地离线存储…';
        } else if (progress.phase === 'error' && progress.error) {
          terrainStatus.textContent = `下载失败：${progress.error}`;
        }
      },
    });
    finePackUsage = finePack.getUsage();
    terrainProgress.value = 100;
    terrainStatus.textContent = `下载完成：获取 ${summary.downloaded} 个瓦片，复用 ${summary.reused} 个，共请求 ${summary.requested} 个。现在可断网使用该范围的精细 AGL。`;
    showToast('精细地形已保存，可离线使用。', 'ok');
  } catch (error) {
    finePackUsage = finePack.getUsage();
    const message = error instanceof Error ? error.message : '下载地形失败';
    terrainStatus.textContent = `下载失败：${message}。已保存的其他瓦片不受影响。`;
    showToast('精细地形下载失败，请检查网络后重试。', 'error');
  } finally {
    terrainDownloading = false;
    refreshGeoUi();
  }
}

async function clearTerrain(): Promise<void> {
  if (terrainDownloading || !finePack) return;
  try {
    await finePack.clear();
    finePackUsage = finePack.getUsage();
    terrainProgress.hidden = true;
    terrainStatus.textContent = '精细地形包已清除；实时 AGL 回到内置 5′ DEM 粗估计。';
    showToast('精细地形包已清除。', 'ok');
  } catch (error) {
    terrainStatus.textContent = `清除失败：${error instanceof Error ? error.message : '未知错误'}`;
  }
  refreshGeoUi();
}

// --------------------------------------------------------------------- audio
function currentAudioManager(): AudioManager | null {
  if (audioManager) return audioManager;
  try {
    audioManager = new AudioManager({
      enabled: settings.gpwsEnabled,
      onStateChange: (state) => {
        audioLastState = state;
        refreshAudioUi();
      },
    });
  } catch (error) {
    audioManager = null;
    showToast(error instanceof Error ? error.message : '无法初始化音频。', 'error');
  }
  return audioManager;
}

function refreshAudioUi(stateOverride?: AudioManagerState | null): void {
  const state = stateOverride === undefined ? (audioManager ? audioManager.getState() : audioLastState) : stateOverride;
  if (state) audioLastState = state;
  if (!audioUnlockButton) return;
  if (!audioManager) {
    audioUnlockButton.textContent = '语音不可用';
    audioUnlockButton.disabled = true;
  } else if (!settings.gpwsEnabled) {
    audioUnlockButton.textContent = '语音已关闭';
    audioUnlockButton.disabled = true;
    audioUnlockButton.title = '在设置中打开 GPWS 外放';
  } else if (state?.unlocked) {
    audioUnlockButton.textContent = '语音已启用';
    audioUnlockButton.disabled = false;
    audioUnlockButton.title = '点击可测试音频输出';
  } else {
    audioUnlockButton.textContent = '启用语音';
    audioUnlockButton.disabled = false;
    audioUnlockButton.title = '首次播放需要用户点按';
  }
  const note = document.getElementById('audio-state-note');
  if (note && state) {
    note.textContent = state.lastError
      ? `音频状态：${state.lastError}`
      : state.unlocked
        ? `音频已解锁，当前 ${state.active ? state.active.cue : '无告警播放'}，队列 ${state.pending.length} 条。`
        : '音频尚未解锁；首次点按页面或“启用语音”后生效。';
  }
}

function feedCue(cue: AudioCue): void {
  if (!settings.gpwsEnabled || !audioManager) return;
  try {
    audioManager.enqueue(cue.id, { text: cue.text });
  } catch {
    // Audio failures must never break the PFD loop.
  }
}

async function unlockAudio(): Promise<void> {
  const manager = currentAudioManager();
  if (!manager) return;
  try {
    const unlocked = await manager.unlock();
    hasUnlockedAudio = unlocked;
  } catch {
    hasUnlockedAudio = false;
  }
  refreshAudioUi(manager.getState());
}

function handleFirstGesture(): void {
  if (hasUnlockedAudio) return;
  void unlockAudio();
}

// ---------------------------------------------------------------- map + demo
function mapPositionFromFix(fix: GpsFix, headingDeg: number | null) {
  return {
    latitude: fix.latitude,
    longitude: fix.longitude,
    accuracyM: fix.accuracyM,
    trackDeg: fix.trackDeg,
    headingDeg: headingDeg ?? fix.trackDeg,
  };
}

function initOfflineMap(): void {
  try {
  offlineMap = new OfflineMap(mapHost, {
    infoHost: byId<HTMLElement>('map-info-bottom'),
  });
    mapError = null;
  } catch (error) {
    mapError = error instanceof Error ? error.message : '地图初始化失败';
  }
  if (mapError) {
    mapStatus.textContent = `离线地图不可用：${mapError}`;
  }
}

function demoSamplePosition() {
  return { latitude: DEMO_LAT, longitude: DEMO_LON, accuracyM: 25, trackDeg: null, headingDeg: null };
}

function setTextIfChanged(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function refreshMapFromLive(nowMs: number): void {
  if (mode !== 'live') return;
  const fresh = latestGpsFix && nowMs - latestGpsFix.timestampMs <= LIVE_STALE_MS;
  if (!fresh || !latestGpsFix) {
    lastMapPositionKey = '';
    lastMapRenderAtMs = 0;
    if (lastSnapshot.mode === 'live') {
      setTextIfChanged(
        mapStatus,
        latestGpsFix ? 'GPS 数据已过期，不更新地图位置。' : '等待 GPS 定位；离线底图仍可浏览。',
      );
    }
    return;
  }
  const heading = lastSnapshot.headingDeg ?? null;
  // Whole-degree arrows and a 250 ms cadence keep tiny compass changes from
  // turning into a full satellite/world repaint on every render frame.
  const roundedHeading = heading === null ? null : Math.round(wrap360(heading)) % 360;
  const roundedTrack =
    latestGpsFix.trackDeg === null ? null : Math.round(wrap360(latestGpsFix.trackDeg)) % 360;
  const key = `${latestGpsFix.latitude.toFixed(5)},${latestGpsFix.longitude.toFixed(5)},${latestGpsFix.accuracyM ?? ''},${roundedTrack ?? ''},${roundedHeading ?? ''}`;
  if (key !== lastMapPositionKey && nowMs - lastMapRenderAtMs >= MAP_MIN_RENDER_INTERVAL_MS) {
    lastMapPositionKey = key;
    lastMapRenderAtMs = nowMs;
    offlineMap?.setPosition(
      mapPositionFromFix({ ...latestGpsFix, trackDeg: roundedTrack }, roundedHeading),
    );
  }
  setTextIfChanged(mapStatus, `实时 GPS · 最近更新 ${clockTime(latestGpsFix.timestampMs)}`);
  setTextIfChanged(mapCoords, `${latestGpsFix.latitude.toFixed(5)}°, ${latestGpsFix.longitude.toFixed(5)}°`);
}

function refreshMapForDemo(state: PfdState, nowMs = Date.now()): void {
  if (mode !== 'demo') return;
  const heading = Math.round(wrap360(state.headingDeg ?? 0)) % 360;
  const track = state.trackDeg === null ? null : Math.round(wrap360(state.trackDeg)) % 360;
  const key = `${heading}|${track ?? ''}`;
  if (key !== lastDemoMapKey && nowMs - lastMapRenderAtMs >= MAP_MIN_RENDER_INTERVAL_MS) {
    lastDemoMapKey = key;
    lastMapRenderAtMs = nowMs;
    offlineMap?.setPosition({
      latitude: DEMO_LAT,
      longitude: DEMO_LON,
      accuracyM: null,
      trackDeg: track,
      headingDeg: heading,
    });
  }
  setTextIfChanged(mapStatus, 'DEMO 程序演示 · 固定示例位置（非本机 GPS）');
  setTextIfChanged(mapCoords, `${DEMO_LAT.toFixed(5)}°, ${DEMO_LON.toFixed(5)}° · 固定示例`);
}

function ensureScenario(): A320Scenario {
  if (!scenario) {
    scenario = new A320Scenario({
      selectedAltitudeFt: settings.selectedAltitudeFt,
      lsEnabled: settings.lsEnabled,
      ident: settings.destinationIcao,
      frequencyMhz: settings.lsFrequencyMhz,
      distanceNm: runtimeDistanceNm,
      autoLand: true,
    });
  }
  return scenario;
}

function setDemoUiVisible(visible: boolean): void {
  demoBanner.hidden = !visible;
  demoConsole.hidden = !visible;
}

function enterDemoMode(): void {
  mode = 'demo';
  audioManager?.stopAll();
  setDemoUiVisible(true);
  demoBanner.hidden = false;
  demoConsole.hidden = false;
  const engine = ensureScenario();
  engine.configure({
    selectedAltitudeFt: settings.selectedAltitudeFt,
    lsEnabled: settings.lsEnabled,
    ident: settings.destinationIcao,
    frequencyMhz: settings.lsFrequencyMhz,
    distanceNm: runtimeDistanceNm,
  });
  scenarioRunning = true;
  demoComplete = false;
  engine.setRunning(true);
  lastDemoMapKey = '';
  lastMapRenderAtMs = 0;
  mapCoords.textContent = `${DEMO_LAT.toFixed(5)}°, ${DEMO_LON.toFixed(5)}° · 固定示例`;
  refreshModeUi();
  lastRenderTs = 0;
  void unlockAudio();
}

function exitDemoMode(): void {
  mode = 'live';
  scenarioRunning = false;
  scenarioWasRunningBeforeHidden = false;
  if (scenario) {
    scenario.setRunning(false);
    scenario.drainCues();
    scenario = null;
  }
  audioManager?.stopAll();
  livePipeline.resetTransient();
  setDemoUiVisible(false);
  demoComplete = false;
  liveDistanceCounter.reset(runtimeDistanceNm);
  lastMapPositionKey = '';
  lastMapRenderAtMs = 0;
  refreshModeUi();
  refreshMapFromLive(Date.now());
  lastRenderTs = 0;
}

function toggleMode(): void {
  if (mode === 'live') enterDemoMode();
  else exitDemoMode();
}

function refreshModeUi(): void {
  const demo = mode === 'demo';
  modeChip.textContent = demo ? 'DEMO 程序演示' : '实时 GPS';
  modeChip.classList.toggle('demo', demo);
  modeToggleButton.textContent = demo ? '返回实时 GPS' : '进入 A320 程序演示';
  modeToggleButton.setAttribute('aria-pressed', demo ? 'true' : 'false');
  dataStatus.textContent = demo ? '程序演示 · 本地模拟数据' : '实时 GPS + 设备姿态';
  setDemoUiVisible(demo);
  refreshAudioUi();
}

function configureScenarioFromSettings(changedField?: keyof AppSettings): void {
  if (!scenario) return;
  const patch: Record<string, unknown> = {};
  if (!changedField || changedField === 'selectedAltitudeFt') patch.selectedAltitudeFt = settings.selectedAltitudeFt;
  if (!changedField || changedField === 'lsEnabled') patch.lsEnabled = settings.lsEnabled;
  if (!changedField || changedField === 'destinationIcao') patch.ident = settings.destinationIcao;
  if (!changedField || changedField === 'lsFrequencyMhz') patch.frequencyMhz = settings.lsFrequencyMhz;
  if (!changedField || changedField === 'distanceNm') patch.distanceNm = runtimeDistanceNm;
  try {
    scenario.configure(patch);
  } catch (error) {
    showToast(error instanceof Error ? error.message : '无法更新演示配置。', 'error');
  }
}

const SCENARIO_STEPS = 32;

function setScenarioRunning(running: boolean): void {
  if (demoComplete && running) return;
  scenarioRunning = running;
  scenario?.setRunning(running);
  demoPlay.textContent = running ? '暂停' : '继续';
  demoPlay.setAttribute('aria-pressed', running ? 'true' : 'false');
  demoStepOnce.disabled = running || demoComplete;
  refreshDemoControls();
}

function refreshDemoControls(): void {
  if (mode !== 'demo') return;
  demoPlay.textContent = demoComplete ? '已完成' : scenarioRunning ? '暂停' : '继续';
  demoPlay.setAttribute('aria-pressed', scenarioRunning ? 'true' : 'false');
  demoPlay.disabled = demoComplete;
  demoStepOnce.disabled = scenarioRunning || demoComplete;
  demoExitButton.disabled = false;
}

function dispatchScenarioAction(action: ScenarioActionId): void {
  const engine = scenario;
  if (!engine) return;
  try {
    if (action === 'reset') {
      resetScenario(scenarioRunning);
      return;
    }
    engine.dispatch(action);
    lastRenderTs = 0;
    void unlockAudio();
  } catch (error) {
    showToast(error instanceof Error ? error.message : '演示动作失败。', 'error');
  }
}

function stepScenario(): void {
  if (mode !== 'demo' || scenarioRunning || demoComplete || !scenario) return;
  scenario.setRunning(true);
  scenario.tick(0.5);
  scenario.setRunning(false);
  for (const cue of scenario.drainCues()) feedCue(cue);
  applySnapshot(scenario.snapshot());
  lastRenderTs = performance.now();
  void unlockAudio();
}

function resetScenario(autoPlay = false): void {
  if (!scenario) return;
  scenario.reset();
  demoComplete = false;
  scenarioRunning = autoPlay;
  scenario.setRunning(autoPlay);
  scenario.drainCues();
  lastDemoMapKey = '';
  lastMapRenderAtMs = 0;
  lastRenderTs = 0;
  refreshDemoControls();
}

function updateDemoUi(state: PfdState): void {
  const view = state.demo;
  if (!view) return;
  if (view.phaseId === 'complete') demoComplete = true;
  if (scenarioRunning && !view.running) scenarioRunning = false;
  demoPhase.textContent = view.phaseLabel || '—';
  demoStep.textContent = `步骤 ${view.step}/${view.stepCount || SCENARIO_STEPS} · 构型 ${view.flapConfig === null ? '—' : `FLAP ${view.flapConfig}`} · ${view.gearDown ? 'GEAR DOWN' : 'GEAR UP'}`;
  demoPrompt.textContent = view.prompt || '程序演示运行中…';
  demoLog.innerHTML = view.log
    .slice(-8)
    .map((entry) => `<li><span>${entry.step}</span> ${escapeHtml(entry.text)}</li>`)
    .join('');
  const actionsHtml = view.actions
    .map(
      (action) =>
        `<button type="button" class="btn btn-small action-button${action.active ? ' is-active' : ''}" data-action="${escapeHtml(action.id)}" ${action.enabled ? '' : 'disabled'} title="${escapeHtml(action.hint ?? '')}">${escapeHtml(action.label)}</button>`,
    )
    .join('');
  if (demoActions.dataset.html !== actionsHtml) {
    demoActions.dataset.html = actionsHtml;
    demoActions.innerHTML = actionsHtml;
  }
  refreshDemoControls();
}

// ----------------------------------------------------------------- settings
function refreshSettingsFormFromState(): void {
  altInput.value = formatSelectedAltitudeInput(settings.selectedAltitudeFt);
  lsInput.checked = settings.lsEnabled;
  icaoInput.value = settings.destinationIcao;
  freqInput.value = settings.lsFrequencyMhz.toFixed(2);
  distInput.value = runtimeDistanceNm.toFixed(1);
  gpwsInput.checked = settings.gpwsEnabled;
  v1Input.value = String(settings.v1Kt);
  vrInput.value = String(settings.vrKt);
  v2Input.value = String(settings.v2Kt);
  qnhStdInput.checked = settings.qnhStd;
  refreshQnhControls();
  clearAllFieldErrors();
}

function refreshQnhControls(): void {
  const unitLabel = settings.qnhUnit === 'inhg' ? 'inHg' : 'hPa';
  qnhUnitLabel.textContent = unitLabel;
  qnhInput.value = formatQnhInput(settings.qnhHpa, settings.qnhUnit);
  qnhInput.step = settings.qnhUnit === 'inhg' ? '0.01' : '1';
  qnhInput.min = settings.qnhUnit === 'inhg' ? '25.10' : '850';
  qnhInput.max = settings.qnhUnit === 'inhg' ? '32.48' : '1100';
  qnhInput.setAttribute('aria-label', `QNH 气压（${unitLabel}）`);
  // QNH STD is a stored reference preference; the QNH value stays editable so
  // the user can prepare a QNH even while STD is selected.
  qnhInput.disabled = false;
  qnhUnitToggle.disabled = false;
}

function clearAllFieldErrors(): void {
  for (const [field, errorId] of Object.entries(fieldErrorIds)) {
    const errorNode = document.getElementById(errorId);
    if (errorNode) errorNode.textContent = '';
    const input = fieldsForError[field];
    if (input) input.removeAttribute('aria-invalid');
  }
  settingsSaveNote.textContent = '修改通过校验后立即应用，并只保存在本机。';
  settingsSaveNote.classList.remove('error');
}

function showFieldErrors(errors: SettingsFieldErrors): void {
  clearAllFieldErrors();
  let first: HTMLInputElement | null = null;
  for (const [field, message] of Object.entries(errors)) {
    if (!message) continue;
    const errorId = fieldErrorIds[field];
    const errorNode = errorId ? document.getElementById(errorId) : null;
    if (errorNode) errorNode.textContent = message;
    const input = fieldsForError[field];
    if (input) {
      input.setAttribute('aria-invalid', 'true');
      if (!first) first = input;
    }
    settingsSaveNote.textContent = '有字段未通过校验，当前仍使用上一份有效设置。';
    settingsSaveNote.classList.add('error');
  }
  if (first) first.focus();
}

function readFormField(field: keyof AppSettings): unknown {
  switch (field) {
    case 'selectedAltitudeFt':
      return parseSelectedAltitudeInput(altInput.value);
    case 'lsEnabled':
      return lsInput.checked;
    case 'destinationIcao':
      return icaoInput.value;
    case 'lsFrequencyMhz':
      return freqInput.value === '' ? Number.NaN : Number(freqInput.value);
    case 'distanceNm':
      return distInput.value === '' ? Number.NaN : Number(distInput.value);
    case 'gpwsEnabled':
      return gpwsInput.checked;
    case 'v1Kt':
      return v1Input.value === '' ? Number.NaN : Number(v1Input.value);
    case 'vrKt':
      return vrInput.value === '' ? Number.NaN : Number(vrInput.value);
    case 'v2Kt':
      return v2Input.value === '' ? Number.NaN : Number(v2Input.value);
    case 'qnhHpa':
      return qnhInput.value === '' ? Number.NaN : qnhInputToHpa(Number(qnhInput.value), settings.qnhUnit);
    case 'qnhUnit':
      return settings.qnhUnit;
    case 'qnhStd':
      return qnhStdInput.checked;
  }
}

function readSettingsDraft(): Record<string, unknown> {
  return {
    selectedAltitudeFt: readFormField('selectedAltitudeFt'),
    lsEnabled: readFormField('lsEnabled'),
    destinationIcao: readFormField('destinationIcao'),
    lsFrequencyMhz: readFormField('lsFrequencyMhz'),
    distanceNm: readFormField('distanceNm'),
    gpwsEnabled: readFormField('gpwsEnabled'),
    v1Kt: readFormField('v1Kt'),
    vrKt: readFormField('vrKt'),
    v2Kt: readFormField('v2Kt'),
    qnhHpa: readFormField('qnhHpa'),
    qnhUnit: readFormField('qnhUnit'),
    qnhStd: readFormField('qnhStd'),
  };
}

function applyFormField(field: keyof AppSettings): boolean {
  // Validate the whole visible form so an invalid sibling field cannot be
  // silently ignored.  A transaction is applied only when every field is
  // valid; distance is only reset when the distance field itself was edited.
  const validation = validateSettings(readSettingsDraft());
  showFieldErrors(validation.errors);
  if (!validation.ok || !validation.value) return false;
  const value = validation.value;
  const previous = settings;
  if (field === 'distanceNm') {
    runtimeDistanceNm = value.distanceNm;
    liveDistanceCounter.reset(runtimeDistanceNm);
    distInput.value = runtimeDistanceNm.toFixed(1);
  }
  settings = { ...value, distanceNm: runtimeDistanceNm };
  // Show normalised values without moving the caret for text fields.
  if (field === 'selectedAltitudeFt') altInput.value = formatSelectedAltitudeInput(settings.selectedAltitudeFt);
  if (field === 'destinationIcao') icaoInput.value = settings.destinationIcao;
  if (field === 'lsFrequencyMhz') freqInput.value = settings.lsFrequencyMhz.toFixed(2);
  if (field === 'v1Kt') v1Input.value = String(settings.v1Kt);
  if (field === 'vrKt') vrInput.value = String(settings.vrKt);
  if (field === 'v2Kt') v2Input.value = String(settings.v2Kt);
  if (field === 'qnhHpa' || field === 'qnhStd') refreshQnhControls();
  lsInput.checked = settings.lsEnabled;
  gpwsInput.checked = settings.gpwsEnabled;
  qnhStdInput.checked = settings.qnhStd;

  persistSettings();
  updateLivePipelineSettings();
  configureScenarioFromSettings(field);
  if (field === 'gpwsEnabled' && previous.gpwsEnabled !== settings.gpwsEnabled) {
    audioManager?.setEnabled(settings.gpwsEnabled);
    if (settings.gpwsEnabled) {
      void unlockAudio();
    } else {
      audioManager?.stopAll();
    }
  }
  if (field === 'lsEnabled' && previous.lsEnabled !== settings.lsEnabled) {
    refreshGeoUi();
  }
  refreshAudioUi();
  return true;
}

function applyAllFormFields(showSuccessToast = true): boolean {
  const validation = validateSettings(readSettingsDraft());
  if (!validation.ok || !validation.value) {
    showFieldErrors(validation.errors);
    return false;
  }
  const value = validation.value;
  const distanceChanged = Math.abs(value.distanceNm - runtimeDistanceNm) > 0.049;
  runtimeDistanceNm = value.distanceNm;
  if (distanceChanged) {
    liveDistanceCounter.reset(runtimeDistanceNm);
  }
  settings = { ...value, distanceNm: runtimeDistanceNm };
  persistSettings();
  updateLivePipelineSettings();
  configureScenarioFromSettings();
  if (audioManager) {
    audioManager.setEnabled(settings.gpwsEnabled);
    if (settings.gpwsEnabled) void unlockAudio();
    else audioManager.stopAll();
  }
  clearAllFieldErrors();
  refreshSettingsFormFromState();
  refreshAudioUi();
  if (showSuccessToast) showToast('设置已应用并保存在本机。', 'ok');
  return true;
}

/**
 * Fill the distance field with the great-circle distance from the current GPS
 * position to the nearest airport reference point in the bundled OurAirports
 * dataset.  The nearest airport's ICAO is written to the destination ICAO field
 * as well (preserving an existing same-ICAO runway suffix); LS FREQ is left to
 * the user.  The existing distance counter then continues from the filled
 * value as before.
 */
async function fillNearestAirportDistance(): Promise<void> {
  if (nearestAirportBusy) return;
  const fix = latestGpsFix;
  if (mode !== 'live' || !fix || Date.now() - fix.timestampMs > LIVE_STALE_MS) {
    showToast('当前没有有效 GPS 定位，无法计算最近机场距离。', 'error');
    return;
  }
  nearestAirportBusy = true;
  nearestAirportButton.setAttribute('aria-busy', 'true');
  const previousText = distInput.value;
  const previousIcaoText = icaoInput.value;
  try {
    if (!airportPoints) {
      if (!airportLoadPromise) {
        const url = new URL('data/airports.json', document.baseURI).href;
        airportLoadPromise = loadAirportData(url).then((data) => data.airports);
      }
      try {
        airportPoints = await airportLoadPromise;
      } catch (error) {
        airportLoadPromise = null;
        throw error;
      }
    }
    // Loading is normally instant (precached), but do not use an expired fix
    // if the device stalled on the first fetch.
    if (Date.now() - fix.timestampMs > LIVE_STALE_MS) {
      showToast('GPS 定位已过期，请等待新的定位后再计算。', 'error');
      return;
    }
    const nearest = nearestAirport(
      { latitude: fix.latitude, longitude: fix.longitude },
      airportPoints,
    );
    if (!nearest) {
      showToast('机场数据为空或格式无效，无法计算最近机场距离。', 'error');
      return;
    }
    if (!Number.isFinite(nearest.distanceNm) || nearest.distanceNm > 999.9) {
      showToast(
        `最近机场 ${nearest.airport.icao} 距离 ${nearest.distanceNm.toFixed(1)} NM，超出距离输入上限 999.9 NM。`,
        'error',
      );
      return;
    }
    const roundedNm = Math.round(nearest.distanceNm * 10) / 10;
    // Fill the airport ICAO too.  If the destination already names the same
    // airport with a runway/identifier suffix (e.g. "ZGGG 01R"), keep that
    // suffix; otherwise replace the destination with the nearest ICAO.
    const currentIcao = icaoInput.value.trim().toUpperCase().split(/\s+/)[0] ?? '';
    if (currentIcao !== nearest.airport.icao) icaoInput.value = nearest.airport.icao;
    distInput.value = roundedNm.toFixed(1);
    if (!applyAllFormFields(false)) {
      distInput.value = previousText;
      icaoInput.value = previousIcaoText;
      showToast('最近机场距离未能应用：请先修正其他字段。', 'error');
      return;
    }
    showToast(
      `已按当前位置填入最近机场 ${nearest.airport.icao} 的 ICAO 与直线距离 ${roundedNm.toFixed(1)} NM。`,
      'ok',
    );
  } catch (error) {
    distInput.value = previousText;
    icaoInput.value = previousIcaoText;
    const message = error instanceof Error ? error.message : '未知错误';
    showToast(`无法计算最近机场距离：${message}`, 'error');
  } finally {
    nearestAirportBusy = false;
    nearestAirportButton.removeAttribute('aria-busy');
  }
}

function showSettingsPage(page: 'main' | 'more'): void {
  settingsMainPage.hidden = page !== 'main';
  settingsMorePage.hidden = page !== 'more';
  drawerPanel.scrollTop = 0;
  if (page === 'more') {
    moreSettingsTitle.focus({ preventScroll: true });
  } else {
    settingsMoreButton.focus({ preventScroll: true });
  }
}

function openMoreSettings(): void {
  if (!applyAllFormFields(false)) return;
  showSettingsPage('more');
}

function returnToMainSettings(): void {
  if (!applyAllFormFields(false)) return;
  showSettingsPage('main');
}

function toggleQnhUnit(): void {
  if (!applyFormField('qnhHpa')) return;
  settings = { ...settings, qnhUnit: settings.qnhUnit === 'hpa' ? 'inhg' : 'hpa' };
  persistSettings();
  updateLivePipelineSettings();
  refreshQnhControls();
}

// ---------------------------------------------------------------- calibration
function refreshSensorStatus(): void {
  if (!sensorStatus) return;
  if (!orientationSource.supported) {
    sensorStatus.textContent = sensorMessage ?? '设备未提供方向传感器。';
    return;
  }
  const latest = orientationSource.latest;
  if (latest && Date.now() - latest.timestampMs <= 4000) {
    const headingPart = latest.compassHeadingDeg !== null && latest.compassHeadingDeg !== undefined
      ? ` · 磁航向 ${Math.round(latest.compassHeadingDeg)}°`
      : latest.absolute
        ? ' · 绝对方向'
        : ' · 相对方向';
    sensorStatus.textContent = `方向传感器有数据：${clockTime(latest.timestampMs)}${headingPart}${latest.alphaDeg === null ? '（缺少 alpha）' : ''}。`;
  } else if (latest) {
    sensorStatus.textContent = '方向传感器数据已过期，请检查权限或设备是否支持。';
  } else {
    sensorStatus.textContent = '尚未收到方向传感器数据；若设备支持，首次使用时系统可能请求运动与方向权限。';
  }
}

function refreshCalibrationUi(): void {
  if (!calibrationStatus) return;
  calibrateButton.disabled = calibrating || !orientationSource.supported;
  calibrateButton.textContent = calibrating ? '校准中…' : '校准平面';
  clearCalibrationButton.disabled = calibrating || calibration === null;
  if (calibrationBusyText) {
    calibrationStatus.textContent = calibrationBusyText;
    calibrationStatus.dataset.tone = 'busy';
  } else if (calibration) {
    calibrationStatus.textContent = `已校准：${clockTime(calibration.calibratedAtMs)}，${calibration.sampleCount} 个样本。实时模式将使用该参考姿态。`;
    calibrationStatus.dataset.tone = 'ok';
  } else if (!orientationSource.supported) {
    calibrationStatus.textContent = '未校准：当前设备/浏览器没有方向传感器。实时模式只能显示 GPS 推算姿态（带 EST 标识）。';
    calibrationStatus.dataset.tone = 'warn';
  } else {
    calibrationStatus.textContent = '尚未校准。实时姿态需要先校准；未校准前不会把未校准的传感器姿态当作有效姿态。';
    calibrationStatus.dataset.tone = 'warn';
  }
  refreshSensorStatus();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function calibrateLevelFromDevice(): Promise<void> {
  if (calibrating) return;
  if (!orientationSource.supported) {
    calibrationBusyText = '';
    refreshCalibrationUi();
    showToast('当前设备/浏览器不支持方向传感器，无法校准水平面。', 'error');
    return;
  }
  calibrating = true;
  calibrationBusyText = '请求方向传感器权限…';
  refreshCalibrationUi();
  try {
    const permission = await orientationSource.requestPermission();
    if (permission === 'unsupported') {
      throw new Error('当前浏览器不支持方向传感器权限或传感器');
    }
    if (permission === 'denied') {
      throw new Error('方向传感器权限被拒绝，请在系统/浏览器设置中允许后重试');
    }
    if (orientationSource.permissionRequestAvailable) {
      orientationSource.stop();
      orientationSource.start();
    } else {
      orientationSource.start();
    }
    calibrationBusyText = '请保持手机固定不动，1.5 秒后开始采样…';
    refreshCalibrationUi();
    await wait(1500);
    calibrationBusyText = '正在采样，请保持静止…';
    refreshCalibrationUi();
    showToast('校准中：保持手机固定不动，约 2.5 秒…', 'info');
    const samples = await collectOrientationBurst(orientationSource, {
      durationMs: 2500,
      intervalMs: 40,
      minSamples: MIN_CALIBRATION_SAMPLES,
      maxDurationMs: 4000,
    });
    if (samples.length < MIN_CALIBRATION_SAMPLES) {
      throw new Error('未收到足够的方向传感器数据；请确认设备支持方向传感器并已授予权限，请勿在普通桌面浏览器上校准');
    }
    const result = calibrateLevel(samples, Date.now());
    if (!result) {
      throw new Error('采样数据不足或方向数据不稳定，无法确定水平面；请保持手机静止后重试');
    }
    calibration = result;
    livePipeline.setCalibration(result);
    persistCalibration();
    calibrationBusyText = '';
    refreshCalibrationUi();
    refreshGeoUi();
    showToast('水平面校准完成。', 'ok');
  } catch (error) {
    calibrationBusyText = '';
    const message = error instanceof Error ? error.message : '校准失败';
    calibrationStatus.textContent = `校准失败：${message}`;
    calibrationStatus.dataset.tone = 'error';
    showToast(`校准失败：${message}`, 'error');
  } finally {
    calibrating = false;
    if (calibrationBusyText === '') {
      calibrateButton.disabled = false;
      clearCalibrationButton.disabled = calibration === null;
      refreshSensorStatus();
      // Disabling the clicked button during calibration moves focus to the
      // document body.  Restore it inside the dialog so Escape/Tab continue
      // to work after the button is re-enabled (mobile hides the close X).
      if (isDrawerOpen() && !drawerPanel.contains(document.activeElement)) {
        calibrateButton.focus({ preventScroll: true });
      }
    } else {
      refreshCalibrationUi();
    }
  }
}

function clearCalibration(): void {
  if (calibrating) return;
  calibration = null;
  livePipeline.setCalibration(null);
  persistCalibration();
  calibrationBusyText = '';
  refreshCalibrationUi();
  showToast('已清除水平面校准。', 'ok');
}

/**
 * Restore the six display/audio settings to their documented defaults.
 * Calibration, cached terrain tiles and the current offline map position are
 * deliberately left untouched: "恢复默认" is about the input settings only.
 */
function resetSettingsToDefaults(): void {
  settings = { ...DEFAULT_SETTINGS };
  runtimeDistanceNm = settings.distanceNm;
  liveDistanceCounter.reset(runtimeDistanceNm);
  settings.distanceNm = runtimeDistanceNm;
  persistSettings();
  updateLivePipelineSettings();
  configureScenarioFromSettings();
  if (audioManager) {
    audioManager.setEnabled(settings.gpwsEnabled);
    if (!settings.gpwsEnabled) audioManager.stopAll();
  }
  clearAllFieldErrors();
  refreshSettingsFormFromState();
  refreshAudioUi();
  refreshCalibrationUi();
  refreshGeoUi();
  lastRenderTs = 0;
  showToast('设置已恢复默认（校准、离线地形与缓存保持不变）。', 'ok');
}

// ---------------------------------------------------------------- diagnostics
function refreshDiagnostics(state: PfdState): void {
  const now = Date.now();
  const live = state.mode === 'live';
  if (live) {
    diagSource.textContent = '实时 GPS + 设备姿态';
    diagSourceDetail.textContent = geoModel
      ? '地面高程由本地 EGM96 与 DEM 计算；不读取气压计或在线服务。'
      : geoError
        ? `地学数据不可用：${geoError}`
        : '正在加载本地地学数据。';
    const fresh = latestGpsFix && now - latestGpsFix.timestampMs <= LIVE_STALE_MS;
    if (fresh && latestGpsFix) {
      const acc = latestGpsFix.accuracyM === null ? '—' : `±${latestGpsFix.accuracyM.toFixed(0)} m`;
      diagGps.textContent = `有效 · 水平精度 ${acc} · ${clockTime(latestGpsFix.timestampMs)} · ${latestGpsFix.latitude.toFixed(5)}°, ${latestGpsFix.longitude.toFixed(5)}°`;
    } else if (gpsErrorMessage) {
      diagGps.textContent = `${gpsErrorMessage}${latestGpsFix ? ' · 原定位已过期' : ''}`;
    } else {
      diagGps.textContent = latestGpsFix ? 'GPS 数据已过期，不显示冻结读数。' : '等待 GPS 定位…';
    }
    if (state.altitudeFt !== null) {
      const geoid =
        latestGpsFix && geoModel ? geoModel.geoidUndulation(latestGpsFix.latitude, latestGpsFix.longitude) : null;
      const n = geoid === null ? '' : ` · EGM96 N=${geoid.toFixed(1)} m`;
      diagHeight.textContent = `GPS 海拔 ${Math.round(state.altitudeFt).toLocaleString('en-US')} ft（椭球高 − 大地水准面）${n}`;
    } else {
      diagHeight.textContent = geoModel ? '等待有效的 GPS 高度与位置…' : (geoError ?? '地学数据加载中…');
    }
    if (state.raFt !== null && state.showRa) {
      diagRa.textContent =
        state.raQuality === 'fine'
          ? `精细地形估计：${Math.round(state.raFt)} ft（已下载地形包覆盖当前位置）`
          : `内置 5′ DEM 粗估计：${Math.round(state.raFt)} ft；自动高度喊话与 PULL UP 基于该粗估计（可能误报或漏报）`;
    } else if (state.raFt !== null) {
      diagRa.textContent = `AGL 超出 2500 ft 显示范围（${Math.round(state.raFt).toLocaleString('en-US')} ft）。`;
    } else {
      diagRa.textContent = geoModel ? '无有效地形/高度数据，不显示无线电高度。' : '等待地学数据与 GPS 高度。';
    }
    if (state.attitudeState === 'valid') {
      diagAtt.textContent = state.attitudeSourceLabel === 'ATT IMU'
        ? `设备姿态已校准${calibration ? `（${clockTime(calibration.calibratedAtMs)}）` : ''}；俯仰/坡度来自相对校准姿态。`
        : 'GPS 推算姿态（航迹倾角/转弯率），仅供参考，不是真实俯仰/坡度。';
    } else if (state.attitudeState === 'uncalibrated') {
      diagAtt.textContent = '已收到方向传感器，但尚未校准水平面；请在设置中校准。';
    } else if (state.attitudeState === 'stale') {
      diagAtt.textContent = '方向传感器数据过期，姿态不可用；不会继续显示旧值。';
    } else {
      diagAtt.textContent = '姿态不可用；未使用未校准或过期的姿态。';
    }
  } else {
    const view = state.demo;
    diagSource.textContent = 'A320 程序演示（本地模拟）';
    diagSourceDetail.textContent = '全部读数由本地状态机推演，不读取 GPS、方向传感器或气压计；永久 DEMO 标识。';
    diagGps.textContent = '未使用真实 GPS；固定示例位置仅用于展示离线底图。';
    diagHeight.textContent = state.altitudeFt === null ? '模拟高度暂不可用。' : `模拟高度 ${Math.round(state.altitudeFt).toLocaleString('en-US')} ft · 基准 ${state.altitudeRefLabel}。`;
    diagRa.textContent = state.raFt === null || !state.showRa
      ? '当前阶段无 RA 显示（高于 2500 ft 或地面后清除）。'
      : `模拟无线电高度 ${Math.round(state.raFt)} ft；对应的 FEET 事件由演示状态机触发。`;
    diagAtt.textContent = '模拟姿态与 FD/AP/LS 状态；不代表真实飞机。';
    if (view) {
      diagSourceDetail.textContent = `步骤 ${view.step}/${view.stepCount} · ${view.phaseLabel} · 模式字与告警均为模拟，不是认证 A320 逻辑。`;
    }
  }
  diagConnection.textContent = navigator.onLine ? '网络在线' : '完全离线';
  diagOffline.textContent = `${swStatus} · 核心功能与基础地学数据不依赖网络${settings.gpwsEnabled ? '' : ' · GPWS 外放已关闭'}`;
}

// --------------------------------------------------------------------- demo
function applySnapshot(state: PfdState): void {
  if (state.mode === 'demo' && state.ls.distanceNm !== null) {
    // The scenario updates its simulated DME itself; keep the settings panel
    // and the next live session in sync without resetting the scenario value.
    if (Math.abs(state.ls.distanceNm - runtimeDistanceNm) >= 0.05) {
      runtimeDistanceNm = state.ls.distanceNm;
      settings.distanceNm = runtimeDistanceNm;
      if (document.activeElement !== distInput) distInput.value = runtimeDistanceNm.toFixed(1);
      if (Date.now() - lastDistancePersistMs > 5000) {
        lastDistancePersistMs = Date.now();
        persistSettings();
      }
    }
  }
  lastSnapshot = state;
  // The demo engine deliberately exposes ident/frequency only when its LS
  // source is "available".  The visual reference always shows the nav-info
  // block in the lower-left, so mirror the user's configured ident while the
  // source is not yet active.  This affects presentation only.
  let displayState: PfdState =
    state.mode === 'demo' && state.ls.ident === null
      ? {
          ...state,
          ls: {
            ...state.ls,
            ident: settings.destinationIcao,
            frequencyMhz: settings.lsFrequencyMhz,
            distanceNm: state.ls.distanceNm ?? runtimeDistanceNm,
          },
        }
      : state;
  if (state.mode === 'live') {
    // The PFD tape renders at 1° resolution; a small hysteresis band stops
    // sub-degree filtered noise from repainting the tape on every frame.
    const displayHeading = liveHeadingDisplay.update(displayState.headingDeg);
    // V1 / Vr / V2 are the three takeoff bugs shown on the Aerofly A320
    // reference (cyan "1", cyan circle, magenta triangle) and are hidden once
    // the takeoff phase ends.  V2 also drives the SRS target speed (V2+10 kt)
    // in the pipeline.  The internal demo fixture keeps its fixed reference
    // V markers for its hidden test fixture.
    const takeoffPhase = livePipeline.getModePhase();
    const showTakeoffBugs =
      takeoffPhase === 'ground' ||
      takeoffPhase === 'takeoff_roll' ||
      takeoffPhase === 'initial_climb';
    const takeoffMarkers = showTakeoffBugs
      ? [
          { kind: 'v1' as const, valueKt: settings.v1Kt },
          { kind: 'vr' as const, valueKt: settings.vrKt },
          { kind: 'v2' as const, valueKt: settings.v2Kt },
        ]
      : [];
    displayState = {
      ...displayState,
      headingDeg: displayHeading,
      speedMarkers: [...displayState.speedMarkers, ...takeoffMarkers],
    };
  } else {
    liveHeadingDisplay.reset();
  }
  pfdRenderer.render(displayState);
  const nowMs = Date.now();
  if (state.mode === 'demo') {
    updateDemoUi(state);
    refreshMapForDemo(state, nowMs);
  } else {
    refreshMapFromLive(nowMs);
  }
  // These readouts and the diagnostics panel are outside the visible strict
  // scope. Keep them populated for automation/accessibility, but do not
  // rebuild hidden DOM or rewrite status text 22 times a second.
  if (nowMs - lastDiagnosticsRefreshMs >= 1000 || lastDiagnosticsMode !== state.mode) {
    lastDiagnosticsRefreshMs = nowMs;
    lastDiagnosticsMode = state.mode;
    pfdReadouts.innerHTML = pfdReadoutsHtml(state);
    refreshDiagnostics(state);
    if (state.mode === 'live') {
      const srcs = [state.speedSourceLabel, state.altitudeSourceLabel, state.attitudeSourceLabel, state.raQuality === 'fine' ? 'RA FINE' : 'RA COARSE'].join(' · ');
      dataStatus.textContent = `实时 · ${srcs}`;
    } else {
      dataStatus.textContent = `程序演示 · ${state.demo?.phaseLabel ?? '本地模拟'}`;
    }
  }
}

function readoutChip(label: string, value: string, unit: string, detail: string, missing = false): string {
  return `<div class="readout-chip${missing ? ' is-missing' : ''}"><span class="readout-label">${escapeHtml(label)}</span><strong class="readout-value">${escapeHtml(value)}</strong><span class="readout-unit">${escapeHtml(unit)}</span><span class="readout-detail">${escapeHtml(detail)}</span></div>`;
}

/** Numeric summary OUTSIDE the reference-art SVG; the PFD itself stays faithful. */
function pfdReadoutsHtml(state: PfdState): string {
  const speedLabel = state.mode === 'demo' ? 'IAS' : 'GS';
  const speed =
    state.speedKt === null
      ? readoutChip(speedLabel, '—', 'kt', '无有效数据', true)
      : readoutChip(speedLabel, String(Math.round(state.speedKt)), 'kt', state.speedSourceLabel);
  const altitude =
    state.altitudeFt === null
      ? readoutChip('高度', '—', 'ft', '无有效数据', true)
      : readoutChip('高度', String(Math.round(state.altitudeFt)), 'ft', `${state.altitudeRefLabel} · ${state.altitudeSourceLabel}`);
  const ra =
    state.showRa && state.raFt !== null
      ? readoutChip(
          'RA',
          String(Math.max(0, Math.round(state.raFt))),
          'ft',
          state.mode === 'demo' ? '模拟值' : state.raQuality === 'fine' ? '精细地形估计' : '粗地形估计',
          false,
        )
      : readoutChip('RA', '—', 'ft', '无有效显示', true);
  const vs =
    state.verticalSpeedFpm === null
      ? readoutChip('V/S', '—', 'fpm', '无有效数据', true)
      : readoutChip(
          'V/S',
          `${state.verticalSpeedFpm >= 0 ? '+' : '−'}${Math.abs(Math.round(state.verticalSpeedFpm))}`,
          'fpm',
          state.verticalSpeedSourceLabel,
        );
  const heading =
    state.headingDeg === null
      ? readoutChip('HDG', '—', '°', '无有效数据', true)
      : readoutChip('HDG', String(Math.round(wrap360(state.headingDeg)) % 360).padStart(3, '0'), '°', state.headingSourceLabel);
  return [speed, altitude, ra, vs, heading].join('');
}

function tickLiveDistance(nowMs: number): void {
  const fresh = latestGpsFix && nowMs - latestGpsFix.timestampMs <= LIVE_STALE_MS && !document.hidden;
  const gs = fresh ? latestGpsFix?.groundSpeedKt ?? null : null;
  const before = runtimeDistanceNm;
  const next = liveDistanceCounter.tick(nowMs, gs, !document.hidden);
  // Include a final snap to exactly zero even if the last 0.0005 NM-sized
  // movement is below the normal visual update threshold.
  if (Math.abs(next - before) > 0.0005 || (next === 0 && before !== 0)) {
    runtimeDistanceNm = next;
    distanceDirty = true;
    updateLivePipelineSettings();
    if (document.activeElement !== distInput) {
      distInput.value = runtimeDistanceNm.toFixed(1);
    }
  }
  // Flush a pending value after the throttle interval even if the counter has
  // stopped changing; also persist a reached-zero value immediately.  Without
  // this, the last throttled value could remain in localStorage after the UI
  // and state had already reached 0.0 NM.
  if (distanceDirty && (runtimeDistanceNm === 0 || nowMs - lastDistancePersistMs > 5000)) {
    lastDistancePersistMs = nowMs;
    persistSettings();
  }
}

function updateLoop(ts: number): void {
  const dt = lastFrameTs === null ? 0 : Math.min(0.25, Math.max(0, (ts - lastFrameTs) / 1000));
  lastFrameTs = ts;
  if (mode === 'demo' && scenario) {
    if (!document.hidden && scenarioRunning) {
      scenario.tick(dt * scenarioPlayback);
    }
    if (!document.hidden) {
      for (const cue of scenario.drainCues()) feedCue(cue);
    }
    if (ts - lastRenderTs >= 45) {
      lastRenderTs = ts;
      applySnapshot(scenario.snapshot());
    }
  } else if (mode === 'live') {
    if (ts - lastRenderTs >= 45) {
      lastRenderTs = ts;
      const now = Date.now();
      tickLiveDistance(now);
      const snapshot = livePipeline.snapshot(now);
      for (const cue of livePipeline.consumeCues()) feedCue(cue);
      applySnapshot(snapshot);
    }
  }
  window.requestAnimationFrame(updateLoop);
}

// -------------------------------------------------------------------- drawer
function focusableInDrawer(): HTMLElement[] {
  return Array.from(
    drawerPanel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => {
    if (element.offsetParent === null) return false;
    // Descendants of a closed <details> still have layout boxes in Chromium
    // but cannot receive focus.  Exclude them (the summary itself stays in
    // the tab order) so the focus trap never tries to focus hidden fields.
    const closedDetails = element.closest('details:not([open])');
    if (closedDetails && element !== closedDetails.querySelector(':scope > summary')) return false;
    return true;
  });
}

function openDrawer(): void {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  refreshSettingsFormFromState();
  refreshCalibrationUi();
  refreshGeoUi();
  refreshAudioUi();
  settingsMainPage.hidden = false;
  settingsMorePage.hidden = true;
  drawer.hidden = false;
  appShell.inert = true;
  drawerPanel.inert = false;
  document.documentElement.classList.add('drawer-open');
  menuButton.setAttribute('aria-expanded', 'true');
  // Focus the dialog container rather than a text input.  On phones focusing
  // the first number input opens the soft keyboard immediately, which covers
  // the lower half of the minimal panel (including both action buttons).
  window.setTimeout(() => drawerPanel.focus({ preventScroll: true }), 0);
}

function closeDrawer(): void {
  drawer.hidden = true;
  appShell.inert = false;
  document.documentElement.classList.remove('drawer-open');
  menuButton.setAttribute('aria-expanded', 'false');
  (previousFocus ?? menuButton).focus();
  previousFocus = null;
}

function isDrawerOpen(): boolean {
  return !drawer.hidden;
}

// ------------------------------------------------------------------ settings
function refreshSettingsDerivedUi(): void {
  if (isDrawerOpen()) refreshSensorStatus();
}

// --------------------------------------------------------------- event wiring
menuButton.addEventListener('click', openDrawer);
settingsClose.addEventListener('click', closeDrawer);
drawer.addEventListener('click', (event) => {
  if (event.target === drawer) closeDrawer();
});
drawerPanel.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDrawer();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = focusableInDrawer();
  if (focusable.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  // The dialog container itself receives initial focus.  The first Tab should
  // enter the panel at its first control; Shift+Tab should enter at the last.
  if (!focusable.includes(document.activeElement as HTMLElement)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

const fieldNames: Array<keyof AppSettings> = [
  'selectedAltitudeFt',
  'lsEnabled',
  'destinationIcao',
  'lsFrequencyMhz',
  'distanceNm',
  'gpwsEnabled',
  'v1Kt',
  'vrKt',
  'v2Kt',
  'qnhHpa',
  'qnhStd',
];
settingsForm.addEventListener('change', (event) => {
  const target = event.target as HTMLInputElement | null;
  if (!target || !fieldNames.includes(target.name as keyof AppSettings)) return;
  applyFormField(target.name as keyof AppSettings);
});
settingsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  applyAllFormFields();
});
icaoInput.addEventListener('input', () => {
  const upper = icaoInput.value.toUpperCase().replace(/[^A-Z0-9 ]/g, '').replace(/ {2,}/g, ' ');
  if (upper !== icaoInput.value) icaoInput.value = upper;
});
altInput.addEventListener('input', () => { /* validation applies on change/blur */ });
nearestAirportButton.addEventListener('click', () => {
  void fillNearestAirportDistance();
});

modeToggleButton.addEventListener('click', () => {
  toggleMode();
  void unlockAudio();
});
demoExitButton.addEventListener('click', () => {
  exitDemoMode();
});
demoPlay.addEventListener('click', () => {
  if (mode !== 'demo' || !scenario) return;
  setScenarioRunning(!scenarioRunning);
  void unlockAudio();
  lastRenderTs = 0;
});
demoStepOnce.addEventListener('click', stepScenario);
demoReset.addEventListener('click', () => {
  resetScenario(true);
  void unlockAudio();
});
demoSpeed.addEventListener('change', () => {
  const parsed = Number(demoSpeed.value);
  scenarioPlayback = Number.isFinite(parsed) && parsed > 0 ? Math.min(8, Math.max(0.25, parsed)) : 1;
});
demoActions.addEventListener('click', (event) => {
  const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action as ScenarioActionId | undefined;
  if (action) dispatchScenarioAction(action);
});

audioUnlockButton.addEventListener('click', () => {
  void unlockAudio();
});
calibrateButton.addEventListener('click', () => {
  void calibrateLevelFromDevice();
});
settingsMoreButton.addEventListener('click', openMoreSettings);
settingsBackButton.addEventListener('click', returnToMainSettings);
qnhUnitToggle.addEventListener('click', toggleQnhUnit);
clearCalibrationButton.addEventListener('click', clearCalibration);
resetDefaultsButton.addEventListener('click', () => {
  resetSettingsToDefaults();
  if (settings.gpwsEnabled) void unlockAudio();
});
downloadTerrainButton.addEventListener('click', () => {
  void downloadTerrain();
});
clearTerrainButton.addEventListener('click', () => {
  void clearTerrain();
});

window.addEventListener('pointerdown', handleFirstGesture, { capture: true, once: true });
window.addEventListener('keydown', handleFirstGesture, { capture: true, once: true });

window.addEventListener('online', () => {
  refreshDiagnostics(lastSnapshot);
  refreshGeoUi();
});
window.addEventListener('offline', () => {
  refreshDiagnostics(lastSnapshot);
  refreshGeoUi();
});

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    livePipeline.resetTransient();
    liveDistanceCounter.pause();
    scenarioWasRunningBeforeHidden = mode === 'demo' && scenarioRunning;
    if (mode === 'demo' && scenario) {
      scenarioRunning = false;
      scenario.setRunning(false);
      scenario.drainCues();
    }
    audioManager?.stopAll();
    persistSettings();
    lastFrameTs = null;
  } else {
    lastFrameTs = null;
    lastRenderTs = 0;
    if (mode === 'demo' && scenario && scenarioWasRunningBeforeHidden) {
      scenarioRunning = true;
      scenario.setRunning(true);
    }
    scenarioWasRunningBeforeHidden = false;
    refreshCalibrationUi();
    refreshGeoUi();
    refreshMapFromLive(Date.now());
    void hiddenAt;
  }
});

window.addEventListener('pagehide', (event) => {
  persistSettings();
  gpsSource.stop();
  orientationSource.stop();
  if (!event.persisted && audioManager) {
    void audioManager.shutdown();
  }
});

window.addEventListener('beforeunload', () => {
  persistSettings();
});

// ----------------------------------------------------------------- PWA update
try {
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      updateBanner.hidden = false;
    },
    onOfflineReady() {
      swStatus = '离线应用缓存已就绪';
      refreshDiagnostics(lastSnapshot);
    },
    onRegisteredSW() {
      swStatus = '离线应用缓存已注册';
      refreshDiagnostics(lastSnapshot);
    },
    onRegisterError(error) {
      swStatus = '离线缓存注册失败';
      console.warn('Service worker registration failed', error);
      refreshDiagnostics(lastSnapshot);
    },
  });
} catch (error) {
  swStatus = '当前离线版本无法注册缓存';
  console.warn('PWA registration unavailable', error);
}
updateReloadButton.addEventListener('click', () => {
  if (updateSW) void updateSW(true);
  else window.location.reload();
});

// ------------------------------------------------------------------- start up
initOfflineMap();
refreshModeUi();
applySnapshot(livePipeline.snapshot(Date.now()));
startSources();
void currentAudioManager();
void initGeo();

if (mode === 'demo') {
  // The URL flag is useful for deterministic screenshots / review; the engine
  // still shows a permanent DEMO label.
  enterDemoMode();
} else {
  setDemoUiVisible(false);
}

window.setInterval(() => {
  refreshGeoUi();
  refreshAudioUi();
  refreshCalibrationUi();
  if (mode === 'live') refreshMapFromLive(Date.now());
}, 2000);

window.setInterval(() => {
  if (isDrawerOpen() && mode === 'live') {
    if (document.activeElement !== distInput) distInput.value = runtimeDistanceNm.toFixed(1);
  }
}, 1000);

window.addEventListener('resize', () => {
  offlineMap?.resize();
});

window.requestAnimationFrame(updateLoop);

// Keep a small integration surface for browser automation and diagnostics.
declare global {
  interface Window {
    __pfd?: {
      getMode: () => string;
      getState: () => PfdState;
      getCalibration: () => CalibrationData | null;
      /** Read-only live A320 inference state for diagnostics/tests (not visible). */
      getInference: () => A320InferenceState;
      /** Sensor-inferred presentation phase for diagnostics/tests (not visible). */
      getModePhase: () => string;
      /** Deterministic review/test helper: advance the local demo and redraw. */
      advanceDemo: (seconds: number) => void;
      /** Review/test helper; the product surface intentionally has no demo controls. */
      setDemoRunning: (running: boolean) => void;
      version: string;
    };
  }
}
function advanceDemoForReview(seconds: number): void {
  if (mode !== 'demo' || !scenario) return;
  const wasRunning = scenarioRunning;
  scenario.setRunning(true);
  let remaining = Math.max(0, Math.min(900, seconds));
  const step = 0.025;
  let guard = 0;
  while (remaining > 1e-6 && guard < 100000) {
    const dt = Math.min(step, remaining);
    scenario.tick(dt);
    remaining -= dt;
    guard += 1;
  }
  scenario.drainCues();
  if (!wasRunning) scenario.setRunning(false);
  demoComplete = false;
  applySnapshot(scenario.snapshot());
  lastRenderTs = performance.now();
}
window.__pfd = {
  getMode: () => mode,
  getState: () => lastSnapshot,
  getCalibration: () => calibration,
  getInference: () => livePipeline.getInferenceState(),
  getModePhase: () => livePipeline.getModePhase(),
  advanceDemo: advanceDemoForReview,
  setDemoRunning: (running: boolean) => {
    if (mode === 'demo' && scenario) {
      setScenarioRunning(running);
      lastRenderTs = 0;
    }
  },
  version: '1.0.0',
};
