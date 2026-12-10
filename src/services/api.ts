import * as Location from 'expo-location';
import { kvFilterExistingKeys, kvGet, kvGetStrict, kvSet, kvSetStrict } from './storage';
import { defaultLocationForCity } from '../config';

import { getCity, cityKey, suggestCityForCoords, CITIES } from '../cities';
import { getActiveCityIdSync, subscribeActiveCity } from './cityStore';
import {
  Connection,
  LegStop,
  RouteQuery,
  SavedPlace,
  SavedRoute,
  SmartDestination,
} from '../types/models';
import { IFavoritesService, ILocationService, IRoutingService, LocationResult } from './types';
import {
  loadLastLocation,
  saveConnections,
  saveLastLocation,
  findCachedConnection,
} from './offlineCache';
import { hasSeenOnboarding } from './onboarding';
import type { PlanOptions } from './routing/engine';
import { isOutsideServiceArea } from './serviceArea';
import { getCurrentLocationSnapshot, seedCurrentLocation } from './currentLocation';
import { normalizeConnectionId } from './routing/connectionIdentity';
import { distanceMeters } from '../gtfs/geo';

export { SearchService } from './searchService';

let cachedLocation: LocationResult | null = null;
let cachedAt = 0;
let cacheWriteSeq = 0;
let refineInFlight: Promise<LocationResult | null> | null = null;
let lastRefineAt = 0;
const locationListeners = new Set<(loc: LocationResult) => void>();

/** Fix starszy niż tyle ms nie wystarcza jako „aktualna" pozycja przy wejściu. */
const FRESH_FIX_MS = 45_000;
/** Minimalny odstęp między odczytami High, chroni GPS i sieć przed młynkiem. */
const REFINE_MIN_INTERVAL_MS = 15_000;
/** Maksymalny czas oczekiwania na pojedynczy odczyt GPS w budynku. */
const HIGH_FIX_TIMEOUT_MS = 8_000;
/** Ruch o tyle metrów (albo zmiana przystanku) znaczy fix istotnie lepszy. */
export const LOCATION_REFINE_DELTA_M = 25;

function getPositionWithTimeout(
  options: Location.LocationOptions,
  timeoutMs: number,
): Promise<Location.LocationObject> {
  return new Promise<Location.LocationObject>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Location request timed out'));
    }, timeoutMs);
    Location.getCurrentPositionAsync(options).then(
      (pos) => {
        clearTimeout(timer);
        resolve(pos);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Identyfikator nowego zapisu. Nie `Math.random().toString(36).substring(7)`-
 * `substring(7)` potrafi zwrócić `''`, gdy zapis jest krótszy niż 7 znaków.
 * Wycinamy z końca, więc długość wyniku jest zawsze stała.
 */
function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Współrzędne na czytelny tytuł i przystanek w promieniu 500 m. Cache zapisuje
 * tylko wtedy, gdy ten odczyt wciąż jest najnowszy, więc wolniejszy reverse-geocode
 * słabego fixu nie może nadpisać późniejszego, precyzyjnego wyniku.
 */
function activeCityDef() {
  try {
    return getCity(getActiveCityIdSync());
  } catch {
    return getCity('wroclaw');
  }
}

// Przestrzenny cache odwrotnego geokodowania: chroni przed powtarzaniem żądań
// Nominatim co 15 s dla tej samej pozycji, gdy nie ma lokalnego przystanku.
let lastReverseGeo: {
  lat: number;
  lon: number;
  at: number;
  title: string;
  address: string;
  city: string | null;
} | null = null;
const REVERSE_GEO_TTL_MS = 5 * 60 * 1000;
const REVERSE_GEO_RADIUS_M = 80;

async function resolveLocation(lat: number, lon: number, accuracyM?: number | null): Promise<LocationResult> {
  const seq = ++cacheWriteSeq;
  const activeCity = activeCityDef();
  const fallback = defaultLocationForCity(activeCity.id);
  const suggestedCity = suggestCityForCoords(lat, lon);
  let result: LocationResult = { title: fallback.title, address: fallback.address, lat, lon, accuracyM };
  let city: string | null = suggestedCity?.name ?? null;
  let foundStop = false;
  let hadReverse = false;

  if (Number.isFinite(lat) && Number.isFinite(lon) && (accuracyM == null || accuracyM <= 65)) {
    seedCurrentLocation({
      lat,
      lon,
      accuracy: accuracyM ?? null,
      speed: null,
      heading: null,
      timestamp: Date.now(),
    });
  }

  // Najpierw błyskawiczny lokalny SQLite (< 5 ms), bez blokowania startu na sieciowym Nominatim.
  try {
    const { findNearestStops } = await import('./gtfsDatabase');
    const nearest = await findNearestStops(lat, lon, 500, 1);
    if (nearest.length > 0) {
      const n = nearest[0];
      result = {
        title: n.name,
        address: 'Przystanek',
        lat,
        lon,
        stopId: n.stop_id,
        city: city ?? activeCity.name,
        accuracyM,
      };
      foundStop = true;
    }
  } catch {}

  // Odwrotny geokoder wołamy tylko wtedy, gdy brak lokalnego przystanku albo pozycja
  // leży poza strefą obsługiwanych miast (np. karta „Nieobsługiwane miasto”).
  if (!foundStop || !suggestedCity) {
    const now = Date.now();
    if (
      lastReverseGeo &&
      now - lastReverseGeo.at < REVERSE_GEO_TTL_MS &&
      distanceMeters(lat, lon, lastReverseGeo.lat, lastReverseGeo.lon) <= REVERSE_GEO_RADIUS_M
    ) {
      city = lastReverseGeo.city ?? city;
      if (!foundStop) {
        result = {
          title: lastReverseGeo.title,
          address: lastReverseGeo.address,
          lat,
          lon,
          city,
          accuracyM,
        };
        hadReverse = true;
      } else if (city) {
        result = { ...result, city };
      }
    } else {
      try {
        const { reverseNominatimDirect } = await import('./nominatimDirect');
        const rev = await reverseNominatimDirect(lat, lon);
        if (rev) {
          city = rev.city ?? city;
          lastReverseGeo = {
            lat,
            lon,
            at: now,
            title: rev.title,
            address: rev.address,
            city,
          };
          if (!foundStop) {
            result = { title: rev.title, address: rev.address, lat, lon, city, accuracyM };
            hadReverse = true;
          } else {
            result = { ...result, city };
          }
        }
      } catch {}
    }
  }

  if (!foundStop && !hadReverse) {
    const last = await loadLastLocation();
    if (last && distanceMeters(lat, lon, last.lat, last.lon) < 1000) {
      result = { title: last.title, address: last.address, lat, lon, stopId: last.stopId, city: last.city ?? city, accuracyM };
    }
  }

  const existingIsMuchBetter =
    cachedLocation != null &&
    Date.now() - cachedAt < FRESH_FIX_MS &&
    (cachedLocation.accuracyM ?? 999) <= 25 &&
    (accuracyM ?? 999) > 60;

  if (seq === cacheWriteSeq && !existingIsMuchBetter) {
    cachedLocation = result;
    cachedAt = Date.now();
    if (foundStop) void saveLastLocation(result);
  }
  return existingIsMuchBetter && cachedLocation ? cachedLocation : result;
}

/**
 * Dokładniejszy fix (GPS, nie sieć) w tle. Jeden odczyt naraz: równoległe
 * wołania dostają ten sam promise. Słuchaczy powiadamiamy tylko, gdy pozycja
 * realnie się przesunęła albo zmienił się najbliższy przystanek; drobny szum
 * nie może restartować wyszukiwania tras.
 */
async function refineLocation(force?: boolean): Promise<LocationResult | null> {
  if (refineInFlight) return refineInFlight;
  const cachedIsCoarse = (cachedLocation?.accuracyM ?? 999) > 35;
  // Kolejne przebudzenia stanu nie mogą mielić odczytami High co chwilę.
  if (!force && !cachedIsCoarse && cachedLocation && Date.now() - lastRefineAt < REFINE_MIN_INTERVAL_MS) {
    return cachedLocation;
  }
  refineInFlight = (async () => {
    lastRefineAt = Date.now();
    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== 'granted') return null;
      const pos = await getPositionWithTimeout(
        { accuracy: Location.Accuracy.High },
        HIGH_FIX_TIMEOUT_MS,
      );
      const prev = cachedLocation;
      const loc = await resolveLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
      const movedM = prev ? distanceMeters(prev.lat, prev.lon, loc.lat, loc.lon) : Infinity;
      if (movedM >= LOCATION_REFINE_DELTA_M || prev?.stopId !== loc.stopId) {
        for (const listener of locationListeners) {
          try {
            listener(loc);
          } catch {}
        }
      }
      return loc;
    } catch (err) {
      console.warn('[LocationService] Refine failed:', err);
      return null;
    } finally {
      refineInFlight = null;
    }
  })();
  return refineInFlight;
}

function subscribe(listener: (loc: LocationResult) => void): () => void {
  locationListeners.add(listener);
  return () => {
    locationListeners.delete(listener);
  };
}

export const LocationService: ILocationService = {
  async getCurrentLocation(options) {
    try {
      // Przed ukończeniem onboardingu nie wolno pytać o lokalizację:
      // ekran główny montuje się pod spodem, zanim _layout przekieruje
      // na onboarding, i systemowy dialog wyskakiwał przed setup screenem.
      try {
        if (!(await hasSeenOnboarding())) return { ...defaultLocationForCity(activeCityDef().id) };
      } catch {}
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') return { ...defaultLocationForCity(activeCityDef().id) };

      const live = getCurrentLocationSnapshot().location;
      if (live && Date.now() - live.timestamp < 15_000 && (live.accuracy ?? 99) <= 30) {
        const loc = await resolveLocation(live.lat, live.lon, live.accuracy);
        if (options?.force) void refineLocation(true);
        return loc;
      }

      if (!options?.force) {
        // Świeży fix oddajemy od razu; precyzja dociąga się w tle i sama
        // powiadomi subskrybentów, więc UI nigdy nie czeka na GPS.
        if (cachedLocation && Date.now() - cachedAt < FRESH_FIX_MS) {
          void refineLocation();
          return cachedLocation;
        }
        const last = await Location.getLastKnownPositionAsync({ maxAge: 90_000, requiredAccuracy: 180 });
        if (last) {
          const loc = await resolveLocation(last.coords.latitude, last.coords.longitude, last.coords.accuracy);
          void refineLocation();
          return loc;
        }
      } else {
        try {
          const highPos = await getPositionWithTimeout(
            { accuracy: Location.Accuracy.High },
            3500,
          );
          return await resolveLocation(
            highPos.coords.latitude,
            highPos.coords.longitude,
            highPos.coords.accuracy,
          );
        } catch {}
      }

      const pos = await getPositionWithTimeout(
        { accuracy: Location.Accuracy.Balanced },
        5000,
      );
      const loc = await resolveLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
      void refineLocation(Boolean(options?.force));
      return loc;
    } catch (err) {
      console.warn('[LocationService] Failed to acquire device location:', err);
    }

    return { ...defaultLocationForCity(activeCityDef().id) };
  },
  refineLocation,
  subscribe,
};

// In-memory recent connections for getConnectionById. Twardy limit chroni
// pamięć przy przeglądaniu setek kursów; klucz znormalizowany jak w odczycie.
const RECENT_PLANNED_MAX = 50;
const recentPlannedConnections = new Map<string, Connection>();
let recentCityId = getActiveCityIdSync();

subscribeActiveCity((id) => {
  if (id === recentCityId) return;
  recentCityId = id;
  recentPlannedConnections.clear();
  notifySavedRoutesChanged();
});

function rememberRecent(connection: Connection): void {
  const key = normalizeConnectionId(connection.id);
  recentPlannedConnections.delete(key);
  recentPlannedConnections.set(key, connection);
  while (recentPlannedConnections.size > RECENT_PLANNED_MAX) {
    const oldest = recentPlannedConnections.keys().next().value;
    if (oldest === undefined) break;
    recentPlannedConnections.delete(oldest);
  }
}

export function getPlannedConnection(id: string): Connection | undefined {
  const key = normalizeConnectionId(id);
  const found = recentPlannedConnections.get(key);
  if (found) {
    recentPlannedConnections.delete(key);
    recentPlannedConnections.set(key, found);
  }
  return found;
}

export function rememberPlannedConnection(connection: Connection): void {
  rememberRecent(connection);
}

/**
 * Czy zapytanie trasy wymaga planera między miastami (noga kolejowa z bazy
 * `polska`). Używane przez UI do karty pobrania rozkładu kolejowego.
 */
export function isIntercityRouteQuery(query: {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  toId?: string;
  trainsEnabled?: boolean;
}): boolean {
  return needsIntercity(query as RouteQuery);
}

// Serializuje read-modify-write zapisanych tras: dwa równoległe zapisy nie mogą
// zgubić jednego wpisu (każdy czyta-i-zapisuje całą listę).
let routesLock: Promise<unknown> = Promise.resolve();
function withRoutesLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = routesLock.then(fn, fn);
  routesLock = run.catch(() => {});
  return run;
}

/**
 * Czy podróż wymaga planera między miastami (noga kolejowa z bazy `polska`):
 * cel to ogólnopolska stacja kolejowa albo punkt/stacja poza strefą miasta,
 * albo zaczynamy poza strefą (dojazd "z najbliższej stacji"). Stacja w
 * granicach aktywnego miasta zostaje na zwykłym wyszukiwaniu (KD siedzi
 * w bazie miasta i dojazd tramwajem liczy ten sam silnik).
 */
function needsIntercity(query: RouteQuery): boolean {
  // Wyłączone pociągi w ustawieniach = nie planujemy kolei między miastami.
  if (query.trainsEnabled === false) return false;
  const destOutside = isOutsideServiceArea(query.toLat, query.toLon);
  const originOutside = query.boardedTrip ? false : isOutsideServiceArea(query.fromLat, query.fromLon);
  // stop-pl: w mieście + start spoza (planReverse) też wymaga planera kolejowego.
  if (query.toId?.startsWith('stop-pl:')) return destOutside || originOutside;
  return destOutside || originOutside;
}

function toPlanOptions(query: RouteQuery, onProgress?: (partial: Connection[]) => void): PlanOptions {
  return {
    fromId: query.fromId,
    fromTitle: query.fromTitle,
    fromLat: query.fromLat,
    fromLon: query.fromLon,
    toTitle: query.toTitle,
    toLat: query.toLat,
    toLon: query.toLon,
    toId: query.toId,
    departureTimeSec: query.departureTimeSec,
    arriveBySec: query.arriveBySec,
    maxTransfers: query.maxTransfers,
    modes: query.modes,
    minTransferSec: query.minTransferSec,
    trainsEnabled: query.trainsEnabled,
    cableEnabled: query.cableEnabled,
    allowedTransferModes: query.allowedTransferModes,
    trainMinTransferSec: query.trainMinTransferSec,
    maxWalkM: query.maxWalkM,
    walkSpeedMps: query.walkSpeedMps,
    searchAheadSec: query.searchAheadSec,
    anchorStopId: query.anchorStopId,
    anchorStopLat: query.anchorStopLat,
    anchorStopLon: query.anchorStopLon,
    boardedTrip: query.boardedTrip,
    onProgress,
  };
}

export const RoutingService: IRoutingService = {
  async getConnections(query: RouteQuery, onProgress?: (partial: Connection[]) => void): Promise<Connection[]> {
    try {
      const remember = (list: Connection[]) => {
        for (const c of list) rememberRecent(c);
      };
      const progress = onProgress
        ? (partial: Connection[]) => {
            remember(partial);
            onProgress(partial);
          }
        : undefined;

      // Podróże między miastami: noga miejska + pociąg z bazy `polska`.
      if (needsIntercity(query)) {
        const { planIntercity } = await import('./routing/intercity');
        const { connections } = await planIntercity(toPlanOptions(query));
        remember(connections);
        if (query.departureTimeSec === undefined && query.arriveBySec === undefined && !query.boardedTrip) {
          void saveConnections(query, connections);
          // Odraczamy rozgrzewanie geometrii po pierwszym renderze listy połączeń.
          setTimeout(() => {
            void import('./geometryWarmup')
              .then((m) => m.warmConnections(connections))
              .catch(() => {});
          }, 1500);
        }
        return connections;
      }

      const { planConnections } = await import('./routing/engine');
      const connections = await planConnections(toPlanOptions(query, progress));

      remember(connections);

      if (query.departureTimeSec === undefined && query.arriveBySec === undefined && !query.boardedTrip) {
        void saveConnections(query, connections);
        // Zawczasu pobierz i przypnij przebieg ulic kilku najlepszych
        // połączeń po ustabilizowaniu listy wyników, żeby nie zabierać CPU przy wejściu.
        setTimeout(() => {
          void import('./geometryWarmup')
            .then((m) => m.warmConnections(connections))
            .catch(() => {});
        }, 1500);
      }
      return connections;
    } catch (err) {
      console.warn('[RoutingService] Local routing failed:', err);
      throw err instanceof Error ? err : new Error('Routing unavailable');
    }
  },

  async getConnectionById(id: string): Promise<{ connection: Connection; source: 'live' | 'cache' } | undefined> {
    id = normalizeConnectionId(id);
    const found = getPlannedConnection(id);
    if (found) return { connection: found, source: 'live' };

    const allSaved = await getSavedRoutes();
    const hit = allSaved.find(r => r.id === id || normalizeConnectionId(r.id) === id)?.connection;
    if (hit) return { connection: hit, source: 'live' };

    // Szukanie w zapisanych trasach innych miast (np. podróż międzymiastowa lub po zmianie aktywnego miasta).
    // Jedno skanowanie katalogu/IndexedDB odsiewa ~130 pustych miast zamiast 131 osobnych odczytów.
    const activeCity = getActiveCityIdSync();
    const otherKeys: string[] = [];
    for (const city of CITIES) {
      if (city.id === activeCity) continue;
      otherKeys.push(savedRoutesKey(city.id));
    }
    const existingKeys = await kvFilterExistingKeys(otherKeys);
    for (const key of existingKeys) {
      try {
        const otherSaved = savedRoutesCache.get(key) ?? (await readSavedRoutes(key));
        const otherHit = otherSaved.find(r => r.id === id || normalizeConnectionId(r.id) === id)?.connection;
        if (otherHit) return { connection: otherHit, source: 'live' };
      } catch {}
    }

    const cached = await findCachedConnection(id);
    if (cached) {
      // Z dysku: czasy przeliczamy na teraz i gasimy `live`, żeby szczegóły
      // nie udawały, że mają opóźnienie z serwera. Ekran dostanie
      // `source: 'cache'` i powie o tym wprost użytkownikowi.
      return { connection: cached, source: 'cache' };
    }

    return undefined;
  },

  async saveRoute(connection: Connection): Promise<void> {
    return withRoutesLock(async () => {
      try {
        const all = await readSavedRoutes();
        const normId = normalizeConnectionId(connection.id);
        const existingIdx = all.findIndex((r) => r.id === connection.id || normalizeConnectionId(r.id) === normId);
        const entry: SavedRoute = { id: connection.id, savedAt: Date.now(), connection };
        if (existingIdx >= 0) {
          all[existingIdx] = entry;
        } else {
          all.push(entry);
        }
        // Zapis musi się udać, inaczej UI nie może pokazać trasy jako zapisanej.
        const storageKey = savedRoutesKey();
        await kvSetStrict(storageKey, JSON.stringify(all));
        savedRoutesCache.set(storageKey, all);
        notifySavedRoutesChanged();
      } catch (err) {
        console.warn('[RoutingService] Failed to save route:', err);
        throw err;
      }
    });
  },

  async deleteSavedRoute(id: string): Promise<void> {
    return withRoutesLock(async () => {
      try {
        const all = await readSavedRoutes();
        const normId = normalizeConnectionId(id);
        const filtered = all.filter(r => r.id !== id && normalizeConnectionId(r.id) !== normId);
        const storageKey = savedRoutesKey();
        await kvSetStrict(storageKey, JSON.stringify(filtered));
        savedRoutesCache.set(storageKey, filtered);
        notifySavedRoutesChanged();
      } catch (err) {
        console.warn('[RoutingService] Failed to delete saved route:', err);
        throw err;
      }
    });
  },

  async getSavedRoutes(key?: string): Promise<SavedRoute[]> {
    return getSavedRoutes(key);
  },

  async isRouteSaved(id: string): Promise<boolean> {
    try {
      const all = await getSavedRoutes();
      const normId = normalizeConnectionId(id);
      return all.some(r => r.id === id || normalizeConnectionId(r.id) === normId);
    } catch {
      return false;
    }
  },

  async getTripStops(tripId: string): Promise<LegStop[]> {
    try {
      const { buildTripStops } = await import('./routing/engine');
      return buildTripStops(tripId);
    } catch {
      return [];
    }
  },

};

// Zapisane trasy też są per-miasto (połączenie ma sens tylko w bazie miasta,
// w którym je zaplanowano). Ten sam wzorzec kluczy co miejsca.
const SAVED_ROUTES_BASE_KEY = 'kilometr.saved_routes';

export function savedRoutesKey(cityId?: string): string {
  return cityKey(SAVED_ROUTES_BASE_KEY, getCity(cityId ?? getActiveCityIdSync()).id);
}

// Odczyt listy zapisanych tras do modyfikacji: błąd odczytu lub uszkodzony JSON RZUCA,
// żeby save/delete nie nadpisały prawdziwych danych pustą listą.
// Brak klucza (pierwsze uruchomienie) to legalna pusta lista.

const savedRoutesListeners = new Set<() => void>();
const savedRoutesCache = new Map<string, SavedRoute[]>();

/** Synchroniczny odczyt z pamięci, jeśli lista zapisanych tras dla miasta była już wczytana. */
export function isRouteSavedSync(id?: string | null): boolean | undefined {
  if (!id) return false;
  const cached = savedRoutesCache.get(savedRoutesKey());
  if (!cached) return undefined;
  const normId = normalizeConnectionId(id);
  return cached.some((r) => r.id === id || normalizeConnectionId(r.id) === normId);
}

export function subscribeSavedRoutes(listener: () => void): () => void {
  savedRoutesListeners.add(listener);
  return () => {
    savedRoutesListeners.delete(listener);
  };
}

function notifySavedRoutesChanged(): void {
  for (const listener of savedRoutesListeners) {
    try {
      listener();
    } catch (err) {
      console.warn('[RoutingService] notifySavedRoutesChanged error:', err);
    }
  }
}

export async function readSavedRoutes(key?: string): Promise<SavedRoute[]> {
  const storageKey = key ?? savedRoutesKey();
  const raw = await kvGetStrict(storageKey);
  if (!raw) {
    savedRoutesCache.set(storageKey, []);
    return [];
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`${storageKey} is not an array`);
  const valid = parsed.filter(
    (r): r is SavedRoute =>
      Boolean(r) &&
      typeof r.id === 'string' &&
      typeof r.savedAt === 'number' &&
      Boolean(r.connection) &&
      typeof r.connection.id === 'string' &&
      Array.isArray(r.connection.legs),
  );
  savedRoutesCache.set(storageKey, valid);
  return valid;
}

export async function getSavedRoutes(key?: string): Promise<SavedRoute[]> {
  try {
    return await readSavedRoutes(key);
  } catch (err) {
    console.warn('[RoutingService] Failed to read saved routes:', err);
    return [];
  }
}

// Miejsca są per-miasto: każde miasto ma własny kubełek (`cityKey`),
// Wrocław trzyma legacy klucz bez sufiksu. Kubełek wynika z miasta
// aktywnego w chwili zapisu, więc Kraków nigdy nie zobaczy „Domu”
// z Wrocławia (i na odwrót).
const PLACES_BASE_KEY = 'kilometr.places';

function placesKey(cityId?: string): string {
  return cityKey(PLACES_BASE_KEY, getCity(cityId ?? getActiveCityIdSync()).id);
}

// Brak klucza (pierwsze uruchomienie) to legalna pusta lista.
async function readPlaces(key?: string): Promise<SavedPlace[]> {
  const raw = await kvGetStrict(key ?? placesKey());
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`${key ?? PLACES_BASE_KEY} is not an array`);
  return parsed as SavedPlace[];
}

/**
 * Jednorazowa migracja miejsc sprzed multi-city. Legacy kubełek trzymał
 * wszystko razem: wpisy leżące w strefie innego miasta przenosimy do jego
 * kubełka, reszta (w tym punkty spoza wszystkich miast) zostaje we Wrocławiu.
 * Idempotentna: powtórne wywołanie nic nie rusza.
 */
let placesMigration: Promise<void> | null = null;

function ensurePlacesMigrated(): Promise<void> {
  if (!placesMigration) placesMigration = migratePlacesToCityBuckets();
  return placesMigration;
}

const PLACES_MIGRATED_KEY = 'kilometr.places.migrated.v1';

async function migratePlacesToCityBuckets(): Promise<void> {
  if ((await kvGet(PLACES_MIGRATED_KEY)) === '1') return;
  let legacy: SavedPlace[];
  try {
    legacy = await readPlaces(cityKey(PLACES_BASE_KEY, 'wroclaw'));
  } catch (err) {
    console.warn('[FavoritesService] migration read failed:', err);
    return;
  }
  if (legacy.length === 0) {
    void kvSet(PLACES_MIGRATED_KEY, '1');
    return;
  }
  const movers = new Map<string, SavedPlace[]>();
  const staying = legacy.filter((p) => {
    const hit = suggestCityForCoords(p?.lat, p?.lon);
    if (hit && hit.id !== 'wroclaw') {
      const list = movers.get(hit.id) ?? [];
      list.push(p);
      movers.set(hit.id, list);
      return false;
    }
    return true;
  });
  if (movers.size === 0) {
    void kvSet(PLACES_MIGRATED_KEY, '1');
    return;
  }
  for (const [cityId, moved] of movers) {
    try {
      const key = cityKey(PLACES_BASE_KEY, getCity(cityId).id);
      const existing = await readPlaces(key);
      const have = new Set(existing.map((p) => p.id));
      await kvSetStrict(key, JSON.stringify([...existing, ...moved.filter((p) => !have.has(p.id))]));
    } catch (err) {
      console.warn('[FavoritesService] migration write failed:', err);
      return;
    }
  }
  try {
    await kvSetStrict(cityKey(PLACES_BASE_KEY, 'wroclaw'), JSON.stringify(staying));
    void kvSet(PLACES_MIGRATED_KEY, '1');
  } catch (err) {
    console.warn('[FavoritesService] migration cleanup failed:', err);
  }
}

// Serializuje read-modify-write listy miejsc: dwa równoległe addPlace nie mogą
// zgubić jednego wpisu (każdy czyta-i-zapisuje całą listę).
let placesLock: Promise<unknown> = Promise.resolve();
function withPlacesLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = placesLock.then(fn, fn);
  placesLock = run.catch(() => {});
  return run;
}

export const FavoritesService: IFavoritesService = {
  /** Tylko miejsca aktywnego miasta (po migracji legacy kubełka). */
  async list(): Promise<SavedPlace[]> {
    try {
      await ensurePlacesMigrated();
      return await readPlaces();
    } catch (err) {
      console.warn('[FavoritesService] list failed:', err);
      return [];
    }
  },

  async smartFromOrigin(originId: string, coords?: { lat: number; lon: number }): Promise<SmartDestination[]> {
    try {
      const { getSmartDestinationsForLocation } = await import('./smartRanker');
      const city = activeCityDef();
      // `??` łapie tylko brak, nie `NaN` z deep linka czy zepsutego GPS - a
      // ranking na `NaN` wypadałby z każdego promienia, czyli pokazałby
      // historię z całego miasta jako „w okolicy".
      const lat = Number.isFinite(coords?.lat) ? coords!.lat! : city.center.lat;
      const lon = Number.isFinite(coords?.lon) ? coords!.lon! : city.center.lon;
      return await getSmartDestinationsForLocation(lat, lon);
    } catch (err) {
      console.warn('[FavoritesService] smartFromOrigin failed:', err);
      return [];
    }
  },

  async addPlace(place: {
    name: string;
    icon: SavedPlace['icon'];
    address: string;
    lat: number;
    lon: number;
    anchorStopId?: string | null;
    anchorStopName?: string | null;
    anchorStopLat?: number | null;
    anchorStopLon?: number | null;
  }): Promise<SavedPlace> {
    return withPlacesLock(async () => {
      await ensurePlacesMigrated();
      const places = await readPlaces();
      // `Math.random().toString(36).substring(7)` bywa puste: dla 0 → "0" (długość 1),
      // dla 0.5 → "0.i" (3), dla 0.25 → "0.9" (3). Każde takie trafienie dawało
      // id = "" i dwa pola z tym samym id, a puste klucze psują `key` w liście,
      // `bySlot` i kotwicowanie po lokalizacji. Losujemy więc pełny zapis i
      // obcinamy dopiero na jego końcu - długość jest wtedy stała.
      const id = newId();
      const newPlace: SavedPlace = {
        id,
        placeId: id,
        name: place.name,
        icon: place.icon,
        address: place.address,
        lat: place.lat,
        lon: place.lon,
        anchorStopId: place.anchorStopId || undefined,
        anchorStopName: place.anchorStopName || undefined,
        anchorStopLat: place.anchorStopLat || undefined,
        anchorStopLon: place.anchorStopLon || undefined,
      };
      places.push(newPlace);
      // Błąd dysku nie może udawać sukcesu: UI dostaje wyjątek i nie odświeża
      // listy, a pamięć podręczna storage zostaje na starym stanie.
      try {
        await kvSetStrict(placesKey(), JSON.stringify(places));
      } catch (err) {
        console.warn('[FavoritesService] addPlace write failed:', err);
        throw err;
      }
      return newPlace;
    });
  },

  async updatePlace(id: string, updates: Partial<SavedPlace>): Promise<SavedPlace | null> {
    return withPlacesLock(async () => {
      await ensurePlacesMigrated();
      const places = await readPlaces();
      const idx = places.findIndex(p => p.id === id);
      if (idx === -1) return null;
      places[idx] = { ...places[idx], ...updates };
      try {
        await kvSetStrict(placesKey(), JSON.stringify(places));
      } catch (err) {
        console.warn('[FavoritesService] updatePlace write failed:', err);
        throw err;
      }
      return places[idx];
    });
  },

  async deletePlace(id: string): Promise<boolean> {
    return withPlacesLock(async () => {
      let places: SavedPlace[];
      try {
        await ensurePlacesMigrated();
        places = await readPlaces();
      } catch (err) {
        // Błąd odczytu: NIE nadpisujemy listy pustką, tylko zgłaszamy porażkę.
        console.warn('[FavoritesService] deletePlace read failed:', err);
        return false;
      }
      const filtered = places.filter(p => p.id !== id);
      if (filtered.length === places.length) return false;
      try {
        await kvSetStrict(placesKey(), JSON.stringify(filtered));
      } catch (err) {
        console.warn('[FavoritesService] deletePlace write failed:', err);
        throw err;
      }
      return true;
    });
  },

  /** Nadpisuje kolejność miejsc aktywnego miasta; false przy niezgodności id z listą. */
  async reorderPlaces(orderedIds: string[]): Promise<boolean> {
    return withPlacesLock(async () => {
      let places: SavedPlace[];
      try {
        await ensurePlacesMigrated();
        places = await readPlaces();
      } catch (err) {
        console.warn('[FavoritesService] reorderPlaces read failed:', err);
        return false;
      }
      if (orderedIds.length !== places.length) return false;
      const byId = new Map(places.map((p) => [p.id, p]));
      const reordered: SavedPlace[] = [];
      for (const id of orderedIds) {
        const place = byId.get(id);
        if (!place) return false;
        byId.delete(id);
        reordered.push(place);
      }
      try {
        await kvSetStrict(placesKey(), JSON.stringify(reordered));
      } catch (err) {
        console.warn('[FavoritesService] reorderPlaces write failed:', err);
        throw err;
      }
      return true;
    });
  },
};

export interface NearestStop {
  id: string;
  name: string;
  code?: string;
  lat: number;
  lon: number;
  distanceM: number;
}

export async function fetchNearestStops(lat: number, lon: number, limit = 6, maxDistance = 1200): Promise<NearestStop[]> {
  try {
    const { findNearestStops } = await import('./gtfsDatabase');
    const local = await findNearestStops(lat, lon, maxDistance, limit);
    if (local.length > 0) {
      return local.map((n) => ({
        id: n.stop_id,
        name: n.name,
        code: n.code,
        lat: n.lat,
        lon: n.lon,
        distanceM: n.distanceM,
      }));
    }
  } catch {}
  return [];
}
