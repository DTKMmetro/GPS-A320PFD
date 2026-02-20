import type { AudioCueId } from '../types';
import { findCueSpec, type AudioCueSpec, type CuePriorityTier } from './manifest';

/**
 * Pure, deterministic single-channel cue scheduler.
 *
 * It owns *policy* only: priorities, FIFO ordering inside a priority, repeat
 * guards, queue TTL, enable/hidden/unlock lifecycle and pre-emption. It never
 * touches DOM, timers, audio nodes or files. Callers pass a monotonic-ish
 * millisecond timestamp to every mutating method and apply the returned
 * `play` / `stop` effects to a backend.
 *
 * Core invariants:
 *  - At most one active cue; at most one `play` effect per call.
 *  - A newly requested (or promoted) cue pre-empts the active cue only when it
 *    has a strictly higher priority. Equal priority never interrupts.
 *  - Pending cues are ordered by priority DESC, then `urgent` (playNow) first,
 *    then request order. All RA height callouts share one priority, so they
 *    play in request order.
 *  - Identical cue ids are de-duplicated while active or pending; after a cue
 *    ends/starts again, a per-cue minimum repeat interval applies.
 *  - `disabled`, `hidden` and `shutdown` drop new requests and clear pending
 *    cues. Re-enabling or becoming visible never resurrects old cues.
 *  - Locked (`unlocked=false`) queues requests (so callouts are not silently
 *    lost before the first gesture) until TTL expiry; unlock flushes only the
 *    still-valid ones. Losing unlock stops the active cue and keeps pending
 *    cues until their TTL.
 */

export type SchedulerDropReason =
  | 'disabled'
  | 'hidden'
  | 'shutdown'
  | 'invalid'
  | 'duplicate'
  | 'repeat'
  | 'expired'
  | 'queue_full'
  | 'stopped';

export type SchedulerStopReason =
  | 'preempted'
  | 'disabled'
  | 'hidden'
  | 'shutdown'
  | 'stop_all'
  | 'unlock_lost';

export type PlayStartReason = 'start' | 'preempt' | 'advance' | 'flush';

export type CueRequestOutcome = 'started' | 'queued' | 'promoted' | 'dropped';

export interface CueRequestOptions {
  /**
   * Bypass the per-cue minimum repeat interval. It never bypasses a duplicate
   * check (an identical active/pending cue is still not stacked).
   */
  force?: boolean;
  /** Free-form label carried into state/effects (e.g. "500 ft"). */
  text?: string;
}

export interface PendingCue {
  cue: AudioCueId;
  priority: number;
  tier: CuePriorityTier;
  queuedAt: number;
  expiresAt: number;
  seq: number;
  urgent: boolean;
  text?: string;
}

export interface ActiveCue {
  cue: AudioCueId;
  priority: number;
  tier: CuePriorityTier;
  token: number;
  startedAt: number;
  urgent: boolean;
  text?: string;
}

export interface PlayEffect {
  type: 'play';
  cue: AudioCueId;
  token: number;
  priority: number;
  startedAt: number;
  reason: PlayStartReason;
  urgent: boolean;
  text?: string;
}

export interface StopEffect {
  type: 'stop';
  cue: AudioCueId;
  token: number;
  reason: SchedulerStopReason;
}

export type SchedulerEffect = PlayEffect | StopEffect;

export interface SchedulerRequestResult {
  accepted: boolean;
  outcome: CueRequestOutcome;
  reason?: SchedulerDropReason;
  effects: SchedulerEffect[];
}

export interface SchedulerStats {
  started: number;
  completed: number;
  failed: number;
  /** Active cues cut off by a strictly higher-priority cue. */
  preempted: number;
  /** Active cues stopped by disable/hide/stopAll/shutdown/unlock-loss. */
  stopped: number;
  /** Requests rejected or pending cues discarded before they could start. */
  dropped: Record<SchedulerDropReason, number>;
}

export interface SchedulerState {
  enabled: boolean;
  hidden: boolean;
  unlocked: boolean;
  shutdown: boolean;
  maxQueue: number;
  active: ActiveCue | null;
  pending: PendingCue[];
  lastStartedAt: Partial<Record<AudioCueId, number>>;
  stats: SchedulerStats;
}

export interface CueSchedulerOptions {
  enabled?: boolean;
  hidden?: boolean;
  unlocked?: boolean;
  /** Maximum pending cues (active is not counted). Default 32, minimum 1. */
  maxQueue?: number;
}

function emptyDropped(): Record<SchedulerDropReason, number> {
  return {
    disabled: 0,
    hidden: 0,
    shutdown: 0,
    invalid: 0,
    duplicate: 0,
    repeat: 0,
    expired: 0,
    queue_full: 0,
    stopped: 0,
  };
}

function comparePending(a: PendingCue, b: PendingCue): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
  return a.seq - b.seq;
}

export class CueScheduler {
  private enabled: boolean;
  private hidden: boolean;
  private unlocked: boolean;
  private shutdownFlag = false;
  private readonly maxQueue: number;
  private active: ActiveCue | null = null;
  private pending: PendingCue[] = [];
  private lastStartedAt: Partial<Record<AudioCueId, number>> = {};
  private stats: SchedulerStats = {
    started: 0,
    completed: 0,
    failed: 0,
    preempted: 0,
    stopped: 0,
    dropped: emptyDropped(),
  };
  private nextToken = 0;
  private nextSeq = 0;

  constructor(options: CueSchedulerOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.hidden = options.hidden ?? false;
    this.unlocked = options.unlocked ?? false;
    const requestedMax = options.maxQueue;
    this.maxQueue =
      typeof requestedMax === 'number' && Number.isFinite(requestedMax)
        ? Math.max(1, Math.floor(requestedMax))
        : 32;
  }

  // ------------------------------------------------------------------ API

  /**
   * Queue a cue. It starts immediately if the channel is idle and unlocked
   * (queued / flush semantics apply otherwise). Higher priority may pre-empt
   * the active cue.
   */
  enqueue(cue: AudioCueId, nowMs: number, options: CueRequestOptions = {}): SchedulerRequestResult {
    const effects: SchedulerEffect[] = [];
    const blocked = this.blockedReason();
    if (blocked) return this.dropped('dropped', blocked, effects);

    const spec = findCueSpec(cue);
    if (!spec) return this.dropped('dropped', 'invalid', effects);

    this.purgeExpired(nowMs);

    if (this.active?.cue === cue || this.pending.some((entry) => entry.cue === cue)) {
      return this.dropped('dropped', 'duplicate', effects);
    }
    if (!options.force && this.isWithinRepeat(cue, spec, nowMs)) {
      return this.dropped('dropped', 'repeat', effects);
    }

    const entry = this.makeEntry(spec, nowMs, false, options.text);
    this.pending.push(entry);
    this.sortPending();
    if (this.pending.length > this.maxQueue) {
      const evicted = this.pending.pop()!;
      if (evicted === entry) return this.dropped('dropped', 'queue_full', effects);
      this.stats.dropped.queue_full += 1;
    }

    this.reconcile(nowMs, 'start', effects);
    return {
      accepted: true,
      outcome: this.startedIn(effects, cue) ? 'started' : 'queued',
      effects,
    };
  }

  /**
   * Urgent request: same safety rules as `enqueue`, but the cue is marked
   * urgent (it jumps ahead of non-urgent cues in its own priority tier) and,
   * if it is already pending, it is promoted instead of being de-duplicated.
   * It never interrupts an equal-or-higher-priority active cue.
   */
  playNow(cue: AudioCueId, nowMs: number, options: CueRequestOptions = {}): SchedulerRequestResult {
    const effects: SchedulerEffect[] = [];
    const blocked = this.blockedReason();
    if (blocked) return this.dropped('dropped', blocked, effects);

    const spec = findCueSpec(cue);
    if (!spec) return this.dropped('dropped', 'invalid', effects);

    this.purgeExpired(nowMs);

    if (this.active?.cue === cue) {
      return this.dropped('dropped', 'duplicate', effects);
    }

    const existing = this.pending.find((entry) => entry.cue === cue);
    let promoted = false;
    if (existing) {
      existing.urgent = true;
      if (options.text !== undefined) existing.text = options.text;
      this.sortPending();
      promoted = true;
    } else {
      if (!options.force && this.isWithinRepeat(cue, spec, nowMs)) {
        return this.dropped('dropped', 'repeat', effects);
      }
      const entry = this.makeEntry(spec, nowMs, true, options.text);
      this.pending.push(entry);
      this.sortPending();
      if (this.pending.length > this.maxQueue) {
        const evicted = this.pending.pop()!;
        if (evicted === entry) return this.dropped('dropped', 'queue_full', effects);
        this.stats.dropped.queue_full += 1;
      }
    }

    this.reconcile(nowMs, 'start', effects);
    let outcome: CueRequestOutcome;
    if (this.startedIn(effects, cue)) outcome = 'started';
    else if (promoted) outcome = 'promoted';
    else outcome = 'queued';
    return { accepted: true, outcome, effects };
  }

  /** Complete the active playback (called with the token from a play effect). */
  playbackEnded(token: number, nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    if (!this.active || this.active.token !== token) return [];
    this.stats.completed += 1;
    this.active = null;
    const effects: SchedulerEffect[] = [];
    this.startNext(nowMs, 'advance', effects);
    return effects;
  }

  /**
   * Decode/start/playback failure for the active token. The failed request is
   * not retried automatically; the next pending cue is started.
   */
  playbackFailed(token: number, nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    if (!this.active || this.active.token !== token) return [];
    this.stats.failed += 1;
    this.active = null;
    const effects: SchedulerEffect[] = [];
    this.startNext(nowMs, 'advance', effects);
    return effects;
  }

  /**
   * Expire stale pending cues and, if possible, start the next one. Safe to
   * call periodically; never advances while locked/hidden/disabled.
   */
  tick(nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    const effects: SchedulerEffect[] = [];
    this.purgeExpired(nowMs);
    this.reconcile(nowMs, 'start', effects);
    return effects;
  }

  /**
   * GPWS switch. Turning it off stops the active cue and clears pending cues
   * immediately; turning it on does not replay anything by itself.
   */
  setEnabled(enabled: boolean, _nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    const effects: SchedulerEffect[] = [];
    if (!enabled) {
      this.enabled = false;
      this.stopActive('disabled', effects);
      this.clearPending('disabled');
      return effects;
    }
    this.enabled = true;
    return effects;
  }

  /**
   * Page/app visibility. Hidden stops the active cue and clears pending cues.
   * Visible does not replay anything and does not auto-flush old requests.
   */
  setHidden(hidden: boolean, _nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    const effects: SchedulerEffect[] = [];
    if (hidden) {
      this.hidden = true;
      this.stopActive('hidden', effects);
      this.clearPending('hidden');
      return effects;
    }
    this.hidden = false;
    return effects;
  }

  /**
   * Audio-context unlock state. Becoming unlocked flushes still-valid pending
   * cues; losing unlock stops the active cue (it is not resumed) while
   * pending cues remain until TTL expiry.
   */
  setUnlocked(unlocked: boolean, nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    const effects: SchedulerEffect[] = [];
    if (!unlocked) {
      this.unlocked = false;
      this.stopActive('unlock_lost', effects);
      this.purgeExpired(nowMs);
      return effects;
    }
    this.unlocked = true;
    this.purgeExpired(nowMs);
    this.reconcile(nowMs, 'flush', effects);
    return effects;
  }

  /** Stop the active cue and clear every pending cue. */
  stopAll(_nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    const effects: SchedulerEffect[] = [];
    this.stopActive('stop_all', effects);
    this.clearPending('stopped');
    return effects;
  }

  /** Terminal state: stop everything and refuse all later requests. */
  shutdown(_nowMs: number): SchedulerEffect[] {
    if (this.shutdownFlag) return [];
    const effects: SchedulerEffect[] = [];
    this.stopActive('shutdown', effects);
    this.clearPending('shutdown');
    this.shutdownFlag = true;
    this.unlocked = false;
    return effects;
  }

  /** Deep-enough snapshot; callers cannot mutate scheduler internals. */
  getState(): SchedulerState {
    return {
      enabled: this.enabled,
      hidden: this.hidden,
      unlocked: this.unlocked,
      shutdown: this.shutdownFlag,
      maxQueue: this.maxQueue,
      active: this.active ? { ...this.active } : null,
      pending: this.pending.map((entry) => ({ ...entry })),
      lastStartedAt: { ...this.lastStartedAt },
      stats: {
        ...this.stats,
        dropped: { ...this.stats.dropped },
      },
    };
  }

  // ------------------------------------------------------------- internals

  private blockedReason(): SchedulerDropReason | null {
    if (this.shutdownFlag) return 'shutdown';
    if (!this.enabled) return 'disabled';
    if (this.hidden) return 'hidden';
    return null;
  }

  private dropped(
    outcome: CueRequestOutcome,
    reason: SchedulerDropReason,
    effects: SchedulerEffect[],
  ): SchedulerRequestResult {
    this.stats.dropped[reason] += 1;
    return { accepted: false, outcome, reason, effects };
  }

  private canPlay(): boolean {
    return !this.shutdownFlag && this.enabled && !this.hidden && this.unlocked;
  }

  private isWithinRepeat(cue: AudioCueId, spec: AudioCueSpec, nowMs: number): boolean {
    const last = this.lastStartedAt[cue];
    return last !== undefined && nowMs - last < spec.minRepeatMs;
  }

  private makeEntry(
    spec: AudioCueSpec,
    nowMs: number,
    urgent: boolean,
    text?: string,
  ): PendingCue {
    const entry: PendingCue = {
      cue: spec.id,
      priority: spec.priority,
      tier: spec.tier,
      queuedAt: nowMs,
      expiresAt: nowMs + spec.ttlMs,
      seq: this.nextSeq++,
      urgent,
    };
    if (text !== undefined) entry.text = text;
    return entry;
  }

  private sortPending(): void {
    this.pending.sort(comparePending);
  }

  private purgeExpired(nowMs: number): void {
    if (this.pending.length === 0) return;
    const kept: PendingCue[] = [];
    for (const entry of this.pending) {
      if (nowMs >= entry.expiresAt) this.stats.dropped.expired += 1;
      else kept.push(entry);
    }
    this.pending = kept;
  }

  private startedIn(effects: SchedulerEffect[], cue: AudioCueId): boolean {
    return effects.some((effect) => effect.type === 'play' && effect.cue === cue);
  }

  private stopActive(reason: SchedulerStopReason, effects: SchedulerEffect[]): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    if (reason === 'preempted') this.stats.preempted += 1;
    else this.stats.stopped += 1;
    effects.push({
      type: 'stop',
      cue: active.cue,
      token: active.token,
      reason,
    });
  }

  private clearPending(reason: 'disabled' | 'hidden' | 'shutdown' | 'stopped'): void {
    if (this.pending.length === 0) return;
    const count = this.pending.length;
    this.stats.dropped[reason] += count;
    this.pending = [];
  }

  /**
   * Bring playback state in line with policy: pre-empt for a strictly higher
   * priority pending cue, otherwise start the next cue if the channel is idle.
   */
  private reconcile(nowMs: number, startReason: PlayStartReason, effects: SchedulerEffect[]): void {
    if (!this.canPlay()) return;
    const top = this.pending[0];
    if (this.active) {
      if (top && top.priority > this.active.priority) {
        this.stopActive('preempted', effects);
        this.startNext(nowMs, 'preempt', effects);
      }
      return;
    }
    this.startNext(nowMs, startReason, effects);
  }

  private startNext(nowMs: number, reason: PlayStartReason, effects: SchedulerEffect[]): void {
    if (this.active || !this.canPlay()) return;
    this.purgeExpired(nowMs);
    const next = this.pending.shift();
    if (!next) return;
    const active: ActiveCue = {
      cue: next.cue,
      priority: next.priority,
      tier: next.tier,
      token: ++this.nextToken,
      startedAt: nowMs,
      urgent: next.urgent,
    };
    if (next.text !== undefined) active.text = next.text;
    this.active = active;
    this.lastStartedAt[next.cue] = nowMs;
    this.stats.started += 1;
    const effect: PlayEffect = {
      type: 'play',
      cue: active.cue,
      token: active.token,
      priority: active.priority,
      startedAt: active.startedAt,
      reason,
      urgent: active.urgent,
    };
    if (active.text !== undefined) effect.text = active.text;
    effects.push(effect);
  }
}
