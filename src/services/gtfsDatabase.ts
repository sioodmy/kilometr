// Lokalny magazyn GTFS w expo-sqlite (v57 API: openDatabaseAsync).
// Telefon nie trzyma rozkładu w Mapach jak serwer - pyta SQLite z indeksami,
// więc stop_times (~mln wierszy) nie musi wchodzić w całości do RAM.
//
// Schemat celowo minimalny (tylko to, czego potrzebuje routing/search):
// stops / routes / trips / stop_times / calendar / calendar_dates / meta.

import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import { distanceMeters, normalizePolish } from '../gtfs/geo';
import { expandTokenSynonyms, fuzzyMatchBatch } from '../gtfs/fuzzy';
import type { GtfsCalendar, GtfsRoute, GtfsStop, GtfsStopTime, GtfsTrip } from '../gtfs/types';
import { getCity } from '../cities';
import { getActiveCityIdSync } from './cityStore';
import { kvGet, kvRemove, kvSet } from './storage';
import { isFareBoundary } from '../gtfs/fareBoundary';
import { numberedStopBases } from '../gtfs/stopGroups';

const WEB_DB_READY_PREFIX = 'kilometr.web.db_ready:';
const WEB_DB_BYTES_PREFIX = 'kilometr.web.db_bytes:';
const WEB_CITY_DBS_KEY = 'kilometr.web.city_dbs';
const MAX_WEB_CITY_DBS = 2;

/** Oznacza bazę SQLite w OPFS (web) jako kompletną i zapamiętuje jej rozmiar. */
export async function markWebDbReady(
  dbName: string,
  sizeBytes: number,
  isCity: boolean,
): Promise<void> {
  if (Platform.OS !== 'web') return;
  await kvSet(`${WEB_DB_READY_PREFIX}${dbName}`, '1');
  if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
    await kvSet(`${WEB_DB_BYTES_PREFIX}${dbName}`, String(Math.round(sizeBytes)));
  }
  if (isCity) {
    const raw = await kvGet(WEB_CITY_DBS_KEY);
    let list: string[] = [];
    try {
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      list = [];
    }
    const next = [dbName, ...list.filter((n) => n !== dbName)];
    await kvSet(WEB_CITY_DBS_KEY, JSON.stringify(next));
  }
}

/** Czyści znacznik gotowości bazy w OPFS (web) po jej usunięciu. */
export async function clearWebDbReady(dbName: string): Promise<void> {
  if (Platform.OS !== 'web') return;
  await kvRemove(`${WEB_DB_READY_PREFIX}${dbName}`);
  await kvRemove(`${WEB_DB_BYTES_PREFIX}${dbName}`);
  const raw = await kvGet(WEB_CITY_DBS_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const next = parsed.filter((x): x is string => typeof x === 'string' && x !== dbName);
        await kvSet(WEB_CITY_DBS_KEY, JSON.stringify(next));
      }
    } catch {}
  }
}

/** Zwraca zapisany rozmiar rozpakowanej bazy SQLite na webie. */
export async function getWebDbBytes(dbName: string): Promise<number | null> {
  const raw = await kvGet(`${WEB_DB_BYTES_PREFIX}${dbName}`);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Czy baza SQLite na webie została już zapisana w OPFS. */
async function isWebDbReady(dbName: string): Promise<boolean> {
  return (await kvGet(`${WEB_DB_READY_PREFIX}${dbName}`)) === '1';
}

/**
 * Usuwa najstarsze nieaktywne bazy miast w OPFS, żeby nie przekroczyć limitu
 * 6 uchwytów w AccessHandlePoolVFS (expo-sqlite web).
 */
export async function evictExcessWebCityDbs(keepDbName: string): Promise<void> {
  if (Platform.OS !== 'web') return;
  const raw = await kvGet(WEB_CITY_DBS_KEY);
  let list: string[] = [];
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    list = [];
  }
  const ordered = [keepDbName, ...list.filter((n) => n !== keepDbName)];
  const toEvict = ordered.slice(MAX_WEB_CITY_DBS);
  for (const oldName of toEvict) {
    const existing = dbPromises.get(oldName);
    if (existing) {
      dbPromises.delete(oldName);
      try {
        const db = await existing;
        markDbClosed(db);
        await drainDb(db);
        await db.closeAsync();
      } catch {}
    }
    try {
      await SQLite.deleteDatabaseAsync(oldName);
    } catch {}
    await kvRemove(`${WEB_DB_READY_PREFIX}${oldName}`);
    await kvRemove(`${WEB_DB_BYTES_PREFIX}${oldName}`);
  }
  await kvSet(WEB_CITY_DBS_KEY, JSON.stringify(ordered.slice(0, MAX_WEB_CITY_DBS)));
}

/** Plik bazy dla miasta. Każde miasto ma osobny plik; zmiana nazwy oznacza
 *  świeży pobyt (nowy plik startuje pusty, więc wersja wymusza re-download). */
function gtfsDbName(cityId?: string): string {
  return getCity(cityId ?? getActiveCityIdSync()).dbFile;
}

/** Plik bazy aktywnego miasta (do podmiany po pobraniu). */
function currentGtfsDbName(): string {
  return gtfsDbName();
}

const dbPromises = new Map<string, Promise<SQLite.SQLiteDatabase>>();

/* ─── Bramka uchwytów ────────────────────────────────────────────────────
 * Podmiana rozkładu zamyka bazę, a zapytania z innych ekranów (wyszukiwarka,
 * diagnostyka, store routingu) mogą w tej samej chwili trzymać stary uchwyt.
 * expo-sqlite nie kolejkuje natywnych wywołań: closeAsync wykonany w trakcie
 * getAllAsync zwalnia mutex połączenia pod sqlite3_step i proces dostaje
 * SIGSEGV. Dlatego każdy uchwyt jest opakowany: zapytania w locie są liczone,
 * zamknięcie czeka na zero, a stary uchwyt po zamknięciu sam przeskakuje na
 * świeżo otwartą bazę. */

export interface GtfsDbHandle {
  getAllAsync<T>(sql: string, ...params: SQLite.SQLiteVariadicBindParams): Promise<T[]>;
  getFirstAsync<T>(sql: string, ...params: SQLite.SQLiteVariadicBindParams): Promise<T | null>;
  runAsync(sql: string, ...params: SQLite.SQLiteVariadicBindParams): Promise<SQLite.SQLiteRunResult>;
  execAsync(sql: string): Promise<void>;
  withTransactionAsync(task: (tx: GtfsDbHandle) => Promise<void>): Promise<void>;
}

let closingDb: Promise<void> | null = null;

interface DbFlights {
  active: number;
  idle: Array<() => void>;
}

const flights = new WeakMap<SQLite.SQLiteDatabase, DbFlights>();
// Bazy już odcięte od nowych zapytań. Osobny zbiór, bo close może wystartować
// w trakcie otwierania bazy: uchwyt utworzony po markDbClosed nie byłby
// w dbHandles i dostałby closed=false, czyli zapytanie na zamykanym połączeniu.
const closedDbs = new WeakSet<SQLite.SQLiteDatabase>();

function trackDb<T>(db: SQLite.SQLiteDatabase, run: () => Promise<T>): Promise<T> {
  let flight = flights.get(db);
  if (!flight) {
    flight = { active: 0, idle: [] };
    flights.set(db, flight);
  }
  const counter = flight;
  counter.active++;
  return run().finally(() => {
    counter.active--;
    if (counter.active > 0 || counter.idle.length === 0) return;
    const idle = counter.idle;
    counter.idle = [];
    for (const wake of idle) wake();
  });
}

/** Czeka, aż wszystkie zapytania na tej bazie się skończą. */
function drainDb(db: SQLite.SQLiteDatabase): Promise<void> {
  const flight = flights.get(db);
  if (!flight || flight.active === 0) return Promise.resolve();
  return new Promise((resolve) => flight.idle.push(resolve));
}

interface HandleState {
  target?: string;
  closed: boolean;
}

// Ten sam plik musi dawać ten sam uchwyt, bo indeks adresów porównuje
// referencje (readyDb === db). Różne cele (aktywne miasto vs konkretne miasto)
// dostają osobne uchwyty, żeby po zamknięciu każdy wracał do właściwej bazy.
const handles = new WeakMap<SQLite.SQLiteDatabase, Map<string, GtfsDbHandle>>();
const handleStates = new WeakMap<GtfsDbHandle, HandleState>();
const dbHandles = new WeakMap<SQLite.SQLiteDatabase, Set<GtfsDbHandle>>();
const directHandles = new WeakMap<SQLite.SQLiteDatabase, GtfsDbHandle>();

/** Uchwyt bez bramki: tylko do wnętrza transakcji, która już trzyma połączenie. */
function directHandle(db: SQLite.SQLiteDatabase): GtfsDbHandle {
  const cached = directHandles.get(db);
  if (cached) return cached;
  const handle: GtfsDbHandle = {
    getAllAsync: (sql, ...params) => trackDb(db, () => db.getAllAsync(sql, ...params)),
    getFirstAsync: (sql, ...params) => trackDb(db, () => db.getFirstAsync(sql, ...params)),
    runAsync: (sql, ...params) => trackDb(db, () => db.runAsync(sql, ...params)),
    execAsync: (sql) => trackDb(db, () => db.execAsync(sql)),
    withTransactionAsync: (task) =>
      trackDb(db, () => db.withTransactionAsync((tx?: SQLite.SQLiteDatabase) => task(directHandle(tx ?? db)))),
  };
  directHandles.set(db, handle);
  return handle;
}

function dbHandle(db: SQLite.SQLiteDatabase, target?: string): GtfsDbHandle {
  let byTarget = handles.get(db);
  if (!byTarget) {
    byTarget = new Map();
    handles.set(db, byTarget);
  }
  const key = target ?? '';
  const cached = byTarget.get(key);
  if (cached) return cached;

  const state: HandleState = { target, closed: closedDbs.has(db) };
  const run = <T>(direct: () => Promise<T>, again: (next: GtfsDbHandle) => Promise<T>): Promise<T> =>
    state.closed ? openGtfsDbHandle(state.target).then(again) : trackDb(db, direct);

  const handle: GtfsDbHandle = {
    getAllAsync: (sql, ...params) =>
      run(() => db.getAllAsync(sql, ...params), (next) => next.getAllAsync(sql, ...params)),
    getFirstAsync: (sql, ...params) =>
      run(() => db.getFirstAsync(sql, ...params), (next) => next.getFirstAsync(sql, ...params)),
    runAsync: (sql, ...params) =>
      run(() => db.runAsync(sql, ...params), (next) => next.runAsync(sql, ...params)),
    execAsync: (sql) => run(() => db.execAsync(sql), (next) => next.execAsync(sql)),
    withTransactionAsync: (task) =>
      run(
        () => db.withTransactionAsync((tx?: SQLite.SQLiteDatabase) => task(directHandle(tx ?? db))),
        (next) => next.withTransactionAsync(task),
      ),
  };
  handleStates.set(handle, state);
  byTarget.set(key, handle);
  const set = dbHandles.get(db);
  if (set) set.add(handle);
  else dbHandles.set(db, new Set([handle]));
  return handle;
}

/** Po zamknięciu bazy uchwyty przeskakują na nowy plik zamiast wołać stary. */
function markDbClosed(db: SQLite.SQLiteDatabase): void {
  closedDbs.add(db);
  for (const handle of dbHandles.get(db) ?? []) {
    stopSearchCache.delete(handle);
    const state = handleStates.get(handle);
    if (state) state.closed = true;
  }
}

/** Uchwyt do zapytań; po zamknięciu bazy dostajesz uchwyt nowej. */
function liveHandle(): Promise<GtfsDbHandle> {
  if (!closingDb) return getGtfsDb().then((db) => dbHandle(db));
  return closingDb.then(() => liveHandle());
}

async function initDb(name: string): Promise<SQLite.SQLiteDatabase> {
      const db = await SQLite.openDatabaseAsync(name);
      const nativePragmas =
        Platform.OS === 'web'
          ? ''
          : 'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA mmap_size = 67108864;';
      await db.execAsync(`
        ${nativePragmas}
        PRAGMA cache_size = -16000;
        PRAGMA temp_store = MEMORY;
        PRAGMA busy_timeout = 15000;
      `);
      const ver = await db
        .getFirstAsync<{ user_version: number }>('PRAGMA user_version')
        .catch(() => null);
      if ((ver?.user_version ?? 0) >= 1) {
        return db;
      }
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS stops (
          stop_id TEXT PRIMARY KEY NOT NULL,
          code TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          lat REAL NOT NULL,
          lon REAL NOT NULL,
          norm TEXT NOT NULL,
          weight INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_stops_latlon ON stops (lat, lon);
        CREATE INDEX IF NOT EXISTS idx_stops_norm ON stops (norm);
        CREATE TABLE IF NOT EXISTS routes (
          route_id TEXT PRIMARY KEY NOT NULL,
          short TEXT NOT NULL,
          long_name TEXT NOT NULL DEFAULT '',
          type INTEGER NOT NULL DEFAULT 3
        );
        CREATE INDEX IF NOT EXISTS idx_routes_short ON routes (short);
        CREATE TABLE IF NOT EXISTS trips (
          trip_id TEXT PRIMARY KEY NOT NULL,
          route_id TEXT NOT NULL,
          service_id TEXT NOT NULL,
          headsign TEXT NOT NULL DEFAULT '',
          direction INTEGER NOT NULL DEFAULT 0,
          shape TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_trips_route ON trips (route_id);
        CREATE INDEX IF NOT EXISTS idx_trips_service ON trips (service_id);
        CREATE TABLE IF NOT EXISTS stop_times (
          trip_id TEXT NOT NULL,
          stop_id TEXT NOT NULL,
          arr_sec INTEGER NOT NULL,
          dep_sec INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          PRIMARY KEY (trip_id, seq)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS calendar (
          service_id TEXT PRIMARY KEY NOT NULL,
          mon INTEGER NOT NULL DEFAULT 0,
          tue INTEGER NOT NULL DEFAULT 0,
          wed INTEGER NOT NULL DEFAULT 0,
          thu INTEGER NOT NULL DEFAULT 0,
          fri INTEGER NOT NULL DEFAULT 0,
          sat INTEGER NOT NULL DEFAULT 0,
          sun INTEGER NOT NULL DEFAULT 0,
          start_date TEXT NOT NULL DEFAULT '',
          end_date TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS calendar_dates (
          service_id TEXT NOT NULL,
          date TEXT NOT NULL,
          exc INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_caldate_date ON calendar_dates (date);
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pois (
          osm_id TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL DEFAULT 'place',
          category TEXT NOT NULL DEFAULT 'place',
          name TEXT NOT NULL,
          norm_name TEXT NOT NULL,
          address TEXT NOT NULL DEFAULT '',
          lat REAL NOT NULL,
          lon REAL NOT NULL,
          street TEXT,
          district TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_pois_norm ON pois (norm_name);
        CREATE TABLE IF NOT EXISTS addresses (
          osm_id TEXT PRIMARY KEY NOT NULL,
          street TEXT NOT NULL,
          house TEXT NOT NULL,
          locality TEXT NOT NULL DEFAULT '',
          lat REAL NOT NULL,
          lon REAL NOT NULL,
          stop_m INTEGER,
          stop_w INTEGER
        );
      `);
      // Migracje istniejących baz (CREATE TABLE IF NOT EXISTS ich nie rusza).
      // Upewnij się, że kolumna weight istnieje w tabeli stops:
      try {
        await db.execAsync('ALTER TABLE stops ADD COLUMN weight INTEGER NOT NULL DEFAULT 0');
      } catch {
        // Ignoruj jeśli kolumna już istnieje
      }
      try {
        await db.execAsync('CREATE INDEX IF NOT EXISTS idx_stops_weight ON stops (weight DESC)');
      } catch (err) {
        console.warn('idx_stops_weight failed, rebuilding stops table:', err);
        await db.execAsync(`
          DROP TABLE IF EXISTS stops;
          CREATE TABLE stops (
            stop_id TEXT PRIMARY KEY NOT NULL,
            code TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL,
            lat REAL NOT NULL,
            lon REAL NOT NULL,
            norm TEXT NOT NULL,
            weight INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX IF NOT EXISTS idx_stops_latlon ON stops (lat, lon);
          CREATE INDEX IF NOT EXISTS idx_stops_norm ON stops (norm);
          CREATE INDEX IF NOT EXISTS idx_stops_weight ON stops (weight DESC);
        `);
      }
      try {
        await db.execAsync('PRAGMA user_version = 1');
      } catch {
        // Baza tymczasowa lub tylko do odczytu nie blokuje startu.
      }
      return db;
}

function getGtfsDbByName(name: string): Promise<SQLite.SQLiteDatabase> {
  const existing = dbPromises.get(name);
  if (existing) return existing;
  const p = initDb(name);
  dbPromises.set(name, p);
  // Nie trzymaj odrzuconego promise'a, następne wywołanie próbuje od nowa
  // zamiast zwracać w kółko ten sam błąd (widoczne w logach jako wieczne
  // "[LocalGtfsStore] Initializing..." bez "Loaded").
  p.catch(() => {
    if (dbPromises.get(name) === p) dbPromises.delete(name);
  });
  return p;
}

/* ─── Baza ogólnopolska (kolej) ──────────────────────────────────────────
 * Osobny plik SQLite obok baz miast: kilometr-gtfs-polska.db z buildu
 * build-polska.mjs (dataset `polska` w R2). Wspólny schemat + kolumny
 * kolejowe (train_number/train_name/category/agency w trips, platform
 * w stop_times), więc magazyn routingu czyta ją tak samo jak miasto. */

export const NATIONAL_DB_FILE = 'kilometr-gtfs-polska.db';

let nationalSwapGate: Promise<void> | null = null;
let releaseNationalSwapGate: (() => void) | null = null;
let nationalDbPresence: { value: boolean; at: number } | null = null;
const NATIONAL_NEG_CACHE_TTL_MS = 3000;
let activeServicesCache = new WeakMap<GtfsDbHandle, Map<string, string[]>>();

/** Bramka podmiany pliku bazy krajowej (odpowiednik beginGtfsSwap). */
export function beginNationalDbSwap(): void {
  nationalDbPresence = null;
  if (nationalSwapGate) return;
  nationalSwapGate = new Promise<void>((resolve) => {
    releaseNationalSwapGate = resolve;
  });
}

export function endNationalDbSwap(): void {
  nationalDbPresence = null;
  const release = releaseNationalSwapGate;
  nationalSwapGate = null;
  releaseNationalSwapGate = null;
  release?.();
}

/** Uchwyt bazy ogólnopolskiej; czeka na ewentualną podmianę pliku. */
export function getNationalDb(): Promise<GtfsDbHandle> {
  if (nationalSwapGate) {
    return nationalSwapGate.then(() => getNationalDb());
  }
  return openGtfsDbHandle('national');
}

/** Zamyka TYLKO uchwyt bazy krajowej (przed podmianą pliku). */
export async function closeNationalDb(): Promise<void> {
  nationalDbPresence = null;
  const p = dbPromises.get(NATIONAL_DB_FILE);
  if (!p) return;
  dbPromises.delete(NATIONAL_DB_FILE);
  const close = (async () => {
    try {
      const db = await p;
      // Najpierw odcinamy nowe zapytania (stary uchwyt przeskoczy na świeży
      // plik), potem czekamy na te w locie. Odwrotna kolejność zostawia okno,
      // w którym nowe zapytanie trafia na bazę zamykaną kilka mikrotasków
      // później i ląduje w sqlite3_step na zwolnionym mutexie (SIGSEGV).
      markDbClosed(db);
      await drainDb(db);
      await db.closeAsync();
    } catch {
      // best-effort: plik i tak podmieniamy
    }
  })();
  const gate = Promise.all([closingDb, close]).then(() => undefined);
  closingDb = gate;
  await close;
  if (closingDb === gate) closingDb = null;
}

/** Czy trwa podmiana pliku bazy krajowej (patrz beginNationalDbSwap). */
export function isNationalDbSwapPending(): boolean {
  return nationalSwapGate !== null;
}

/** Serwisy kursujące w danym dniu w konkretnej bazie (wspólne dla miasta i Polski). */
async function activeServicesForDb(
  db: GtfsDbHandle,
  weekday: number,
  dateStr?: string,
): Promise<Set<string>> {
  const day = ((weekday % 7) + 7) % 7;
  const cacheKey = `${day}|${dateStr ?? ''}`;
  let perDb = activeServicesCache.get(db);
  const cached = perDb?.get(cacheKey);
  if (cached) return new Set(cached);

  const col = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][day];
  // Zakres dat jak w lineTimetable: bez niego stary i nowy rozkład z jednego
  // feedu jeżdżą naraz, a wygasły serwis nadal wygląda na aktywny.
  const [rows, total, dateExceptions] = await Promise.all([
    dateStr
      ? db.getAllAsync<{ service_id: string }>(
          `SELECT service_id FROM calendar WHERE ${col} > 0 AND (start_date = '' OR start_date <= ?) AND (end_date = '' OR end_date >= ?)`,
          dateStr,
          dateStr,
        )
      : db.getAllAsync<{ service_id: string }>(`SELECT service_id FROM calendar WHERE ${col} > 0`),
    db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM calendar'),
    dateStr
      ? db.getAllAsync<{ service_id: string; exc: number }>(
          'SELECT service_id, exc FROM calendar_dates WHERE date = ?',
          dateStr,
        )
      : Promise.resolve([] as { service_id: string; exc: number }[]),
  ]);
  let weekdayServices = rows.map((r) => r.service_id);
  const calendarRowCount = total?.n ?? 0;
  // Gdy kalendarz z flagami dni tygodnia wygasł w całości (np. zmiana rozkładu
  // przed aktualizacją bazy), w trybie offline ratujemy się ostatnim wariantem
  // tego samego dnia tygodnia. Feedy date-scoped mają same zera w flagach dni.
  if (weekdayServices.length === 0 && dateStr && calendarRowCount > 0) {
    const latest = await db.getFirstAsync<{ d: string | null }>(
      "SELECT MAX(end_date) AS d FROM calendar WHERE (mon + tue + wed + thu + fri + sat + sun) > 0 AND end_date <> ''",
    );
    if (latest?.d && latest.d < dateStr) {
      const fallbackRows = await db.getAllAsync<{ service_id: string }>(
        `SELECT service_id FROM calendar WHERE ${col} > 0 AND end_date = ?`,
        latest.d,
      );
      weekdayServices = fallbackRows.map((r) => r.service_id);
    }
  }
  const needsEverything = weekdayServices.length === 0 && (calendarRowCount === 0 || !dateStr);
  const allTripServices = needsEverything
    ? (await db.getAllAsync<{ service_id: string }>('SELECT DISTINCT service_id FROM trips')).map(
        (r) => r.service_id,
      )
    : [];
  const resolved = resolveActiveServices(
    weekdayServices,
    calendarRowCount,
    !!dateStr,
    allTripServices,
    dateExceptions,
  );
  if (resolved.size > 0) {
    if (!perDb) {
      perDb = new Map();
      activeServicesCache.set(db, perDb);
    }
    perDb.set(cacheKey, Array.from(resolved));
  }
  return resolved;
}

/** Serwisy bazy ogólnopolskiej w danym dniu (feed PLK: tylko calendar_dates). */
export async function getNationalActiveServices(weekday: number, dateStr?: string): Promise<Set<string>> {
  const db = await getNationalDb();
  return activeServicesForDb(db, weekday, dateStr);
}

export async function getNationalMeta(key: string): Promise<string | null> {
  const db = await getNationalDb();
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
  return row?.value ?? null;
}

export async function setNationalMeta(key: string, value: string): Promise<void> {
  const db = await getNationalDb();
  await db.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
}

/** Ostatni dzień rozkładu kolejowego (YYYYMMDD) albo null. */
export async function getNationalTimetableEndDate(): Promise<string | null> {
  const db = await getNationalDb();
  const cd = await db.getFirstAsync<{ d: string | null }>(
    'SELECT MAX(date) AS d FROM calendar_dates WHERE exc = 1',
  );
  return cd?.d ?? null;
}

export interface NationalStation {
  stop_id: string;
  name: string;
  lat: number;
  lon: number;
  weight: number;
}

/** Czy plik bazy krajowej istnieje i ma stacje (tani EXISTS, z pamięcią podręczną). */
export async function hasNationalDb(): Promise<boolean> {
  while (nationalSwapGate) await nationalSwapGate;
  if (nationalDbPresence) {
    if (nationalDbPresence.value || Date.now() - nationalDbPresence.at < NATIONAL_NEG_CACHE_TTL_MS) {
      return nationalDbPresence.value;
    }
  }
  try {
    if (Platform.OS === 'web') {
      if (!(await isWebDbReady(NATIONAL_DB_FILE))) {
        nationalDbPresence = { value: false, at: Date.now() };
        return false;
      }
    } else {
      const FileSystem = await import('expo-file-system/legacy');
      const base = FileSystem.documentDirectory;
      if (base) {
        const main = `${base.replace(/\/+$/, '')}/SQLite/${NATIONAL_DB_FILE}`;
        const info = await FileSystem.getInfoAsync(main);
        if (!info.exists || (typeof info.size === 'number' && info.size < 4096)) {
          nationalDbPresence = { value: false, at: Date.now() };
          return false;
        }
      }
    }
    const db = await getNationalDb();
    const row = await db.getFirstAsync<{ n: number }>('SELECT EXISTS(SELECT 1 FROM stops) AS n');
    const ok = (row?.n ?? 0) > 0;
    nationalDbPresence = { value: ok, at: Date.now() };
    return ok;
  } catch {
    nationalDbPresence = { value: false, at: Date.now() };
    return false;
  }
}

const cityDbPresence = new Map<string, { value: boolean; at: number }>();

/** Czy baza innego miasta leży na dysku i ma komplet danych (stops/trips/stop_times + znacznik). */
export async function hasCityDb(cityId: string): Promise<boolean> {
  if (swapGate) await waitForGtfsSwap();
  const cached = cityDbPresence.get(cityId);
  if (cached && (cached.value || Date.now() - cached.at < NATIONAL_NEG_CACHE_TTL_MS)) {
    return cached.value;
  }
  try {
    if (Platform.OS === 'web') {
      if (!(await isWebDbReady(gtfsDbName(cityId)))) {
        cityDbPresence.set(cityId, { value: false, at: Date.now() });
        return false;
      }
    } else {
      const FileSystem = await import('expo-file-system/legacy');
      const base = FileSystem.documentDirectory;
      if (base) {
        const main = `${base.replace(/\/+$/, '')}/SQLite/${gtfsDbName(cityId)}`;
        const info = await FileSystem.getInfoAsync(main);
        if (!info.exists || (typeof info.size === 'number' && info.size < 4096)) {
          cityDbPresence.set(cityId, { value: false, at: Date.now() });
          return false;
        }
      }
    }
    const db = await openGtfsDbHandle(cityId);
    const row = await db.getFirstAsync<{ s: number; t: number; st: number }>(
      `SELECT EXISTS(SELECT 1 FROM stops) AS s,
              EXISTS(SELECT 1 FROM trips) AS t,
              EXISTS(SELECT 1 FROM stop_times) AS st`,
    );
    if (!((row?.s ?? 0) > 0 && (row?.t ?? 0) > 0 && (row?.st ?? 0) > 0)) {
      cityDbPresence.set(cityId, { value: false, at: Date.now() });
      return false;
    }
    const marker = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM meta WHERE key = ?',
      GTFS_IMPORT_COMPLETE_META,
    );
    if (marker?.value === '1') {
      cityDbPresence.set(cityId, { value: true, at: Date.now() });
      return true;
    }
    const importedAt = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM meta WHERE key = ?',
      'gtfs_imported_at',
    );
    const ok = Boolean(importedAt?.value);
    cityDbPresence.set(cityId, { value: ok, at: Date.now() });
    return ok;
  } catch {
    return false;
  }
}

/**
 * Wyszukiwarka stacji kolejowych: SQL LIKE zawęża kandydatów (~3k stacji),
 * ranking robi fuzzyMatch jak w searchStops. Waga = liczba odjazdów,
 * więc "Główny" wygrywa z "Główny Towarowy".
 */
export async function searchNationalStations(query: string, limit = 8): Promise<NationalStation[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const tokens = normalizePolish(q).split(/[\s,./()\\-]+/).filter(Boolean);
  if (!tokens.length) return [];

  const clauses: string[] = [];
  const params: string[] = [];
  for (const token of tokens) {
    const variants = expandTokenSynonyms(token).filter((v) => v.length >= 2);
    const list = variants.length ? variants : [token];
    clauses.push(`(${list.map(() => 'norm LIKE ?').join(' OR ')})`);
    for (const v of list) params.push(`%${v.replace(/[%_]/g, '')}%`);
  }

  const db = await getNationalDb();
  const rows = await db.getAllAsync<{ stop_id: string; name: string; lat: number; lon: number; weight: number }>(
    `SELECT stop_id, name, lat, lon, weight FROM stops WHERE ${clauses.join(' AND ')} LIMIT 120`,
    ...params,
  );
  const matches = fuzzyMatchBatch(q, rows.map((r) => r.name));
  const scored: Array<NationalStation & { score: number }> = [];
  for (let i = 0; i < rows.length; i++) {
    const m = matches[i];
    if (!m?.matches) continue;
    const r = rows[i];
    scored.push({ stop_id: r.stop_id, name: r.name, lat: r.lat, lon: r.lon, weight: r.weight ?? 0, score: m.score });
  }
  scored.sort((a, b) => {
    if (Math.abs(a.score - b.score) > 12) return b.score - a.score;
    return b.weight - a.weight;
  });
  return scored.slice(0, limit).map(({ stop_id, name, lat, lon, weight }) => ({ stop_id, name, lat, lon, weight }));
}

/** Najbliższe stacje kolejowe (do startu "z najbliższej stacji" poza miastem). */
export async function findNearestNationalStations(
  lat: number,
  lon: number,
  maxDistanceM = 30000,
  limit = 5,
): Promise<NationalStation[]> {
  const db = await getNationalDb();
  const latRange = maxDistanceM / 111000;
  const lonRange = maxDistanceM / (111000 * Math.cos((lat * Math.PI) / 180));
  const rows = await db.getAllAsync<{ stop_id: string; name: string; lat: number; lon: number; weight: number }>(
    'SELECT stop_id, name, lat, lon, weight FROM stops WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?',
    lat - latRange,
    lat + latRange,
    lon - lonRange,
    lon + lonRange,
  );
  return rows
    .map((r) => ({ ...r, distanceM: distanceMeters(lat, lon, r.lat, r.lon) }))
    .filter((r) => r.distanceM <= maxDistanceM)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, limit);
}


export function getGtfsDb(): Promise<SQLite.SQLiteDatabase> {
  // W trakcie podmiany pliku (delete+move) nie wolno otwierać bazy: uchwyt
  // trafiłby w usunięty plik. Czekamy na bramkę i zamykanie, potem otwieramy świeży plik.
  if (swapGate) {
    return swapGate.then(() => getGtfsDb());
  }
  if (closingDb) {
    return closingDb.then(() => getGtfsDb());
  }
  // Baza jest per-miasto: każde miasto ma własny plik, więc zmiana miasta
  // nigdy nie nadpisuje danych drugiego (mieszkasz w jednym, studiujesz w drugim).
  return getGtfsDbByName(currentGtfsDbName());
}

/**
 * Uchwyt do zapytań; bez celu aktywne miasto, z `cityId` baza tego miasta,
 * `'national'` baza kolejowa. Bezpieczny przy zamykaniu bazy (patrz bramka).
 */
export function openGtfsDbHandle(target?: string): Promise<GtfsDbHandle> {
  if (swapGate) return swapGate.then(() => openGtfsDbHandle(target));
  if (target === 'national' && nationalSwapGate) {
    return nationalSwapGate.then(() => openGtfsDbHandle(target));
  }
  const open = (): Promise<GtfsDbHandle> => {
    if (!target) return getGtfsDb().then((db) => dbHandle(db));
    const name = target === 'national' ? NATIONAL_DB_FILE : gtfsDbName(target);
    return getGtfsDbByName(name).then((db) => dbHandle(db, target));
  };
  if (!closingDb) return open();
  return closingDb.then(() => openGtfsDbHandle(target));
}

// Bramka podmiany pliku bazy. Ustawiana na czas close→delete→move, żeby żaden
// równoległy getGtfsDb() (np. z UI) nie otworzył usuwanego pliku.
let swapGate: Promise<void> | null = null;
let releaseSwapGate: (() => void) | null = null;

export async function beginGtfsSwap(): Promise<void> {
  while (swapGate) await swapGate;
  cityDbPresence.clear();
  swapGate = new Promise<void>((resolve) => {
    releaseSwapGate = resolve;
  });
}

export function endGtfsSwap(): void {
  const release = releaseSwapGate;
  swapGate = null;
  releaseSwapGate = null;
  release?.();
}

/** Czeka, aż trwająca podmiana pliku bazy miasta się skończy. */
export async function waitForGtfsSwap(): Promise<void> {
  while (swapGate) await swapGate;
}

/**
 * Zamyka uchwyt bazy (przed podmianą pliku .db na nowy z serwera).
 * Po replace plik trzeba otworzyć od nowa - zrobi to getGtfsDb().
 * Bez zamknięcia nadpisany plik = `database disk image is malformed`
 * albo blokada na Androidzie.
 */
export async function closeGtfsDb(cityId?: string): Promise<void> {
  if (cityId) cityDbPresence.delete(cityId);
  else cityDbPresence.clear();
  // Tylko bazy miast. Baza krajowa ma własną bramkę podmiany
  // (`beginNationalDbSwap`) i własne zamykanie; zamknięcie jej w trakcie
  // podmiany pliku otwierało plik w połowie `move`.
  const entries = Array.from(dbPromises.entries()).filter(
    ([name]) => cityId ? name === gtfsDbName(cityId) : name !== NATIONAL_DB_FILE,
  );
  for (const [name] of entries) dbPromises.delete(name);
  const close = (async () => {
    for (const [, p] of entries) {
      try {
        const db = await p;
        // Najpierw odcinamy nowe zapytania (stary uchwyt przeskoczy na świeży
        // plik), potem czekamy na te w locie. Odwrotna kolejność zostawia okno,
        // w którym nowe zapytanie trafia na bazę zamykaną kilka mikrotasków
        // później i ląduje w sqlite3_step na zwolnionym mutexie (SIGSEGV).
        markDbClosed(db);
        await drainDb(db);
        await db.closeAsync();
      } catch {
        // best-effort: plik i tak podmieniamy, a initDb otworzy od nowa
      }
    }
  })();
  // Zapytania wołane w trakcie zamknięcia czekają i dostają świeży uchwyt.
  // Bramka trzyma dotychczasową wartość, żeby otwarta baza nie migała w oknie
  // między zwolnieniem a wyzerowaniem.
  const gate = Promise.all([closingDb, close]).then(() => undefined);
  closingDb = gate;
  await close;
  if (closingDb === gate) closingDb = null;
}

/** Znacznik kompletnego importu; bez niego dane w bazie są częściowe. */
export const GTFS_IMPORT_COMPLETE_META = 'gtfs_import_complete';

/** Zapis mety w bazie wskazanego miasta; bez `cityId` w aktywnej. */
export async function setMeta(key: string, value: string, cityId?: string): Promise<void> {
  const db = await openGtfsDbHandle(cityId);
  await db.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
}

export async function getMeta(key: string, cityId?: string): Promise<string | null> {
  const db = await openGtfsDbHandle(cityId);
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
  return row?.value ?? null;
}

export async function getMetaBatch(
  keys: readonly string[],
  cityId?: string,
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const key of keys) out[key] = null;
  if (keys.length === 0) return out;
  const db = await openGtfsDbHandle(cityId);
  const placeholders = keys.map(() => '?').join(', ');
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    `SELECT key, value FROM meta WHERE key IN (${placeholders})`,
    ...keys,
  );
  for (const row of rows) {
    out[row.key] = row.value ?? null;
  }
  return out;
}

export async function prepareForBulkImport(cityId?: string): Promise<void> {
  const db = await openGtfsDbHandle(cityId);
  await db.execAsync(`
    PRAGMA synchronous = OFF;
    DROP INDEX IF EXISTS idx_stoptimes_trip;
  `);
}

export async function finishBulkImport(cityId?: string): Promise<void> {
  const db = await openGtfsDbHandle(cityId);
  activeServicesCache.delete(db);
  if (cityId) cityDbPresence.delete(cityId);
  else cityDbPresence.clear();
  // Klucz (trip_id, seq) nowych tabel WITHOUT ROWID pokrywa zapytania
  // po kursach. Legacy (rowid) odtwarzamy idx_trip po re-imporcie.
  const t = await db.getFirstAsync<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stop_times'",
  );
  const clustered = (t?.sql ?? '').toUpperCase().includes('WITHOUT ROWID');
  await db.execAsync(`
    ${clustered ? '' : 'CREATE INDEX IF NOT EXISTS idx_stoptimes_trip ON stop_times (trip_id, seq);'}
    PRAGMA synchronous = NORMAL;
  `);
}

export async function importStops(stops: GtfsStop[], cityId?: string): Promise<void> {
  if (stops.length === 0) return;
  const db = await openGtfsDbHandle(cityId);
  const CHUNK_SIZE = 50;
  await db.withTransactionAsync(async (tx) => {
    const columns = await tx.getAllAsync<{ name: string }>('PRAGMA table_info(stops)');
    if (!columns.some((column) => column.name === 'wheelchair_boarding')) {
      await tx.execAsync('ALTER TABLE stops ADD COLUMN wheelchair_boarding INTEGER NOT NULL DEFAULT 0');
    }
    for (let i = 0; i < stops.length; i += CHUNK_SIZE) {
      const chunk = stops.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: (string | number)[] = [];
      for (const s of chunk) {
        params.push(s.stop_id, s.stop_code, s.stop_name, s.stop_lat, s.stop_lon, s.normalized_name, s.wheelchair_boarding ?? 0);
      }
      await tx.runAsync(
        `INSERT OR REPLACE INTO stops (stop_id, code, name, lat, lon, norm, wheelchair_boarding) VALUES ${placeholders}`,
        ...params,
      );
    }
  });
}

export async function importRoutes(routes: GtfsRoute[], cityId?: string): Promise<void> {
  if (routes.length === 0) return;
  const db = await openGtfsDbHandle(cityId);
  const CHUNK_SIZE = 50;
  await db.withTransactionAsync(async (tx) => {
    for (let i = 0; i < routes.length; i += CHUNK_SIZE) {
      const chunk = routes.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '(?, ?, ?, ?)').join(', ');
      const params: (string | number)[] = [];
      for (const r of chunk) {
        params.push(r.route_id, r.route_short_name, r.route_long_name, r.route_type);
      }
      await tx.runAsync(
        `INSERT OR REPLACE INTO routes (route_id, short, long_name, type) VALUES ${placeholders}`,
        ...params,
      );
    }
  });
}

export async function importTrips(trips: GtfsTrip[], cityId?: string): Promise<void> {
  if (trips.length === 0) return;
  const db = await openGtfsDbHandle(cityId);
  const CHUNK_SIZE = 50;
  await db.withTransactionAsync(async (tx) => {
    const columns = await tx.getAllAsync<{ name: string }>('PRAGMA table_info(trips)');
    if (!columns.some((column) => column.name === 'wheelchair_accessible')) {
      await tx.execAsync('ALTER TABLE trips ADD COLUMN wheelchair_accessible INTEGER NOT NULL DEFAULT 0');
    }
    for (let i = 0; i < trips.length; i += CHUNK_SIZE) {
      const chunk = trips.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: (string | number)[] = [];
      for (const t of chunk) {
        params.push(t.trip_id, t.route_id, t.service_id, t.trip_headsign, t.direction_id, t.shape_id, t.wheelchair_accessible ?? 0);
      }
      await tx.runAsync(
        `INSERT OR REPLACE INTO trips (trip_id, route_id, service_id, headsign, direction, shape, wheelchair_accessible) VALUES ${placeholders}`,
        ...params,
      );
    }
  });
}

export async function importCalendar(cals: GtfsCalendar[], cityId?: string): Promise<void> {
  if (cals.length === 0) return;
  const db = await openGtfsDbHandle(cityId);
  const CHUNK_SIZE = 50;
  await db.withTransactionAsync(async (tx) => {
    for (let i = 0; i < cals.length; i += CHUNK_SIZE) {
      const chunk = cals.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: (string | number)[] = [];
      for (const c of chunk) {
        params.push(
          c.service_id,
          c.monday,
          c.tuesday,
          c.wednesday,
          c.thursday,
          c.friday,
          c.saturday,
          c.sunday,
          c.start_date,
          c.end_date,
        );
      }
      await tx.runAsync(
        `INSERT OR REPLACE INTO calendar (service_id, mon, tue, wed, thu, fri, sat, sun, start_date, end_date) VALUES ${placeholders}`,
        ...params,
      );
    }
  });
}

export async function importCalendarDates(rows: { service_id: string; date: string; exception_type: number }[], cityId?: string): Promise<void> {
  if (rows.length === 0) return;
  const db = await openGtfsDbHandle(cityId);
  const CHUNK_SIZE = 50;
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync('DELETE FROM calendar_dates');
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '(?, ?, ?)').join(', ');
      const params: (string | number)[] = [];
      for (const r of chunk) {
        params.push(r.service_id, r.date, r.exception_type);
      }
      await tx.runAsync(
        `INSERT INTO calendar_dates (service_id, date, exc) VALUES ${placeholders}`,
        ...params,
      );
    }
  });
}

/** Wrzuca porcję stop_times (z parseStopTimesBatched) w wielowierszowych INSERT-ach. */
export async function importStopTimesBatch(batch: GtfsStopTime[], cityId?: string): Promise<void> {
  if (batch.length === 0) return;
  const db = await openGtfsDbHandle(cityId);
  const CHUNK_SIZE = 100;
  await db.withTransactionAsync(async (tx) => {
    for (let i = 0; i < batch.length; i += CHUNK_SIZE) {
      const chunk = batch.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
      const params: (string | number)[] = [];
      for (const st of chunk) {
        params.push(st.trip_id, st.stop_id, st.arrival_sec, st.departure_sec, st.stop_sequence);
      }
      await tx.runAsync(
        `INSERT INTO stop_times (trip_id, stop_id, arr_sec, dep_sec, seq) VALUES ${placeholders}`,
        ...params,
      );
    }
  });
}

/**
 * Czyści rozkład w bazie wskazanego miasta (domyślnie aktywnego) razem
 * ze znacznikiem kompletności. Partial import nie może udawać gotowej bazy.
 */
export async function clearGtfsTables(cityId?: string): Promise<void> {
  activeServicesCache = new WeakMap<GtfsDbHandle, Map<string, string[]>>();
  const db = await openGtfsDbHandle(cityId);
  stopSearchCache.delete(db);
  await db.execAsync(
    `DELETE FROM stop_times; DELETE FROM trips; DELETE FROM stops; DELETE FROM routes; DELETE FROM calendar; DELETE FROM calendar_dates;
     DELETE FROM meta WHERE key IN ('${GTFS_IMPORT_COMPLETE_META}', 'gtfs_imported_at', 'timetable_version', 'gtfs_source', 'gtfs_legacy_for_remote');`,
  );
}

export interface NearestStopRow {
  stop_id: string;
  code: string;
  name: string;
  lat: number;
  lon: number;
  distanceM: number;
}

/** Najbliższe przystanki - bounding box w SQL, dokładny Haversine w JS. */
export async function findNearestStops(
  lat: number,
  lon: number,
  maxDistanceM = 800,
  limit = 12,
): Promise<NearestStopRow[]> {
  const db = await liveHandle();
  const latRange = maxDistanceM / 111000;
  const lonRange = maxDistanceM / (111000 * Math.cos((lat * Math.PI) / 180));
  const rows = await db.getAllAsync<{
    stop_id: string;
    code: string;
    name: string;
    lat: number;
    lon: number;
  }>(
    'SELECT stop_id, code, name, lat, lon FROM stops WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? LIMIT 400',
    lat - latRange,
    lat + latRange,
    lon - lonRange,
    lon + lonRange,
  );
  return rows
    .filter((r) => !isFareBoundary(r.name))
    .map((r) => ({ ...r, distanceM: Math.round(distanceMeters(lat, lon, r.lat, r.lon)) }))
    .filter((r) => r.distanceM <= maxDistanceM)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, limit);
}

export interface StopSearchHit {
  stop_id: string;
  code: string;
  name: string;
  lat: number;
  lon: number;
  score: number;
  requestStop?: boolean;
  /** liczba obsłużonych odjazdów - przystanki z większą wagą wyżej */
  weight: number;
}

interface CachedStopRow {
  stop_id: string;
  code: string;
  name: string;
  norm: string;
  lat: number;
  lon: number;
  weight: number;
  request_boarding?: number;
}

const stopSearchCache = new WeakMap<GtfsDbHandle, Promise<CachedStopRow[]>>();

/**
 * Ładuje unikalne przystanki raz na otwarcie bazy, posortowane malejąco po wadze.
 * Dla GZM (~7k słupków) eliminuje pełne skany SQLite `LIKE '%...%'` przy każdym znaku
 * oraz losowe obcinanie `LIMIT 120` bez `ORDER BY weight DESC`.
 */
function loadStopSearchCache(db: GtfsDbHandle): Promise<CachedStopRow[]> {
  const existing = stopSearchCache.get(db);
  if (existing) return existing;
  const promise = db
    .getAllAsync<CachedStopRow>(
      'SELECT stop_id, code, name, norm, lat, lon, weight, request_boarding FROM stops ORDER BY weight DESC',
    )
    .then((rows) => {
      if (!rows.length) {
        // Nie cachujemy pustej bazy w trakcie importu.
        stopSearchCache.delete(db);
        return [];
      }
      const seen = new Set<string>();
      const unique: CachedStopRow[] = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (isFareBoundary(r.name) || seen.has(r.name)) continue;
        seen.add(r.name);
        const norm = r.norm ? r.norm : normalizePolish(r.name);
        unique.push({
          stop_id: r.stop_id,
          code: r.code,
          name: r.name,
          norm,
          lat: r.lat,
          lon: r.lon,
          weight: r.weight ?? 0,
          request_boarding: r.request_boarding,
        });
      }
      return unique;
    })
    .catch((err) => {
      stopSearchCache.delete(db);
      throw err;
    });
  stopSearchCache.set(db, promise);
  return promise;
}

/**
 * Wyszukiwanie przystanków: filtr po znormalizowanej nazwie w pamięci
 * (bez pełnego skanu SQLite i blokady za ładowaniem adresów GZM), ranking
 * robi fuzzyMatch w JS/Rust. Znacząca różnica w dopasowaniu tekstu wygrywa,
 * w przeciwnym razie popularność przystanku (waga = liczba odjazdów).
 */
export async function searchStops(query: string, limit = 8, cityId?: string): Promise<StopSearchHit[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const tokens = normalizePolish(q).split(/[\s,./()\\-]+/).filter(Boolean);
  if (!tokens.length) return [];

  // Prefiltr zachowuje skróty: "PL. GRUNWALDZKI" nie zawiera "plac grun",
  // więc każde słowo dopasowujemy osobno (AND) z wariantami synonimów (OR).
  const tokenVariants = tokens.map((token) => {
    const variants = expandTokenSynonyms(token).filter((v) => v.length >= 2);
    return variants.length ? variants : [token];
  });

  const db = await (cityId ? openGtfsDbHandle(cityId) : liveHandle());
  const catalog = await loadStopSearchCache(db);
  const uniqueRows: CachedStopRow[] = [];
  for (let i = 0; i < catalog.length; i++) {
    const row = catalog[i];
    const norm = row.norm;
    let ok = true;
    for (let t = 0; t < tokenVariants.length; t++) {
      const variants = tokenVariants[t];
      let matched = false;
      for (let v = 0; v < variants.length; v++) {
        if (norm.includes(variants[v])) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        ok = false;
        break;
      }
    }
    if (ok) {
      uniqueRows.push(row);
      if (uniqueRows.length >= 120) break;
    }
  }
  if (!uniqueRows.length) return [];
  const platformBases = numberedStopBases(uniqueRows.map((r) => r.name));
  const matches = fuzzyMatchBatch(q, uniqueRows.map((r) => r.name));
  const scored: StopSearchHit[] = [];
  // Słupki jednego przystanku (np. "GALERIA DOMINIKAŃSKA 01".."11") to jeden
  // wynik: nazwa bez numeru, pozycja najtrafniejszego/najpopularniejszego słupka.
  const grouped = new Map<string, { hit: StopSearchHit; representativeWeight: number }>();
  for (let i = 0; i < uniqueRows.length; i++) {
    const m = matches[i];
    if (!m?.matches) continue;
    const r = uniqueRows[i];
    const weight = r.weight ?? 0;
    const hit: StopSearchHit = {
      stop_id: r.stop_id,
      code: r.code,
      name: r.name,
      lat: r.lat,
      lon: r.lon,
      score: m.score,
      weight,
      requestStop: r.request_boarding === 1,
    };
    const base = platformBases.get(r.name);
    if (!base) {
      scored.push(hit);
      continue;
    }
    const group = grouped.get(base);
    if (!group) {
      grouped.set(base, { hit: { ...hit, name: base }, representativeWeight: weight });
      continue;
    }
    group.hit.weight += weight;
    if (
      hit.score > group.hit.score ||
      (hit.score === group.hit.score && weight > group.representativeWeight)
    ) {
      group.hit = { ...hit, name: base, weight: group.hit.weight };
      group.representativeWeight = weight;
    }
  }
  for (const { hit } of grouped.values()) scored.push(hit);
  scored.sort((a, b) => {
    if (Math.abs(a.score - b.score) > 12) return b.score - a.score;
    return b.weight - a.weight;
  });
  return scored.slice(0, limit);
}

/**
 * Waga przystanku = liczba obsłużonych odjazdów (stop_times).
 * Jednorazowo po imporcie; GROUP BY jednym skanem, bez indeksu po stop_id.
 */
export async function computeStopWeights(cityId?: string): Promise<number> {
  try {
    const db = await openGtfsDbHandle(cityId);
    stopSearchCache.delete(db);
    await db.execAsync(`
      UPDATE stops SET weight = 0;
      UPDATE stops SET weight = agg.c
        FROM (SELECT stop_id, COUNT(*) AS c FROM stop_times GROUP BY stop_id) AS agg
        WHERE agg.stop_id = stops.stop_id;
    `);
    stopSearchCache.delete(db);
    const row = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM stops WHERE weight > 0');
    return row?.n ?? 0;
  } catch (err) {
    console.warn('[GtfsDatabase] computeStopWeights failed:', err);
    return 0;
  }
}

/** Czy wagi są już policzone (false po imporcie / na starych bazach). */
export async function needsStopWeights(): Promise<boolean> {
  try {
    const db = await liveHandle();
    const s = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM stops');
    if (!s || s.n === 0) return false;
    const w = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM stops WHERE weight > 0');
    return (w?.n ?? 0) === 0;
  } catch {
    return false;
  }
}

export interface PoiRow {
  osm_id: string;
  kind: string;
  category: string;
  name: string;
  norm_name: string;
  address: string;
  lat: number;
  lon: number;
  street: string | null;
  district: string | null;
}

export async function poiCount(): Promise<number> {
  try {
    const db = await liveHandle();
    const row = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM pois');
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Kandydaci POI po tanim LIKE (ranking robi JS: fuzzy + kara za dystans).
 * Samo zawężenie - szybko nawet na tysiącach wierszy.
 */
export async function findPoiCandidates(query: string, limit = 60): Promise<PoiRow[]> {
  const q = query.trim().toLowerCase();
  if (!q || q.length < 2) return [];
  const normQ = normalizePolish(q);
  const tokens = normQ.split(/[\s,./()\\-]+/).filter((t) => t.length >= 2);
  const db = await liveHandle();

  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (tokens.length > 1) {
    for (const token of tokens) {
      const variants = expandTokenSynonyms(token).filter((v) => v.length >= 2);
      const list = variants.length ? variants : [token];
      clauses.push(`(${list.map(() => 'norm_name LIKE ?').join(' OR ')})`);
      for (const v of list) params.push(`%${v.replace(/[%_]/g, '')}%`);
    }
  } else {
    const clean = normQ.replace(/[%_\s\-./()]/g, '');
    clauses.push('(norm_name LIKE ? OR replace(norm_name, " ", "") LIKE ?)');
    params.push(`%${clean}%`, `%${clean}%`);
  }

  params.push(limit);
  return db.getAllAsync<PoiRow>(
    `SELECT osm_id, kind, category, name, norm_name, address, lat, lon, street, district FROM pois WHERE ${clauses.join(' AND ')} LIMIT ?`,
    ...params,
  );
}

/**
 * Decyzja o zestawie aktywnych serwisów (czysta, testowalna).
 *
 * Brak flag w danym dniu przy niepustej tabeli calendar to feed date-scoped
 * (eksporty dzienne GZM/WTP i ZDiT trzymają daty wyłącznie w calendar_dates):
 * bez tego piątek aktywował wszystkie serwisy i planer pokazywał kursy
 * weekendowe obok roboczych. Fallback „wszystko” zostaje dla zupełnie pustego
 * kalendarza albo braku daty (stare bazy z ZIP-a; ta sama semantyka co serwer).
 */
export function resolveActiveServices(
  weekdayServices: readonly string[],
  calendarRowCount: number,
  hasDate: boolean,
  allTripServices: readonly string[],
  dateExceptions: readonly { service_id: string; exc: number }[],
): Set<string> {
  const active = new Set(weekdayServices);
  if (active.size === 0 && (calendarRowCount === 0 || !hasDate)) {
    for (const id of allTripServices) active.add(id);
  }
  for (const r of dateExceptions) {
    if (r.exc === 1) active.add(r.service_id);
    else if (r.exc === 2) active.delete(r.service_id);
  }
  return active;
}

/** Serwisy kursujące w dany dzień (0 = niedziela), z wyjątkami calendar_dates. */
export async function getActiveServices(weekday: number, dateStr?: string, cityId?: string): Promise<Set<string>> {
  const db = await (cityId ? openGtfsDbHandle(cityId) : liveHandle());
  return activeServicesForDb(db, weekday, dateStr);
}

/**
 * Ostatni dzień, w którym jeszcze kursuje każde źródło rozkładu (YYYYMMDD).
 * Bierzemy wcześniejszy koniec z calendar i calendar_dates: kolej z samych
 * calendar_dates kończy się zwykle przed MPK. Null, gdy baza nie ma dat.
 */
export async function getTimetableEndDate(cityId?: string): Promise<string | null> {
  const db = await openGtfsDbHandle(cityId);
  const cal = await db.getFirstAsync<{ d: string | null }>(
    "SELECT MAX(end_date) AS d FROM calendar WHERE end_date <> ''",
  );
  const cd = await db.getFirstAsync<{ d: string | null }>(
    'SELECT MAX(date) AS d FROM calendar_dates WHERE exc = 1',
  );
  return [cal?.d, cd?.d].filter((v): v is string => !!v).sort()[0] ?? null;
}

interface TripStopTimeRow {
  stop_id: string;
  arr_sec: number;
  dep_sec: number;
  seq: number;
  pickup_type?: number;
  drop_off_type?: number;
  /** Nazwa stacji ze słownika; null, gdy stop_id nie ma wpisu w stops. */
  name: string | null;
  lat: number | null;
  lon: number | null;
  platform?: string | null;
  track?: string | null;
}

/**
 * Czasy kursu posortowane po stop_sequence z nazwami stacji (do list
 * rozwijanych + RAPTOR-a). Nazwy czytamy w tym samym zapytaniu, bo ekran
 * szczegółów zapisanej trasy działa po restarcie apki, zanim magazyn
 * routingu zdąży załadować tabelę stops.
 * `national` wybiera bazę kolejową zamiast bazy aktywnego miasta.
 */
export async function getTripStopTimes(
  tripId: string,
  national = false,
): Promise<TripStopTimeRow[]> {
  const db = national ? await getNationalDb() : await liveHandle();
  if (national) {
    try {
      return await db.getAllAsync<TripStopTimeRow>(
        `SELECT st.stop_id, st.arr_sec, st.dep_sec, st.seq, st.platform, st.track, s.name, s.lat, s.lon
           FROM stop_times st
           LEFT JOIN stops s ON s.stop_id = st.stop_id
          WHERE st.trip_id = ?
          ORDER BY st.seq ASC`,
        tripId,
      );
    } catch {
      // starsza baza bez kolumny track/platform
    }
  }
  return db.getAllAsync<TripStopTimeRow>(
    `SELECT st.*, s.name, s.lat, s.lon
       FROM stop_times st
       LEFT JOIN stops s ON s.stop_id = st.stop_id
      WHERE st.trip_id = ?
      ORDER BY st.seq ASC`,
    tripId,
  );
}

/**
 * Stan bazy do statusu danych (ekran główny pyta co 30 s). COUNT(*) na
 * stop_times to skan ponad miliona wierszy, więc tu wystarcza EXISTS.
 */
export async function getGtfsPresence(
  cityId?: string,
): Promise<{ stops: number; trips: number; hasStopTimes: boolean }> {
  const db = await openGtfsDbHandle(cityId);
  const row = await db.getFirstAsync<{ stops: number; trips: number; hasStopTimes: number }>(
    `SELECT
       (SELECT COUNT(*) FROM stops) AS stops,
       (SELECT COUNT(*) FROM trips) AS trips,
       EXISTS(SELECT 1 FROM stop_times) AS hasStopTimes`,
  );
  return {
    stops: row?.stops ?? 0,
    trips: row?.trips ?? 0,
    hasStopTimes: (row?.hasStopTimes ?? 0) > 0,
  };
}

export async function getGtfsStats(
  cityId?: string,
): Promise<{ stops: number; routes: number; trips: number; stopTimes: number }> {
  const db = await openGtfsDbHandle(cityId);
  const s = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM stops');
  const r = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM routes');
  const t = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM trips');
  const st = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM stop_times');
  return { stops: s?.n ?? 0, routes: r?.n ?? 0, trips: t?.n ?? 0, stopTimes: st?.n ?? 0 };
}

/**
 * Czy baza zawiera pociągi (route_type 2 = KD z prebuilt). Przełącznik
 * w ustawieniach gaśnie, gdy rozkład nie ma pociągów (stara baza z ZIP-a).
 */
export async function hasTrainRoutes(): Promise<boolean> {
  try {
    const db = await liveHandle();
    const row = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM routes WHERE type = 2');
    return (row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}
