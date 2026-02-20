import { haversineDistanceMeters } from './map/geo';

/** International nautical mile (exactly 1852 m). */
export const METERS_PER_NM = 1852;

export interface AirportPoint {
  /** Four-character ICAO code from the bundled airport dataset. */
  icao: string;
  name: string;
  latitude: number;
  longitude: number;
}

export interface ParsedAirportData {
  source: string | null;
  license: string | null;
  snapshot: string | null;
  airports: AirportPoint[];
}

export interface NearestAirport {
  airport: AirportPoint;
  distanceMeters: number;
  distanceNm: number;
}

/**
 * Parse the compact offline airport-point dataset.  The public file is
 * generated from OurAirports (public domain) and stores rows as
 * [icao, name, latitude, longitude] to keep the precached JSON small.
 * Malformed rows are skipped; a file with no valid airport is rejected.
 */
export function parseAirportData(raw: unknown): ParsedAirportData {
  if (!raw || typeof raw !== 'object') throw new Error('机场数据格式无效');
  const record = raw as { source?: unknown; license?: unknown; snapshot?: unknown; airports?: unknown };
  if (!Array.isArray(record.airports)) throw new Error('机场数据缺少 airports 列表');
  const airports: AirportPoint[] = [];
  for (const row of record.airports) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const [icao, name, latitude, longitude] = row;
    if (typeof icao !== 'string' || !/^[A-Z0-9]{4}$/.test(icao.trim().toUpperCase())) continue;
    if (typeof name !== 'string') continue;
    if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) continue;
    if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) continue;
    airports.push({
      icao: icao.trim().toUpperCase(),
      name: name.trim(),
      latitude,
      longitude,
    });
  }
  if (airports.length === 0) throw new Error('机场数据不含有效机场');
  return {
    source: typeof record.source === 'string' ? record.source : null,
    license: typeof record.license === 'string' ? record.license : null,
    snapshot: typeof record.snapshot === 'string' ? record.snapshot : null,
    airports,
  };
}

/**
 * Great-circle distance to the nearest airport point, in metres and nautical
 * miles.  The source coordinates are airport reference points, not runway
 * thresholds or a navigation-aid/DME location.
 */
export function nearestAirport(
  position: { latitude: number; longitude: number },
  airports: readonly AirportPoint[],
): NearestAirport | null {
  if (!Number.isFinite(position.latitude) || !Number.isFinite(position.longitude)) return null;
  if (position.latitude < -90 || position.latitude > 90) return null;
  if (position.longitude < -180 || position.longitude > 180) return null;
  let best: NearestAirport | null = null;
  for (const airport of airports) {
    const distanceMeters = haversineDistanceMeters(position, {
      latitude: airport.latitude,
      longitude: airport.longitude,
    });
    if (!Number.isFinite(distanceMeters)) continue;
    if (
      best === null ||
      distanceMeters < best.distanceMeters - 1e-9 ||
      (Math.abs(distanceMeters - best.distanceMeters) <= 1e-9 && airport.icao < best.airport.icao)
    ) {
      best = { airport, distanceMeters, distanceNm: distanceMeters / METERS_PER_NM };
    }
  }
  return best;
}

/** Fetch and parse the local airport-point JSON (works offline via the PWA cache). */
export async function loadAirportData(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ParsedAirportData> {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`机场数据加载失败（HTTP ${response.status}）`);
  return parseAirportData(await response.json());
}
