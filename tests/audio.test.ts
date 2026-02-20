import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AudioCueId } from '../src/types';
import {
  ALL_AUDIO_CUES,
  ASSET_AUDIO_CUES,
  AudioManager,
  CUE_SPECS,
  CueScheduler,
  DEFAULT_AUDIO_BASE_URL,
  GPWS_AUDIO_FILES,
  SYNTHETIC_AUDIO_CUES,
  WebAudioBackend,
  findCueSpec,
  isAudioCueId,
  normalizeAudioBaseUrl,
  resolveAudioAsset,
  resolveCueAsset,
  type AudioBackend,
  type AudioManagerOptions,
  type AudioManagerState,
  type AudioOutputState,
  type PlaybackHandle,
  type PlaybackRequest,
  type PlaybackResult,
  type PlayEffect,
  type SchedulerEffect,
  type VisibilityAdapter,
} from '../src/audio';

// Vite resolves these at test-transform time, so the test does not need Node
// type definitions (the project intentionally ships without @types/node).
const publicMp3Urls = import.meta.glob('../public/audio/gpws/*.mp3', {
  eager: true,
  query: '?url',
  import: 'default',
}) as Record<string, string>;

const publicMp3Raw = import.meta.glob('../public/audio/gpws/*.mp3', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>;

/** Expected mapping copied from the supplied requirements/asset list. */
const EXPECTED_FILES: Record<string, string> = {
  ra_2500: '2500.mp3',
  ra_1000: '1000.mp3',
  ra_500: '500.mp3',
  ra_400: '400.mp3',
  ra_300: '300.mp3',
  ra_200: '200.mp3',
  ra_100: '100.mp3',
  ra_50: '50.mp3',
  ra_40: '40.mp3',
  ra_30: '30.mp3',
  ra_20: '20.mp3',
  ra_10: '10.mp3',
  ra_5: '5.mp3',
  retard: 'airbus-retard.mp3',
  terrain_pull_up: 'terrain-terrain-pull-up.mp3',
  sink_rate: 'sink-rate.mp3',
  bank_angle: 'bank-angle-bank-angle.mp3',
  stall: 'airbus-stall-warning.mp3',
  overspeed: 'md-80-overspeed.mp3',
  too_low_gear: 'too-low-gear.mp3',
  too_low_flaps: 'too-low-flaps.mp3',
  whoop_whoop: 'gpws-whoop-whoop.mp3',
  autopilot_off: 'airbus-autopilot-off.mp3',
  minimums: 'minimums.mp3',
  approaching_minimums: 'approaching-minimums.mp3',
};

const EXPECTED_ALL_CUES: AudioCueId[] = [
  'ra_2500',
  'ra_1000',
  'ra_500',
  'ra_400',
  'ra_300',
  'ra_200',
  'ra_100',
  'ra_50',
  'ra_40',
  'ra_30',
  'ra_20',
  'ra_10',
  'ra_5',
  'retard',
  'terrain_pull_up',
  'sink_rate',
  'bank_angle',
  'stall',
  'overspeed',
  'too_low_gear',
  'too_low_flaps',
  'whoop_whoop',
  'autopilot_off',
  'minimums',
  'approaching_minimums',
  'cchord',
  '100_kt',
];

const managers: AudioManager[] = [];
const backends: WebAudioBackend[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown();
  for (const backend of backends.splice(0)) await backend.dispose();
  vi.useRealTimers();
});

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

function makeManager(
  backend: AudioBackend,
  options: Partial<AudioManagerOptions> = {},
): AudioManager {
  const manager = new AudioManager({
    backend,
    baseUrl: './',
    autoVisibility: false,
    ...options,
  });
  managers.push(manager);
  return manager;
}

function firstPlay(effects: SchedulerEffect[]): PlayEffect {
  const play = effects.find((effect): effect is PlayEffect => effect.type === 'play');
  expect(play, 'expected a play effect').toBeTruthy();
  return play!;
}

function firstPlayToken(effects: SchedulerEffect[]): number {
  return firstPlay(effects).token;
}

function cueRequest(cue: AudioCueId, token: number, baseUrl = './'): PlaybackRequest {
  const spec = CUE_SPECS[cue];
  return {
    cue,
    spec,
    url: spec.source === 'asset' ? resolveCueAsset(cue, baseUrl) : null,
    token,
  };
}

// ---------------------------------------------------------------------------
// Manifest and local assets
// ---------------------------------------------------------------------------

describe('manifest 与本地素材', () => {
  it('27 个 cue 完整覆盖，25 个本地文件和 2 个合成 cue 不混淆', () => {
    expect(ALL_AUDIO_CUES).toEqual(EXPECTED_ALL_CUES);
    expect(new Set(ALL_AUDIO_CUES).size).toBe(27);
    expect([...SYNTHETIC_AUDIO_CUES].sort()).toEqual(['100_kt', 'cchord']);
    expect(ASSET_AUDIO_CUES).toHaveLength(25);
    expect(Object.keys(CUE_SPECS)).toHaveLength(27);
    expect(GPWS_AUDIO_FILES).toEqual(EXPECTED_FILES);
    expect(new Set(ASSET_AUDIO_CUES.map((id) => CUE_SPECS[id].file)).size).toBe(25);

    for (const cue of ASSET_AUDIO_CUES) {
      expect(CUE_SPECS[cue]).toMatchObject({
        id: cue,
        source: 'asset',
        file: EXPECTED_FILES[cue],
      });
      expect(resolveCueAsset(cue, './')).toBe(`./audio/gpws/${EXPECTED_FILES[cue]}`);
    }
    for (const cue of SYNTHETIC_AUDIO_CUES) {
      expect(CUE_SPECS[cue].source).toBe('synth');
      expect(CUE_SPECS[cue].file).toBeUndefined();
      expect(resolveCueAsset(cue, './')).toBeNull();
      // The two synthetic cues must never be quietly mapped to a height MP3.
      expect(GPWS_AUDIO_FILES).not.toHaveProperty(cue);
    }
  });

  it('public/audio/gpws 中恰好存在 25 个可访问的 MP3，文件名保持原样', () => {
    const actualNames = Object.keys(publicMp3Urls)
      .map((path) => path.split('/').pop()!)
      .sort();
    expect(actualNames).toEqual(Object.values(EXPECTED_FILES).sort());
    for (const path of Object.keys(publicMp3Urls)) {
      expect(path).toMatch(/^\.\.\/public\/audio\/gpws\/[^/]+\.mp3$/);
      expect(publicMp3Urls[path]).toContain('/audio/gpws/');
    }
    for (const raw of Object.values(publicMp3Raw)) {
      expect(raw.length).toBeGreaterThan(1000);
      expect(raw.startsWith('ID3')).toBe(true);
    }
  });

  it('默认相对 URL 适配 Vite base "./"，也接受注入的 base', () => {
    expect(typeof DEFAULT_AUDIO_BASE_URL).toBe('string');
    expect(resolveCueAsset('ra_5')).toMatch(/(^|\/)audio\/gpws\/5\.mp3$/);
    expect(normalizeAudioBaseUrl(undefined)).toBe('./');
    expect(normalizeAudioBaseUrl('')).toBe('./');
    expect(resolveCueAsset('ra_5', './')).toBe('./audio/gpws/5.mp3');
    expect(resolveCueAsset('retard', '/')).toBe('/audio/gpws/airbus-retard.mp3');
    expect(resolveCueAsset('minimums', '/app/')).toBe('/app/audio/gpws/minimums.mp3');
    expect(resolveCueAsset('minimums', '/app')).toBe('/app/audio/gpws/minimums.mp3');
    expect(resolveAudioAsset('500.mp3', 'https://example.test/pfd')).toBe(
      'https://example.test/pfd/audio/gpws/500.mp3',
    );
    expect(resolveAudioAsset('500.mp3', './')).toBe('./audio/gpws/500.mp3');
  });

  it('优先级与时间参数满足安全约束，ID 判断不被原型键欺骗', () => {
    expect(CUE_SPECS.terrain_pull_up.priority).toBeGreaterThan(CUE_SPECS.ra_100.priority);
    expect(CUE_SPECS.terrain_pull_up.priority).toBeGreaterThan(CUE_SPECS.cchord.priority);
    expect(CUE_SPECS.terrain_pull_up.tier).toBe('critical');
    expect(CUE_SPECS.stall.priority).toBeGreaterThan(CUE_SPECS.ra_100.priority);
    expect(CUE_SPECS.retard.priority).toBeGreaterThan(CUE_SPECS.ra_20.priority);
    for (const cue of ALL_AUDIO_CUES) {
      const spec = CUE_SPECS[cue];
      expect(spec.minRepeatMs).toBeGreaterThan(0);
      expect(spec.ttlMs).toBeGreaterThanOrEqual(spec.minRepeatMs);
      expect(spec.priority).toBeGreaterThan(0);
    }
    for (const cue of ALL_AUDIO_CUES.filter((id) => id.startsWith('ra_'))) {
      expect(CUE_SPECS[cue].priority).toBe(CUE_SPECS.ra_100.priority);
    }
    expect(isAudioCueId('ra_500')).toBe(true);
    expect(isAudioCueId('cchord')).toBe(true);
    expect(isAudioCueId('toString')).toBe(false);
    expect(isAudioCueId('__proto__')).toBe(false);
    expect(isAudioCueId('not-a-cue')).toBe(false);
    expect(isAudioCueId(undefined)).toBe(false);
    expect(findCueSpec('__proto__')).toBeNull();
    expect(findCueSpec('100_kt')?.source).toBe('synth');
  });
});

// ---------------------------------------------------------------------------
// Pure scheduler
// ---------------------------------------------------------------------------

describe('CueScheduler（纯状态机）', () => {
  it('初始为 enabled、未解锁、单轨空闲；锁定时排队且不播放', () => {
    const scheduler = new CueScheduler();
    expect(scheduler.getState()).toMatchObject({
      enabled: true,
      hidden: false,
      unlocked: false,
      shutdown: false,
      active: null,
      pending: [],
    });

    const first = scheduler.enqueue('ra_500', 0);
    expect(first).toMatchObject({ accepted: true, outcome: 'queued', effects: [] });
    const second = scheduler.enqueue('cchord', 0);
    expect(second).toMatchObject({ accepted: true, outcome: 'queued', effects: [] });
    const duplicate = scheduler.enqueue('ra_500', 5);
    expect(duplicate).toMatchObject({
      accepted: false,
      outcome: 'dropped',
      reason: 'duplicate',
      effects: [],
    });

    let state = scheduler.getState();
    expect(state.active).toBeNull();
    expect(state.pending.map((entry) => entry.cue)).toEqual(['ra_500', 'cchord']);
    expect(state.stats.started).toBe(0);
    expect(state.stats.dropped.duplicate).toBe(1);

    const unlockEffects = scheduler.setUnlocked(true, 10);
    expect(unlockEffects).toHaveLength(1);
    expect(unlockEffects[0]).toMatchObject({
      type: 'play',
      cue: 'ra_500',
      reason: 'flush',
      startedAt: 10,
    });
    const token = firstPlayToken(unlockEffects);
    state = scheduler.getState();
    expect(state.active?.cue).toBe('ra_500');
    expect(state.pending.map((entry) => entry.cue)).toEqual(['cchord']);

    const nextEffects = scheduler.playbackEnded(token, 1000);
    expect(nextEffects).toHaveLength(1);
    expect(nextEffects[0]).toMatchObject({ type: 'play', cue: 'cchord', reason: 'advance' });
    expect(scheduler.getState().stats.started).toBe(2);
    expect(scheduler.getState().stats.completed).toBe(1);
  });

  it('相同优先级不抢占，连续高度喊话按请求顺序 FIFO 播放', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);

    const first = scheduler.enqueue('ra_500', 0);
    expect(first).toMatchObject({ accepted: true, outcome: 'started' });
    const firstToken = firstPlayToken(first.effects);

    const second = scheduler.enqueue('ra_100', 1);
    expect(second).toMatchObject({ accepted: true, outcome: 'queued', effects: [] });
    const third = scheduler.enqueue('ra_50', 2);
    expect(third).toMatchObject({ accepted: true, outcome: 'queued', effects: [] });

    let state = scheduler.getState();
    expect(state.active?.cue).toBe('ra_500');
    expect(state.active?.token).toBe(firstToken);
    expect(state.pending.map((entry) => entry.cue)).toEqual(['ra_100', 'ra_50']);
    expect(state.stats.preempted).toBe(0);

    const afterFirst = scheduler.playbackEnded(firstToken, 100);
    const secondToken = firstPlayToken(afterFirst);
    expect(afterFirst[0]).toMatchObject({ type: 'play', cue: 'ra_100', reason: 'advance' });
    expect(scheduler.getState().pending.map((entry) => entry.cue)).toEqual(['ra_50']);

    const afterSecond = scheduler.playbackEnded(secondToken, 200);
    expect(afterSecond[0]).toMatchObject({ type: 'play', cue: 'ra_50', reason: 'advance' });
    const thirdToken = firstPlayToken(afterSecond);
    expect(scheduler.playbackEnded(thirdToken, 300)).toEqual([]);
    state = scheduler.getState();
    expect(state.active).toBeNull();
    expect(state.stats.completed).toBe(3);
    expect(state.pending).toEqual([]);
  });

  it('高优先级抢占低优先级：terrain_pull_up 打断高度喊话，剩余低优先级继续排队', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);

    const prompt = scheduler.enqueue('100_kt', 0);
    const promptToken = firstPlayToken(prompt.effects);
    expect(prompt).toMatchObject({ accepted: true, outcome: 'started' });

    const height = scheduler.enqueue('ra_100', 10);
    expect(height).toMatchObject({ accepted: true, outcome: 'started' });
    expect(height.effects).toHaveLength(2);
    expect(height.effects[0]).toMatchObject({
      type: 'stop',
      cue: '100_kt',
      token: promptToken,
      reason: 'preempted',
    });
    expect(height.effects[1]).toMatchObject({
      type: 'play',
      cue: 'ra_100',
      reason: 'preempt',
    });
    const heightToken = firstPlayToken(height.effects);

    const lowHeight = scheduler.enqueue('ra_50', 20);
    expect(lowHeight).toMatchObject({ accepted: true, outcome: 'queued', effects: [] });
    expect(scheduler.getState().active?.cue).toBe('ra_100');

    const terrain = scheduler.playNow('terrain_pull_up', 30);
    expect(terrain).toMatchObject({ accepted: true, outcome: 'started' });
    expect(terrain.effects).toHaveLength(2);
    expect(terrain.effects[0]).toMatchObject({
      type: 'stop',
      cue: 'ra_100',
      token: heightToken,
      reason: 'preempted',
    });
    expect(terrain.effects[1]).toMatchObject({
      type: 'play',
      cue: 'terrain_pull_up',
      reason: 'preempt',
    });
    const terrainToken = firstPlayToken(terrain.effects);

    let state = scheduler.getState();
    expect(state.active?.cue).toBe('terrain_pull_up');
    expect(state.pending.map((entry) => entry.cue)).toEqual(['ra_50']);
    expect(state.stats.preempted).toBe(2);

    const afterTerrain = scheduler.playbackEnded(terrainToken, 2140);
    expect(afterTerrain).toHaveLength(1);
    expect(afterTerrain[0]).toMatchObject({ type: 'play', cue: 'ra_50', reason: 'advance' });

    // A stale completion for the pre-empted height cue must be ignored.
    expect(scheduler.playbackEnded(heightToken, 2200)).toEqual([]);
    state = scheduler.getState();
    expect(state.active?.cue).toBe('ra_50');
    expect(state.stats.completed).toBe(1);
    expect(state.stats.preempted).toBe(2);
  });

  it('playNow 不会打断同级或更高优先级；会把同优先级 pending cue 提前', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);

    const terrain = scheduler.enqueue('terrain_pull_up', 0);
    const terrainToken = firstPlayToken(terrain.effects);
    const lowerUrgent = scheduler.playNow('stall', 1);
    expect(lowerUrgent).toMatchObject({ accepted: true, outcome: 'queued', effects: [] });
    expect(scheduler.getState().active?.cue).toBe('terrain_pull_up');

    scheduler.enqueue('ra_500', 2);
    scheduler.enqueue('ra_100', 3);
    expect(scheduler.getState().pending.map((entry) => entry.cue)).toEqual(['stall', 'ra_500', 'ra_100']);

    const promoted = scheduler.playNow('ra_100', 4);
    expect(promoted).toMatchObject({ accepted: true, outcome: 'promoted', effects: [] });
    let state = scheduler.getState();
    expect(state.active?.cue).toBe('terrain_pull_up');
    expect(state.pending.map((entry) => entry.cue)).toEqual(['stall', 'ra_100', 'ra_500']);
    expect(state.pending.find((entry) => entry.cue === 'ra_100')?.urgent).toBe(true);

    const duplicateActive = scheduler.playNow('terrain_pull_up', 5);
    expect(duplicateActive).toMatchObject({
      accepted: false,
      outcome: 'dropped',
      reason: 'duplicate',
    });

    const afterTerrain = scheduler.playbackEnded(terrainToken, 500);
    expect(afterTerrain[0]).toMatchObject({ type: 'play', cue: 'stall', reason: 'advance' });
    const stallToken = firstPlayToken(afterTerrain);
    const afterStall = scheduler.playbackEnded(stallToken, 1000);
    expect(afterStall[0]).toMatchObject({ type: 'play', cue: 'ra_100', reason: 'advance' });
    expect(scheduler.getState().pending.map((entry) => entry.cue)).toEqual(['ra_500']);
  });

  it('重复去重、最小重复间隔和 force 逃生门', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);

    const first = scheduler.enqueue('ra_500', 0);
    const token = firstPlayToken(first.effects);
    expect(scheduler.enqueue('ra_500', 100)).toMatchObject({
      accepted: false,
      reason: 'duplicate',
    });
    scheduler.enqueue('ra_50', 1);
    expect(scheduler.enqueue('ra_50', 2)).toMatchObject({
      accepted: false,
      reason: 'duplicate',
    });

    // Let the active cue end, but keep ra_50 waiting so the channel stays busy.
    scheduler.playbackEnded(token, 100);
    expect(scheduler.enqueue('ra_500', 1000)).toMatchObject({
      accepted: false,
      reason: 'repeat',
    });
    expect(scheduler.enqueue('ra_500', 2499)).toMatchObject({
      accepted: false,
      reason: 'repeat',
    });
    // Exactly at the minimum interval the cue is accepted again (queued behind ra_50).
    const allowed = scheduler.enqueue('ra_500', 2500);
    expect(allowed).toMatchObject({ accepted: true, outcome: 'queued' });
    expect(scheduler.getState().stats.dropped.repeat).toBe(2);

    const forcedScheduler = new CueScheduler();
    forcedScheduler.setUnlocked(true, 0);
    const forcedFirst = forcedScheduler.enqueue('ra_500', 0);
    forcedScheduler.playbackEnded(firstPlayToken(forcedFirst.effects), 100);
    expect(forcedScheduler.playNow('ra_500', 200)).toMatchObject({
      accepted: false,
      reason: 'repeat',
    });
    const forced = forcedScheduler.playNow('ra_500', 200, { force: true });
    expect(forced).toMatchObject({ accepted: true, outcome: 'started' });
    // force only bypasses the repeat interval, never the active duplicate guard.
    expect(forcedScheduler.playNow('ra_500', 300, { force: true })).toMatchObject({
      accepted: false,
      reason: 'duplicate',
    });
  });

  it('GPWS 关闭立即停止并清空；重新打开不会补播旧 cue', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);
    const first = scheduler.enqueue('ra_500', 0);
    const token = firstPlayToken(first.effects);
    scheduler.enqueue('ra_100', 1);
    expect(scheduler.getState().pending).toHaveLength(1);

    const disableEffects = scheduler.setEnabled(false, 5);
    expect(disableEffects).toHaveLength(1);
    expect(disableEffects[0]).toMatchObject({
      type: 'stop',
      cue: 'ra_500',
      token,
      reason: 'disabled',
    });
    let state = scheduler.getState();
    expect(state.enabled).toBe(false);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.stopped).toBe(1);
    expect(state.stats.dropped.disabled).toBe(1);
    expect(scheduler.enqueue('ra_50', 6)).toMatchObject({
      accepted: false,
      reason: 'disabled',
    });
    expect(scheduler.playNow('terrain_pull_up', 7)).toMatchObject({
      accepted: false,
      reason: 'disabled',
    });

    expect(scheduler.setEnabled(true, 8)).toEqual([]);
    expect(scheduler.tick(9)).toEqual([]);
    state = scheduler.getState();
    expect(state.enabled).toBe(true);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.started).toBe(1);

    const fresh = scheduler.enqueue('ra_50', 20);
    expect(fresh).toMatchObject({ accepted: true, outcome: 'started' });

    // Disabling while locked also clears pending cues; re-enabling + unlocking
    // must not resurrect them.
    const locked = new CueScheduler();
    locked.enqueue('ra_500', 0);
    locked.setEnabled(false, 1);
    locked.setEnabled(true, 2);
    expect(locked.setUnlocked(true, 3)).toEqual([]);
    expect(locked.getState().active).toBeNull();
    expect(locked.getState().pending).toEqual([]);
  });

  it('页面隐藏立即停止并清空；恢复可见不补播过期或旧 cue', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);
    const first = scheduler.enqueue('ra_500', 0);
    const token = firstPlayToken(first.effects);
    scheduler.enqueue('ra_100', 1);

    const hideEffects = scheduler.setHidden(true, 5);
    expect(hideEffects).toHaveLength(1);
    expect(hideEffects[0]).toMatchObject({
      type: 'stop',
      cue: 'ra_500',
      token,
      reason: 'hidden',
    });
    let state = scheduler.getState();
    expect(state.hidden).toBe(true);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.stopped).toBe(1);
    expect(state.stats.dropped.hidden).toBe(1);
    expect(scheduler.enqueue('ra_100', 6)).toMatchObject({
      accepted: false,
      reason: 'hidden',
    });
    expect(scheduler.playNow('terrain_pull_up', 7)).toMatchObject({
      accepted: false,
      reason: 'hidden',
    });

    expect(scheduler.setHidden(false, 100)).toEqual([]);
    expect(scheduler.tick(101)).toEqual([]);
    state = scheduler.getState();
    expect(state.hidden).toBe(false);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.started).toBe(1);

    // ra_100 was queued but never started, so it may be requested again.
    const fresh = scheduler.enqueue('ra_100', 110);
    expect(fresh).toMatchObject({ accepted: true, outcome: 'started' });
  });

  it('排队 TTL 到期会被丢弃，不播放过期高度喊话', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);
    const active = scheduler.enqueue('ra_100', 0);
    const activeToken = firstPlayToken(active.effects);
    const queued = scheduler.enqueue('ra_50', 1000);
    expect(queued).toMatchObject({ accepted: true, outcome: 'queued' });
    expect(CUE_SPECS.ra_50.ttlMs).toBe(8000);

    expect(scheduler.tick(8999)).toEqual([]);
    expect(scheduler.getState().pending).toHaveLength(1);
    expect(scheduler.tick(9000)).toEqual([]);
    let state = scheduler.getState();
    expect(state.pending).toEqual([]);
    expect(state.stats.dropped.expired).toBe(1);
    expect(state.active?.cue).toBe('ra_100');

    expect(scheduler.playbackEnded(activeToken, 9010)).toEqual([]);
    state = scheduler.getState();
    expect(state.active).toBeNull();
    expect(state.stats.started).toBe(1);

    // Expiry while locked: unlock must not flush the stale request.
    const locked = new CueScheduler();
    locked.enqueue('ra_500', 500);
    expect(locked.tick(8499)).toEqual([]);
    expect(locked.getState().pending).toHaveLength(1);
    expect(locked.tick(8500)).toEqual([]);
    expect(locked.getState().pending).toEqual([]);
    expect(locked.getState().stats.dropped.expired).toBe(1);
    expect(locked.setUnlocked(true, 9000)).toEqual([]);
    expect(locked.getState().active).toBeNull();
  });

  it('失去解锁会停止当前 cue；pending 保留到 TTL，重新解锁后续播', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);
    const terrain = scheduler.enqueue('terrain_pull_up', 0);
    const terrainToken = firstPlayToken(terrain.effects);
    scheduler.enqueue('ra_500', 10);

    const lost = scheduler.setUnlocked(false, 20);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({
      type: 'stop',
      cue: 'terrain_pull_up',
      token: terrainToken,
      reason: 'unlock_lost',
    });
    let state = scheduler.getState();
    expect(state.unlocked).toBe(false);
    expect(state.active).toBeNull();
    expect(state.pending.map((entry) => entry.cue)).toEqual(['ra_500']);
    expect(state.stats.stopped).toBe(1);

    const resumed = scheduler.setUnlocked(true, 30);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ type: 'play', cue: 'ra_500', reason: 'flush' });
    state = scheduler.getState();
    expect(state.active?.cue).toBe('ra_500');
    expect(state.pending).toEqual([]);
    // The interrupted terrain cue is not replayed automatically.
    expect(state.stats.started).toBe(2);
  });

  it('playbackFailed 推进队列，过期 token 的 ended/failed 被忽略', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);
    const first = scheduler.enqueue('ra_500', 0);
    const firstToken = firstPlayToken(first.effects);
    scheduler.enqueue('ra_100', 1);

    const failed = scheduler.playbackFailed(firstToken, 5);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ type: 'play', cue: 'ra_100', reason: 'advance' });
    const secondToken = firstPlayToken(failed);
    expect(scheduler.getState().stats.failed).toBe(1);
    expect(scheduler.getState().active?.cue).toBe('ra_100');

    expect(scheduler.playbackEnded(firstToken, 6)).toEqual([]);
    expect(scheduler.playbackFailed(firstToken, 7)).toEqual([]);
    let state = scheduler.getState();
    expect(state.stats.failed).toBe(1);
    expect(state.stats.completed).toBe(0);
    expect(state.active?.token).toBe(secondToken);

    expect(scheduler.playbackEnded(secondToken, 8)).toEqual([]);
    state = scheduler.getState();
    expect(state.active).toBeNull();
    expect(state.stats.completed).toBe(1);
  });

  it('stopAll、shutdown、未知 cue 均安全且语义明确', () => {
    const scheduler = new CueScheduler();
    scheduler.setUnlocked(true, 0);
    const active = scheduler.enqueue('ra_500', 0);
    const token = firstPlayToken(active.effects);
    scheduler.enqueue('ra_100', 1);

    const stopEffects = scheduler.stopAll(5);
    expect(stopEffects).toHaveLength(1);
    expect(stopEffects[0]).toMatchObject({ type: 'stop', cue: 'ra_500', token, reason: 'stop_all' });
    let state = scheduler.getState();
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.stopped).toBe(1);
    expect(state.stats.dropped.stopped).toBe(1);

    // The repeat interval is measured from the last start, so stopping a cue
    // early does not let it restart immediately.
    expect(scheduler.enqueue('ra_500', 6)).toMatchObject({
      accepted: false,
      reason: 'repeat',
    });
    const again = scheduler.enqueue('ra_500', 2500);
    expect(again).toMatchObject({ accepted: true, outcome: 'started' });
    const againToken = firstPlayToken(again.effects);
    scheduler.enqueue('ra_50', 2501);

    const shutdownEffects = scheduler.shutdown(3000);
    expect(shutdownEffects).toHaveLength(1);
    expect(shutdownEffects[0]).toMatchObject({
      type: 'stop',
      cue: 'ra_500',
      token: againToken,
      reason: 'shutdown',
    });
    state = scheduler.getState();
    expect(state.shutdown).toBe(true);
    expect(state.unlocked).toBe(false);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.dropped.shutdown).toBe(1);
    expect(scheduler.shutdown(3001)).toEqual([]);
    expect(scheduler.enqueue('ra_500', 3002)).toMatchObject({
      accepted: false,
      reason: 'shutdown',
    });
    expect(scheduler.playNow('terrain_pull_up', 3003)).toMatchObject({
      accepted: false,
      reason: 'shutdown',
    });
    expect(scheduler.tick(3004)).toEqual([]);
    expect(scheduler.setEnabled(true, 3005)).toEqual([]);
    expect(scheduler.setHidden(false, 3006)).toEqual([]);
    expect(scheduler.setUnlocked(true, 3007)).toEqual([]);

    const fresh = new CueScheduler();
    fresh.setUnlocked(true, 0);
    expect(fresh.enqueue('not_a_cue' as AudioCueId, 0)).toMatchObject({
      accepted: false,
      outcome: 'dropped',
      reason: 'invalid',
      effects: [],
    });
    expect(fresh.playNow(undefined as unknown as AudioCueId, 1)).toMatchObject({
      accepted: false,
      reason: 'invalid',
    });
    expect(fresh.getState().stats.dropped.invalid).toBe(2);
    expect(fresh.getState().active).toBeNull();
  });

  it('队列有界：满时拒绝低优先级新 cue，但允许紧急同优先级 cue 挤掉末位', () => {
    const scheduler = new CueScheduler({ unlocked: true, maxQueue: 2 });
    const terrain = scheduler.enqueue('terrain_pull_up', 0);
    firstPlayToken(terrain.effects);
    expect(scheduler.enqueue('ra_500', 1)).toMatchObject({ accepted: true, outcome: 'queued' });
    expect(scheduler.enqueue('ra_100', 2)).toMatchObject({ accepted: true, outcome: 'queued' });
    expect(scheduler.enqueue('ra_50', 3)).toMatchObject({
      accepted: false,
      reason: 'queue_full',
    });
    expect(scheduler.getState().pending.map((entry) => entry.cue)).toEqual(['ra_500', 'ra_100']);
    expect(scheduler.getState().stats.dropped.queue_full).toBe(1);

    // Promoting an existing pending cue never adds an entry.
    expect(scheduler.playNow('ra_100', 4)).toMatchObject({ accepted: true, outcome: 'promoted' });
    expect(scheduler.getState().pending.map((entry) => entry.cue)).toEqual(['ra_100', 'ra_500']);
    expect(scheduler.getState().stats.dropped.queue_full).toBe(1);

    // A new low-priority urgent cue is still the worst entry and is rejected.
    expect(scheduler.playNow('cchord', 5)).toMatchObject({
      accepted: false,
      reason: 'queue_full',
    });
    expect(scheduler.getState().stats.dropped.queue_full).toBe(2);
    expect(scheduler.getState().pending.map((entry) => entry.cue)).toEqual(['ra_100', 'ra_500']);

    // A new urgent cue in the same priority tier sorts ahead of the non-urgent
    // tail (ra_500), which is evicted; among urgent cues request order wins.
    expect(scheduler.playNow('ra_50', 6)).toMatchObject({ accepted: true, outcome: 'queued' });
    expect(scheduler.getState().pending.map((entry) => entry.cue)).toEqual(['ra_100', 'ra_50']);
    expect(scheduler.getState().stats.dropped.queue_full).toBe(3);
    expect(scheduler.getState().maxQueue).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Fake backend for AudioManager tests
// ---------------------------------------------------------------------------

type FakeCall =
  | { type: 'unlock' }
  | { type: 'play'; cue: AudioCueId; url: string | null; token: number }
  | { type: 'stop' }
  | { type: 'dispose' };

interface FakeHandleRecord {
  cue: AudioCueId;
  token: number;
  settled: boolean;
  resolve: (result: PlaybackResult) => void;
}

class FakeBackend implements AudioBackend {
  outputState: AudioOutputState = 'suspended';
  calls: FakeCall[] = [];
  unlockResults: boolean[] = [];
  unlockCalls = 0;
  disposedCount = 0;
  pending: FakeHandleRecord | null = null;
  listener: ((state: AudioOutputState) => void) | null = null;
  /** One-shot behavior for the next `play`: manual handle, immediate result, or throw. */
  nextPlay: PlaybackResult | 'manual' | 'throw' = 'manual';

  async unlock(): Promise<boolean> {
    this.calls.push({ type: 'unlock' });
    const index = Math.min(this.unlockCalls, Math.max(0, this.unlockResults.length - 1));
    const result = this.unlockResults.length > 0 ? this.unlockResults[index]! : true;
    this.unlockCalls += 1;
    if (result) this.setState('running');
    return result;
  }

  play(request: PlaybackRequest): PlaybackHandle {
    this.calls.push({
      type: 'play',
      cue: request.cue,
      url: request.url,
      token: request.token,
    });
    if (this.nextPlay === 'throw') {
      this.nextPlay = 'manual';
      throw new Error('fake backend play threw');
    }
    if (this.nextPlay !== 'manual') {
      const result = this.nextPlay;
      this.nextPlay = 'manual';
      return { result: Promise.resolve(result) };
    }
    let resolveFn!: (result: PlaybackResult) => void;
    const result = new Promise<PlaybackResult>((resolve) => {
      resolveFn = resolve;
    });
    this.pending = {
      cue: request.cue,
      token: request.token,
      settled: false,
      resolve: resolveFn,
    };
    return { result };
  }

  stop(): void {
    this.calls.push({ type: 'stop' });
    const pending = this.pending;
    this.pending = null;
    if (pending && !pending.settled) {
      pending.settled = true;
      pending.resolve({ status: 'stopped' });
    }
  }

  getOutputState(): AudioOutputState {
    return this.outputState;
  }

  setOutputStateListener(listener: (state: AudioOutputState) => void): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  async dispose(): Promise<void> {
    this.calls.push({ type: 'dispose' });
    this.disposedCount += 1;
    this.pending = null;
    this.listener = null;
  }

  setState(state: AudioOutputState): void {
    this.outputState = state;
    this.listener?.(state);
  }

  finish(result: PlaybackResult): void {
    const pending = this.pending;
    if (!pending) throw new Error('fake backend has no pending playback');
    this.pending = null;
    pending.settled = true;
    pending.resolve(result);
  }

  finishEnded(): void {
    this.finish({ status: 'ended' });
  }

  count(type: FakeCall['type']): number {
    return this.calls.filter((call) => call.type === type).length;
  }

  playCalls(): Array<Extract<FakeCall, { type: 'play' }>> {
    return this.calls.filter((call): call is Extract<FakeCall, { type: 'play' }> => call.type === 'play');
  }
}

// ---------------------------------------------------------------------------
// AudioManager with an injected backend
// ---------------------------------------------------------------------------

describe('AudioManager（注入 FakeBackend）', () => {
  it('未解锁时只排队不播放；用户手势 unlock 后播放并解析正确的本地 URL', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    const seen: AudioManagerState[] = [];
    const unsubscribe = manager.onStateChange((state) => seen.push(state));

    const requested = manager.enqueue('ra_500');
    expect(requested).toEqual({ accepted: true, outcome: 'queued' });
    expect(backend.playCalls()).toHaveLength(0);
    expect(manager.getState()).toMatchObject({
      enabled: true,
      hidden: false,
      unlocked: false,
      shutdown: false,
      outputState: 'suspended',
      active: null,
    });
    expect(manager.getState().pending.map((entry) => entry.cue)).toEqual(['ra_500']);

    const ok = await manager.unlock();
    expect(ok).toBe(true);
    expect(backend.unlockCalls).toBe(1);
    const plays = backend.playCalls();
    expect(plays).toHaveLength(1);
    expect(plays[0]).toMatchObject({
      cue: 'ra_500',
      url: './audio/gpws/500.mp3',
    });
    let state = manager.getState();
    expect(state.unlocked).toBe(true);
    expect(state.active?.cue).toBe('ra_500');
    expect(state.pending).toEqual([]);

    backend.finishEnded();
    await flushMicrotasks();
    state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.stats.completed).toBe(1);
    expect(seen.some((snapshot) => snapshot.active?.cue === 'ra_500')).toBe(true);
    expect(seen.some((snapshot) => snapshot.unlocked)).toBe(true);
    unsubscribe();
  });

  it('unlock 失败时保留已排队 cue，下一次成功解锁才播放', async () => {
    const backend = new FakeBackend();
    backend.unlockResults = [false, true];
    const manager = makeManager(backend);
    expect(manager.enqueue('ra_100')).toEqual({ accepted: true, outcome: 'queued' });

    expect(await manager.unlock()).toBe(false);
    expect(backend.playCalls()).toHaveLength(0);
    let state = manager.getState();
    expect(state.unlocked).toBe(false);
    expect(state.pending.map((entry) => entry.cue)).toEqual(['ra_100']);
    expect(state.lastError).toContain('unlock');

    expect(await manager.unlock()).toBe(true);
    const plays = backend.playCalls();
    expect(plays).toHaveLength(1);
    expect(plays[0]).toMatchObject({ cue: 'ra_100', url: './audio/gpws/100.mp3' });
    state = manager.getState();
    expect(state.active?.cue).toBe('ra_100');
    expect(state.pending).toEqual([]);
  });

  it('unlock 期间状态监听器重入调用 unlock 时复用同一次尝试', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    manager.enqueue('ra_500');
    let reentrant: Promise<boolean> | undefined;
    const unsubscribe = manager.onStateChange((state) => {
      if (state.unlocked && reentrant === undefined) {
        reentrant = manager.unlock();
      }
    });

    const first = manager.unlock();
    expect(await first).toBe(true);
    expect(await reentrant).toBe(true);
    expect(backend.unlockCalls).toBe(1);
    expect(backend.playCalls()).toHaveLength(1);
    expect(manager.getState().active?.cue).toBe('ra_500');
    unsubscribe();
  });

  it('连续高度喊话排队，terrain_pull_up 抢占低优先级，旧停止结果不会结束新 cue', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.unlock();

    expect(manager.enqueue('cchord')).toMatchObject({ accepted: true, outcome: 'started' });
    expect(backend.playCalls()[0]).toMatchObject({ cue: 'cchord', url: null });

    expect(manager.enqueue('ra_100')).toMatchObject({ accepted: true, outcome: 'started' });
    expect(backend.calls.map((call) => call.type)).toEqual(['unlock', 'play', 'stop', 'play']);
    expect(backend.count('stop')).toBe(1);

    // The stopped handle resolves in a microtask; it must not finish ra_100.
    await flushMicrotasks();
    let state = manager.getState();
    expect(state.active?.cue).toBe('ra_100');
    expect(state.stats.preempted).toBe(1);
    expect(state.stats.failed).toBe(0);

    expect(manager.enqueue('ra_50')).toMatchObject({ accepted: true, outcome: 'queued' });
    expect(manager.playNow('terrain_pull_up')).toMatchObject({
      accepted: true,
      outcome: 'started',
    });
    state = manager.getState();
    expect(state.active?.cue).toBe('terrain_pull_up');
    expect(state.pending.map((entry) => entry.cue)).toEqual(['ra_50']);
    expect(state.stats.preempted).toBe(2);
    expect(backend.count('stop')).toBe(2);

    backend.finishEnded();
    await flushMicrotasks();
    state = manager.getState();
    expect(state.active?.cue).toBe('ra_50');
    expect(state.active?.urgent).toBe(false);

    backend.finishEnded();
    await flushMicrotasks();
    state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.stats.completed).toBe(2);
    expect(state.stats.failed).toBe(0);
    expect(backend.playCalls().map((call) => call.cue)).toEqual([
      'cchord',
      'ra_100',
      'terrain_pull_up',
      'ra_50',
    ]);
  });

  it('GPWS 关闭立即停止并清空，重新打开不补播', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.unlock();
    expect(manager.enqueue('ra_500')).toMatchObject({ accepted: true, outcome: 'started' });
    expect(manager.enqueue('ra_100')).toMatchObject({ accepted: true, outcome: 'queued' });

    manager.setEnabled(false);
    let state = manager.getState();
    expect(state.enabled).toBe(false);
    expect(state.unlocked).toBe(true);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.stopped).toBe(1);
    expect(state.stats.dropped.disabled).toBe(1);
    expect(backend.count('stop')).toBe(1);
    expect(manager.enqueue('ra_50')).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'disabled',
    });
    expect(manager.playNow('terrain_pull_up')).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'disabled',
    });

    manager.setEnabled(true);
    await flushMicrotasks();
    state = manager.getState();
    expect(state.enabled).toBe(true);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(backend.playCalls().map((call) => call.cue)).toEqual(['ra_500']);

    expect(manager.enqueue('ra_50')).toMatchObject({ accepted: true, outcome: 'started' });
  });

  it('页面隐藏自动停止并清空；恢复可见不补播旧 cue', async () => {
    const backend = new FakeBackend();
    let pageHidden = false;
    const subscribers = new Set<(hidden: boolean) => void>();
    const visibility: VisibilityAdapter = {
      isHidden: () => pageHidden,
      subscribe(listener) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
    };
    const manager = makeManager(backend, { visibility });
    await manager.unlock();
    expect(manager.enqueue('ra_100')).toMatchObject({ accepted: true, outcome: 'started' });
    expect(manager.enqueue('ra_50')).toMatchObject({ accepted: true, outcome: 'queued' });

    pageHidden = true;
    for (const listener of [...subscribers]) listener(true);
    await flushMicrotasks();
    let state = manager.getState();
    expect(state.hidden).toBe(true);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.stopped).toBe(1);
    expect(state.stats.dropped.hidden).toBe(1);
    expect(backend.count('stop')).toBe(1);
    expect(manager.enqueue('ra_20')).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'hidden',
    });

    pageHidden = false;
    for (const listener of [...subscribers]) listener(false);
    await flushMicrotasks();
    state = manager.getState();
    expect(state.hidden).toBe(false);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(backend.playCalls().map((call) => call.cue)).toEqual(['ra_100']);

    expect(manager.enqueue('ra_20')).toMatchObject({ accepted: true, outcome: 'started' });
    expect(backend.playCalls().map((call) => call.cue)).toEqual(['ra_100', 'ra_20']);
  });

  it('初始页面隐藏时立即拒绝播放，直到收到可见事件', async () => {
    const backend = new FakeBackend();
    const visibility: VisibilityAdapter = {
      isHidden: () => true,
      subscribe: () => () => {},
    };
    const manager = makeManager(backend, { visibility });
    await manager.unlock();
    expect(manager.getState().hidden).toBe(true);
    expect(manager.enqueue('ra_500')).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'hidden',
    });
    expect(backend.playCalls()).toHaveLength(0);
  });

  it('stopAll 清空活动与待播；后续新请求仍可播放', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.unlock();
    manager.enqueue('ra_500');
    manager.enqueue('ra_100');
    manager.stopAll();
    let state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.stopped).toBe(1);
    expect(state.stats.dropped.stopped).toBe(1);
    expect(backend.count('stop')).toBe(1);
    expect(manager.enqueue('ra_50')).toMatchObject({ accepted: true, outcome: 'started' });
    state = manager.getState();
    expect(state.active?.cue).toBe('ra_50');
  });

  it('后端返回失败或同步抛错都不崩，记录 lastError 并继续下一条', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.unlock();

    backend.nextPlay = { status: 'failed', error: new Error('decode failed') };
    expect(manager.playNow('ra_500')).toMatchObject({ accepted: true, outcome: 'started' });
    await flushMicrotasks();
    let state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.failed).toBe(1);
    expect(state.stats.completed).toBe(0);
    expect(state.lastError).toContain('decode failed');

    // Next backend call throws synchronously: still no exception escapes the manager.
    backend.nextPlay = 'throw';
    expect(() => manager.enqueue('ra_200')).not.toThrow();
    state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.stats.failed).toBe(2);
    expect(state.stats.started).toBe(2);
    expect(state.lastError).toContain('fake backend play threw');

    // A later cue can still play after both failure modes.
    backend.nextPlay = 'manual';
    expect(manager.enqueue('ra_100')).toMatchObject({ accepted: true, outcome: 'started' });
    expect(manager.enqueue('cchord')).toMatchObject({ accepted: true, outcome: 'queued' });
    backend.finish({ status: 'failed', error: new Error('bad mp3') });
    await flushMicrotasks();
    state = manager.getState();
    expect(state.active?.cue).toBe('cchord');
    expect(state.stats.failed).toBe(3);
    expect(state.lastError).toContain('bad mp3');
    backend.finishEnded();
    await flushMicrotasks();
    state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.stats.completed).toBe(1);
  });

  it('非法 cue 不会抛错，只记入 invalid 并返回 dropped', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.unlock();
    expect(manager.enqueue('__proto__' as AudioCueId)).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'invalid',
    });
    expect(manager.playNow('toString' as AudioCueId)).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'invalid',
    });
    const state = manager.getState();
    expect(state.stats.dropped.invalid).toBe(2);
    expect(backend.playCalls()).toHaveLength(0);
  });

  it('AudioContext 被系统挂起时重新上锁并停止当前 cue；pending 保留，再解锁后播放', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.unlock();
    manager.enqueue('ra_100');
    manager.enqueue('ra_50');
    expect(manager.getState().active?.cue).toBe('ra_100');

    backend.setState('suspended');
    await flushMicrotasks();
    let state = manager.getState();
    expect(state.unlocked).toBe(false);
    expect(state.outputState).toBe('suspended');
    expect(state.active).toBeNull();
    expect(state.pending.map((entry) => entry.cue)).toEqual(['ra_50']);
    expect(state.stats.stopped).toBe(1);

    expect(await manager.unlock()).toBe(true);
    await flushMicrotasks();
    state = manager.getState();
    expect(state.unlocked).toBe(true);
    expect(state.active?.cue).toBe('ra_50');
    expect(state.pending).toEqual([]);
  });

  it('锁定期间 pending 超过 TTL 会被定时清理，解锁后不补播', async () => {
    vi.useFakeTimers();
    const backend = new FakeBackend();
    let now = 1000;
    const manager = makeManager(backend, { now: () => now });
    expect(manager.enqueue('ra_500')).toEqual({ accepted: true, outcome: 'queued' });
    const ttl = CUE_SPECS.ra_500.ttlMs;
    expect(manager.getState().pending).toHaveLength(1);

    now += ttl + 10;
    await vi.advanceTimersByTimeAsync(ttl + 20);
    let state = manager.getState();
    expect(state.pending).toEqual([]);
    expect(state.stats.dropped.expired).toBe(1);
    expect(state.active).toBeNull();

    expect(await manager.unlock()).toBe(true);
    await flushMicrotasks();
    state = manager.getState();
    expect(backend.playCalls()).toHaveLength(0);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
  });

  it('shutdown 停止/清空/解绑并 dispose；之后所有入口安全拒绝且幂等', async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.unlock();
    manager.enqueue('ra_500');
    manager.enqueue('ra_100');
    expect(manager.getState().pending).toHaveLength(1);
    let notifications = 0;
    manager.onStateChange(() => {
      notifications += 1;
    });

    const pendingShutdown = manager.shutdown();
    let state = manager.getState();
    expect(state.shutdown).toBe(true);
    expect(state.active).toBeNull();
    expect(state.pending).toEqual([]);
    expect(state.stats.stopped).toBe(1);
    expect(state.stats.dropped.shutdown).toBe(1);
    expect(backend.count('stop')).toBe(1);
    await pendingShutdown;
    expect(backend.disposedCount).toBe(1);
    expect(notifications).toBeGreaterThan(0);
    const notificationsAtShutdown = notifications;

    expect(manager.enqueue('ra_50')).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'shutdown',
    });
    expect(manager.playNow('terrain_pull_up')).toEqual({
      accepted: false,
      outcome: 'dropped',
      reason: 'shutdown',
    });
    expect(await manager.unlock()).toBe(false);
    manager.setEnabled(true);
    manager.setHidden(false);
    manager.stopAll();
    manager.shutdown();
    expect(await manager.shutdown()).toBeUndefined();
    expect(backend.disposedCount).toBe(1);
    expect(manager.getState().shutdown).toBe(true);
    expect(notifications).toBe(notificationsAtShutdown);
    expect(backend.playCalls()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Fake Web Audio implementation for WebAudioBackend and default wiring
// ---------------------------------------------------------------------------

class FakeAudioParam {
  value = 0;
  events: Array<{ method: string; value: number; time: number }> = [];

  setValueAtTime(value: number, time: number): FakeAudioParam {
    this.value = value;
    this.events.push({ method: 'setValueAtTime', value, time });
    return this;
  }

  exponentialRampToValueAtTime(value: number, time: number): FakeAudioParam {
    this.value = value;
    this.events.push({ method: 'exponentialRampToValueAtTime', value, time });
    return this;
  }
}

class FakeBufferSource {
  buffer: AudioBuffer | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stopAt: number | null = null;
  stopped = false;
  disconnected = false;
  connections: unknown[] = [];

  connect(destination: unknown): void {
    this.connections.push(destination);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  start(when = 0): void {
    this.startedAt = when;
  }

  stop(when = 0): void {
    this.stopped = true;
    this.stopAt = when;
  }
}

class FakeOscillator {
  type = 'sine';
  frequency = new FakeAudioParam();
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stopAt: number | null = null;
  stopped = false;
  disconnected = false;
  connections: unknown[] = [];

  connect(destination: unknown): void {
    this.connections.push(destination);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  start(when = 0): void {
    this.startedAt = when;
  }

  stop(when = 0): void {
    this.stopped = true;
    this.stopAt = when;
  }
}

class FakeGain {
  gain = new FakeAudioParam();
  disconnected = false;
  connections: unknown[] = [];

  connect(destination: unknown): void {
    this.connections.push(destination);
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

class FakeAudioContext {
  state: AudioContextState = 'suspended';
  currentTime = 0;
  sampleRate = 44100;
  destination = { kind: 'fake-destination' };
  bufferSources: FakeBufferSource[] = [];
  oscillators: FakeOscillator[] = [];
  gains: FakeGain[] = [];
  decodeMode: 'ok' | 'reject' = 'ok';
  decodeCalls = 0;
  resumeCalls = 0;
  closeCalls = 0;
  resumeImpl: () => Promise<void> = async () => {
    this.setState('running');
  };
  private listeners = new Map<string, Set<() => void>>();

  setState(state: AudioContextState): void {
    this.state = state;
    for (const listener of [...(this.listeners.get('statechange') ?? [])]) listener();
  }

  addEventListener(type: string, listener: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  async resume(): Promise<void> {
    this.resumeCalls += 1;
    return this.resumeImpl();
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.setState('closed');
  }

  decodeAudioData(
    _data: ArrayBuffer,
    success?: (buffer: AudioBuffer) => void,
    error?: (error: unknown) => void,
  ): Promise<AudioBuffer> {
    this.decodeCalls += 1;
    if (this.decodeMode === 'reject') {
      const decodeError = new Error('Unable to decode audio data');
      error?.(decodeError);
      return Promise.reject(decodeError);
    }
    const buffer = {
      duration: 0.5,
      length: 22050,
      sampleRate: 44100,
      numberOfChannels: 1,
    } as unknown as AudioBuffer;
    success?.(buffer);
    return Promise.resolve(buffer);
  }

  createBufferSource(): FakeBufferSource {
    const source = new FakeBufferSource();
    this.bufferSources.push(source);
    return source;
  }

  createOscillator(): FakeOscillator {
    const oscillator = new FakeOscillator();
    this.oscillators.push(oscillator);
    return oscillator;
  }

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
}

type FetchPlan = { ok?: boolean; status?: number; bytes?: number[] | 'empty' };

function createFakeFetch(plans: Record<string, FetchPlan | 'network-error'> = {}) {
  const calls: string[] = [];
  const impl = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const plan = plans[url] ?? plans['*'];
    if (!plan) throw new Error(`unexpected fetch: ${url}`);
    if (plan === 'network-error') throw new Error('fake network failure');
    if (plan.ok === false) {
      return {
        ok: false,
        status: plan.status ?? 404,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response;
    }
    let bytes: Uint8Array;
    if (plan.bytes === 'empty') bytes = new Uint8Array(0);
    else if (plan.bytes === undefined) bytes = new Uint8Array([0x49, 0x44, 0x33]);
    else bytes = new Uint8Array(plan.bytes);
    return {
      ok: true,
      status: plan.status ?? 200,
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    } as unknown as Response;
  };
  return { fetchImpl: impl as unknown as typeof fetch, calls };
}

function makeWebAudioHarness(
  plans: Record<string, FetchPlan | 'network-error'> = {},
  options: { synthEnabled?: boolean; volume?: number } = {},
) {
  const context = new FakeAudioContext();
  const fetchBox = createFakeFetch(plans);
  const backend = new WebAudioBackend({
    createContext: () => context as unknown as AudioContext,
    fetch: fetchBox.fetchImpl,
    ...options,
  });
  backends.push(backend);
  return { context, fetchBox, backend };
}

// ---------------------------------------------------------------------------
// WebAudioBackend with mocked AudioContext / decoder / fetch
// ---------------------------------------------------------------------------

describe('WebAudioBackend（Web Audio API，mock 解码器/fetch）', () => {
  it('音频上下文延迟创建，unlock 恢复后才能输出；重复 unlock 无副作用', async () => {
    const { context, backend } = makeWebAudioHarness();
    expect(context.resumeCalls).toBe(0);
    expect(backend.getOutputState()).toBe('suspended');

    expect(await backend.unlock()).toBe(true);
    expect(context.resumeCalls).toBe(1);
    expect(context.state).toBe('running');
    expect(backend.getOutputState()).toBe('running');
    expect(await backend.unlock()).toBe(true);
    expect(context.resumeCalls).toBe(1);
    expect(await backend.unlock()).toBe(true);
    await backend.dispose();
    expect(context.closeCalls).toBe(1);
    expect(backend.getOutputState()).toBe('closed');
  });

  it('resume 被拒绝或 AudioContext 创建失败时 unlock 返回 false，不抛错', async () => {
    const context = new FakeAudioContext();
    context.resumeImpl = async () => {
      throw new Error('autoplay blocked');
    };
    const blocked = new WebAudioBackend({
      createContext: () => context as unknown as AudioContext,
    });
    backends.push(blocked);
    expect(await blocked.unlock()).toBe(false);
    expect(blocked.getOutputState()).toBe('suspended');
    const failedHandle = blocked.play(cueRequest('ra_500', 1));
    const failedResult = await failedHandle.result;
    expect(failedResult.status).toBe('failed');
    if (failedResult.status === 'failed') {
      expect(String(failedResult.error)).toContain('running');
    }
    await blocked.dispose();

    const unavailable = new WebAudioBackend({
      createContext: () => {
        throw new Error('AudioContext unavailable');
      },
    });
    backends.push(unavailable);
    // Creation is lazy: before the first unlock attempt we only know it is not running.
    expect(unavailable.getOutputState()).toBe('suspended');
    expect(await unavailable.unlock()).toBe(false);
    expect(unavailable.getOutputState()).toBe('unavailable');
    expect((await unavailable.play(cueRequest('ra_500', 1)).result).status).toBe('failed');
    await unavailable.dispose();
  });

  it('本地 MP3 fetch + decode 一次并缓存；播放后 onended 返回 ended', async () => {
    const { context, fetchBox, backend } = makeWebAudioHarness({
      './audio/gpws/500.mp3': { bytes: [0x49, 0x44, 0x33, 3, 0, 0] },
    });
    expect(await backend.unlock()).toBe(true);

    const handle = backend.play(cueRequest('ra_500', 1));
    await flushMicrotasks();
    expect(fetchBox.calls).toEqual(['./audio/gpws/500.mp3']);
    expect(context.decodeCalls).toBe(1);
    expect(context.bufferSources).toHaveLength(1);
    const source = context.bufferSources[0]!;
    expect(source.buffer).toBeTruthy();
    expect(source.startedAt).toBe(0);
    expect(source.onended).toBeTypeOf('function');
    expect(context.gains[0]!.gain.value).toBe(0.85);

    source.onended?.();
    expect(await handle.result).toEqual({ status: 'ended' });
    expect(context.bufferSources[0]!.disconnected).toBe(true);
    expect(backend.getOutputState()).toBe('running');

    // A second play of the same URL reuses the decoded buffer (no new fetch/decode).
    const second = backend.play(cueRequest('ra_500', 2));
    await flushMicrotasks();
    expect(fetchBox.calls).toHaveLength(1);
    expect(context.decodeCalls).toBe(1);
    expect(context.bufferSources).toHaveLength(2);
    context.bufferSources[1]!.onended?.();
    expect(await second.result).toEqual({ status: 'ended' });
  });

  it('HTTP 失败、空文件、网络异常、解码损坏都返回 failed 且不崩溃', async () => {
    const http = makeWebAudioHarness({
      './audio/gpws/200.mp3': { ok: false, status: 404, bytes: [] },
    });
    await http.backend.unlock();
    const httpResult = await http.backend.play(cueRequest('ra_200', 1)).result;
    expect(httpResult.status).toBe('failed');
    if (httpResult.status === 'failed') expect(String(httpResult.error)).toContain('404');
    expect(http.context.bufferSources).toHaveLength(0);

    const empty = makeWebAudioHarness({
      './audio/gpws/300.mp3': { bytes: 'empty' },
    });
    await empty.backend.unlock();
    const emptyResult = await empty.backend.play(cueRequest('ra_300', 1)).result;
    expect(emptyResult.status).toBe('failed');
    if (emptyResult.status === 'failed') expect(String(emptyResult.error)).toContain('空');
    expect(empty.context.bufferSources).toHaveLength(0);

    const network = makeWebAudioHarness({
      './audio/gpws/400.mp3': 'network-error',
    });
    await network.backend.unlock();
    const networkResult = await network.backend.play(cueRequest('ra_400', 1)).result;
    expect(networkResult.status).toBe('failed');
    if (networkResult.status === 'failed') expect(String(networkResult.error)).toContain('network');

    const corrupt = makeWebAudioHarness({
      './audio/gpws/100.mp3': { bytes: [0xff, 0xfb, 0x00, 0x01] },
    });
    corrupt.context.decodeMode = 'reject';
    await corrupt.backend.unlock();
    const corruptResult = await corrupt.backend.play(cueRequest('ra_100', 1)).result;
    expect(corruptResult.status).toBe('failed');
    if (corruptResult.status === 'failed') {
      expect(String(corruptResult.error)).toContain('Unable to decode');
    }
    expect(corrupt.context.bufferSources).toHaveLength(0);
    expect(corrupt.backend.getOutputState()).toBe('running');

    // A decode failure is not cached: a later attempt refetches and succeeds.
    corrupt.context.decodeMode = 'ok';
    const retried = corrupt.backend.play(cueRequest('ra_100', 2));
    await flushMicrotasks();
    expect(corrupt.fetchBox.calls).toHaveLength(2);
    expect(corrupt.context.bufferSources).toHaveLength(1);
    corrupt.context.bufferSources[0]!.onended?.();
    expect(await retried.result).toEqual({ status: 'ended' });
  });

  it('cchord 与 100_kt 使用振荡器合成，不 fetch 任何高度音频', async () => {
    const { context, fetchBox, backend } = makeWebAudioHarness();
    await backend.unlock();

    const chord = backend.play(cueRequest('cchord', 1));
    expect(fetchBox.calls).toHaveLength(0);
    expect(context.bufferSources).toHaveLength(0);
    expect(context.oscillators).toHaveLength(3);
    expect(context.oscillators.map((osc) => osc.type)).toEqual(['sine', 'sine', 'sine']);
    expect(context.oscillators.every((osc) => osc.startedAt !== null && osc.stopped === true)).toBe(
      true,
    );
    expect(context.oscillators.map((osc) => osc.frequency.value)).toEqual([523.25, 659.25, 783.99]);
    const lastChordOsc = context.oscillators[2]!;
    expect(lastChordOsc.onended).toBeTypeOf('function');
    lastChordOsc.onended?.();
    expect(await chord.result).toEqual({ status: 'ended' });

    const beep = backend.play(cueRequest('100_kt', 2));
    expect(fetchBox.calls).toHaveLength(0);
    expect(context.oscillators).toHaveLength(5);
    const beepOscillators = context.oscillators.slice(3);
    expect(beepOscillators.map((osc) => osc.frequency.value)).toEqual([1174.66, 880]);
    expect(beepOscillators.some((osc) => osc.frequency.value === 500 || osc.frequency.value === 1000)).toBe(
      false,
    );
    beepOscillators[1]!.onended?.();
    expect(await beep.result).toEqual({ status: 'ended' });
    expect(context.bufferSources).toHaveLength(0);

    // The synthesis path must not have populated the MP3 buffer cache.
    expect(context.gains.length).toBeGreaterThanOrEqual(4);
  });

  it('synthEnabled=false 时合成 cue 明确失败且不创建振荡器；普通资产不受影响', async () => {
    const { context, fetchBox, backend } = makeWebAudioHarness(undefined, {
      synthEnabled: false,
    });
    await backend.unlock();
    const synthResult = await backend.play(cueRequest('cchord', 1)).result;
    expect(synthResult.status).toBe('failed');
    if (synthResult.status === 'failed') expect(String(synthResult.error)).toContain('禁用');
    expect(context.oscillators).toHaveLength(0);
    expect(fetchBox.calls).toHaveLength(0);
    await backend.dispose();
  });

  it('stop 取消正在播放或仍在解码的旧 cue，新 cue 正常开始', async () => {
    // (a) stop while an active source is playing
    const harness = makeWebAudioHarness({
      './audio/gpws/500.mp3': { bytes: [0x49, 0x44, 0x33, 1] },
      './audio/gpws/100.mp3': { bytes: [0x49, 0x44, 0x33, 2] },
    });
    const { context, backend } = harness;
    await backend.unlock();
    const first = backend.play(cueRequest('ra_500', 1));
    await flushMicrotasks();
    const firstSource = context.bufferSources[0]!;
    backend.stop();
    expect(firstSource.stopped).toBe(true);
    expect(firstSource.disconnected).toBe(true);
    expect(await first.result).toEqual({ status: 'stopped' });
    // Late onended from the cancelled source must not double-settle or break state.
    firstSource.onended?.();
    expect(await first.result).toEqual({ status: 'stopped' });

    const second = backend.play(cueRequest('ra_100', 2));
    await flushMicrotasks();
    expect(context.bufferSources).toHaveLength(2);
    expect(context.bufferSources[1]!.stopped).toBe(false);
    context.bufferSources[1]!.onended?.();
    expect(await second.result).toEqual({ status: 'ended' });

    // (b) stop while fetch/decode is still pending
    const pendingContext = new FakeAudioContext();
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const calls: string[] = [];
    const pendingBackend = new WebAudioBackend({
      createContext: () => pendingContext as unknown as AudioContext,
      fetch: (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        await gate;
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0x49, 0x44, 0x33]).buffer as ArrayBuffer,
        } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    backends.push(pendingBackend);
    await pendingBackend.unlock();
    const stale = pendingBackend.play(cueRequest('ra_50', 1));
    await flushMicrotasks(3);
    expect(calls).toHaveLength(1);
    pendingBackend.stop();
    releaseFetch();
    await flushMicrotasks();
    expect(await stale.result).toEqual({ status: 'stopped' });
    expect(pendingContext.bufferSources).toHaveLength(0);

    // (c) a new play also cancels the previous one (single channel).
    pendingContext.decodeMode = 'ok';
    const fresh = pendingBackend.play(cueRequest('ra_50', 2));
    await flushMicrotasks();
    expect(pendingContext.bufferSources).toHaveLength(1);
    pendingContext.bufferSources[0]!.onended?.();
    expect(await fresh.result).toEqual({ status: 'ended' });
  });

  it('上下文状态变化通知监听者；dispose 关闭上下文、停止当前 cue 并拒绝后续播放', async () => {
    const { context, backend } = makeWebAudioHarness({
      './audio/gpws/2500.mp3': { bytes: [0x49, 0x44, 0x33, 5] },
    });
    const states: AudioOutputState[] = [];
    const unsubscribe = backend.setOutputStateListener((state) => states.push(state));
    expect(await backend.unlock()).toBe(true);
    expect(states.at(-1)).toBe('running');
    context.setState('suspended');
    expect(states.at(-1)).toBe('suspended');
    context.setState('running');
    expect(states.at(-1)).toBe('running');
    unsubscribe();
    context.setState('suspended');
    expect(states.at(-1)).toBe('running');
    context.setState('running');

    const handle = backend.play(cueRequest('ra_2500', 1));
    await flushMicrotasks();
    const source = context.bufferSources[0]!;
    await backend.dispose();
    expect(source.stopped).toBe(true);
    expect(context.closeCalls).toBe(1);
    expect(backend.getOutputState()).toBe('closed');
    expect(await handle.result).toEqual({ status: 'stopped' });
    expect((await backend.play(cueRequest('ra_2500', 2)).result).status).toBe('failed');
    expect(await backend.unlock()).toBe(false);
    await backend.dispose();
    expect(context.closeCalls).toBe(1);
  });

  it('默认 AudioManager + WebAudioBackend 端到端接线（mock 上下文）', async () => {
    const context = new FakeAudioContext();
    const fetchBox = createFakeFetch({
      './audio/gpws/500.mp3': { bytes: [0x49, 0x44, 0x33, 9, 9] },
    });
    const manager = new AudioManager({
      createAudioContext: () => context as unknown as AudioContext,
      fetch: fetchBox.fetchImpl,
      baseUrl: './',
      autoVisibility: false,
    });
    managers.push(manager);

    expect(manager.getState().outputState).toBe('suspended');
    expect(manager.enqueue('ra_500')).toEqual({ accepted: true, outcome: 'queued' });
    expect(await manager.unlock()).toBe(true);
    await flushMicrotasks();

    expect(fetchBox.calls).toEqual(['./audio/gpws/500.mp3']);
    expect(context.bufferSources).toHaveLength(1);
    let state = manager.getState();
    expect(state.unlocked).toBe(true);
    expect(state.active?.cue).toBe('ra_500');
    expect(state.pending).toEqual([]);

    context.bufferSources[0]!.onended?.();
    await flushMicrotasks();
    state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.stats.completed).toBe(1);

    // Synthetic prompt through the same manager default backend.
    expect(manager.playNow('cchord')).toMatchObject({ accepted: true, outcome: 'started' });
    expect(context.oscillators).toHaveLength(3);
    expect(fetchBox.calls).toHaveLength(1);
    context.oscillators[2]!.onended?.();
    await flushMicrotasks();
    state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.stats.completed).toBe(2);

    // A corrupt/missing asset must not crash the manager; it unlocks, fails,
    // and leaves the channel usable for the next cue.
    expect(manager.playNow('ra_100')).toMatchObject({ accepted: true, outcome: 'started' });
    await flushMicrotasks();
    expect(fetchBox.calls).toHaveLength(2);
    state = manager.getState();
    expect(state.active).toBeNull();
    expect(state.stats.failed).toBe(1);
    expect(state.lastError).toContain('unexpected fetch');
    // Use the other synthetic cue: cchord's per-cue repeat guard still applies.
    expect(manager.playNow('100_kt')).toMatchObject({ accepted: true, outcome: 'started' });
    // 3 oscillators for the earlier cchord + 2 for the 100_kt two-tone beep.
    expect(context.oscillators).toHaveLength(5);
    await manager.shutdown();
    expect(context.closeCalls).toBe(1);
    expect(manager.getState().shutdown).toBe(true);
  });
});
