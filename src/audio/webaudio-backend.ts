import type { SyntheticAudioCueId } from './manifest';
import type {
  AudioBackend,
  AudioOutputState,
  PlaybackHandle,
  PlaybackRequest,
  PlaybackResult,
} from './backend';

/**
 * Default browser backend built on the Web Audio API only (no audio library,
 * no network beyond fetching the app's own local MP3 files).
 *
 *  - One cue at a time: a new `play` cancels the previous source/decode.
 *  - MP3 files are fetched from the resolved local URL, decoded once, cached
 *    as `AudioBuffer`s, and played through a fresh BufferSource + GainNode.
 *  - `cchord` and `100_kt` are synthesised with oscillators and envelopes;
 *    they never fetch or reuse an altitude MP3.
 *  - Decode, fetch and node-start failures resolve as `{status:'failed'}`;
 *    they never reject a handle and never throw out of `play`.
 *  - The AudioContext is created lazily inside `unlock()` so the first
 *    `resume()` happens during a user gesture.
 */

export interface WebAudioBackendOptions {
  /** Injectable fetch for tests/offline harnesses; defaults to global fetch. */
  fetch?: typeof fetch;
  /** Injectable AudioContext factory (tests / non-browser hosts). */
  createContext?: () => AudioContext;
  /** Master gain 0..1. Default 0.85. */
  volume?: number;
  /** Allow oscillator-based `cchord` / `100_kt`. Default true. */
  synthEnabled?: boolean;
}

type AudioContextFactory = () => AudioContext;

interface CurrentPlayback {
  cancel: () => void;
}

function defaultContextFactory(): AudioContextFactory | null {
  const scope = globalThis as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
  return Ctor ? () => new Ctor() : null;
}

function normalizeOutputState(state: string): AudioOutputState {
  if (state === 'running') return 'running';
  if (state === 'closed') return 'closed';
  // Covers 'suspended' and Safari's non-standard 'interrupted'.
  return 'suspended';
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 0.85;
  return Math.min(1, Math.max(0, value));
}

function failedResult(error: unknown): PlaybackResult {
  return { status: 'failed', error };
}

function makeFailedHandle(error: unknown): PlaybackHandle {
  return { result: Promise.resolve(failedResult(error)) };
}

/** Supports both the promise form and the legacy callback form. */
function decodeAudioBuffer(ctx: AudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const onSuccess = (buffer: AudioBuffer): void => {
      if (settled) return;
      settled = true;
      resolve(buffer);
    };
    const onError = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(`音频解码失败：${String(error)}`));
    };
    try {
      const maybePromise = ctx.decodeAudioData(data, onSuccess, onError);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(onSuccess, onError);
      }
    } catch (error) {
      onError(error);
    }
  });
}

export class WebAudioBackend implements AudioBackend {
  private readonly fetchImpl: typeof fetch;
  private readonly contextFactory: AudioContextFactory | null;
  private readonly volume: number;
  private readonly synthEnabled: boolean;

  private context: AudioContext | null = null;
  private disposed = false;
  private contextCreationFailed = false;

  /** Monotonic generation used to invalidate stale async decodes. */
  private generation = 0;
  private current: CurrentPlayback | null = null;

  private readonly buffers = new Map<string, AudioBuffer>();
  private readonly inflightDecodes = new Map<string, Promise<AudioBuffer>>();
  private readonly stateListeners = new Set<(state: AudioOutputState) => void>();
  private lastReportedState: AudioOutputState = 'suspended';

  constructor(options: WebAudioBackendOptions = {}) {
    const globalFetch = (globalThis as { fetch?: typeof fetch }).fetch;
    this.fetchImpl =
      options.fetch ??
      (globalFetch
        ? globalFetch.bind(globalThis)
        : ((async () => {
            throw new Error('fetch 不可用，无法加载本地音频');
          }) as unknown as typeof fetch));
    this.contextFactory = options.createContext ?? defaultContextFactory();
    this.volume = clampVolume(options.volume ?? 0.85);
    this.synthEnabled = options.synthEnabled ?? true;
  }

  // ------------------------------------------------------------ AudioBackend

  /**
   * Create/resume the AudioContext. Call this synchronously from a click,
   * touchend or keydown handler: Web Audio requires a user gesture before the
   * context may output sound. Safe to call repeatedly.
   */
  async unlock(): Promise<boolean> {
    if (this.disposed) return false;
    const ctx = this.ensureContext();
    if (!ctx) {
      this.emitOutputState(true);
      return false;
    }

    let resumePromise: Promise<unknown>;
    try {
      resumePromise = ctx.state === 'running' ? Promise.resolve() : Promise.resolve(ctx.resume());
    } catch (error) {
      this.emitOutputState(true);
      return false;
    }

    // A silent 1-sample buffer helps older iOS Safari fully unlock output.
    // It is started synchronously while the gesture is still on the stack.
    this.warmup(ctx);

    try {
      await resumePromise;
    } catch {
      this.emitOutputState(true);
      return false;
    }
    if (this.disposed) return false;

    const running = ctx.state === 'running';
    this.emitOutputState(true);
    return running;
  }

  play(request: PlaybackRequest): PlaybackHandle {
    const generation = ++this.generation;
    this.cancelCurrent();
    if (this.disposed) return makeFailedHandle(new Error('音频后端已关闭'));

    const ctx = this.context;
    if (!ctx) {
      // Tell the manager the output is not usable so it can stop/lock instead
      // of blindly draining queued alerts as failures.
      this.emitOutputState(true);
      return makeFailedHandle(
        new Error('AudioContext 尚未解锁：请在用户手势中调用 unlock()'),
      );
    }
    if (ctx.state !== 'running') {
      this.emitOutputState(true);
      return makeFailedHandle(
        new Error('AudioContext 未处于 running 状态：请重新调用 unlock()'),
      );
    }

    if (request.spec.source === 'synth') {
      if (!this.synthEnabled) {
        return makeFailedHandle(new Error(`合成提示音已禁用：${request.cue}`));
      }
      return this.playSynth(ctx, request.cue as SyntheticAudioCueId, generation);
    }
    if (!request.url) {
      return makeFailedHandle(new Error(`缺少本地音频 URL：${request.cue}`));
    }
    return this.playAsset(ctx, request.url, generation);
  }

  /** Stop and invalidate the current playback and any in-flight fetch/decode. */
  stop(): void {
    this.generation += 1;
    this.cancelCurrent();
  }

  getOutputState(): AudioOutputState {
    if (this.disposed) return 'closed';
    if (this.context) return normalizeOutputState(this.context.state);
    if (this.contextCreationFailed) return 'unavailable';
    return this.contextFactory ? 'suspended' : 'unavailable';
  }

  setOutputStateListener(listener: (state: AudioOutputState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.cancelCurrent();
    const ctx = this.context;
    this.context = null;
    this.buffers.clear();
    this.inflightDecodes.clear();
    this.stateListeners.clear();
    if (ctx) {
      try {
        if (typeof ctx.removeEventListener === 'function') {
          ctx.removeEventListener('statechange', this.handleStateChange);
        }
      } catch {
        // Ignore cleanup errors from partially implemented contexts.
      }
      try {
        if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
          await Promise.resolve(ctx.close());
        }
      } catch {
        // Closing an already-closed context is harmless.
      }
    }
  }

  // -------------------------------------------------------------- internals

  private ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (this.context) return this.context;
    if (!this.contextFactory) {
      this.contextCreationFailed = true;
      return null;
    }
    try {
      const ctx = this.contextFactory();
      this.context = ctx;
      this.contextCreationFailed = false;
      this.lastReportedState = normalizeOutputState(ctx.state);
      try {
        ctx.addEventListener('statechange', this.handleStateChange);
      } catch {
        try {
          ctx.onstatechange = this.handleStateChange;
        } catch {
          // State events are optional; unlock() still reports synchronously.
        }
      }
      return ctx;
    } catch {
      this.contextCreationFailed = true;
      this.context = null;
      return null;
    }
  }

  private handleStateChange = (): void => {
    if (this.disposed) return;
    this.emitOutputState(false);
  };

  private emitOutputState(force: boolean): void {
    if (this.disposed) return;
    const state = this.getOutputState();
    if (!force && state === this.lastReportedState) return;
    this.lastReportedState = state;
    for (const listener of [...this.stateListeners]) {
      try {
        listener(state);
      } catch {
        // A broken observer must never break audio state handling.
      }
    }
  }

  private warmup(ctx: AudioContext): void {
    try {
      if (typeof ctx.createBuffer !== 'function' || typeof ctx.createBufferSource !== 'function') {
        return;
      }
      const sampleRate = ctx.sampleRate > 0 ? ctx.sampleRate : 44100;
      const buffer = ctx.createBuffer(1, 1, sampleRate);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      // Warm-up is best-effort.
    }
  }

  private cancelCurrent(): void {
    const current = this.current;
    this.current = null;
    if (!current) return;
    try {
      current.cancel();
    } catch {
      // Cancellation must be best-effort.
    }
  }

  private loadBuffer(ctx: AudioContext, url: string): Promise<AudioBuffer> {
    const cached = this.buffers.get(url);
    if (cached) return Promise.resolve(cached);
    const inflight = this.inflightDecodes.get(url);
    if (inflight) return inflight;

    const load = (async (): Promise<AudioBuffer> => {
      const response = await this.fetchImpl(url);
      if (!response || !response.ok) {
        throw new Error(`加载音频失败（HTTP ${response ? response.status : '无响应'}）：${url}`);
      }
      const data = await response.arrayBuffer();
      if (!data || data.byteLength === 0) {
        throw new Error(`音频文件为空：${url}`);
      }
      const buffer = await decodeAudioBuffer(ctx, data);
      if (this.disposed) throw new Error('音频后端已关闭');
      this.buffers.set(url, buffer);
      return buffer;
    })();

    this.inflightDecodes.set(url, load);
    void load.then(
      () => this.inflightDecodes.delete(url),
      () => this.inflightDecodes.delete(url),
    );
    return load;
  }

  private playAsset(ctx: AudioContext, url: string, generation: number): PlaybackHandle {
    let settled = false;
    let resolveResult!: (result: PlaybackResult) => void;
    const result = new Promise<PlaybackResult>((resolve) => {
      resolveResult = resolve;
    });
    let record: CurrentPlayback | null = null;
    let source: AudioBufferSourceNode | null = null;
    let gain: GainNode | null = null;

    const cleanup = (): void => {
      try {
        source?.disconnect();
      } catch {
        // ignore
      }
      try {
        gain?.disconnect();
      } catch {
        // ignore
      }
    };
    const settle = (value: PlaybackResult): void => {
      if (settled) return;
      settled = true;
      if (this.current === record) this.current = null;
      resolveResult(value);
    };

    record = {
      cancel: () => {
        try {
          source?.stop();
        } catch {
          // ignore
        }
        cleanup();
        settle({ status: 'stopped' });
      },
    };

    this.loadBuffer(ctx, url).then(
      (buffer) => {
        if (settled) return;
        if (generation !== this.generation || this.disposed) {
          settle({ status: 'stopped' });
          return;
        }
        if (ctx.state !== 'running') {
          settle(failedResult(new Error('AudioContext 在解码期间不再处于 running 状态')));
          return;
        }
        try {
          source = ctx.createBufferSource();
          source.buffer = buffer;
          gain = ctx.createGain();
          gain.gain.value = this.volume;
          source.connect(gain);
          gain.connect(ctx.destination);
          this.current = record;
          source.onended = () => {
            cleanup();
            settle({ status: 'ended' });
          };
          source.start(0);
        } catch (error) {
          cleanup();
          settle(failedResult(error));
        }
      },
      (error: unknown) => {
        if (generation !== this.generation || this.disposed) {
          settle({ status: 'stopped' });
          return;
        }
        settle(failedResult(error));
      },
    );

    return { result };
  }

  /**
   * Oscillator-only cues. `cchord` is a C-major triad (C5/E5/G5), `100_kt` is
   * a short two-tone beep. Both are intentionally unlike the MP3 callouts.
   */
  private playSynth(ctx: AudioContext, cue: SyntheticAudioCueId, generation: number): PlaybackHandle {
    if (generation !== this.generation || this.disposed) {
      return { result: Promise.resolve({ status: 'stopped' }) };
    }

    const sources: AudioScheduledSourceNode[] = [];
    const nodes: AudioNode[] = [];
    let master: GainNode | null = null;
    let settled = false;
    let resolveResult!: (result: PlaybackResult) => void;
    const result = new Promise<PlaybackResult>((resolve) => {
      resolveResult = resolve;
    });
    let record: CurrentPlayback | null = null;

    const cleanup = (): void => {
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    };
    const settle = (value: PlaybackResult): void => {
      if (settled) return;
      settled = true;
      if (this.current === record) this.current = null;
      resolveResult(value);
    };
    record = {
      cancel: () => {
        for (const sourceNode of sources) {
          try {
            sourceNode.stop();
          } catch {
            // ignore
          }
        }
        cleanup();
        settle({ status: 'stopped' });
      },
    };

    const baseTime =
      typeof ctx.currentTime === 'number' && Number.isFinite(ctx.currentTime)
        ? ctx.currentTime
        : 0;
    const startAt = baseTime + 0.01;

    const scheduleTone = (
      frequency: number,
      offsetSeconds: number,
      durationSeconds: number,
      peak: number,
    ): OscillatorNode => {
      if (!master) throw new Error('主增益节点尚未创建');
      const oscillator = ctx.createOscillator();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      const envelope = ctx.createGain();
      const start = startAt + offsetSeconds;
      const attackEnd = start + Math.min(0.02, durationSeconds / 2);
      const end = start + durationSeconds;
      envelope.gain.setValueAtTime(0.0001, start);
      envelope.gain.exponentialRampToValueAtTime(peak, attackEnd);
      envelope.gain.exponentialRampToValueAtTime(0.0001, end);
      oscillator.connect(envelope);
      envelope.connect(master);
      oscillator.start(start);
      oscillator.stop(end + 0.02);
      sources.push(oscillator);
      nodes.push(oscillator, envelope);
      return oscillator;
    };

    try {
      master = ctx.createGain();
      master.gain.value = this.volume;
      master.connect(ctx.destination);
      nodes.push(master);
      this.current = record;

      let last: OscillatorNode;
      if (cue === 'cchord') {
        // C5, E5, G5: a soft C-major triad lasting ~0.75 s.
        const chord = [523.25, 659.25, 783.99];
        last = scheduleTone(chord[0]!, 0, 0.75, 0.2);
        for (let index = 1; index < chord.length; index += 1) {
          last = scheduleTone(chord[index]!, 0, 0.75, 0.2);
        }
      } else {
        // Short high-low two-tone beep (~0.27 s), clearly not a spoken callout.
        scheduleTone(1174.66, 0, 0.1, 0.24);
        last = scheduleTone(880, 0.14, 0.12, 0.24);
      }
      last.onended = () => {
        cleanup();
        settle({ status: 'ended' });
      };
    } catch (error) {
      cleanup();
      settle(failedResult(error));
    }

    return { result };
  }
}
