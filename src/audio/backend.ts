import type { AudioCueId } from '../types';
import type { AudioCueSpec } from './manifest';

/** Observable state of the audio output device/context. */
export type AudioOutputState = 'running' | 'suspended' | 'closed' | 'unavailable';

export interface PlaybackRequest {
  cue: AudioCueId;
  spec: AudioCueSpec;
  /** Resolved local URL for asset cues; null for synthetic cues. */
  url: string | null;
  /** Scheduler activation token, passed through for correlation. */
  token: number;
}

/**
 * `ended` means playback finished naturally. `stopped` means it was cancelled
 * (by the manager or by the backend itself). `failed` means decode/fetch/start
 * failed. Handles must never reject their `result`; failures are values.
 */
export type PlaybackResult =
  | { status: 'ended' }
  | { status: 'stopped' }
  | { status: 'failed'; error: unknown };

export interface PlaybackHandle {
  readonly result: Promise<PlaybackResult>;
}

/**
 * Minimal single-channel playback contract. Implementations may be injected
 * into `AudioManager` for tests, E2E harnesses, or alternative audio sinks.
 *
 * `play` must cancel any previous playback before starting the requested cue.
 * `stop` must be idempotent and must cancel even a pending fetch/decode.
 */
export interface AudioBackend {
  /** Must be invoked from a user gesture. Resolves true only when output is running. */
  unlock(): Promise<boolean>;
  play(request: PlaybackRequest): PlaybackHandle;
  stop(): void;
  getOutputState(): AudioOutputState;
  /**
   * Optional. The backend reports context changes such as OS interruption,
   * suspension, or an externally resumed context.
   */
  setOutputStateListener?(listener: (state: AudioOutputState) => void): () => void;
  /** Release contexts, nodes and caches. Idempotent. */
  dispose(): void | Promise<void>;
}
