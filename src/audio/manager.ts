import type { AudioCueId } from '../types';
import { findCueSpec, resolveCueAsset } from './manifest';
import {
  CueScheduler,
  type ActiveCue,
  type CueRequestOptions,
  type CueRequestOutcome,
  type PendingCue,
  type PlayEffect,
  type SchedulerDropReason,
  type SchedulerEffect,
  type SchedulerStats,
} from './scheduler';
import type {
  AudioBackend,
  AudioOutputState,
  PlaybackHandle,
  PlaybackResult,
} from './backend';
import { WebAudioBackend } from './webaudio-backend';

/**
 * Visibility source used to pause/clear audio when the page/app is hidden.
 * The default adapter listens to `document.visibilitychange`. Tests can pass
 * a fake adapter instead of requiring jsdom.
 */
export interface VisibilityAdapter {
  isHidden(): boolean;
  subscribe(listener: (hidden: boolean) => void): () => void;
}

export interface AudioManagerOptions {
  /**
   * Base URL prepended to `audio/gpws/...`. Defaults to Vite's BASE_URL
   * (with this project's `base: './'` that is `'./'`, i.e. relative to the
   * page, which keeps the PWA deployable from a sub-path).
   */
  baseUrl?: string;
  /** Inject a fake/alternate backend; otherwise a WebAudioBackend is created. */
  backend?: AudioBackend;
  /** Only used for the default WebAudioBackend. */
  fetch?: typeof fetch;
  /** Only used for the default WebAudioBackend. */
  createAudioContext?: () => AudioContext;
  /** Default backend master volume 0..1. */
  volume?: number;
  /** Default backend: allow synthetic `cchord` / `100_kt`. */
  synthEnabled?: boolean;
  /** Initial GPWS switch state. Default true. */
  enabled?: boolean;
  /** Maximum pending cues for the scheduler. Default 32. */
  maxQueue?: number;
  /** Injectable clock for deterministic tests. Default Date.now. */
  now?: () => number;
  /**
   * Inject visibility tracking. When omitted, the browser document is used
   * (unless `autoVisibility` is false).
   */
  visibility?: VisibilityAdapter;
  autoVisibility?: boolean;
  /** Convenience initial state listener; same as calling onStateChange(). */
  onStateChange?: (state: AudioManagerState) => void;
}

export interface CueRequestResult {
  accepted: boolean;
  outcome: CueRequestOutcome;
  reason?: SchedulerDropReason;
}

export interface AudioManagerState {
  enabled: boolean;
  hidden: boolean;
  unlocked: boolean;
  shutdown: boolean;
  active: ActiveCue | null;
  pending: PendingCue[];
  stats: SchedulerStats;
  outputState: AudioOutputState;
  /** Last audio error (decode/fetch/unlock). Never cleared automatically. */
  lastError: string | null;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function createDocumentVisibilityAdapter(): VisibilityAdapter | null {
  if (typeof document === 'undefined') return null;
  const isHidden = (): boolean =>
    document.visibilityState === 'hidden' || document.hidden === true;
  return {
    isHidden,
    subscribe(listener) {
      const handler = (): void => listener(isHidden());
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    },
  };
}

/**
 * High-level facade for the local GPWS audio engine.
 *
 * Typical integration:
 *
 *   const audio = new AudioManager();
 *   button.addEventListener('click', () => { void audio.unlock(); });
 *   audio.setEnabled(gpwsSetting);
 *   for (const cue of scenario.drainCues()) audio.enqueue(cue.id, { text: cue.text });
 *   audio.playNow('terrain_pull_up');       // urgent, safety-priority aware
 *   audio.setHidden(document.hidden);        // automatic in browsers
 *   await audio.shutdown();                  // beforeunload/pagehide
 *
 * `enqueue` / `playNow` never throw for invalid ids, missing assets, decode
 * failures or a suspended AudioContext; the state and `lastError` are updated
 * and the queue moves on. The single exception is programming errors inside
 * injected listeners/backends, which are contained as far as practical.
 */
export class AudioManager {
  private readonly backend: AudioBackend;
  private readonly scheduler: CueScheduler;
  private readonly now: () => number;
  private readonly baseUrl: string | undefined;
  private readonly onStateChangeOption: ((state: AudioManagerState) => void) | undefined;
  private readonly listeners = new Set<(state: AudioManagerState) => void>();

  private detachVisibility: (() => void) | null = null;
  private detachBackend: (() => void) | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private unlockPromise: Promise<boolean> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private shutdownFlag = false;
  private lastError: string | null = null;

  constructor(options: AudioManagerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl;
    this.onStateChangeOption = options.onStateChange;

    this.backend =
      options.backend ??
      new WebAudioBackend({
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.createAudioContext
          ? { createContext: options.createAudioContext }
          : {}),
        ...(options.volume !== undefined ? { volume: options.volume } : {}),
        ...(options.synthEnabled !== undefined ? { synthEnabled: options.synthEnabled } : {}),
      });

    const schedulerOptions: {
      enabled: boolean;
      hidden: boolean;
      unlocked: boolean;
      maxQueue?: number;
    } = {
      enabled: options.enabled ?? true,
      hidden: false,
      unlocked: false,
    };
    if (options.maxQueue !== undefined) schedulerOptions.maxQueue = options.maxQueue;
    this.scheduler = new CueScheduler(schedulerOptions);

    try {
      const detach = this.backend.setOutputStateListener?.((state) =>
        this.handleOutputState(state),
      );
      this.detachBackend = typeof detach === 'function' ? detach : null;
    } catch (error) {
      this.lastError = toErrorMessage(error);
      this.detachBackend = null;
    }

    const visibility =
      options.visibility ??
      ((options.autoVisibility ?? true) ? createDocumentVisibilityAdapter() : null);
    if (visibility) {
      try {
        if (visibility.isHidden()) {
          // No cues exist yet, but this records hidden=true so the first
          // enqueue is dropped rather than played in the background.
          this.scheduler.setHidden(true, this.now());
        }
        const detach = visibility.subscribe((hidden) => this.setHidden(hidden));
        this.detachVisibility = typeof detach === 'function' ? detach : null;
      } catch (error) {
        this.lastError = toErrorMessage(error);
        this.detachVisibility = null;
      }
    }
  }

  // -------------------------------------------------------------- public API

  /**
   * Unlock/resume audio. Must be called from a user gesture (click/keydown/
   * touchend). While locked, cue requests are queued (not silently dropped)
   * until their TTL; a successful unlock immediately flushes the still-valid
   * highest-priority cue. Resolves false when the browser refuses to start
   * audio or Web Audio is unavailable.
   */
  unlock(): Promise<boolean> {
    if (this.shutdownFlag) return Promise.resolve(false);
    if (this.unlockPromise) return this.unlockPromise;
    // Publish a gate promise *before* calling the backend: a backend may emit
    // a state change synchronously from resume(), and a listener could call
    // unlock() re-entrantly. The gate makes all callers share one attempt.
    let resolveGate!: (value: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      resolveGate = resolve;
    });
    this.unlockPromise = gate;
    // performUnlock starts synchronously, so backend.unlock()/resume() still
    // runs inside the caller's user-gesture task.
    this.performUnlock().then(
      (ok) => {
        if (this.unlockPromise === gate) this.unlockPromise = null;
        resolveGate(ok);
      },
      () => {
        if (this.unlockPromise === gate) this.unlockPromise = null;
        resolveGate(false);
      },
    );
    return gate;
  }

  /**
   * GPWS master switch. false stops the active cue and clears the queue
   * immediately. true only enables future requests; it never replays cleared
   * cues and does not unlock the AudioContext.
   */
  setEnabled(enabled: boolean): void {
    if (this.shutdownFlag) return;
    this.applyEffects(this.scheduler.setEnabled(enabled, this.now()));
    this.notify();
  }

  /**
   * Queue a cue. Returns whether it was accepted. Requests while locked are
   * accepted and queued until TTL/unlock. Requests while disabled/hidden/
   * shutdown are rejected.
   */
  enqueue(cue: AudioCueId, options: CueRequestOptions = {}): CueRequestResult {
    const result = this.scheduler.enqueue(cue, this.now(), options);
    this.applyEffects(result.effects);
    if (result.accepted) this.notify();
    return toPublicResult(result);
  }

  /**
   * Urgent cue request. Safety priority still applies: it only pre-empts an
   * active cue of strictly lower priority and cannot jump ahead of a higher
   * priority pending cue. A pending identical cue is promoted instead of
   * duplicated. Repeat guard can be bypassed with `{force:true}`.
   */
  playNow(cue: AudioCueId, options: CueRequestOptions = {}): CueRequestResult {
    const result = this.scheduler.playNow(cue, this.now(), options);
    this.applyEffects(result.effects);
    if (result.accepted) this.notify();
    return toPublicResult(result);
  }

  /** Stop the active cue and clear every pending cue. */
  stopAll(): void {
    if (this.shutdownFlag) return;
    this.applyEffects(this.scheduler.stopAll(this.now()));
    this.notify();
  }

  /**
   * Page/app visibility. true stops the active cue and clears pending cues.
   * false never replays anything (no "stale catch-up" after returning).
   * In browsers this is wired automatically to `document.visibilitychange`;
   * mobile OS audio interruptions are also surfaced via context state changes.
   */
  setHidden(hidden: boolean): void {
    if (this.shutdownFlag) return;
    this.applyEffects(this.scheduler.setHidden(hidden, this.now()));
    this.notify();
  }

  getState(): AudioManagerState {
    const schedulerState = this.scheduler.getState();
    let outputState: AudioOutputState = 'unavailable';
    try {
      outputState = this.backend.getOutputState();
    } catch {
      outputState = 'unavailable';
    }
    return {
      enabled: schedulerState.enabled,
      hidden: schedulerState.hidden,
      unlocked: schedulerState.unlocked,
      shutdown: schedulerState.shutdown || this.shutdownFlag,
      active: schedulerState.active,
      pending: schedulerState.pending,
      stats: schedulerState.stats,
      outputState,
      lastError: this.lastError,
    };
  }

  /** Subscribe to state changes (queue, active cue, lock/visibility/switch). */
  onStateChange(listener: (state: AudioManagerState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Stop everything, detach listeners/timers, and dispose the backend
   * (closes the AudioContext and drops decoded buffers). Idempotent.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.shutdownFlag) return Promise.resolve();
    let resolveShutdown!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });
    this.shutdownPromise = gate;
    this.shutdownFlag = true;
    this.clearExpiryTimer();

    try {
      this.detachVisibility?.();
    } catch {
      // best-effort cleanup
    }
    try {
      this.detachBackend?.();
    } catch {
      // best-effort cleanup
    }
    this.detachVisibility = null;
    this.detachBackend = null;

    this.applyEffects(this.scheduler.shutdown(this.now()));
    this.notify();
    this.listeners.clear();

    void (async () => {
      try {
        await this.backend.dispose();
      } catch (error) {
        this.lastError = toErrorMessage(error);
      }
      resolveShutdown();
    })();
    return gate;
  }

  // -------------------------------------------------------------- internals

  private async performUnlock(): Promise<boolean> {
    let ok = false;
    try {
      ok = Boolean(await this.backend.unlock());
    } catch (error) {
      this.lastError = toErrorMessage(error);
      ok = false;
    }
    if (this.shutdownFlag) return false;
    if (!ok) {
      this.lastError = '音频输出尚未解锁：需要在用户手势中调用 unlock()';
    }
    this.applyEffects(this.scheduler.setUnlocked(ok, this.now()));
    this.notify();
    return ok;
  }

  private handleOutputState(state: AudioOutputState): void {
    if (this.shutdownFlag) return;
    const effects = this.scheduler.setUnlocked(state === 'running', this.now());
    this.applyEffects(effects);
    this.notify();
  }

  private startPlayback(effect: PlayEffect): void {
    const spec = findCueSpec(effect.cue);
    if (!spec) {
      this.finishPlayback(effect.token, false, new Error(`未知音频 cue：${String(effect.cue)}`));
      return;
    }
    const url = spec.source === 'asset' ? resolveCueAsset(effect.cue, this.baseUrl) : null;

    let handle: PlaybackHandle;
    try {
      handle = this.backend.play({
        cue: effect.cue,
        spec,
        url,
        token: effect.token,
      });
    } catch (error) {
      this.finishPlayback(effect.token, false, error);
      return;
    }

    const token = effect.token;
    let resultPromise: Promise<PlaybackResult>;
    try {
      resultPromise = Promise.resolve(handle.result);
    } catch (error) {
      this.finishPlayback(token, false, error);
      return;
    }

    void resultPromise.then(
      (result) => {
        if (this.shutdownFlag) return;
        if (result && result.status === 'ended') {
          this.finishPlayback(token, true);
        } else if (result && result.status === 'failed') {
          this.finishPlayback(token, false, result.error);
        } else {
          // 'stopped' or a malformed result from a custom backend.
          this.finishPlayback(token, false, new Error('播放被中断'));
        }
      },
      (error: unknown) => {
        if (this.shutdownFlag) return;
        this.finishPlayback(token, false, error);
      },
    );
  }

  private finishPlayback(token: number, ended: boolean, error?: unknown): void {
    if (this.shutdownFlag) return;
    const state = this.scheduler.getState();
    if (!state.active || state.active.token !== token) return;
    if (!ended) this.lastError = toErrorMessage(error ?? new Error('播放失败'));
    const effects = ended
      ? this.scheduler.playbackEnded(token, this.now())
      : this.scheduler.playbackFailed(token, this.now());
    this.applyEffects(effects);
    this.notify();
  }

  private applyEffects(effects: SchedulerEffect[]): void {
    for (const effect of effects) {
      if (effect.type === 'stop') {
        try {
          this.backend.stop();
        } catch (error) {
          this.lastError = toErrorMessage(error);
        }
      } else {
        this.startPlayback(effect);
      }
    }
  }

  private notify(): void {
    this.rescheduleExpiry();
    if (this.listeners.size === 0 && !this.onStateChangeOption) return;
    const state = this.getState();
    if (this.onStateChangeOption) {
      try {
        this.onStateChangeOption(state);
      } catch {
        // A UI listener must not break the audio engine.
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(state);
      } catch {
        // Ignore observer failures.
      }
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer === null) return;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  /**
   * Prune pending cues when their TTL elapses even while locked/hidden-ish or
   * while a long active cue plays. The timer is unref'd under Node if
   * possible so a forgotten manager cannot keep a test process alive.
   */
  private rescheduleExpiry(): void {
    this.clearExpiryTimer();
    if (this.shutdownFlag) return;
    const pending = this.scheduler.getState().pending;
    if (pending.length === 0) return;
    let earliest = pending[0]!.expiresAt;
    for (const entry of pending) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    const delay = Math.max(0, earliest - this.now()) + 1;
    const timer = setTimeout(() => {
      this.expiryTimer = null;
      if (this.shutdownFlag) return;
      this.applyEffects(this.scheduler.tick(this.now()));
      this.notify();
    }, delay);
    this.expiryTimer = timer;
    const maybeUnref = timer as unknown as { unref?: () => void };
    if (typeof maybeUnref.unref === 'function') maybeUnref.unref();
  }
}

function toPublicResult(result: {
  accepted: boolean;
  outcome: CueRequestOutcome;
  reason?: SchedulerDropReason;
}): CueRequestResult {
  const publicResult: CueRequestResult = {
    accepted: result.accepted,
    outcome: result.outcome,
  };
  if (result.reason !== undefined) publicResult.reason = result.reason;
  return publicResult;
}
