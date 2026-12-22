import { distanceMeters } from '../gtfs/geo';
import { suggestCityForCoords } from '../cities';
import type { CityId } from '../cities';

export interface BikeBrand {
  /** Identyfikator systemu (np. "nextbike:pl", "nextbike:zz", "mevo"). */
  systemId: string;
  /** Skrócona nazwa na kompaktową pigułkę linii (np. "WRM", "Metrorower", "Veturilo", "Mevo"). */
  shortName: string;
  /** Pełna nazwa marki wyświetlana w szczegółach trasy (np. "Wrocławski Rower Miejski"). */
  fullName: string;
  /** Autentyczny kolor marki z gwarantowanym kontrastem tekstu. */
  color: string;
  /** Operator techniczny (np. "Nextbike", "MEVO"). */
  operator: 'nextbike' | 'mevo';
}

export interface BikeStation {
  id: string;
  systemId: string;
  brand: BikeBrand;
  name: string;
  lat: number;
  lon: number;
  bikesAvailable: number;
  freeRacks: number;
  totalRacks: number;
  /** True dla stacji 3G z elektrozamkami (wymaga wolnego stojaka); false dla 4G/stref (blokada O-lock). */
  rackLocks: boolean;
  /** Czy można wypożyczyć rower. */
  isRenting: boolean;
  /** Czy można tu zwrócić rower (dla 3G wymaga też freeRacks >= 1). */
  canReturn: boolean;
}

export interface BikeFetchResult {
  stations: BikeStation[];
  /** Status pobrania: 'ok' (są aktywne stacje), 'none' (brak systemu w okolicy lub przerwa zimowa), 'offline' (błąd sieci bez cache). */
  status: 'ok' | 'none' | 'offline';
  fromCache: boolean;
}

interface NextbikeBrandSpec {
  shortName: string;
  fullName: string;
  color: string;
}

/**
 * Autentyczne marki i kolory systemów rowerów miejskich obsługiwanych przez Nextbike w Polsce.
 * Klucze odpowiadają polu `domain` w API Nextbike (`nextbike-live.json`).
 */
const NEXTBIKE_PL_BRANDS: Record<string, NextbikeBrandSpec> = {
  pl: { shortName: 'WRM', fullName: 'Wrocławski Rower Miejski', color: '#F4C430' },
  zz: { shortName: 'Metrorower', fullName: 'Metrorower', color: '#F5C400' },
  vw: { shortName: 'Veturilo', fullName: 'Veturilo', color: '#D91E26' },
  lp: { shortName: 'ŁRP', fullName: 'Łódzki Rower Publiczny', color: '#D63384' },
  pw: { shortName: 'RŁ', fullName: 'Rowerowe Łódzkie', color: '#2E9E5B' },
  bp: { shortName: 'BIKER', fullName: 'BIKER Białystok', color: '#2E9E5B' },
  tr: { shortName: 'TRM', fullName: 'Toruński Rower Miejski', color: '#0077C8' },
  jp: { shortName: 'CRM', fullName: 'Częstochowski Rower Miejski', color: '#0072CE' },
  ob: { shortName: 'Opole Bike', fullName: 'Opole Bike', color: '#0077B6' },
  pm: { shortName: 'ZRM', fullName: 'Zielonogórski Rower Miejski', color: '#2E9E5B' },
  tn: { shortName: 'TRM', fullName: 'Tarnowski Rower Miejski', color: '#0077C8' },
  ps: { shortName: 'KRM', fullName: 'Koszaliński Rower Miejski', color: '#0077B6' },
  kr: { shortName: 'KRM', fullName: 'Kołobrzeski Rower Miejski', color: '#0081A7' },
  dp: { shortName: 'PRM', fullName: 'Piotrkowski Rower Miejski', color: '#0077B6' },
  cw: { shortName: 'Chełmski', fullName: 'Chełmski Rower', color: '#2E9E5B' },
  oa: { shortName: 'ŁoKeR', fullName: 'ŁoKeR Łomża', color: '#2E9E5B' },
  pj: { shortName: 'JasKółka', fullName: 'JasKółka', color: '#0077C8' },
  pn: { shortName: 'KRM', fullName: 'Koniński Rower Miejski', color: '#0077B6' },
  wf: { shortName: 'Włower', fullName: 'Włower Włocławek', color: '#D93829' },
  gp: { shortName: 'GRM', fullName: 'Grodziski Rower Miejski', color: '#2E9E5B' },
  or: { shortName: 'PRM', fullName: 'Pruszkowski Rower Miejski', color: '#2E9E5B' },
  pi: { shortName: 'PRM', fullName: 'Piaseczyński Rower Miejski', color: '#2E9E5B' },
  os: { shortName: 'ORM', fullName: 'Otwocki Rower Miejski', color: '#2E9E5B' },
  jr: { shortName: 'Veloyou', fullName: 'Veloyou Józefów', color: '#2E9E5B' },
  zy: { shortName: 'ŻRM', fullName: 'Żyrardowski Rower Miejski', color: '#D93829' },
  pd: { shortName: 'CRM', fullName: 'Ciechanowski Rower Miejski', color: '#2E9E5B' },
  oe: { shortName: 'MRM', fullName: 'Mławskie Rowery Miejskie', color: '#2E9E5B' },
  po: { shortName: 'ORM', fullName: 'Ostrowski Rower Miejski', color: '#D93829' },
  zp: { shortName: 'ZRM', fullName: 'Zgierski Rower Miejski', color: '#2E9E5B' },
  ap: { shortName: 'PRM', fullName: 'Pszczyński Rower Miejski', color: '#2E9E5B' },
  fp: { shortName: 'WRM', fullName: 'Wolsztyński Rower Miejski', color: '#2E9E5B' },
  rm: { shortName: 'RMS', fullName: 'Rower Miejski Szamotuły', color: '#2E9E5B' },
  km: { shortName: 'OK Bike', fullName: 'OK Bike', color: '#2E9E5B' },
  pu: { shortName: 'PRG', fullName: 'Pobiedziski Rower Gminny', color: '#2E9E5B' },
  py: { shortName: 'TRM', fullName: 'Tychowski Rower Miejski', color: '#2E9E5B' },
  rq: { shortName: 'RPS', fullName: 'Rower Powiatowy Sokołów Podlaski', color: '#2E9E5B' },
  pg: { shortName: 'SRG', fullName: 'System Roweru Gminnego', color: '#2E9E5B' },
};

const DEFAULT_NEXTBIKE_COLOR = '#22A86B';

export const MEVO_BRAND: BikeBrand = {
  systemId: 'mevo',
  shortName: 'Mevo',
  fullName: 'Mevo',
  color: '#C81D5A',
  operator: 'mevo',
};

/** Mapa miast Kilometra na domenę Nextbike (szybszy, lekki download zamiast całej Polski). */
const CITY_TO_NEXTBIKE_DOMAIN: Partial<Record<CityId, string>> = {
  wroclaw: 'pl',
  gzm: 'zz',
  warszawa: 'vw',
  lodz: 'lp',
  bialystok: 'bp',
  torun: 'tr',
  czestochowa: 'jp',
  opole: 'ob',
  zielonagora: 'pm',
  tarnow: 'tn',
  koszalin: 'ps',
  kolobrzeg: 'kr',
  piotrkow: 'dp',
  chelm: 'cw',
  lomza: 'oa',
  jastrzebie: 'pj',
  konin: 'pn',
  zgierz: 'zp',
  grodzisk: 'gp',
  pruszkow: 'or',
  otwock: 'os',
  kedzierzynkozle: 'km',
  pszczyna: 'ap',
};

/** Obszar działania systemu MEVO (Trójmiasto + Tczew + powiaty nadmorskie). */
const MEVO_BOUNDS = {
  minLat: 53.95,
  maxLat: 54.85,
  minLon: 18.0,
  maxLon: 19.1,
};

const NEXTBIKE_LIVE_URL = 'https://maps.nextbike.net/maps/nextbike-live.json';
const MEVO_STATION_INFO_URL = 'https://gbfs.urbansharing.com/rowermevo.pl/station_information.json';
const MEVO_STATION_STATUS_URL = 'https://gbfs.urbansharing.com/rowermevo.pl/station_status.json';

const LIVE_CACHE_TTL_MS = 90_000;
const STALE_FALLBACK_MAX_MS = 15 * 60_000;
const MEVO_INFO_TTL_MS = 12 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 5500;
/** Maksymalny promień od środka zapytania, z którego zwracamy stacje. */
const QUERY_RADIUS_M = 18_000;

interface CacheBucket {
  stations: BikeStation[];
  fetchedAt: number;
}

const stationCache = new Map<string, CacheBucket>();
const inflightFetches = new Map<string, Promise<BikeStation[]>>();

interface MevoStationMeta {
  id: string;
  name: string;
  address?: string;
  lat: number;
  lon: number;
  capacity: number;
  isVirtual: boolean;
}

let mevoInfoCache: { map: Map<string, MevoStationMeta>; fetchedAt: number } | null = null;

function isInMevoArea(lat: number, lon: number): boolean {
  return (
    lat >= MEVO_BOUNDS.minLat &&
    lat <= MEVO_BOUNDS.maxLat &&
    lon >= MEVO_BOUNDS.minLon &&
    lon <= MEVO_BOUNDS.maxLon
  );
}

export function resolveNextbikeBrand(domain: string, rawCountryName?: string): BikeBrand {
  const key = (domain || '').trim().toLowerCase();
  const known = NEXTBIKE_PL_BRANDS[key];
  if (known) {
    return {
      systemId: `nextbike:${key}`,
      shortName: known.shortName,
      fullName: known.fullName,
      color: known.color,
      operator: 'nextbike',
    };
  }
  const cleaned = (rawCountryName || 'Nextbike')
    .replace(/\s+nextbike\s+Poland$/i, '')
    .replace(/\s+Poland$/i, '')
    .replace(/\s+3\.0$/i, '')
    .trim();
  const fullName = cleaned || 'Nextbike';
  const shortName = fullName.length <= 12 ? fullName : fullName.split(/\s+/)[0] || 'Nextbike';
  return {
    systemId: `nextbike:${key || 'pl'}`,
    shortName,
    fullName,
    color: DEFAULT_NEXTBIKE_COLOR,
    operator: 'nextbike',
  };
}

/** Formatuje nazwę stacji (Metrorower zwraca same numery typu "27202"). */
export function formatBikeStationName(rawName: string | undefined, brand: BikeBrand, stationNumber?: number): string {
  const trimmed = (rawName || '').trim();
  if (trimmed && !/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  const num = trimmed || (stationNumber != null ? String(stationNumber) : '');
  if (num) {
    return `${brand.shortName} #${num}`;
  }
  return brand.shortName;
}

interface RawNextbikePlace {
  uid?: number;
  number?: number;
  name?: string;
  lat?: number;
  lng?: number;
  spot?: boolean;
  bike?: boolean;
  maintenance?: boolean;
  active_place?: number;
  bikes?: number;
  bikes_available_to_rent?: number;
  bike_racks?: number;
  free_racks?: number;
  rack_locks?: boolean;
}

interface RawNextbikeCity {
  places?: RawNextbikePlace[];
}

interface RawNextbikeCountry {
  country?: string;
  domain?: string;
  name?: string;
  cities?: RawNextbikeCity[];
}

interface RawNextbikePayload {
  countries?: RawNextbikeCountry[];
}

export function parseNextbikePayload(payload: RawNextbikePayload): BikeStation[] {
  const stations: BikeStation[] = [];
  for (const country of payload.countries ?? []) {
    if (country.country && country.country !== 'PL') continue;
    const domain = (country.domain || '').toLowerCase();
    // Pomijamy puste domeny agregujące (np. "bm", "bt", "np").
    if (!domain || domain === 'bm' || domain === 'bt' || domain === 'np') continue;
    const brand = resolveNextbikeBrand(domain, country.name);
    for (const city of country.cities ?? []) {
      for (const place of city.places ?? []) {
        // Pomijamy pojedyncze rowery porzucone poza stacjami (bike === true),
        // bo zwrot poza stacją bywa dodatkowo płatny.
        if (place.bike || place.spot === false) continue;
        if (place.maintenance || place.active_place === 0) continue;
        if (typeof place.lat !== 'number' || typeof place.lng !== 'number') continue;
        if (!Number.isFinite(place.lat) || !Number.isFinite(place.lng)) continue;

        const bikesAvailable = Math.max(
          0,
          Math.floor(place.bikes_available_to_rent ?? place.bikes ?? 0),
        );
        const freeRacks = Math.max(0, Math.floor(place.free_racks ?? 0));
        const totalRacks = Math.max(freeRacks, Math.floor(place.bike_racks ?? 0));
        // Nextbike 4G (WRM, Metrorower, Veturilo 3.0) zwraca rack_locks: false (blokada koła O-lock).
        const rackLocks = Boolean(place.rack_locks);
        const canReturn = rackLocks ? freeRacks >= 1 : true;
        const id = `${brand.systemId}:${place.uid ?? place.number ?? `${place.lat},${place.lng}`}`;

        stations.push({
          id,
          systemId: brand.systemId,
          brand,
          name: formatBikeStationName(place.name, brand, place.number),
          lat: place.lat,
          lon: place.lng,
          bikesAvailable,
          freeRacks,
          totalRacks,
          rackLocks,
          isRenting: bikesAvailable >= 1,
          canReturn,
        });
      }
    }
  }
  return stations;
}

async function fetchJsonWithTimeout<T>(url: string, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function fetchNextbikeStations(cacheKey: string, url: string, signal?: AbortSignal): Promise<BikeStation[]> {
  const existing = inflightFetches.get(cacheKey);
  if (existing) return existing;

  const task = fetchJsonWithTimeout<RawNextbikePayload>(url, signal)
    .then((payload) => {
      const parsed = parseNextbikePayload(payload);
      stationCache.set(cacheKey, { stations: parsed, fetchedAt: Date.now() });
      return parsed;
    })
    .finally(() => {
      inflightFetches.delete(cacheKey);
    });

  inflightFetches.set(cacheKey, task);
  return task;
}

interface RawMevoInfoPayload {
  data?: {
    stations?: Array<{
      station_id?: string;
      name?: string;
      address?: string;
      lat?: number;
      lon?: number;
      capacity?: number;
      is_virtual_station?: boolean;
    }>;
  };
}

interface RawMevoStatusPayload {
  data?: {
    stations?: Array<{
      station_id?: string;
      num_bikes_available?: number;
      num_vehicles_available?: number;
      num_docks_available?: number;
      is_installed?: boolean;
      is_renting?: boolean;
      is_returning?: boolean;
    }>;
  };
}

export function formatMevoStationName(name?: string, address?: string): string {
  const cleanAddr = (address || '').replace(/,\s*\d{2}-\d{3}\s+[^,]+$/i, '').trim();
  if (cleanAddr) return cleanAddr;
  const cleanName = (name || '').trim();
  return cleanName ? `Mevo ${cleanName}` : 'Mevo';
}

async function fetchMevoStations(signal?: AbortSignal): Promise<BikeStation[]> {
  const cacheKey = 'mevo';
  const existing = inflightFetches.get(cacheKey);
  if (existing) return existing;

  const task = (async () => {
    const now = Date.now();
    let infoMap = mevoInfoCache && now - mevoInfoCache.fetchedAt < MEVO_INFO_TTL_MS ? mevoInfoCache.map : null;

    const [infoPayload, statusPayload] = await Promise.all([
      infoMap ? Promise.resolve(null) : fetchJsonWithTimeout<RawMevoInfoPayload>(MEVO_STATION_INFO_URL, signal),
      fetchJsonWithTimeout<RawMevoStatusPayload>(MEVO_STATION_STATUS_URL, signal),
    ]);

    if (infoPayload) {
      const nextMap = new Map<string, MevoStationMeta>();
      for (const st of infoPayload.data?.stations ?? []) {
        if (!st.station_id || typeof st.lat !== 'number' || typeof st.lon !== 'number') continue;
        nextMap.set(st.station_id, {
          id: st.station_id,
          name: formatMevoStationName(st.name, st.address),
          address: st.address,
          lat: st.lat,
          lon: st.lon,
          capacity: Math.max(0, Math.floor(st.capacity ?? 0)),
          isVirtual: Boolean(st.is_virtual_station),
        });
      }
      mevoInfoCache = { map: nextMap, fetchedAt: Date.now() };
      infoMap = nextMap;
    }

    if (!infoMap) return [];

    const stations: BikeStation[] = [];
    for (const status of statusPayload.data?.stations ?? []) {
      if (!status.station_id) continue;
      if (status.is_installed === false) continue;
      const meta = infoMap.get(status.station_id);
      if (!meta) continue;
      const bikesAvailable = Math.max(
        0,
        Math.floor(status.num_bikes_available ?? status.num_vehicles_available ?? 0),
      );
      const freeRacks = Math.max(0, Math.floor(status.num_docks_available ?? 0));
      const rackLocks = !meta.isVirtual;
      const isReturning = status.is_returning !== false;
      stations.push({
        id: `mevo:${meta.id}`,
        systemId: MEVO_BRAND.systemId,
        brand: MEVO_BRAND,
        name: meta.name,
        lat: meta.lat,
        lon: meta.lon,
        bikesAvailable,
        freeRacks,
        totalRacks: Math.max(meta.capacity, freeRacks),
        rackLocks,
        isRenting: status.is_renting !== false && bikesAvailable >= 1,
        canReturn: isReturning && (rackLocks ? freeRacks >= 1 : true),
      });
    }
    stationCache.set(cacheKey, { stations, fetchedAt: Date.now() });
    return stations;
  })().finally(() => {
    inflightFetches.delete(cacheKey);
  });

  inflightFetches.set(cacheKey, task);
  return task;
}

function filterNearbyStations(stations: BikeStation[], midLat: number, midLon: number, maxRadiusM: number): BikeStation[] {
  return stations.filter((st) => distanceMeters(midLat, midLon, st.lat, st.lon) <= maxRadiusM);
}

/**
 * Pobiera na urządzeniu aktywne stacje rowerów miejskich dla obszaru trasy.
 * Korzysta z krótkiego cache (90 s) i awaryjnego fallbacku do 15 min przy słabym zasięgu.
 */
export async function fetchBikeStationsForArea(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
  signal?: AbortSignal,
): Promise<BikeFetchResult> {
  const midLat = (fromLat + toLat) / 2;
  const midLon = (fromLon + toLon) / 2;
  const spanM = distanceMeters(fromLat, fromLon, toLat, toLon);
  const radiusM = Math.max(QUERY_RADIUS_M, spanM * 0.75 + 4000);

  const useMevo = isInMevoArea(fromLat, fromLon) || isInMevoArea(toLat, toLon);
  const detectedCity = suggestCityForCoords(midLat, midLon);
  const nextbikeDomain = detectedCity ? CITY_TO_NEXTBIKE_DOMAIN[detectedCity.id] : undefined;

  const cacheKey = useMevo
    ? 'mevo'
    : nextbikeDomain
      ? `nextbike:domain:${nextbikeDomain}`
      : 'nextbike:pl';
  const url = nextbikeDomain
    ? `${NEXTBIKE_LIVE_URL}?domains=${encodeURIComponent(nextbikeDomain)}`
    : `${NEXTBIKE_LIVE_URL}?countries=pl`;

  const now = Date.now();
  const cached = stationCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < LIVE_CACHE_TTL_MS) {
    const nearby = filterNearbyStations(cached.stations, midLat, midLon, radiusM);
    return {
      stations: nearby,
      status: nearby.length > 0 ? 'ok' : 'none',
      fromCache: true,
    };
  }

  try {
    const fetched = useMevo
      ? await fetchMevoStations(signal)
      : await fetchNextbikeStations(cacheKey, url, signal);
    const nearby = filterNearbyStations(fetched, midLat, midLon, radiusM);
    return {
      stations: nearby,
      status: nearby.length > 0 ? 'ok' : 'none',
      fromCache: false,
    };
  } catch {
    if (cached && now - cached.fetchedAt < STALE_FALLBACK_MAX_MS) {
      const nearby = filterNearbyStations(cached.stations, midLat, midLon, radiusM);
      return {
        stations: nearby,
        status: nearby.length > 0 ? 'ok' : 'none',
        fromCache: true,
      };
    }
    return { stations: [], status: 'offline', fromCache: false };
  }
}
