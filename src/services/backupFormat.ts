// Format kopii zapasowej (import/eksport user space).
//
// Ten plik jest CELOWO czysty: zero `expo-*`, zero `kvGet`. Poza typami
// importuje tylko czysty rejestr miast (`cities.ts` nie ciągnie natywnych
// modułów), więc da się go uruchomić pod `tsx` bez telefonu
// (`npm run check:backup`).
// Wersjonowanie: schemat 1 migrujemy do kubełka Wrocławia (taki był jego
// jedyny sens), nowsze od naszego odrzucamy (nie umiemy ich czytać).
// W obrębie sekcji dane są walidowane punkt po punkcie, a uszkodzone wpisy
// są pomijane zamiast odrzucać całą kopię - inaczej jedno zepsute miejsce
// zrobiłoby z kopii nie do odzyskania.

import type { Connection, Leg, SavedPlace, SavedRoute, SavedPlaceIcon } from '../types/models';
import type { TripHistoryItem } from './smartRanking';
import type { RoutingSettings } from './settings';
import type { NotificationPreferences } from './notifications/types';
import type { LocaleSetting } from '../i18n';
import { isCityId, type CityId } from '../cities';
import type { JourneyLogEntry, JourneyLogLeg, JourneyLogSource } from './userStatsModel';

/** Wersja schematu. Bump przy zmianie kształtu `BackupData`. */
export const BACKUP_SCHEMA = 2;

const BACKUP_FILE_KIND = 'kilometr-backup';
const BACKUP_APP_ID = 'kilometr';
/** Rozszerzenie pliku - Android rozpoznaje po nim JSON w meniu udostępniania. */
export const BACKUP_EXTENSION = 'json';
/** MIME type przy udostępnianiu. */
export const BACKUP_MIME = 'application/json';

export interface BackupData {
  // Dane użytkownika są per-miasto (sekcja = kubełek miasta). Wrocławskie
  // wpisy nie mają gdzie indziej sensu: przystanki z innego miasta nie
  // istnieją w lokalnej bazie, więc trasa do nich zawsze byłaby martwa.
  places: BackupCitySection<SavedPlace>[];
  savedRoutes: BackupCitySection<SavedRoute>[];
  tripHistory: BackupCitySection<TripHistoryItem>[];
  journeyLog?: JourneyLogEntry[];
  routingSettings: RoutingSettings | null;
  notificationPrefs: NotificationPreferences | null;
  locale: LocaleSetting | null;
}

/** Jedno miasto w kopii: jego kubełek miejsc, tras albo historii. */
interface BackupCitySection<T> {
  city: CityId;
  items: T[];
}

interface BackupEnvelope {
  kind: typeof BACKUP_FILE_KIND;
  app: typeof BACKUP_APP_ID;
  schema: number;
  createdAt: number;
  appVersion: string | null;
  data: BackupData;
}

const EMPTY_BACKUP_DATA: BackupData = {
  places: [],
  savedRoutes: [],
  tripHistory: [],
  routingSettings: null,
  notificationPrefs: null,
  locale: null,
};

/** Suma wpisów ze wszystkich sekcji miast (do liczników w UI). */
function sectionTotal<T>(sections: BackupCitySection<T>[]): number {
  return sections.reduce((n, s) => n + s.items.length, 0);
}

/** Ile pozycji każdej sekcji - do potwierdzenia przed importem i do podsumowania. */
export interface BackupCounts {
  places: number;
  savedRoutes: number;
  tripHistory: number;
  routingSettings: boolean;
  notificationPrefs: boolean;
  locale: boolean;
}

export function countBackupData(data: BackupData): BackupCounts {
  return {
    places: sectionTotal(data.places),
    savedRoutes: sectionTotal(data.savedRoutes),
    tripHistory: sectionTotal(data.tripHistory),
    routingSettings: data.routingSettings !== null,
    notificationPrefs: data.notificationPrefs !== null,
    locale: data.locale !== null,
  };
}

/** Czy kopia w ogóle coś wnosi - pusty plik nie jest wart importu. */
export function isBackupEmpty(data: BackupData): boolean {
  const c = countBackupData(data);
  return !(
    c.places ||
    c.savedRoutes ||
    c.tripHistory ||
    c.routingSettings ||
    c.notificationPrefs ||
    c.locale
  );
}

// ─── Walidacja ──────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Skończona liczba - `NaN`/`Infinity` z uszkodzonego pliku odpadają. */
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Tylko prawdziwy boolean; `"false"` z JSON-a jest truthy i nie może go udawać. */
function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

const MAX_TEXT = 300;

function text(v: unknown, max = MAX_TEXT): string | null {
  const s = str(v);
  return s === null ? null : s.slice(0, max);
}

/** Ikona miejsca: UI już zna fallback (`SAVED_PLACE_ICONS[icon] ?? MapPin`),
 *  więc nieznana ikona nie może nam zepsuć importu - zostawiamy jak jest. */
function placeIcon(v: unknown): SavedPlaceIcon {
  const s = str(v);
  return (s as SavedPlaceIcon) ?? 'home';
}

function readPlace(v: unknown): SavedPlace | null {
  if (!isRecord(v)) return null;
  const id = text(v.id, 64);
  const name = text(v.name);
  const lat = num(v.lat);
  const lon = num(v.lon);
  // Bez id i nazwy miejsce nie ma sensu, a bez współrzędnych nie da się
  // zaplanować dojazdu - to już nie miejsce, tylko śmieć.
  if (!id || !name || lat === null || lon === null) return null;
  return {
    id,
    placeId: text(v.placeId, 64) ?? id,
    name,
    icon: placeIcon(v.icon),
    address: text(v.address) ?? '',
    lat,
    lon,
    anchorStopId: text(v.anchorStopId, 64) ?? undefined,
    anchorStopName: text(v.anchorStopName) ?? undefined,
    anchorStopLat: num(v.anchorStopLat) ?? undefined,
    anchorStopLon: num(v.anchorStopLon) ?? undefined,
  };
}

// Pełna lista trybów z LegMode. Brak wpisu po cichu gubił nogę przy
// przywracaniu zapisanej trasy: 'train' i 'cable' wpadły przy pociągach
// i Polince, 'trolleybus' i 'subway' przy GZM (Tychy) i metrze Warszawy.
const LEG_MODES: readonly string[] = ['tram', 'bus', 'train', 'cable', 'trolleybus', 'subway', 'bike', 'walk'];

function readLeg(v: unknown): Leg | null {
  if (!isRecord(v)) return null;
  const id = text(v.id, 64);
  const mode = str(v.mode);
  const fromStop = text(v.fromStop);
  const toStop = text(v.toStop);
  const departAt = text(v.departAt, 8);
  const arriveAt = text(v.arriveAt, 8);
  // Odcinek bez id, przystanków albo godzin nie da się narysować na osi
  // czasu - lepiej go wyrzucić niż pokazać dziurę w trasie.
  if (!id || !mode || !LEG_MODES.includes(mode) || !fromStop || !toStop) return null;
  if (!departAt || !arriveAt) return null;
  const walkM = num(v.walkM);
  const stopsCount = num(v.stopsCount);
  return {
    ...v,
    id,
    mode: mode as Leg['mode'],
    fromStop,
    toStop,
    departAt,
    arriveAt,
    stopsCount: stopsCount !== null ? Math.max(0, Math.round(stopsCount)) : 0,
    live: v.live === true,
    line: text(v.line, 16) ?? undefined,
    direction: text(v.direction, 80) ?? undefined,
    walkM: walkM !== null && walkM > 0 ? walkM : undefined,
    fromStopId: text(v.fromStopId, 64) ?? undefined,
    toStopId: text(v.toStopId, 64) ?? undefined,
  } as Leg;
}

/** Zapisane połączenie: wymagamy id i niepustej listy odcinków. Głębiej nie
 *  walidujemy - `Connection` jest typem strukturalnym, a uszkodzony odcinek
 *  i tak zostanie odrzucony przez renderer. */
function readSavedRoute(v: unknown): SavedRoute | null {
  if (!isRecord(v)) return null;
  const id = text(v.id, 64);
  const savedAt = num(v.savedAt);
  if (!id || !isRecord(v.connection)) return null;
  const legs = (Array.isArray(v.connection.legs) ? v.connection.legs : [])
    .map(readLeg)
    .filter((l): l is Leg => l !== null);
  if (legs.length === 0) return null;
  const c = v.connection;
  // Pola liczbowe dostają 0, a nie `undefined`: ekran szczegółów liczy z nich
  // różnice (`departureSec - now`), a `undefined` zamieniłby się w `NaN` w
  // miejscu, gdzie użytkownik ma zobaczyć odjazd.
  const connection: Connection = {
    ...(c as unknown as Connection),
    id,
    fromTitle: text(c.fromTitle) ?? '',
    toTitle: text(c.toTitle) ?? '',
    departInMin: num(c.departInMin) ?? 0,
    departureSec: num(c.departureSec) ?? 0,
    departAt: text(c.departAt, 8) ?? '',
    arriveAt: text(c.arriveAt, 8) ?? '',
    durationMin: num(c.durationMin) ?? 0,
    transfers: num(c.transfers) ?? 0,
    delayMin: num(c.delayMin) ?? 0,
    live: c.live === true,
    legs,
  };
  return { id, savedAt: savedAt ?? Date.now(), connection };
}

function readTrip(v: unknown): TripHistoryItem | null {
  if (!isRecord(v)) return null;
  const id = text(v.id, 64);
  const destId = text(v.dest_id, 64);
  const destTitle = text(v.dest_title);
  const destLat = num(v.dest_lat);
  const destLon = num(v.dest_lon);
  const timestamp = num(v.timestamp);
  if (!id || !destId || !destTitle || destLat === null || destLon === null) return null;
  const originLat = num(v.origin_lat);
  const originLon = num(v.origin_lon);
  const duration = num(v.duration_min);
  const uses = num(v.uses);
  return {
    id,
    origin_title: text(v.origin_title) ?? '',
    origin_lat: originLat ?? 0,
    origin_lon: originLon ?? 0,
    dest_id: destId,
    dest_title: destTitle,
    dest_address: text(v.dest_address) ?? '',
    dest_lat: destLat,
    dest_lon: destLon,
    duration_min: duration !== null && duration > 0 ? duration : 0,
    timestamp: timestamp ?? 0,
    uses: uses !== null && uses >= 1 ? Math.round(uses) : undefined,
  };
}

const JOURNEY_SOURCES: readonly string[] = ['tracked', 'saved', 'viewed'];

function readJourneyLogLeg(v: unknown): JourneyLogLeg | null {
  if (!isRecord(v)) return null;
  const mode = str(v.mode);
  if (!mode || !LEG_MODES.includes(mode)) return null;
  const distanceM = num(v.distanceM);
  const durationMin = num(v.durationMin);
  const stopsCount = num(v.stopsCount);
  return {
    mode: mode as Leg['mode'],
    ...(text(v.line, 24) ? { line: text(v.line, 24)! } : {}),
    ...(text(v.railAgency, 24) ? { railAgency: text(v.railAgency, 24)! } : {}),
    distanceM: distanceM !== null && distanceM >= 0 ? Math.round(distanceM) : 0,
    durationMin: durationMin !== null && durationMin > 0 ? Math.round(durationMin) : 1,
    stopsCount: stopsCount !== null && stopsCount >= 0 ? Math.round(stopsCount) : 0,
  };
}

function readJourneyLogEntry(v: unknown): JourneyLogEntry | null {
  if (!isRecord(v)) return null;
  const id = text(v.id, 96);
  const ts = num(v.ts);
  const cityId = str(v.cityId);
  const source = str(v.source);
  if (!id || ts === null || !cityId || !isCityId(cityId) || !Array.isArray(v.legs)) return null;
  const legs = v.legs.map(readJourneyLogLeg).filter((l): l is JourneyLogLeg => l !== null);
  if (legs.length === 0) return null;
  const durationMin = num(v.durationMin);
  const distanceM = num(v.distanceM);
  const walkM = num(v.walkM);
  const stopsCount = num(v.stopsCount);
  return {
    id,
    ts,
    cityId,
    durationMin: durationMin !== null && durationMin > 0 ? Math.round(durationMin) : 1,
    distanceM: distanceM !== null && distanceM >= 0 ? Math.round(distanceM) : 0,
    walkM: walkM !== null && walkM >= 0 ? Math.round(walkM) : 0,
    stopsCount: stopsCount !== null && stopsCount >= 0 ? Math.round(stopsCount) : 0,
    ...(text(v.destTitle) ? { destTitle: text(v.destTitle)! } : {}),
    legs,
    source: (source && JOURNEY_SOURCES.includes(source) ? source : 'viewed') as JourneyLogSource,
  };
}

function readRoutingSettings(v: unknown): RoutingSettings | null {
  if (!isRecord(v)) return null;
  return v as unknown as RoutingSettings;
}

/**
 * Preferencje powiadomień z kopii: tylko prawdziwe booleany. Backup z
 * `trackingEnabled: "false"` (string) nie może włączyć powiadomień.
 */
function readNotificationPrefs(v: unknown): NotificationPreferences | null {
  if (!isRecord(v)) return null;
  const trackingEnabled = bool(v.trackingEnabled);
  const disruptionAlertsEnabled = bool(v.disruptionAlertsEnabled);
  const liveProgressEnabled = bool(v.liveProgressEnabled);
  if (trackingEnabled === null || disruptionAlertsEnabled === null || liveProgressEnabled === null) {
    return null;
  }
  return { trackingEnabled, disruptionAlertsEnabled, liveProgressEnabled };
}

const LOCALES: readonly string[] = ['pl', 'en', 'de', 'uk', 'system'];

function readLocale(v: unknown): LocaleSetting | null {
  const s = str(v);
  return s && LOCALES.includes(s) ? (s as LocaleSetting) : null;
}

/**
 * Sekcja miasta: `{ city, items }`. Nieznane miasto odrzuca całą sekcję
 * (nie mamy kubełka, do którego mogłaby trafić), reszta kopii przeżywa.
 */
function readCitySection<T>(v: unknown, readItem: (item: unknown) => T | null): BackupCitySection<T> | null {
  if (!isRecord(v)) return null;
  const city = str(v.city);
  if (!isCityId(city)) return null;
  if (!Array.isArray(v.items)) return null;
  return { city, items: v.items.map(readItem).filter((i): i is T => i !== null) };
}

// ─── Odczyt kopii ───────────────────────────────────────────────────────────

export type BackupParseFailure = 'noFile' | 'unreadable' | 'notBackup' | 'schemaTooNew';

export type BackupParseResult =
  | { ok: true; envelope: BackupEnvelope; counts: BackupCounts; empty: boolean }
  | { ok: false; reason: BackupParseFailure };

/**
 * Migracja schematu 1 (sprzed multi-city): płaskie listy trafiają do kubełka
 * Wrocławia, bo taki był ich jedyny sens. Kolejne odczyty miejsc i tak
 * przeniosą wpisy z innych miast do właściwych kubełków (migracja w api.ts).
 */
function migrateSchema1(d: Record<string, unknown>): BackupData {
  const data: BackupData = { ...EMPTY_BACKUP_DATA };
  const flat = <T,>(v: unknown, readItem: (item: unknown) => T | null): BackupCitySection<T>[] => {
    if (!Array.isArray(v)) return [];
    const items = v.map(readItem).filter((i): i is T => i !== null);
    return items.length > 0 ? [{ city: 'wroclaw', items }] : [];
  };
  data.places = flat(d.places, readPlace);
  data.savedRoutes = flat(d.savedRoutes, readSavedRoute);
  data.tripHistory = flat(d.tripHistory, readTrip);
  return data;
}

/**
 * Parsuje i waliduje plik kopii. Nigdy nie rzuca - UI pokazuje powód
 * nieczytelności zamiast wyjątku.
 */
export function parseBackupFile(raw: string): BackupParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'unreadable' };
  if (parsed.kind !== BACKUP_FILE_KIND || parsed.app !== BACKUP_APP_ID) {
    return { ok: false, reason: 'notBackup' };
  }
  const schema = num(parsed.schema);
  if (schema === null || schema < 1) return { ok: false, reason: 'unreadable' };
  if (schema > BACKUP_SCHEMA) return { ok: false, reason: 'schemaTooNew' };

  const d = isRecord(parsed.data) ? parsed.data : {};
  const data: BackupData =
    schema === 1
      ? migrateSchema1(d)
      : { ...EMPTY_BACKUP_DATA };

  if (schema >= 2) {
    if (Array.isArray(d.places)) {
      data.places = d.places
        .map((s) => readCitySection(s, readPlace))
        .filter((s): s is BackupCitySection<SavedPlace> => s !== null);
    }
    if (Array.isArray(d.savedRoutes)) {
      data.savedRoutes = d.savedRoutes
        .map((s) => readCitySection(s, readSavedRoute))
        .filter((s): s is BackupCitySection<SavedRoute> => s !== null);
    }
    if (Array.isArray(d.tripHistory)) {
      data.tripHistory = d.tripHistory
        .map((s) => readCitySection(s, readTrip))
        .filter((s): s is BackupCitySection<TripHistoryItem> => s !== null);
    }
    if (Array.isArray(d.journeyLog)) {
      const log = d.journeyLog
        .map(readJourneyLogEntry)
        .filter((e): e is JourneyLogEntry => e !== null);
      if (log.length > 0) data.journeyLog = log;
    }
  }
  data.routingSettings = readRoutingSettings(d.routingSettings);
  data.notificationPrefs = readNotificationPrefs(d.notificationPrefs);
  data.locale = readLocale(d.locale);

  const counts = countBackupData(data);
  const envelope: BackupEnvelope = {
    kind: BACKUP_FILE_KIND,
    app: BACKUP_APP_ID,
    schema,
    createdAt: num(parsed.createdAt) ?? 0,
    appVersion: text(parsed.appVersion, 32),
    data,
  };
  return { ok: true, envelope, counts, empty: isBackupEmpty(data) };
}

// ─── Zapis kopii ────────────────────────────────────────────────────────────

export function buildBackupFile(data: BackupData, appVersion: string | null): string {
  const envelope: BackupEnvelope = {
    kind: BACKUP_FILE_KIND,
    app: BACKUP_APP_ID,
    schema: BACKUP_SCHEMA,
    createdAt: Date.now(),
    appVersion,
    data,
  };
  return JSON.stringify(envelope, null, 2);
}

/** `kilometr-backup-2026-10-05-184205.json` - sortowanie po nazwie daje chronologię.
 *  Sekundy w nazwie: dwa eksporty w tej samej minucie nie nadpisują się. */
export function backupFileName(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `kilometr-backup-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.${BACKUP_EXTENSION}`
  );
}