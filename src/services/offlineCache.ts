import { kvGet, kvSet } from './storage';
import { getActiveCityIdSync } from './cityStore';
import { normalizeConnectionId } from './routing/connectionIdentity';
import { frecency, suggestionIdentity } from './searchFrecency';

import type { Connection, RouteQuery, Suggestion } from '../types/models';

/**
 * Czy telefon ma lokalny rozkład - czyli czy w ogóle da się zaplanować
 * trasę. Planer jeździ po SQLite, nie po serwerze, więc nazwa „pingBackend”
 * wprowadzała w błąd (a komunikat „Offline” na ekranie głównym był
 * mylący: brak rozkładu to nie brak internetu).
 */
let localTimetableCache: { cityId: string; value: boolean; at: number } | null = null;
const LOCAL_TIMETABLE_TTL_MS = 30_000;

/** Zeruje pamięć obecności rozkładu po zmianie miasta lub świeżym imporcie. */
export function invalidateLocalTimetableCache(): void {
  localTimetableCache = null;
}

/** Presence zamiast COUNT(*): heartbeat co 60 s nie może skanować stop_times. */
export async function hasLocalTimetable(): Promise<boolean> {
  const now = Date.now();
  const cityId = getActiveCityIdSync();
  if (
    localTimetableCache &&
    localTimetableCache.cityId === cityId &&
    now - localTimetableCache.at < LOCAL_TIMETABLE_TTL_MS
  ) {
    return localTimetableCache.value;
  }
  try {
    const { getGtfsPresence } = await import('./gtfsDatabase');
    const presence = await getGtfsPresence();
    const value = presence.stops > 0 && presence.hasStopTimes;
    if (getActiveCityIdSync() === cityId) {
      localTimetableCache = { cityId, value, at: now };
    }
    return value;
  } catch {
    return false;
  }
}

// Offline-first cache (kv-store): trasy, podpowiedzi, recent.
// Gdy backend nie odpowiada, ekrany serwują ostatnie prawdziwe dane
// zamiast pustki - a po powrocie sieci cicho podmieniają na świeże.

const KEYS = {
  connections: 'kilometr.cache.connections.v1',
  suggestions: 'kilometr.cache.suggestions.v1',
  recent: 'kilometr.cache.recent.v1',
  location: 'kilometr.cache.location.v1',
} as const;

/**
 * Klucz per-miasto dla danych, które NIE mogą wyciekać między miastami.
 * Wrocław trzyma legacy klucz (kompat ze starymi instalacjami). Połączenia
 * i podpowiedzi są kluczowane zapytaniem/współrzędnymi, więc zostają globalne.
 */
function cityScopedKey(base: string, cityId?: string): string {
  let id = cityId;
  if (!id) {
    id = 'wroclaw';
    try {
      id = getActiveCityIdSync();
    } catch {
      // storage jeszcze niegotowy: legacy klucz Wrocławia
    }
  }
  return id === 'wroclaw' ? base : `${base}.${id}`;
}

const CONNECTIONS_TTL_MS = 6 * 3600 * 1000;
const SUGGESTIONS_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_SUGGESTION_ENTRIES = 60;
const MAX_CACHED_QUERIES = 25;

interface Stamped<T> {
  savedAt: number;
  data: T;
}

const jsonCache = new Map<string, { raw: string; value: unknown }>();

async function readJSON<T>(key: string): Promise<T | null> {
  try {
    const raw = await kvGet(key);
    if (!raw) {
      jsonCache.delete(key);
      return null;
    }
    const cached = jsonCache.get(key);
    if (cached && cached.raw === raw) return cached.value as T;
    const value = JSON.parse(raw) as T;
    jsonCache.set(key, { raw, value });
    return value;
  } catch {
    return null;
  }
}

function dayStartMs(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// ─── Połączenia ─────────────────────────────────────────────────────────────

export function connectionCacheKey(q: RouteQuery): string {
  const r = (n: number) => Math.round(n * 1000) / 1000;
  return [
    r(q.fromLat),
    r(q.fromLon),
    r(q.toLat),
    r(q.toLon),
    q.toId ?? '',
    q.maxTransfers ?? '',
    q.modes ?? '',
    q.maxWalkM ?? '',
    q.anchorStopId ?? '',
    q.departureTimeSec ?? '',
    q.arriveBySec ?? '',
    q.minTransferSec ?? '',
    q.walkSpeedMps ?? '',
    q.trainsEnabled ?? '',
    q.cableEnabled ?? '',
    q.trainMinTransferSec ?? '',
    q.anchorStopLat ?? '',
    q.anchorStopLon ?? '',
    q.bikeMode ? 'bike' : '',
    ...(q.wheelchairMode ? ['wheelchair'] : []),
    ...(['walk', 'tram', 'bus', 'train', 'cable', 'trolleybus', 'subway'] as const).map(
      (mode) => q.allowedTransferModes?.[mode] ?? '',
    ),
  ].join('|');
}

export async function saveConnections(query: RouteQuery, list: Connection[]): Promise<void> {
  try {
    const savedAt = Date.now();
    const all = { ...((await readJSON<Record<string, Stamped<Connection[]>>>(KEYS.connections)) ?? {}) };
    all[connectionCacheKey(query)] = { savedAt, data: list };
    // LRU: wywal najstarsze nad limit
    const keys = Object.keys(all);
    if (keys.length > MAX_CACHED_QUERIES) {
      keys
        .sort((a, b) => all[a].savedAt - all[b].savedAt)
        .slice(0, keys.length - MAX_CACHED_QUERIES)
        .forEach((k) => delete all[k]);
    }
    await kvSet(KEYS.connections, JSON.stringify(all));
    // Linie z wyników idą do filtra aktualności (ostatnie 2 tygodnie).
    void import('./recentRouteLines')
      .then(({ rememberLinesFromConnections }) =>
        rememberLinesFromConnections(list, savedAt),
      )
      .catch(() => {});
  } catch {
    // cache best-effort
  }
}

export async function loadCachedConnections(
  query: RouteQuery,
): Promise<{ list: Connection[]; savedAt: number } | null> {
  const all = await readJSON<Record<string, Stamped<Connection[]>>>(KEYS.connections);
  const entry = all?.[connectionCacheKey(query)];
  if (!entry || Date.now() - entry.savedAt > CONNECTIONS_TTL_MS) return null;
  if (!Array.isArray(entry.data) || entry.data.length === 0) return null;
  return { list: entry.data, savedAt: entry.savedAt };
}

/** Szuka połączenia po id we WSZYSTKICH cachowanych zapytaniach (dla szczegółów offline). */
export async function findCachedConnection(id: string): Promise<Connection | null> {
  id = normalizeConnectionId(id);
  const all = await readJSON<Record<string, Stamped<Connection[]>>>(KEYS.connections);
  if (!all) return null;
  for (const key of Object.keys(all)) {
    const entry = all[key];
    if (!entry || Date.now() - entry.savedAt > CONNECTIONS_TTL_MS || !Array.isArray(entry.data)) continue;
    const hit = entry.data.find((c) => c.id === id);
    if (hit) return rehydrateConnections([hit], entry.savedAt)[0];
  }
  return null;
}

/**
 * Odświeża czasy względne na bazie absolutnego departureSec.
 * Live wyłączamy - offline nie ma realtime, pokazujemy wg rozkładu.
 *
 * Ujemnych wartości NIE obcinamy do zera: połączenie sprzed 20 minut ma pokazać
 * „20 min temu”, a nie „za chwilę”. Docięcie zamieniało nieodejazd w najbliższy
 * odjazd, czyli informację odwrotną do prawdy.
 */
export function rehydrateConnections(list: Connection[], savedAtMs = Date.now()): Connection[] {
  // departureSec to pora dnia na DZIEŃ ZAPISU. Absolutny odjazd liczymy więc od
  // północy dnia zapisu (start + departureSec), a nie od „teraz”: inaczej cache
  // zapisany przed północą pokazywał „za 23 h" zamiast „40 min temu".
  const baseMs = dayStartMs(savedAtMs);
  const nowMs = Date.now();
  return list.map((c) => ({
    ...c,
    departInMin:
      c.departureSec >= 0 ? Math.round((baseMs + c.departureSec * 1000 - nowMs) / 60000) : c.departInMin,
    live: false,
  }));
}

// ─── Podpowiedzi ────────────────────────────────────────────────────────────

function normQuery(q: string): string {
  return q.trim().toLowerCase().slice(0, 60);
}

/**
 * @param cityId miasto z chwili startu zapytania: przy przełączeniu miasta
 * w trakcie sieci wynik starego miasta nie może wpaść do kubełka nowego.
 */
export async function saveSuggestions(query: string, results: Suggestion[], cityId?: string): Promise<void> {
  const key = normQuery(query);
  if (!key || results.length === 0) return;
  const storageKey = cityScopedKey(KEYS.suggestions, cityId);
  try {
    const all = { ...((await readJSON<Record<string, Stamped<Suggestion[]>>>(storageKey)) ?? {}) };
    all[key] = { savedAt: Date.now(), data: results };
    const keys = Object.keys(all);
    if (keys.length > MAX_SUGGESTION_ENTRIES) {
      keys
        .sort((a, b) => all[a].savedAt - all[b].savedAt)
        .slice(0, keys.length - MAX_SUGGESTION_ENTRIES)
        .forEach((k) => delete all[k]);
    }
    await kvSet(storageKey, JSON.stringify(all));
  } catch {
    // best-effort
  }
}

/** Offline: dokładny query, a jak brak - najdłuższy zapamiętany prefiks. */
export async function loadSuggestions(query: string, cityId?: string): Promise<Suggestion[]> {
  const key = normQuery(query);
  if (!key) return [];
  const all = await readJSON<Record<string, Stamped<Suggestion[]>>>(
    cityScopedKey(KEYS.suggestions, cityId),
  );
  if (!all) return [];
  // Cache żyje między wersjami apki (TTL 7 dni), więc wpis może mieć stary
  // kształt: brak tytułu/adresu dawał TypeError w każdej podpowiedzi.
  const usable = (s: Suggestion) =>
    typeof s?.id === 'string' && typeof s.title === 'string' && typeof s.address === 'string' &&
    Number.isFinite(s.lat) && Number.isFinite(s.lon);
  const fresh = (e: Stamped<Suggestion[]> | undefined) =>
    e && Date.now() - e.savedAt <= SUGGESTIONS_TTL_MS && Array.isArray(e.data) ? e.data.filter(usable) : null;
  const exact = fresh(all[key]);
  if (exact) return exact;
  // Prefiks: "lid" → wyniki dla "lidl" przefiltrowane po tytule
  const candidates = Object.keys(all)
    .filter((k) => k.startsWith(key) && k.length > key.length)
    .sort((a, b) => a.length - b.length);
  for (const k of candidates.slice(0, 3)) {
    const data = fresh(all[k]);
    if (data) {
      const low = key;
      const filtered = data.filter(
        (s) => s.title.toLowerCase().includes(low) || s.address.toLowerCase().includes(low),
      );
      if (filtered.length > 0) return filtered;
    }
  }
  return [];
}

export async function loadRecent(cityId?: string): Promise<Suggestion[]> {
  const entry = await readJSON<Stamped<Suggestion[]>>(cityScopedKey(KEYS.recent, cityId));
  if (!entry || !Array.isArray(entry.data)) return [];
  const now = Date.now();
  return entry.data
    .filter(
      (item) =>
        typeof item?.id === 'string' &&
        typeof item?.title === 'string' &&
        typeof item.address === 'string' &&
        Number.isFinite(item.lat) &&
        Number.isFinite(item.lon),
    )
    .map((item) => ({
      ...item,
      distanceM: undefined,
      kind: item.kind ?? 'history',
      searchUsage: item.searchUsage ?? { score: 1, lastUsedAt: entry.savedAt },
    }))
    .sort((a, b) => frecency(b, now) - frecency(a, now));
}

let recentWrite: Promise<unknown> = Promise.resolve();

export async function addRecentSuggestion(item: Suggestion): Promise<Suggestion[]> {
  if (!item || !item.id || item.id === '__gps') return loadRecent();
  const cityId = getActiveCityIdSync();
  const update = recentWrite.then(async () => {
    const current = await loadRecent(cityId);
    const identity = suggestionIdentity(item);
    const previous = current.find((x) => x.id === item.id || suggestionIdentity(x) === identity);
    const now = Date.now();
    const updated = [
      {
        ...item,
        distanceM: undefined,
        searchUsage: { score: (previous ? frecency(previous, now) : 0) + 1, lastUsedAt: now },
      },
      ...current.filter((x) => x.id !== item.id && suggestionIdentity(x) !== identity),
    ]
      .sort((a, b) => frecency(b, now) - frecency(a, now))
      .slice(0, 100);
    await kvSet(
      cityScopedKey(KEYS.recent, cityId),
      JSON.stringify({ savedAt: now, data: updated }),
    );
    return updated;
  });
  recentWrite = update.catch(() => undefined);
  return update.catch(() => []);
}

// ─── Ostatnia znana lokalizacja (ulica z reverse-geocode) ────────────────────

export interface LastLocation {
  title: string;
  address: string;
  lat: number;
  lon: number;
  stopId?: string;
  city?: string | null;
  savedAt: number;
}

export async function saveLastLocation(loc: {
  title: string;
  address: string;
  lat: number;
  lon: number;
  stopId?: string;
  city?: string | null;
}): Promise<void> {
  try {
    await kvSet(
      KEYS.location,
      JSON.stringify({ ...loc, savedAt: Date.now() }),
    );
  } catch {
    // best-effort
  }
}

export async function loadLastLocation(): Promise<LastLocation | null> {
  const entry = await readJSON<LastLocation>(KEYS.location);
  if (!entry || typeof entry.lat !== 'number') return null;
  return entry;
}
