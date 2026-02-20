import { clamp } from './core/units';

export const APP_AUTHOR = 'DTKMmetro';
export const SETTINGS_STORAGE_KEY = 'a320-gps-pfd.settings.v1';
export const HPA_PER_INHG = 33.8638866667;
export type QnhUnit = 'hpa' | 'inhg';

export interface AppSettings {
  selectedAltitudeFt: number;
  lsEnabled: boolean;
  destinationIcao: string;
  lsFrequencyMhz: number;
  distanceNm: number;
  gpwsEnabled: boolean;
  v1Kt: number;
  vrKt: number;
  v2Kt: number;
  qnhHpa: number;
  qnhUnit: QnhUnit;
  qnhStd: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  selectedAltitudeFt: 30000,
  lsEnabled: true,
  destinationIcao: 'ZGGG 01R',
  lsFrequencyMhz: 109.3,
  distanceNm: 0,
  gpwsEnabled: true,
  v1Kt: 140,
  vrKt: 147,
  v2Kt: 152,
  qnhHpa: 1013,
  qnhUnit: 'hpa',
  qnhStd: true,
};

export interface SettingsFieldErrors {
  selectedAltitudeFt?: string;
  destinationIcao?: string;
  lsFrequencyMhz?: string;
  distanceNm?: string;
  v1Kt?: string;
  vrKt?: string;
  v2Kt?: string;
  qnhHpa?: string;
  qnhUnit?: string;
}

export interface SettingsValidation {
  ok: boolean;
  errors: SettingsFieldErrors;
  value?: AppSettings;
}

/** Display a canonical hPa value in the user's selected QNH unit. */
export function formatQnhInput(qnhHpa: number, unit: QnhUnit): string {
  if (unit === 'inhg') return (qnhHpa / HPA_PER_INHG).toFixed(2);
  return String(Math.round(qnhHpa));
}

/** Convert a value typed in the selected unit back to canonical hPa. */
export function qnhInputToHpa(value: number, unit: QnhUnit): number {
  return unit === 'inhg' ? value * HPA_PER_INHG : value;
}

/** Parse the ALT input, accepting either feet (e.g. 30000) or flight level (FL300). */
export function parseSelectedAltitudeInput(raw: string): number {
  const value = raw.trim();
  if (value === '') return Number.NaN;
  const flightLevel = /^FL\s*(\d{1,3})$/i.exec(value);
  if (flightLevel) return Number(flightLevel[1]) * 100;
  const feet = Number(value);
  return Number.isFinite(feet) ? feet : Number.NaN;
}

/** Display selected altitude: use FLxxx for whole thousands at/above 10,000 ft. */
export function formatSelectedAltitudeInput(altFt: number): string {
  if (!Number.isFinite(altFt)) return '';
  if (altFt >= 10000 && altFt <= 50000 && altFt % 1000 === 0) {
    return `FL${Math.round(altFt / 100)}`;
  }
  return String(Math.round(altFt));
}

/**
 * Parse and validate all settings as a transaction.  Invalid fields never
 * partially update the live state: the UI shows the returned messages and
 * keeps applying the previous valid settings.
 */
export function validateSettings(input: Partial<Record<keyof AppSettings, unknown>>): SettingsValidation {
  const errors: SettingsFieldErrors = {};
  const alt = Number(input.selectedAltitudeFt);
  if (!Number.isFinite(alt) || alt < 0 || alt > 50000) {
    errors.selectedAltitudeFt = '选择高度应在 0–50000 ft（或 FL0–FL500）';
  }
  const icao = String(input.destinationIcao ?? '').toUpperCase().trim().replace(/\s+/g, ' ');
  if (!/^[A-Z0-9]{4}(?: [A-Z0-9]{1,4})?$/.test(icao)) {
    errors.destinationIcao = '目的地应为 4 位 ICAO（可加空格和 1–4 位跑道/标识）';
  }
  const freq = Number(input.lsFrequencyMhz);
  if (!Number.isFinite(freq) || freq < 108 || freq > 117.95) {
    errors.lsFrequencyMhz = 'LS 频率应在 108.00–117.95 MHz';
  }
  const dist = Number(input.distanceNm);
  if (!Number.isFinite(dist) || dist < 0 || dist > 999.9) {
    errors.distanceNm = '距离应在 0–999.9 NM';
  }
  const v1 = input.v1Kt === undefined ? DEFAULT_SETTINGS.v1Kt : Number(input.v1Kt);
  const vr = input.vrKt === undefined ? DEFAULT_SETTINGS.vrKt : Number(input.vrKt);
  const v2 = input.v2Kt === undefined ? DEFAULT_SETTINGS.v2Kt : Number(input.v2Kt);
  const v1Valid = Number.isFinite(v1) && v1 >= 60 && v1 <= 250;
  const vrValid = Number.isFinite(vr) && vr >= 60 && vr <= 250;
  const v2Valid = Number.isFinite(v2) && v2 >= 60 && v2 <= 250;
  if (!v1Valid) errors.v1Kt = 'V1 速度应在 60–250 kt';
  if (!vrValid) errors.vrKt = 'Vr 速度应在 60–250 kt';
  if (!v2Valid) errors.v2Kt = 'V2 速度应在 60–250 kt';
  if (v1Valid && vrValid && v2Valid && !(v1 <= vr && vr <= v2)) {
    errors.v1Kt = '需满足 V1 ≤ Vr ≤ V2';
  }
  const qnh = input.qnhHpa === undefined ? DEFAULT_SETTINGS.qnhHpa : Number(input.qnhHpa);
  if (!Number.isFinite(qnh) || qnh < 850 || qnh > 1100) {
    errors.qnhHpa = 'QNH 应在 850–1100 hPa（约 25.10–32.48 inHg）';
  }
  const qnhUnitInput = input.qnhUnit === undefined ? DEFAULT_SETTINGS.qnhUnit : input.qnhUnit;
  if (qnhUnitInput !== 'hpa' && qnhUnitInput !== 'inhg') {
    errors.qnhUnit = 'QNH 单位应为 hPa 或 inHg';
  }
  const qnhUnit: QnhUnit = qnhUnitInput === 'inhg' ? 'inhg' : 'hpa';
  const qnhStd = input.qnhStd === undefined ? DEFAULT_SETTINGS.qnhStd : Boolean(input.qnhStd);

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors,
    value: {
      selectedAltitudeFt: Math.round(clamp(alt, 0, 50000) / 100) * 100,
      lsEnabled: Boolean(input.lsEnabled),
      destinationIcao: icao,
      lsFrequencyMhz: Math.round(freq * 20) / 20,
      distanceNm: Math.round(clamp(dist, 0, 999.9) * 10) / 10,
      gpwsEnabled: Boolean(input.gpwsEnabled),
      v1Kt: Math.round(clamp(v1, 60, 250)),
      vrKt: Math.round(clamp(vr, 60, 250)),
      v2Kt: Math.round(clamp(v2, 60, 250)),
      qnhHpa: qnhUnit === 'inhg'
        ? Math.round(clamp(qnh, 850, 1100) * 10) / 10
        : Math.round(clamp(qnh, 850, 1100)),
      qnhUnit,
      qnhStd: qnhStd,
    },
  };
}

/** Validate persisted/unknown data field by field, falling back to defaults. */
export function sanitizeSettings(raw: unknown): AppSettings {
  const candidate = raw && typeof raw === 'object' ? (raw as Partial<Record<keyof AppSettings, unknown>>) : {};
  const merged: Partial<Record<keyof AppSettings, unknown>> = { ...DEFAULT_SETTINGS, ...candidate };
  const result: AppSettings = { ...DEFAULT_SETTINGS };
  const checks: Array<[keyof AppSettings, (value: unknown) => boolean]> = [
    ['selectedAltitudeFt', (v) => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 50000],
    ['lsEnabled', (v) => typeof v === 'boolean'],
    ['destinationIcao', (v) => /^[A-Z0-9]{4}(?: [A-Z0-9]{1,4})?$/.test(String(v).toUpperCase().trim().replace(/\s+/g, ' '))],
    ['lsFrequencyMhz', (v) => Number.isFinite(Number(v)) && Number(v) >= 108 && Number(v) <= 117.95],
    ['distanceNm', (v) => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 999.9],
    ['gpwsEnabled', (v) => typeof v === 'boolean'],
    ['v1Kt', (v) => Number.isFinite(Number(v)) && Number(v) >= 60 && Number(v) <= 250],
    ['vrKt', (v) => Number.isFinite(Number(v)) && Number(v) >= 60 && Number(v) <= 250],
    ['v2Kt', (v) => Number.isFinite(Number(v)) && Number(v) >= 60 && Number(v) <= 250],
    ['qnhHpa', (v) => Number.isFinite(Number(v)) && Number(v) >= 850 && Number(v) <= 1100],
    ['qnhUnit', (v) => v === 'hpa' || v === 'inhg'],
    ['qnhStd', (v) => typeof v === 'boolean'],
  ];
  for (const [key, isValid] of checks) {
    if (isValid(merged[key])) {
      // @ts-expect-error runtime field-by-field validation above guarantees type.
      result[key] = merged[key];
    }
  }
  result.selectedAltitudeFt = Math.round(result.selectedAltitudeFt / 100) * 100;
  result.destinationIcao = result.destinationIcao.toUpperCase().trim().replace(/\s+/g, ' ');
  result.lsFrequencyMhz = Math.round(result.lsFrequencyMhz * 20) / 20;
  result.distanceNm = Math.round(result.distanceNm * 10) / 10;
  result.v1Kt = Math.round(clamp(result.v1Kt, 60, 250));
  result.vrKt = Math.round(clamp(result.vrKt, 60, 250));
  result.v2Kt = Math.round(clamp(result.v2Kt, 60, 250));
  if (!(result.v1Kt <= result.vrKt && result.vrKt <= result.v2Kt)) {
    result.v1Kt = DEFAULT_SETTINGS.v1Kt;
    result.vrKt = DEFAULT_SETTINGS.vrKt;
    result.v2Kt = DEFAULT_SETTINGS.v2Kt;
  }
  result.qnhHpa = Math.round(clamp(result.qnhHpa, 850, 1100) * 10) / 10;
  if (result.qnhUnit === 'hpa') result.qnhHpa = Math.round(result.qnhHpa);
  return result;
}

export function loadStoredSettings(storage: Pick<Storage, 'getItem'> | null | undefined): AppSettings {
  if (!storage) return { ...DEFAULT_SETTINGS };
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  settings: AppSettings,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

/** Advance the manually initialised "distance" estimate using ground speed. */
export function advanceDistanceNm(
  currentNm: number,
  dtSeconds: number,
  groundSpeedKt: number | null,
): number {
  if (!Number.isFinite(currentNm) || currentNm <= 0) return 0;
  if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) return currentNm;
  if (groundSpeedKt === null || !Number.isFinite(groundSpeedKt) || groundSpeedKt <= 0) return currentNm;
  return Math.max(0, currentNm - (groundSpeedKt * dtSeconds) / 3600);
}

/**
 * Stateful helper for the UI loop.  Resets its time base whenever data is
 * invalid or the page becomes hidden, so returning from the background does
 * not subtract a large fake chunk.
 */
export class DistanceCounter {
  private value: number;
  private lastMs: number | null = null;

  constructor(initialNm: number) {
    this.value = Math.max(0, initialNm);
  }

  get valueNm(): number {
    return this.value;
  }

  reset(nm: number): void {
    this.value = Math.max(0, Math.min(999.9, nm));
    this.lastMs = null;
  }

  pause(): void {
    this.lastMs = null;
  }

  tick(nowMs: number, groundSpeedKt: number | null, running: boolean): number {
    if (!running || groundSpeedKt === null) {
      this.lastMs = nowMs;
      return this.value;
    }
    if (this.lastMs !== null) {
      const dt = Math.max(0, (nowMs - this.lastMs) / 1000);
      this.value = advanceDistanceNm(this.value, dt, groundSpeedKt);
    }
    this.lastMs = nowMs;
    return this.value;
  }
}
