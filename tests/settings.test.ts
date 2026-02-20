import { describe, expect, it } from 'vitest';
import {
  advanceDistanceNm,
  DEFAULT_SETTINGS,
  DistanceCounter,
  formatQnhInput,
  formatSelectedAltitudeInput,
  loadStoredSettings,
  parseSelectedAltitudeInput,
  qnhInputToHpa,
  sanitizeSettings,
  saveSettings,
  validateSettings,
} from '../src/settings';

describe('settings validation', () => {
  it('accepts the documented defaults and normalises values', () => {
    const result = validateSettings({
      selectedAltitudeFt: '30000',
      lsEnabled: true,
      destinationIcao: ' zggg 01r ',
      lsFrequencyMhz: '109.30',
      distanceNm: '0.0',
      gpwsEnabled: true,
    });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual(DEFAULT_SETTINGS);
  });

  it('rejects out-of-range values without returning a partial value', () => {
    const result = validateSettings({
      selectedAltitudeFt: 60000,
      destinationIcao: 'IMN',
      lsFrequencyMhz: 101,
      distanceNm: -1,
      lsEnabled: true,
      gpwsEnabled: true,
    });
    expect(result.ok).toBe(false);
    expect(result.value).toBeUndefined();
    expect(Object.keys(result.errors).sort()).toEqual(
      ['destinationIcao', 'distanceNm', 'lsFrequencyMhz', 'selectedAltitudeFt'].sort(),
    );
  });

  it('rounds altitude to 100 ft and distance to 0.1 NM', () => {
    const result = validateSettings({ ...DEFAULT_SETTINGS, selectedAltitudeFt: 4321, distanceNm: 7.44 });
    expect(result.value!.selectedAltitudeFt).toBe(4300);
    expect(result.value!.distanceNm).toBe(7.4);
  });
});

describe('custom V-speeds and QNH settings', () => {
  it('normalises V-speeds and enforces V1 <= Vr <= V2', () => {
    const ok = validateSettings({ ...DEFAULT_SETTINGS, v1Kt: '140', vrKt: '147', v2Kt: '152' });
    expect(ok.ok).toBe(true);
    expect(ok.value).toMatchObject({ v1Kt: 140, vrKt: 147, v2Kt: 152 });

    const outOfOrder = validateSettings({ ...DEFAULT_SETTINGS, v1Kt: 160, vrKt: 150, v2Kt: 152 });
    expect(outOfOrder.ok).toBe(false);
    expect(outOfOrder.errors.v1Kt).toContain('V1 ≤ Vr ≤ V2');
    expect(outOfOrder.value).toBeUndefined();

    for (const [field, value] of [['v1Kt', 59], ['vrKt', 251], ['v2Kt', Number.NaN]] as const) {
      const invalid = validateSettings({ ...DEFAULT_SETTINGS, [field]: value });
      expect(invalid.ok).toBe(false);
      expect(invalid.errors[field]).toBeTruthy();
    }
  });

  it('accepts FL notation or feet for ALT and long destination labels', () => {
    expect(parseSelectedAltitudeInput('FL300')).toBe(30000);
    expect(parseSelectedAltitudeInput('fl 120')).toBe(12000);
    expect(parseSelectedAltitudeInput('30000')).toBe(30000);
    expect(parseSelectedAltitudeInput('')).toBeNaN();
    expect(formatSelectedAltitudeInput(30000)).toBe('FL300');
    expect(formatSelectedAltitudeInput(12000)).toBe('FL120');
    expect(formatSelectedAltitudeInput(5000)).toBe('5000');
    expect(formatSelectedAltitudeInput(12345)).toBe('12345');

    const fl = validateSettings({ ...DEFAULT_SETTINGS, selectedAltitudeFt: parseSelectedAltitudeInput('FL300') });
    expect(fl.ok).toBe(true);
    expect(fl.value?.selectedAltitudeFt).toBe(30000);
    const tooHigh = validateSettings({
      ...DEFAULT_SETTINGS,
      selectedAltitudeFt: parseSelectedAltitudeInput('FL501'),
    });
    expect(tooHigh.ok).toBe(false);
    expect(tooHigh.errors.selectedAltitudeFt).toContain('50000');

    const longDest = validateSettings({ ...DEFAULT_SETTINGS, destinationIcao: ' zggg 01r ' });
    expect(longDest.ok).toBe(true);
    expect(longDest.value?.destinationIcao).toBe('ZGGG 01R');
    const shortDest = validateSettings({ ...DEFAULT_SETTINGS, destinationIcao: 'ZZ' });
    expect(shortDest.ok).toBe(false);
  });

  it('validates QNH in hPa and converts it to/from inHg for the unit switch', () => {
    expect(formatQnhInput(1013, 'hpa')).toBe('1013');
    expect(formatQnhInput(1013.25, 'inhg')).toBe('29.92');
    expect(formatQnhInput(1013, 'inhg')).toBe('29.91');
    expect(qnhInputToHpa(29.92, 'inhg')).toBeCloseTo(1013.25, 1);
    expect(qnhInputToHpa(1013, 'hpa')).toBe(1013);

    const inHg = validateSettings({ ...DEFAULT_SETTINGS, qnhHpa: 1013.26, qnhUnit: 'inhg' });
    expect(inHg.ok).toBe(true);
    expect(inHg.value?.qnhHpa).toBe(1013.3);
    expect(inHg.value?.qnhUnit).toBe('inhg');

    const badLow = validateSettings({ ...DEFAULT_SETTINGS, qnhHpa: 849 });
    const badHigh = validateSettings({ ...DEFAULT_SETTINGS, qnhHpa: 1101 });
    expect(badLow.ok).toBe(false);
    expect(badLow.errors.qnhHpa).toContain('850–1100');
    expect(badHigh.ok).toBe(false);
    expect(badHigh.errors.qnhHpa).toContain('850–1100');
  });

  it('migrates older stored settings and sanitises corrupt V-speed/QNH values', () => {
    const legacy = {
      selectedAltitudeFt: 5000,
      lsEnabled: true,
      destinationIcao: 'IMNW',
      lsFrequencyMhz: 108.7,
      distanceNm: 0,
      gpwsEnabled: true,
    };
    const migrated = sanitizeSettings(legacy);
    expect(migrated).toMatchObject({
      v1Kt: DEFAULT_SETTINGS.v1Kt,
      vrKt: DEFAULT_SETTINGS.vrKt,
      v2Kt: DEFAULT_SETTINGS.v2Kt,
      qnhHpa: DEFAULT_SETTINGS.qnhHpa,
      qnhUnit: 'hpa',
      qnhStd: true,
    });

    const corrupt = sanitizeSettings({
      ...legacy,
      v1Kt: 200,
      vrKt: 150,
      v2Kt: 'oops',
      qnhHpa: 9999,
      qnhUnit: 'torr',
      qnhStd: 'yes',
    });
    // V-speed ordering broken by v1>vr and v2 invalid -> reset the three to defaults.
    expect([corrupt.v1Kt, corrupt.vrKt, corrupt.v2Kt]).toEqual([
      DEFAULT_SETTINGS.v1Kt,
      DEFAULT_SETTINGS.vrKt,
      DEFAULT_SETTINGS.v2Kt,
    ]);
    expect(corrupt.qnhHpa).toBe(DEFAULT_SETTINGS.qnhHpa);
    expect(corrupt.qnhUnit).toBe('hpa');
    expect(corrupt.qnhStd).toBe(true);
  });
});

describe('settings persistence', () => {
  it('round-trips through a storage-like object', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(saveSettings(storage, { ...DEFAULT_SETTINGS, destinationIcao: 'ZGGG', distanceNm: 12.3 })).toBe(true);
    expect(loadStoredSettings(storage)).toMatchObject({ destinationIcao: 'ZGGG', distanceNm: 12.3 });
  });

  it('recovers field-by-field from corrupt persisted values', () => {
    const settings = sanitizeSettings({
      selectedAltitudeFt: 'oops',
      destinationIcao: 'zggg',
      lsFrequencyMhz: 999,
      distanceNm: 20,
      gpwsEnabled: 'yes',
    });
    expect(settings.selectedAltitudeFt).toBe(DEFAULT_SETTINGS.selectedAltitudeFt);
    expect(settings.destinationIcao).toBe('ZGGG');
    expect(settings.lsFrequencyMhz).toBe(DEFAULT_SETTINGS.lsFrequencyMhz);
    expect(settings.distanceNm).toBe(20);
    expect(settings.gpwsEnabled).toBe(DEFAULT_SETTINGS.gpwsEnabled);
  });

  it('returns defaults for invalid JSON and ignores storage exceptions', () => {
    const broken = { getItem: () => '{not json' };
    expect(loadStoredSettings(broken)).toEqual(DEFAULT_SETTINGS);
    const throwing = { getItem: () => { throw new Error('denied'); } };
    expect(loadStoredSettings(throwing)).toEqual(DEFAULT_SETTINGS);
    expect(saveSettings({ setItem: () => { throw new Error('quota'); } }, DEFAULT_SETTINGS)).toBe(false);
  });
});

describe('distance countdown', () => {
  it('uses groundspeed in knots and never goes negative', () => {
    // 100 kt for 36 s covers exactly 1 NM.
    expect(advanceDistanceNm(7.4, 36, 100)).toBeCloseTo(6.4, 8);
    expect(advanceDistanceNm(0.01, 10, 150)).toBe(0);
    expect(advanceDistanceNm(7.4, 10, null)).toBe(7.4);
    expect(advanceDistanceNm(7.4, 0, 150)).toBe(7.4);
  });

  it('pauses cleanly on hidden/invalid data without a catch-up jump', () => {
    const counter = new DistanceCounter(7.4);
    counter.tick(1000, 150, true);
    expect(counter.tick(2000, 150, true)).toBeCloseTo(7.4 - 150 / 3600, 8);
    counter.pause();
    counter.tick(60_000, 150, true);
    expect(counter.tick(61_000, 150, true)).toBeCloseTo(7.4 - 2 * (150 / 3600), 8);
    counter.tick(61_500, 150, false);
    expect(counter.tick(70_000, 150, true)).toBeCloseTo(counter.valueNm, 8);
  });

  it('reset restarts the countdown baseline and clamps to documented range', () => {
    const counter = new DistanceCounter(5);
    counter.tick(0, 100, true);
    counter.tick(36_000, 100, true);
    expect(counter.valueNm).toBeCloseTo(4, 8);
    counter.reset(2000);
    expect(counter.valueNm).toBe(999.9);
  });
});
