import { MPS_TO_KNOTS, wrap360 } from '../core/units';
import {
  headingFromQuaternion,
  quatFromOrientationSample,
  type OrientationSample,
} from '../core/orientation';
import type { GpsFix } from './pipeline';

export interface GpsSourceCallbacks {
  onFix(fix: GpsFix): void;
  onError(message: string): void;
  onStart?(): void;
}

function geolocationErrorMessage(error: GeolocationPositionError): string {
  switch (error.code) {
    case error.PERMISSION_DENIED:
      return '定位权限被拒绝，请允许位置访问';
    case error.POSITION_UNAVAILABLE:
      return '当前无法获取 GPS 位置';
    case error.TIMEOUT:
      return 'GPS 定位超时，正在重试';
    default:
      return error.message || 'GPS 定位失败';
  }
}

/**
 * Browser Geolocation adapter.  Spec: coords.altitude is WGS-84 ellipsoidal
 * height, negative speed/altitude values are invalid, heading is true north.
 * A native WebView adapter can later replace this class without touching the
 * PFD pipeline.
 */
export class BrowserGpsSource {
  private watchId: number | null = null;
  private callbacks: GpsSourceCallbacks | null = null;

  get supported(): boolean {
    return typeof navigator !== 'undefined' && 'geolocation' in navigator;
  }

  get running(): boolean {
    return this.watchId !== null;
  }

  start(callbacks: GpsSourceCallbacks): boolean {
    this.stop();
    if (!this.supported) {
      callbacks.onError('此浏览器不支持地理位置定位');
      return false;
    }
    this.callbacks = callbacks;
    try {
      this.watchId = navigator.geolocation.watchPosition(
        (position) => {
          const { coords } = position;
          const altitude = typeof coords.altitude === 'number' && Number.isFinite(coords.altitude) ? coords.altitude : null;
          const speed =
            typeof coords.speed === 'number' && Number.isFinite(coords.speed) && coords.speed >= 0
              ? coords.speed * MPS_TO_KNOTS
              : null;
          const heading =
            typeof coords.heading === 'number' && Number.isFinite(coords.heading) && coords.heading >= 0
              ? coords.heading
              : null;
          const accuracy = Number.isFinite(coords.accuracy) ? coords.accuracy : null;
          const altitudeAccuracy =
            typeof coords.altitudeAccuracy === 'number' && Number.isFinite(coords.altitudeAccuracy)
              ? coords.altitudeAccuracy
              : null;
          callbacks.onFix({
            timestampMs: Date.now(),
            latitude: coords.latitude,
            longitude: coords.longitude,
            accuracyM: accuracy,
            ellipsoidAltM: altitude,
            altitudeAccuracyM: altitudeAccuracy,
            groundSpeedKt: speed,
            trackDeg: heading,
          });
        },
        (error) => callbacks.onError(geolocationErrorMessage(error)),
        { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
      );
      callbacks.onStart?.();
      return true;
    } catch (error) {
      callbacks.onError(error instanceof Error ? error.message : '无法启动 GPS 定位');
      this.watchId = null;
      return false;
    }
  }

  stop(): void {
    if (this.watchId !== null && this.supported) {
      navigator.geolocation.clearWatch(this.watchId);
    }
    this.watchId = null;
    this.callbacks = null;
  }
}

export type OrientationEventName = 'deviceorientationabsolute' | 'deviceorientation';

export const ORIENTATION_RELATIVE_EVENT: OrientationEventName = 'deviceorientation';
export const ORIENTATION_ABSOLUTE_EVENT: OrientationEventName = 'deviceorientationabsolute';

/**
 * An absolute-event heading older than this is not copied onto relative main
 * samples.  The pipeline then falls back to GPS track instead of showing an
 * expired magnetic heading.  (Android may deliver absolute events at ~1 Hz
 * with gaps longer than 3 s, while relative events arrive at ~6 Hz.)
 */
export const ABSOLUTE_HEADING_MAX_AGE_MS = 5000;

interface AbsoluteHeadingCache {
  /** Magnetic heading of the top of the display at the absolute event. */
  displayHeadingDeg: number;
  /** Screen orientation at the absolute event (kept for diagnostics/future use). */
  screenAngleDeg: number;
  capturedAtMs: number;
}

function finiteAngle(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Browser DeviceOrientation adapter.
 *
 * Both `deviceorientation` and `deviceorientationabsolute` drive the main tilt
 * sample stream (their union).  Real-device testing showed that either event
 * alone can be sparse (stationary tilted relative ~1 event in 2.5 s, absolute
 * ~2; at other times relative ~5.5 Hz and absolute ~15 Hz).  Using only one
 * event type therefore caused insufficient calibration samples and stale
 * attitude.
 *
 * Every main sample is forced into the same pure-gravity frame:
 * `alphaDeg = 0`, `absolute = false`; beta/gamma still come from the event.
 * The raw alpha of an absolute event is used ONLY to update a short-lived
 * "display-top magnetic heading" cache (full alpha/beta/gamma/screenAngle
 * quaternion + headingFromQuaternion).  Fresh cached headings are copied onto
 * every main sample as `compassHeadingDeg`, adjusted for the existing
 * attitudeFromQuaternion convention (heading = compassHeadingDeg +
 * screenAngleDeg), so the final heading equals the absolute display heading.
 * Stale headings (>5 s) are not attached, and the pipeline can fall back to
 * GPS track.  A main sample's raw yaw is deliberately never mixed into the
 * calibration/runtime quaternion reference frame.
 *
 * The iOS/webkitCompassHeading compass calculation is kept as-is (it takes
 * precedence when present).  Platforms that emit only one of the two event
 * types still produce main samples.
 */
export class BrowserOrientationSource {
  /** Primary (high-rate) main event name; absolute events are also listened to. */
  readonly eventName: OrientationEventName = ORIENTATION_RELATIVE_EVENT;
  private started = false;
  private relativeHandler: ((event: DeviceOrientationEvent) => void) | null = null;
  private absoluteHandler: ((event: DeviceOrientationEvent) => void) | null = null;
  private current: OrientationSample | null = null;
  private readonly subscribers = new Set<(sample: OrientationSample) => void>();
  private absoluteHeading: AbsoluteHeadingCache | null = null;

  get supported(): boolean {
    return typeof window !== 'undefined' && typeof window.DeviceOrientationEvent !== 'undefined';
  }

  get latest(): OrientationSample | null {
    return this.current;
  }

  get permissionRequestAvailable(): boolean {
    if (typeof window === 'undefined' || typeof window.DeviceOrientationEvent === 'undefined') return false;
    return typeof (window.DeviceOrientationEvent as unknown as { requestPermission?: unknown }).requestPermission === 'function';
  }

  /**
   * Must be called from a user gesture on browsers that gate motion sensors
   * (notably iOS Safari / WebKit).
   */
  async requestPermission(): Promise<'granted' | 'denied' | 'unsupported'> {
    if (!this.supported) return 'unsupported';
    if (!this.permissionRequestAvailable) return 'granted';
    try {
      const ctor = window.DeviceOrientationEvent as unknown as {
        requestPermission: () => Promise<'granted' | 'denied'>;
      };
      return await ctor.requestPermission();
    } catch {
      return 'denied';
    }
  }

  start(): void {
    if (this.started || !this.supported) return;
    this.started = true;
    this.absoluteHeading = null;
    this.relativeHandler = (event: DeviceOrientationEvent) =>
      this.handleOrientationEvent(event, ORIENTATION_RELATIVE_EVENT);
    this.absoluteHandler = (event: DeviceOrientationEvent) =>
      this.handleOrientationEvent(event, ORIENTATION_ABSOLUTE_EVENT);
    window.addEventListener(ORIENTATION_RELATIVE_EVENT, this.relativeHandler, true);
    window.addEventListener(ORIENTATION_ABSOLUTE_EVENT, this.absoluteHandler, true);
  }

  stop(): void {
    if (this.relativeHandler) {
      window.removeEventListener(ORIENTATION_RELATIVE_EVENT, this.relativeHandler, true);
    }
    if (this.absoluteHandler) {
      window.removeEventListener(ORIENTATION_ABSOLUTE_EVENT, this.absoluteHandler, true);
    }
    this.relativeHandler = null;
    this.absoluteHandler = null;
    this.started = false;
    this.current = null;
    this.absoluteHeading = null;
  }

  subscribe(callback: (sample: OrientationSample) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  private handleOrientationEvent(
    event: DeviceOrientationEvent,
    eventName: OrientationEventName,
  ): void {
    const nowMs = Date.now();
    const screenAngle = readScreenAngle();
    const alpha = finiteAngle(event.alpha);
    const beta = finiteAngle(event.beta);
    const gamma = finiteAngle(event.gamma);
    const webkitHeading = finiteAngle(
      (event as DeviceOrientationEvent & { webkitCompassHeading?: number }).webkitCompassHeading,
    );
    const isAbsoluteEvent = eventName === ORIENTATION_ABSOLUTE_EVENT;

    // Desktop browsers and some WebViews emit a single empty orientation
    // event.  Treating that as a real sensor sample would make the live page
    // claim the sensor is present but stale.  Ignore events with no angles
    // and no webkit compass reference.
    if (alpha === null && beta === null && gamma === null && webkitHeading === null) return;

    // The raw absolute angle set (full alpha, beta, gamma, screen angle) is
    // used ONLY for the magnetic display heading.  This is computed with the
    // same screen-angle adapter used by the rendering core.  It never enters
    // the main sample's quaternion, whose alpha is forced to zero below.
    if (isAbsoluteEvent && alpha !== null && beta !== null && gamma !== null) {
      const qAbsolute = quatFromOrientationSample({
        timestampMs: nowMs,
        alphaDeg: alpha,
        betaDeg: beta,
        gammaDeg: gamma,
        screenAngleDeg: screenAngle,
        absolute: true,
      });
      if (qAbsolute) {
        this.absoluteHeading = {
          displayHeadingDeg: headingFromQuaternion(qAbsolute),
          screenAngleDeg: screenAngle,
          capturedAtMs: nowMs,
        };
      }
    }

    let compass: number | null = null;
    if (webkitHeading !== null) {
      // webkitCompassHeading is the heading of the device top (already rotated
      // to the display top).  Keep it as the device-top reference here;
      // attitudeFromQuaternion adds the current screen angle exactly once to
      // obtain the display-top heading, matching the absolute-event path.
      compass = wrap360(webkitHeading);
    } else if (this.absoluteHeading !== null) {
      const ageMs = nowMs - this.absoluteHeading.capturedAtMs;
      if (ageMs >= 0 && ageMs <= ABSOLUTE_HEADING_MAX_AGE_MS) {
        // attitudeFromQuaternion computes headingDeg = compassHeadingDeg +
        // screenAngleDeg.  Subtract the current relative sample's screen
        // angle so that the final heading is the cached absolute display
        // heading (no double screen-angle rotation).
        compass = wrap360(this.absoluteHeading.displayHeadingDeg - screenAngle);
      }
    }

    // Empty/angle-less events with no usable heading are not sensor samples.
    if (alpha === null && beta === null && gamma === null && compass === null) return;

    // Main tilt sample: pure-gravity reference frame for both event types and
    // for every capture (calibration and runtime).  Raw alpha is intentionally
    // replaced by 0 so a sparse absolute event's yaw can never mix into the
    // pitch/roll quaternion frame; heading is conveyed separately via compass.
    const sample: OrientationSample = {
      timestampMs: nowMs,
      alphaDeg: 0,
      betaDeg: beta,
      gammaDeg: gamma,
      screenAngleDeg: screenAngle,
      absolute: false,
      compassHeadingDeg: compass,
    };
    this.current = sample;
    for (const subscriber of this.subscribers) subscriber(sample);
  }
}

export function readScreenAngle(): number {
  if (typeof window === 'undefined') return 0;
  const legacy = (window as Window & { orientation?: number }).orientation;
  const modern = typeof screen !== 'undefined' ? screen.orientation?.angle : undefined;
  const raw = typeof modern === 'number' && Number.isFinite(modern) ? modern : typeof legacy === 'number' ? legacy : 0;
  return ((raw % 360) + 360) % 360;
}

export interface OrientationBurstOptions {
  /** Base sampling window in ms. */
  durationMs?: number;
  /** Poll interval in ms. */
  intervalMs?: number;
  /**
   * Minimum unique samples desired.  If the base window ends with fewer
   * samples, polling continues (up to maxDurationMs) until this many arrive.
   * Defaults to 3 (the minimum accepted by calibrateLevel).
   */
  minSamples?: number;
  /** Hard upper bound for the extended polling window. */
  maxDurationMs?: number;
}

/**
 * Poll the latest sensor samples for a stationary window.  Calibration is
 * initiated by a user gesture, shows a progress message, and rejects if too
 * few samples arrive.
 *
 * Backward-compatible forms:
 *   collectOrientationBurst(source)
 *   collectOrientationBurst(source, 1200, 40)
 *   collectOrientationBurst(source, 2500, 40, { minSamples: 3 })
 *   collectOrientationBurst(source, { durationMs: 2500, minSamples: 3 })
 *
 * The default base window is 2500 ms and the default minimum is 3 samples.
 * If fewer than minSamples have arrived at the end of the base window, the
 * helper keeps polling up to maxDurationMs (default max(durationMs, 4000))
 * so sparse real-device streams can still calibrate.
 */
export function collectOrientationBurst(
  source: Pick<BrowserOrientationSource, 'latest'>,
  durationMsOrOptions: number | OrientationBurstOptions = 2500,
  intervalMs = 40,
  extraOptions: Pick<OrientationBurstOptions, 'minSamples' | 'maxDurationMs'> = {},
): Promise<OrientationSample[]> {
  const options: OrientationBurstOptions =
    typeof durationMsOrOptions === 'number'
      ? { durationMs: durationMsOrOptions, intervalMs, ...extraOptions }
      : durationMsOrOptions;
  const baseDurationMs =
    typeof options.durationMs === 'number' &&
    Number.isFinite(options.durationMs) &&
    options.durationMs > 0
      ? options.durationMs
      : 2500;
  const sampleIntervalMs =
    typeof options.intervalMs === 'number' &&
    Number.isFinite(options.intervalMs) &&
    options.intervalMs > 0
      ? options.intervalMs
      : 40;
  const minSamples =
    typeof options.minSamples === 'number' && Number.isFinite(options.minSamples)
      ? Math.max(0, Math.floor(options.minSamples))
      : 3;
  const requestedMax = options.maxDurationMs;
  const maxDurationMs =
    typeof requestedMax === 'number' && Number.isFinite(requestedMax)
      ? Math.max(baseDurationMs, requestedMax)
      : Math.max(baseDurationMs, 4000);
  return new Promise((resolve) => {
    const samples: OrientationSample[] = [];
    const started = Date.now();
    let lastTimestamp = -1;
    const timer = window.setInterval(() => {
      const latest = source.latest;
      if (latest && latest.timestampMs !== lastTimestamp) {
        lastTimestamp = latest.timestampMs;
        samples.push(latest);
      }
      const elapsed = Date.now() - started;
      const baseWindowDone = elapsed >= baseDurationMs;
      const enoughSamples = samples.length >= minSamples;
      if ((baseWindowDone && enoughSamples) || elapsed >= maxDurationMs) {
        window.clearInterval(timer);
        resolve(samples);
      }
    }, sampleIntervalMs);
  });
}
