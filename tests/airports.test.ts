import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  METERS_PER_NM,
  loadAirportData,
  nearestAirport,
  parseAirportData,
  type AirportPoint,
} from '../src/airports';

const rawDataset = JSON.parse(
  readFileSync(new URL('../public/data/airports.json', import.meta.url), 'utf8'),
);
const dataset = parseAirportData(rawDataset);

describe('offline airport points (OurAirports public-domain subset)', () => {
  it('bundles a broad ICAO point set with provenance and known Chinese airports', () => {
    expect(dataset.source).toBe('OurAirports');
    expect(dataset.license).toContain('Public Domain');
    expect(dataset.airports.length).toBeGreaterThan(8000);
    expect(dataset.airports.every((a) => /^[A-Z0-9]{4}$/.test(a.icao))).toBe(true);
    const codes = new Set(dataset.airports.map((a) => a.icao));
    for (const code of ['ZGGG', 'ZGSZ', 'ZBAD', 'ZSPD', 'VHHH', 'ZGHZ', 'ZGKL', 'ZUTF']) {
      expect(codes.has(code)).toBe(true);
    }
    const zggg = dataset.airports.find((a) => a.icao === 'ZGGG')!;
    expect(zggg.name).toMatch(/Guangzhou Baiyun/i);
    expect(zggg.latitude).toBeCloseTo(23.3924, 3);
    expect(zggg.longitude).toBeCloseTo(113.299, 3);
  });

  it('finds the nearest airport point and computes great-circle nautical miles', () => {
    const gz = nearestAirport({ latitude: 23.3924, longitude: 113.2988 }, dataset.airports);
    expect(gz?.airport.icao).toBe('ZGGG');
    expect(gz!.distanceNm).toBeLessThan(0.05);

    // 0.1 degree north of Guangzhou Baiyun: about 6.0 NM straight-line distance.
    const north = nearestAirport({ latitude: 23.4924, longitude: 113.2990 }, dataset.airports);
    expect(north?.airport.icao).toBe('ZGGG');
    expect(north!.distanceNm).toBeCloseTo(6.0, 1);
    expect(north!.distanceMeters / METERS_PER_NM).toBeCloseTo(north!.distanceNm, 12);

    const sz = nearestAirport({ latitude: 22.639474, longitude: 113.803262 }, dataset.airports);
    expect(sz?.airport.icao).toBe('ZGSZ');
    const hk = nearestAirport({ latitude: 22.31184, longitude: 113.914862 }, dataset.airports);
    expect(hk?.airport.icao).toBe('VHHH');
  });

  it('returns null for invalid positions or an empty airport list', () => {
    const points: AirportPoint[] = [
      { icao: 'TEST', name: 'Test Field', latitude: 10, longitude: 20 },
    ];
    expect(nearestAirport({ latitude: 91, longitude: 20 }, points)).toBeNull();
    expect(nearestAirport({ latitude: 10, longitude: 181 }, points)).toBeNull();
    expect(nearestAirport({ latitude: Number.NaN, longitude: 20 }, points)).toBeNull();
    expect(nearestAirport({ latitude: 10, longitude: 20 }, [])).toBeNull();
  });

  it('rejects malformed datasets, skips bad rows, and parses the local JSON via fetch', async () => {
    expect(() => parseAirportData(null)).toThrow();
    expect(() => parseAirportData({ airports: [] })).toThrow();
    expect(() =>
      parseAirportData({ airports: [['BAD1', 'bad', 200, 20]] }),
    ).toThrow();
    const parsed = parseAirportData({
      source: 'OurAirports',
      airports: [
        ['OK1A', 'Valid Field', 23.5, 113.5],
        ['BROKEN', 'Invalid latitude', 999, 113.5],
        ['', 'No ICAO', 23.5, 113.5],
      ],
    });
    expect(parsed.airports).toEqual([
      { icao: 'OK1A', name: 'Valid Field', latitude: 23.5, longitude: 113.5 },
    ]);

    let requested = '';
    const okFetch = (async (url: string) => {
      requested = url;
      return { ok: true, status: 200, json: async () => rawDataset };
    }) as unknown as typeof fetch;
    const loaded = await loadAirportData('https://local.test/data/airports.json', okFetch);
    expect(requested).toBe('https://local.test/data/airports.json');
    expect(loaded.airports.length).toBe(dataset.airports.length);
    const failFetch = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(loadAirportData('https://local.test/missing.json', failFetch)).rejects.toThrow(/503/);
  });
});
