// Klient telemetrii opóźnień z Cloudflare R2 (Warstwa A: profile historyczne
// offline w gzip + Warstwa B: świeże migawki live z RPi 4B oraz PKP PLK).
// Każda ścieżka jest w pełni fail-safe: błędy sieci, uszkodzony gzip lub
// przeterminowana migawka nigdy nie rzucają wyjątku i cicho spadają na fallback.

import { gunzipSync, strFromU8 } from 'fflate';
import { normalizePolish, timeStringToSeconds, warsawNow } from '../gtfs/geo';
import type { Connection, Leg } from '../types/models';
import { TIMETABLE } from './gtfsConfig';
import type {
  BackendDelayIntel,
  BackendLineDelayProfile,
  BackendTrafficAnomaly,
  DelayHubSummary,
  RouteInsightsData,
} from './kilometrApi';
import { isDepotLabel } from './liveVehicleStatus';
import { withTimeout } from './net';
import { kvGet, kvSet } from './storage';

type DayType = 'weekday' | 'saturday' | 'sunday';

type LineBucketTuple = [number, number, number, number];
type HubBucketTuple = [number, number, number];
type RailBucketTuple = [number, number, number, number, number];

interface R2CityLineDirectionProfile {
  name: string;
  buckets: Partial<Record<DayType, Record<string, LineBucketTuple>>>;
}

interface R2CityLineProfile {
  mode: string;
  buckets: Partial<Record<DayType, Record<string, LineBucketTuple>>>;
  directions?: Record<string, R2CityLineDirectionProfile>;
}

interface R2CityWeather {
  tempC: number;
  condition: 'dry' | 'rain' | 'snow' | 'freezing';
  precipMm?: number;
  snowfallCm?: number;
  bufferMultiplier: number;
  updatedAtMs?: number;
}

interface R2CityHubProfile {
  name: string;
  lat: number;
  lon: number;
  buckets: Partial<Record<DayType, Record<string, HubBucketTuple>>>;
}

interface R2CityDelayProfiles {
  schemaVersion: 1;
  city: string;
  generatedAt: string;
  generatedAtMs: number;
  minSamples: number;
  lines: Record<string, R2CityLineProfile>;
  hubs: Record<string, R2CityHubProfile>;
}

interface R2RailTrainProfile {
  agency: string;
  trainKey: string;
  buckets: Partial<Record<DayType, Record<string, RailBucketTuple>>>;
}

interface R2RailCarrierProfile {
  buckets: Partial<Record<DayType, Record<string, RailBucketTuple>>>;
}

interface R2RailDelayProfiles {
  schemaVersion: 1;
  generatedAt: string;
  generatedAtMs: number;
  minSamples: number;
  trains: Record<string, R2RailTrainProfile>;
  carriers?: Record<string, R2RailCarrierProfile>;
}

interface R2CityLiveBottleneckLine {
  line: string;
  mode: string;
  avgGainSec: number;
}

interface R2CityLiveBottleneck {
  id: string;
  label: string;
  fromStop?: string;
  toStop?: string;
  lat: number;
  lon: number;
  avgGainSec: number;
  avgDelaySec: number;
  affectedVehicles: number;
  stalledVehicles: number;
  mode: string;
  cause: string;
  topLines: R2CityLiveBottleneckLine[];
  typicalDelaySec?: number;
  deltaVsTypicalSec?: number;
}

export interface VerifiedDetourStopRef {
  stopId: string;
  name: string;
  lat: number;
  lon: number;
}

interface VerifiedDetourStop extends VerifiedDetourStopRef {
  offsetSec: number;
  isTemporary: boolean;
}

export interface VerifiedDetourHours {
  from: string;
  to: string;
}

/** Objazd zweryfikowany na RPi (>= 3 przejazdy GPS) i opublikowany w live-delays.json. */
export interface VerifiedDetour {
  id: string;
  alertId: string;
  headline: string;
  line: string;
  mode: string;
  direction?: string;
  change: 'detour' | 'shortened' | 'stops_skipped' | 'cancelled';
  source?: 'disruption' | 'gps_detected';
  fromStop?: VerifiedDetourStopRef;
  toStop?: VerifiedDetourStopRef;
  stops?: VerifiedDetourStop[];
  omittedStops?: VerifiedDetourStopRef[];
  normalDurationSec: number;
  detourDurationSec: number;
  deltaSec: number;
  confirmations: number;
  maeSec?: number;
  confidence?: number;
  geometry?: [number, number][];
  verifiedAtMs: number;
  lastConfirmedMs: number;
  validFromMs?: number;
  validUntilMs?: number;
  hours?: VerifiedDetourHours[];
}

/** Linia zastępcza spoza GTFS zweryfikowana na RPi (>= 3 przejazdy GPS). */
export interface VerifiedTemporaryLine {
  id: string;
  alertId: string;
  headline: string;
  line: string;
  mode: string;
  direction?: string;
  stops: VerifiedDetourStop[];
  headwaySec: number;
  lastObservedDepartureSec?: number;
  confirmations: number;
  geometry?: [number, number][];
  verifiedAtMs: number;
  lastConfirmedMs: number;
  validFromMs?: number;
  validUntilMs?: number;
  hours?: VerifiedDetourHours[];
}

interface R2CityLiveDelays {
  schemaVersion: 1;
  city: string;
  updatedAtMs: number;
  ttlSec: number;
  dayType: DayType;
  hour: number;
  activeVehicles: number;
  lines: Array<{
    line: string;
    mode: string;
    activeVehicles: number;
    avgDelaySec: number;
    medianDelaySec: number;
    p90DelaySec: number;
    delayedRatio: number;
    trend: 'rising' | 'falling' | 'stable';
    typicalDelaySec?: number;
    estimatedUntrackedDelaySec: number;
    estimateConfidence: number;
    recommendedTransferBufferSec: number;
  }>;
  hubs: Array<{
    id: string;
    name: string;
    lat: number;
    lon: number;
    avgDelaySec: number;
    p90DelaySec: number;
    maxDelaySec: number;
    vehicleCount: number;
    delayedCount: number;
    severity: 'normal' | 'moderate' | 'heavy' | 'severe';
    topLines: string[];
    typicalDelaySec?: number;
    deltaVsTypicalSec?: number;
  }>;
  anomalies: BackendTrafficAnomaly[];
  bottlenecks?: R2CityLiveBottleneck[];
  weather?: R2CityWeather;
  verifiedDetours?: VerifiedDetour[];
  verifiedTemporaryLines?: VerifiedTemporaryLine[];
}

interface R2RailLiveTrain {
  agency: string;
  number: string;
  delaySec: number;
  cancelled: boolean;
  detour: boolean;
  lastStation?: string;
  platform?: string;
  track?: string;
  typicalDelaySec?: number;
}

interface R2RailDisruption {
  id: string;
  title: string;
  description?: string;
  severity: 'minor' | 'major' | 'blocking';
  carriers: string[];
  stations: string[];
  startedAtMs?: number;
}

interface R2RailLiveDelays {
  schemaVersion: 1;
  updatedAtMs: number;
  ttlSec: number;
  dayType: DayType;
  hour: number;
  source: string;
  activeTrains: number;
  carriers: Array<{
    agency: string;
    activeTrains: number;
    avgDelaySec: number;
    p90DelaySec: number;
    delayedRatio: number;
    cancelledCount: number;
    typicalDelaySec?: number;
  }>;
  trains: Record<string, R2RailLiveTrain>;
  disruptions: R2RailDisruption[];
}

interface RailTypicalDelayResult {
  typicalDelaySec: number;
  p90DelaySec: number;
  sampleCount: number;
  cancelRatePct: number;
}

interface RailLiveDelayResult {
  delaySec: number;
  cancelled: boolean;
  detour: boolean;
  platform?: string;
  track?: string;
  typicalDelaySec?: number;
}

interface StoredLayerA<T> {
  etag?: string;
  fetchedAt: number;
  data: T;
}

interface LayerAState<T> {
  hydrated: boolean;
  data: T | null;
  etag?: string;
  fetchedAt: number;
  cooldownUntil: number;
  inFlight: Promise<boolean> | null;
}

interface LayerBState<T> {
  data: T | null;
  fetchedAt: number;
  consecutiveFailures: number;
  cooldownUntil: number;
  inFlight: Promise<boolean> | null;
}

interface IndexedCityLineProfile {
  entry: R2CityLineProfile;
  directionsByNorm: Map<string, R2CityLineDirectionProfile>;
}

interface CityProfileIndex {
  source: R2CityDelayProfiles;
  linesByUpper: Map<string, R2CityLineProfile>;
  lineMetaByUpper: Map<string, IndexedCityLineProfile>;
  hubsByNorm: Map<string, { id: string; hub: R2CityHubProfile }>;
}

interface RailProfileIndex {
  source: R2RailDelayProfiles;
  byAgencyKey: Map<string, R2RailTrainProfile>;
  byTrainKey: Map<string, R2RailTrainProfile[]>;
  carriersByAgency: Map<string, R2RailCarrierProfile>;
}

interface RailLiveIndex {
  source: R2RailLiveDelays;
  byAgencyKey: Map<string, R2RailLiveTrain>;
  byNumber: Map<string, R2RailLiveTrain[]>;
}

interface IntelMemoEntry {
  key: string;
  intel: BackendDelayIntel | null;
}

const RAIL_PROFILES_KV_KEY = 'kilometr:rail_delay_profiles:v1';
const LAYER_A_REFRESH_MS = 6 * 60 * 60 * 1000;
const LAYER_A_NEGATIVE_COOLDOWN_MS = 30 * 60 * 1000;
const LAYER_B_CACHE_TTL_MS = 90_000;
const LAYER_B_MIN_MAX_AGE_MS = 12 * 60 * 1000;
const LAYER_B_EMPTY_COOLDOWN_MS = 15 * 60 * 1000;
const LAYER_B_BACKOFF_BASE_MS = 60_000;
const LAYER_B_BACKOFF_MAX_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6_000;

const FIXED_PL_HOLIDAYS = new Set([
  '01-01',
  '01-06',
  '05-01',
  '05-03',
  '08-15',
  '11-01',
  '11-11',
  '12-24',
  '12-25',
  '12-26',
]);

const AGENCY_ALIASES: Record<string, string> = {
  'PKP INTERCITY': 'IC',
  'PKP IC': 'IC',
  POLREGIO: 'PR',
  'KOLEJE DOLNOSLASKIE': 'KD',
  'KOLEJE MAZOWIECKIE': 'KM',
  'KOLEJE SLASKIE': 'KS',
  'KOLEJE WIELKOPOLSKIE': 'KW',
  'KOLEJE MALOPOLSKIE': 'KML',
  'LODZKA KOLEJ AGLOMERACYJNA': 'LKA',
  'ARRIVA': 'AR',
};

const movableHolidayCache = new Map<number, Set<string>>();
const cityProfileStates = new Map<string, LayerAState<R2CityDelayProfiles>>();
const cityLiveStates = new Map<string, LayerBState<R2CityLiveDelays>>();
const cityIndexCache = new Map<string, CityProfileIndex>();
const intelMemo = new Map<string, IntelMemoEntry>();

let railProfileState = createLayerAState<R2RailDelayProfiles>();
let railLiveState = createLayerBState<R2RailLiveDelays>();
let railProfileIndexCache: RailProfileIndex | null = null;
let railLiveIndexCache: RailLiveIndex | null = null;

function createLayerAState<T>(): LayerAState<T> {
  return {
    hydrated: false,
    data: null,
    fetchedAt: 0,
    cooldownUntil: 0,
    inFlight: null,
  };
}

function createLayerBState<T>(): LayerBState<T> {
  return {
    data: null,
    fetchedAt: 0,
    consecutiveFailures: 0,
    cooldownUntil: 0,
    inFlight: null,
  };
}

function cityProfileKvKey(cityId: string): string {
  return `kilometr:delay_profiles:v1:${cityId}`;
}

function getCityProfileState(cityId: string): LayerAState<R2CityDelayProfiles> {
  let state = cityProfileStates.get(cityId);
  if (!state) {
    state = createLayerAState<R2CityDelayProfiles>();
    cityProfileStates.set(cityId, state);
  }
  return state;
}

function getCityLiveState(cityId: string): LayerBState<R2CityLiveDelays> {
  let state = cityLiveStates.get(cityId);
  if (!state) {
    state = createLayerBState<R2CityLiveDelays>();
    cityLiveStates.set(cityId, state);
  }
  return state;
}

/** Algorytm Meeusa/Butchera dla daty Niedzieli Wielkanocnej (UTC 12:00). */
function easterSundayUtcMs(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(year, month - 1, day, 12, 0, 0);
}

function getMovablePolishHolidays(year: number): Set<string> {
  const cached = movableHolidayCache.get(year);
  if (cached) return cached;
  const easterMs = easterSundayUtcMs(year);
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const holidays = new Set<string>([
    fmt(easterMs),
    fmt(easterMs + 86_400_000),
    fmt(easterMs + 49 * 86_400_000),
    fmt(easterMs + 60 * 86_400_000),
  ]);
  movableHolidayCache.set(year, holidays);
  return holidays;
}

/**
 * Zwraca typ dnia dla polskiego kalendarza (strefa Europe/Warsaw).
 * Święta ustawowe (w tym 24.12 i ruchome wielkanocne) wpadają w 'sunday'.
 */
export function polishDayTypeForDate(input?: Date | string): DayType {
  let year: number;
  let month: number;
  let day: number;
  let weekday: number;

  if (typeof input === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
    if (match) {
      year = Number(match[1]);
      month = Number(match[2]);
      day = Number(match[3]);
      weekday = new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay();
    } else {
      const w = warsawNow(new Date());
      year = w.year;
      month = w.month;
      day = w.day;
      weekday = w.weekday;
    }
  } else {
    const w = warsawNow(input ?? new Date());
    year = w.year;
    month = w.month;
    day = w.day;
    weekday = w.weekday;
  }

  if (weekday === 0) return 'sunday';
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const mmDd = `${mm}-${dd}`;
  if (FIXED_PL_HOLIDAYS.has(mmDd)) return 'sunday';
  const isoDate = `${year}-${mmDd}`;
  if (getMovablePolishHolidays(year).has(isoDate)) return 'sunday';
  if (weekday === 6) return 'saturday';
  return 'weekday';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidCityProfiles(v: unknown): v is R2CityDelayProfiles {
  if (!isPlainObject(v)) return false;
  return (
    v.schemaVersion === 1 &&
    typeof v.city === 'string' &&
    isPlainObject(v.lines) &&
    isPlainObject(v.hubs)
  );
}

function isValidRailProfiles(v: unknown): v is R2RailDelayProfiles {
  if (!isPlainObject(v)) return false;
  if (v.schemaVersion !== 1 || !isPlainObject(v.trains)) return false;
  if (v.carriers !== undefined && !isPlainObject(v.carriers)) return false;
  return true;
}

function isValidCityLive(v: unknown): v is R2CityLiveDelays {
  if (!isPlainObject(v)) return false;
  return (
    v.schemaVersion === 1 &&
    typeof v.city === 'string' &&
    typeof v.updatedAtMs === 'number' &&
    Number.isFinite(v.updatedAtMs) &&
    Array.isArray(v.lines) &&
    Array.isArray(v.hubs) &&
    Array.isArray(v.anomalies) &&
    (v.bottlenecks === undefined || Array.isArray(v.bottlenecks))
  );
}

function isValidRailLive(v: unknown): v is R2RailLiveDelays {
  if (!isPlainObject(v)) return false;
  return (
    v.schemaVersion === 1 &&
    typeof v.updatedAtMs === 'number' &&
    Number.isFinite(v.updatedAtMs) &&
    isPlainObject(v.trains) &&
    Array.isArray(v.carriers) &&
    Array.isArray(v.disruptions)
  );
}

/** Obsługuje zarówno surowy gzip z R2, jak i odpowiedź już rozpakowaną jako JSON. */
function parseMaybeGzipJson(bytes: Uint8Array): unknown {
  if (bytes.length === 0) return null;
  try {
    let firstNonWs = 0;
    while (firstNonWs < bytes.length && bytes[firstNonWs] <= 32) firstNonWs += 1;
    if (firstNonWs < bytes.length && (bytes[firstNonWs] === 0x7b || bytes[firstNonWs] === 0x5b)) {
      return JSON.parse(strFromU8(bytes));
    }
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const plain = gunzipSync(bytes);
      return JSON.parse(strFromU8(plain));
    }
    return JSON.parse(strFromU8(bytes));
  } catch {
    return null;
  }
}

function isLayerBFresh(updatedAtMs: number, ttlSec: number, nowMs = Date.now()): boolean {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return false;
  if (updatedAtMs - nowMs > 5 * 60_000) return false;
  const effectiveTtl = Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : 180;
  const maxAgeMs = Math.max(effectiveTtl * 3 * 1000, LAYER_B_MIN_MAX_AGE_MS);
  return nowMs - updatedAtMs <= maxAgeMs;
}

const MIN_DIRECTION_SAMPLES = 3;
const MAX_WEATHER_BUFFER_SEC = 600;

function computeTransferBuffer(p90Sec: number, estDelaySec: number): number {
  const worst = Math.max(p90Sec, estDelaySec);
  if (worst >= 480) return 300;
  if (worst >= 240) return 240;
  if (worst >= 120) return 180;
  return 0;
}

function extractWeatherBufferMultiplier(live: R2CityLiveDelays | null): number {
  const raw = live?.weather?.bufferMultiplier;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 1) return 1;
  return raw;
}

function applyWeatherBuffer(bufferSec: number, multiplier: number): number {
  if (bufferSec <= 0 || multiplier <= 1) return bufferSec;
  return Math.min(MAX_WEATHER_BUFFER_SEC, Math.round(bufferSec * multiplier));
}

function normalizeDirectionName(raw: string): string {
  return normalizePolish(raw)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeHubName(raw: string): string {
  const clean = normalizePolish(raw)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!clean) return '';
  const parts = clean.split(' ');
  // Obcinamy końcowy numer słupka (np. "rondo reagana 02" -> "rondo reagana").
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    if (last.length <= 2 && /^\d+$/.test(last)) {
      return parts.slice(0, -1).join(' ');
    }
  }
  return clean;
}

function normalizeRailAgency(agency?: string): string | null {
  if (!agency) return null;
  const ascii = normalizePolish(agency).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
  if (!ascii) return null;
  return AGENCY_ALIASES[ascii] ?? ascii;
}

function extractRailTrainKeys(raw?: string): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out = new Set<string>();
  const upper = trimmed.toUpperCase();
  if (!/\s/.test(upper)) out.add(upper);

  for (const token of upper.split(/\s+/)) {
    const m = /^(\d{1,7})(?:\/(\d{1,7}))?$/.exec(token);
    if (!m) continue;
    const base = m[1];
    out.add(base);
    if (m[2]) {
      out.add(token);
      const suffix = m[2];
      const alt =
        suffix.length >= base.length
          ? suffix
          : base.slice(0, base.length - suffix.length) + suffix;
      out.add(alt);
    }
  }
  return Array.from(out);
}

function getCityIndex(cityId: string, data: R2CityDelayProfiles): CityProfileIndex {
  const cached = cityIndexCache.get(cityId);
  if (cached && cached.source === data) return cached;
  const linesByUpper = new Map<string, R2CityLineProfile>();
  const lineMetaByUpper = new Map<string, IndexedCityLineProfile>();
  for (const [rawLine, entry] of Object.entries(data.lines)) {
    if (!entry || !isPlainObject(entry.buckets)) continue;
    const key = rawLine.trim().toUpperCase();
    if (!key) continue;
    linesByUpper.set(key, entry);
    const directionsByNorm = new Map<string, R2CityLineDirectionProfile>();
    if (isPlainObject(entry.directions)) {
      for (const [rawDirKey, dirEntry] of Object.entries(entry.directions)) {
        if (!dirEntry || !isPlainObject(dirEntry.buckets)) continue;
        const normName = typeof dirEntry.name === 'string' ? normalizeDirectionName(dirEntry.name) : '';
        if (normName && !directionsByNorm.has(normName)) {
          directionsByNorm.set(normName, dirEntry);
        }
        const normKey = normalizeDirectionName(rawDirKey);
        if (normKey && !directionsByNorm.has(normKey)) {
          directionsByNorm.set(normKey, dirEntry);
        }
      }
    }
    lineMetaByUpper.set(key, { entry, directionsByNorm });
  }
  const hubsByNorm = new Map<string, { id: string; hub: R2CityHubProfile }>();
  for (const [hubId, hub] of Object.entries(data.hubs)) {
    if (!hub || typeof hub.name !== 'string' || !isPlainObject(hub.buckets)) continue;
    const norm = normalizeHubName(hub.name);
    if (norm && !hubsByNorm.has(norm)) {
      hubsByNorm.set(norm, { id: hubId, hub });
    }
  }
  const built: CityProfileIndex = { source: data, linesByUpper, lineMetaByUpper, hubsByNorm };
  cityIndexCache.set(cityId, built);
  return built;
}

function readCityLineBucket(
  index: CityProfileIndex,
  lineKey: string,
  dayType: DayType,
  hourKey: string,
  minAggSamples: number,
  direction?: string,
): { bucket: LineBucketTuple; minSamples: number } | null {
  const meta = index.lineMetaByUpper.get(lineKey);
  if (!meta) return null;

  if (direction && meta.directionsByNorm.size > 0) {
    const normDir = normalizeDirectionName(direction);
    const dirProfile = normDir ? meta.directionsByNorm.get(normDir) : undefined;
    const dirBucket = dirProfile?.buckets?.[dayType]?.[hourKey];
    if (
      Array.isArray(dirBucket) &&
      dirBucket.length >= 4 &&
      Number.isFinite(dirBucket[0]) &&
      dirBucket[0] >= MIN_DIRECTION_SAMPLES
    ) {
      return { bucket: dirBucket, minSamples: MIN_DIRECTION_SAMPLES };
    }
  }

  const aggBucket = meta.entry.buckets?.[dayType]?.[hourKey];
  if (
    Array.isArray(aggBucket) &&
    aggBucket.length >= 4 &&
    Number.isFinite(aggBucket[0]) &&
    aggBucket[0] >= minAggSamples
  ) {
    return { bucket: aggBucket, minSamples: minAggSamples };
  }

  return null;
}

function getRailProfileIndex(data: R2RailDelayProfiles): RailProfileIndex {
  if (railProfileIndexCache && railProfileIndexCache.source === data) {
    return railProfileIndexCache;
  }
  const byAgencyKey = new Map<string, R2RailTrainProfile>();
  const byTrainKey = new Map<string, R2RailTrainProfile[]>();
  for (const [rawKey, entry] of Object.entries(data.trains)) {
    if (!entry || !isPlainObject(entry.buckets)) continue;
    const agency = normalizeRailAgency(entry.agency) ?? '';
    const trainKey = (entry.trainKey || rawKey).trim().toUpperCase();
    if (!trainKey) continue;
    if (agency) {
      byAgencyKey.set(`${agency}:${trainKey}`, entry);
    }
    const rawUpper = rawKey.trim().toUpperCase();
    if (rawUpper.includes(':') && !byAgencyKey.has(rawUpper)) {
      byAgencyKey.set(rawUpper, entry);
    }
    const list = byTrainKey.get(trainKey) ?? [];
    list.push(entry);
    byTrainKey.set(trainKey, list);
  }

  const carriersByAgency = new Map<string, R2RailCarrierProfile>();
  if (data.carriers && isPlainObject(data.carriers)) {
    for (const [rawAgency, entry] of Object.entries(data.carriers)) {
      if (!entry || !isPlainObject(entry.buckets)) continue;
      const agency = normalizeRailAgency(rawAgency);
      if (agency) carriersByAgency.set(agency, entry);
    }
  }

  railProfileIndexCache = { source: data, byAgencyKey, byTrainKey, carriersByAgency };
  return railProfileIndexCache;
}

function getRailLiveIndex(data: R2RailLiveDelays): RailLiveIndex {
  if (railLiveIndexCache && railLiveIndexCache.source === data) {
    return railLiveIndexCache;
  }
  const byAgencyKey = new Map<string, R2RailLiveTrain>();
  const byNumber = new Map<string, R2RailLiveTrain[]>();
  for (const [rawKey, entry] of Object.entries(data.trains)) {
    if (!entry || typeof entry.delaySec !== 'number') continue;
    const agency = normalizeRailAgency(entry.agency) ?? '';
    const num = (entry.number || '').trim().toUpperCase();
    const keys = new Set<string>([...extractRailTrainKeys(num), ...extractRailTrainKeys(rawKey)]);
    if (num) keys.add(num);
    for (const key of keys) {
      if (agency) byAgencyKey.set(`${agency}:${key}`, entry);
      const list = byNumber.get(key) ?? [];
      list.push(entry);
      byNumber.set(key, list);
    }
    const rawUpper = rawKey.trim().toUpperCase();
    if (rawUpper.includes(':') && !byAgencyKey.has(rawUpper)) {
      byAgencyKey.set(rawUpper, entry);
    }
  }
  railLiveIndexCache = { source: data, byAgencyKey, byNumber };
  return railLiveIndexCache;
}

async function hydrateLayerA<T>(
  state: LayerAState<T>,
  kvKey: string,
  validate: (v: unknown) => v is T,
): Promise<boolean> {
  if (state.hydrated) return false;
  state.hydrated = true;
  try {
    const raw = await kvGet(kvKey);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (isPlainObject(parsed) && 'data' in parsed && validate(parsed.data)) {
      const stored = parsed as unknown as StoredLayerA<T>;
      if (!state.data) {
        state.data = stored.data;
        state.etag = typeof stored.etag === 'string' ? stored.etag : undefined;
        state.fetchedAt = typeof stored.fetchedAt === 'number' ? stored.fetchedAt : 0;
        return true;
      }
      return false;
    }
    if (validate(parsed) && !state.data) {
      state.data = parsed;
      return true;
    }
  } catch {
    // Brak lub uszkodzony cache KV: ignorujemy cicho.
  }
  return false;
}

async function refreshLayerA<T>(
  state: LayerAState<T>,
  url: string,
  kvKey: string,
  validate: (v: unknown) => v is T,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!TIMETABLE.baseUrl) return false;
  const now = Date.now();
  if (now < state.cooldownUntil) return false;
  if (state.data && state.fetchedAt > 0 && now - state.fetchedAt < LAYER_A_REFRESH_MS) {
    return false;
  }
  if (state.inFlight) return state.inFlight;

  const task = (async (): Promise<boolean> => {
    const timeout = withTimeout(FETCH_TIMEOUT_MS, signal);
    try {
      const headers: Record<string, string> = {};
      if (state.etag) headers['If-None-Match'] = state.etag;
      const res = await fetch(url, { headers, signal: timeout.signal });
      if (res.status === 304) {
        state.fetchedAt = Date.now();
        state.cooldownUntil = 0;
        if (state.data) {
          const toStore: StoredLayerA<T> = {
            etag: state.etag,
            fetchedAt: state.fetchedAt,
            data: state.data,
          };
          void kvSet(kvKey, JSON.stringify(toStore)).catch(() => {});
        }
        return false;
      }
      if (!res.ok) {
        state.cooldownUntil = Date.now() + LAYER_A_NEGATIVE_COOLDOWN_MS;
        return false;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const parsed = parseMaybeGzipJson(bytes);
      if (!validate(parsed)) {
        state.cooldownUntil = Date.now() + LAYER_A_NEGATIVE_COOLDOWN_MS;
        return false;
      }
      const etag = res.headers.get('etag') ?? undefined;
      state.data = parsed;
      state.etag = etag;
      state.fetchedAt = Date.now();
      state.cooldownUntil = 0;
      const toStore: StoredLayerA<T> = {
        etag,
        fetchedAt: state.fetchedAt,
        data: parsed,
      };
      void kvSet(kvKey, JSON.stringify(toStore)).catch(() => {});
      return true;
    } catch {
      if (!signal?.aborted) {
        state.cooldownUntil = Date.now() + LAYER_A_NEGATIVE_COOLDOWN_MS;
      }
      return false;
    } finally {
      timeout.dispose();
      state.inFlight = null;
    }
  })();

  state.inFlight = task;
  return task;
}

async function refreshLayerB<T extends { updatedAtMs: number }>(
  state: LayerBState<T>,
  url: string,
  validate: (v: unknown) => v is T,
  isEmptyPayload: (data: T) => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!TIMETABLE.baseUrl) return false;
  const now = Date.now();
  if (state.fetchedAt > 0 && now - state.fetchedAt < LAYER_B_CACHE_TTL_MS) {
    return false;
  }
  if (now < state.cooldownUntil) return false;
  if (state.inFlight) return state.inFlight;

  const task = (async (): Promise<boolean> => {
    const timeout = withTimeout(FETCH_TIMEOUT_MS, signal);
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: timeout.signal,
      });
      if (!res.ok) {
        recordLayerBFailure(state);
        return false;
      }
      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch {
        recordLayerBFailure(state);
        return false;
      }
      if (!validate(parsed)) {
        recordLayerBFailure(state);
        return false;
      }
      state.consecutiveFailures = 0;
      state.fetchedAt = Date.now();
      if (isEmptyPayload(parsed)) {
        const hadData = state.data !== null;
        state.data = null;
        state.cooldownUntil = state.fetchedAt + LAYER_B_EMPTY_COOLDOWN_MS;
        return hadData;
      }
      const changed = state.data?.updatedAtMs !== parsed.updatedAtMs;
      state.data = parsed;
      state.cooldownUntil = 0;
      return changed;
    } catch {
      if (!signal?.aborted) {
        recordLayerBFailure(state);
      }
      return false;
    } finally {
      timeout.dispose();
      state.inFlight = null;
    }
  })();

  state.inFlight = task;
  return task;
}

function recordLayerBFailure<T>(state: LayerBState<T>): void {
  state.consecutiveFailures += 1;
  const shift = Math.min(state.consecutiveFailures - 1, 4);
  const backoff = Math.min(LAYER_B_BACKOFF_BASE_MS * (1 << shift), LAYER_B_BACKOFF_MAX_MS);
  state.cooldownUntil = Date.now() + backoff;
}

/**
 * Hydratuje profile offline z KV i w tle odświeża Warstwę A oraz Warstwę B
 * (dla miasta i kolei). Nigdy nie rzuca wyjątku; zwraca true, jeśli stan RAM się zmienił.
 */
export async function ensureDelayTelemetry(
  cityId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const cleanCity = (cityId || '').trim();
    const cityA = cleanCity ? getCityProfileState(cleanCity) : null;
    const cityB = cleanCity ? getCityLiveState(cleanCity) : null;

    const hydratedResults = await Promise.all([
      cityA
        ? hydrateLayerA(cityA, cityProfileKvKey(cleanCity), isValidCityProfiles)
        : Promise.resolve(false),
      hydrateLayerA(railProfileState, RAIL_PROFILES_KV_KEY, isValidRailProfiles),
    ]);

    const baseUrl = TIMETABLE.baseUrl;
    const refreshResults = await Promise.all([
      cityA && baseUrl
        ? refreshLayerA(
            cityA,
            `${baseUrl}/${encodeURIComponent(cleanCity)}/delay-profiles.json.gz`,
            cityProfileKvKey(cleanCity),
            isValidCityProfiles,
            signal,
          )
        : Promise.resolve(false),
      cityB && baseUrl
        ? refreshLayerB(
            cityB,
            `${baseUrl}/${encodeURIComponent(cleanCity)}/live-delays.json`,
            isValidCityLive,
            (d) => d.updatedAtMs === 0 && d.activeVehicles === 0,
            signal,
          )
        : Promise.resolve(false),
      baseUrl
        ? refreshLayerA(
            railProfileState,
            `${baseUrl}/polska/rail-delay-profiles.json.gz`,
            RAIL_PROFILES_KV_KEY,
            isValidRailProfiles,
            signal,
          )
        : Promise.resolve(false),
      baseUrl
        ? refreshLayerB(
            railLiveState,
            `${baseUrl}/polska/rail-live-delays.json`,
            isValidRailLive,
            (d) => d.updatedAtMs === 0 && d.activeTrains === 0 && d.disruptions.length === 0,
            signal,
          )
        : Promise.resolve(false),
    ]);

    const changed = hydratedResults.some(Boolean) || refreshResults.some(Boolean);
    if (changed && cleanCity) {
      intelMemo.delete(cleanCity);
    }
    return changed;
  } catch {
    return false;
  }
}

/**
 * Synchroniczny odczyt połączonej inteligencji opóźnień (świeża Warstwa B +
 * Warstwa A offline). Memoizacja zachowuje referencję dla routingSnapshotCache.
 */
export function getCachedR2DelayIntel(
  cityId: string,
  now: Date = new Date(),
): BackendDelayIntel | null {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return null;
    const nowMs = now.getTime();
    const stateA = cityProfileStates.get(cleanCity);
    const stateB = cityLiveStates.get(cleanCity);
    const hist = stateA?.data ?? null;
    const liveCandidate = stateB?.data ?? null;
    const live =
      liveCandidate && isLayerBFresh(liveCandidate.updatedAtMs, liveCandidate.ttlSec, nowMs)
        ? liveCandidate
        : null;

    if (!hist && !live) return null;

    const w = warsawNow(now);
    const dayType = polishDayTypeForDate(now);
    const hour = Math.floor(w.sec / 3600) % 24;
    const hourKey = String(hour);
    const weatherMultiplier = extractWeatherBufferMultiplier(live);

    const memoKey = `${dayType}:${hour}:${live?.updatedAtMs ?? 0}:${hist?.generatedAtMs ?? 0}:${hist ? 1 : 0}:${weatherMultiplier}`;
    const memoHit = intelMemo.get(cleanCity);
    if (memoHit && memoHit.key === memoKey) {
      return memoHit.intel;
    }

    const byLine = new Map<string, BackendLineDelayProfile>();

    if (hist) {
      const minSamples = Math.max(5, Number.isFinite(hist.minSamples) ? hist.minSamples : 5);
      const index = getCityIndex(cleanCity, hist);
      for (const [line, entry] of index.linesByUpper) {
        const bucket = entry.buckets?.[dayType]?.[hourKey];
        if (!Array.isArray(bucket) || bucket.length < 4) continue;
        const [sampleCount, shrunkDelaySec, p90DelaySec, lateRatePct] = bucket;
        if (!Number.isFinite(sampleCount) || sampleCount < minSamples) continue;
        const typical = Math.max(0, Math.round(shrunkDelaySec));
        const p90 = Math.max(0, Math.round(p90DelaySec));
        const delayedRatio = Math.max(0, Math.min(1, lateRatePct / 100));
        byLine.set(line, {
          line,
          mode: entry.mode || 'bus',
          activeVehicles: 0,
          avgDelaySec: typical,
          medianDelaySec: typical,
          p90DelaySec: p90,
          delayedRatio,
          trend: 'stable',
          typicalDelaySec: typical,
          estimatedUntrackedDelaySec: 0,
          estimateConfidence: 0,
          recommendedTransferBufferSec: applyWeatherBuffer(
            computeTransferBuffer(p90, typical),
            weatherMultiplier,
          ),
          source: 'r2_history',
          sampleCount,
        });
      }
    }

    if (live) {
      for (const item of live.lines) {
        if (!item?.line) continue;
        const line = item.line.trim().toUpperCase();
        if (!line) continue;
        const histEntry = byLine.get(line);
        byLine.set(line, {
          line,
          mode: item.mode || histEntry?.mode || 'bus',
          activeVehicles: item.activeVehicles,
          avgDelaySec: item.avgDelaySec,
          medianDelaySec: item.medianDelaySec,
          p90DelaySec: item.p90DelaySec,
          delayedRatio: item.delayedRatio,
          trend: item.trend,
          typicalDelaySec: item.typicalDelaySec ?? histEntry?.typicalDelaySec,
          estimatedUntrackedDelaySec: item.estimatedUntrackedDelaySec,
          estimateConfidence: item.estimateConfidence,
          recommendedTransferBufferSec: Math.max(
            applyWeatherBuffer(item.recommendedTransferBufferSec, weatherMultiplier),
            histEntry?.recommendedTransferBufferSec ?? 0,
          ),
          source: 'r2_live',
          sampleCount: histEntry?.sampleCount,
        });
      }
    }

    const intel: BackendDelayIntel | null =
      byLine.size > 0
        ? {
            city: cleanCity,
            updatedAt: live ? live.updatedAtMs : (hist?.generatedAtMs || nowMs),
            byLine,
          }
        : null;

    intelMemo.set(cleanCity, { key: memoKey, intel });
    return intel;
  } catch {
    return null;
  }
}

/**
 * Zwraca węzły opóźnień ze świeżej Warstwy B, a w trybie offline (lub dla
 * brakujących węzłów) buduje lekkie podsumowania z Warstwy A z normą historyczną.
 */
export async function getR2DelayHubs(
  cityId: string,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<DelayHubSummary[] | null> {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return null;
    await ensureDelayTelemetry(cleanCity, signal);

    const nowMs = now.getTime();
    const stateA = cityProfileStates.get(cleanCity);
    const stateB = cityLiveStates.get(cleanCity);
    const hist = stateA?.data ?? null;
    const liveCandidate = stateB?.data ?? null;
    const live =
      liveCandidate && isLayerBFresh(liveCandidate.updatedAtMs, liveCandidate.ttlSec, nowMs)
        ? liveCandidate
        : null;

    const w = warsawNow(now);
    const dayType = polishDayTypeForDate(now);
    const hourKey = String(Math.floor(w.sec / 3600) % 24);
    const histIndex = hist ? getCityIndex(cleanCity, hist) : null;
    const minSamples = hist ? Math.max(5, Number.isFinite(hist.minSamples) ? hist.minSamples : 5) : 5;

    const hubs: DelayHubSummary[] = [];
    const seenNorm = new Set<string>();

    if (live && live.hubs.length > 0) {
      for (const h of live.hubs) {
        const norm = normalizeHubName(h.name);
        if (norm) seenNorm.add(norm);
        let typicalDelaySec = h.typicalDelaySec;
        if (typicalDelaySec === undefined && histIndex && norm) {
          const histHub = histIndex.hubsByNorm.get(norm);
          const bucket = histHub?.hub.buckets?.[dayType]?.[hourKey];
          if (Array.isArray(bucket) && bucket.length >= 3 && bucket[0] >= minSamples) {
            typicalDelaySec = Math.max(0, Math.round(bucket[1]));
          }
        }
        hubs.push({
          id: h.id,
          name: h.name,
          lat: h.lat,
          lon: h.lon,
          avgDelaySec: h.avgDelaySec,
          p90DelaySec: h.p90DelaySec,
          maxDelaySec: h.maxDelaySec,
          vehicleCount: h.vehicleCount,
          delayedCount: h.delayedCount,
          severity: h.severity,
          topLines: h.topLines ?? [],
          typicalDelaySec,
          deltaVsTypicalSec:
            h.deltaVsTypicalSec ??
            (typicalDelaySec !== undefined ? h.avgDelaySec - typicalDelaySec : undefined),
        });
      }
    }

    if (histIndex) {
      for (const [norm, entry] of histIndex.hubsByNorm) {
        if (seenNorm.has(norm)) continue;
        const bucket = entry.hub.buckets?.[dayType]?.[hourKey];
        if (!Array.isArray(bucket) || bucket.length < 3) continue;
        const [sampleCount, shrunkDelaySec, p90DelaySec] = bucket;
        if (!Number.isFinite(sampleCount) || sampleCount < minSamples) continue;
        const typical = Math.max(0, Math.round(shrunkDelaySec));
        const p90 = Math.max(0, Math.round(p90DelaySec));
        hubs.push({
          id: entry.id,
          name: entry.hub.name,
          lat: entry.hub.lat,
          lon: entry.hub.lon,
          avgDelaySec: 0,
          p90DelaySec: p90,
          maxDelaySec: p90,
          vehicleCount: 0,
          delayedCount: 0,
          severity: 'normal',
          topLines: [],
          typicalDelaySec: typical,
        });
      }
    }

    return hubs.length > 0 ? hubs : null;
  } catch {
    return null;
  }
}

/** Zwraca aktywne zatory komunikacyjne wyłącznie ze świeżej Warstwy B. */
export async function getR2Anomalies(
  cityId: string,
  signal?: AbortSignal,
): Promise<BackendTrafficAnomaly[] | null> {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return null;
    await ensureDelayTelemetry(cleanCity, signal);

    const live = cityLiveStates.get(cleanCity)?.data ?? null;
    if (!live || !isLayerBFresh(live.updatedAtMs, live.ttlSec)) return null;
    return live.anomalies.slice();
  } catch {
    return null;
  }
}

function resolveRailProfileBuckets(
  agency: string | undefined,
  trainNumber: string | undefined,
  dayType: DayType,
  hourKey: string,
): {
  buckets: Partial<Record<DayType, Record<string, RailBucketTuple>>>;
  minSamples: number;
  bucket?: RailBucketTuple;
} | null {
  const data = railProfileState.data;
  if (!data) return null;
  const index = getRailProfileIndex(data);
  const normAgency = normalizeRailAgency(agency);
  const keys = extractRailTrainKeys(trainNumber);

  // 1. Dokładny profil `${agency}:${trainNumber}` (próbka >= 5).
  if (normAgency) {
    for (const key of keys) {
      const hit = index.byAgencyKey.get(`${normAgency}:${key}`);
      const bucket = hit?.buckets?.[dayType]?.[hourKey];
      if (hit && Array.isArray(bucket) && bucket.length >= 5 && bucket[0] >= 5) {
        return { buckets: hit.buckets, minSamples: 5, bucket };
      }
    }
  }

  // 2. Sam numer pociągu (próbka >= 5), z preferencją zgodnego przewoźnika.
  for (const key of keys) {
    const candidates = index.byTrainKey.get(key);
    if (!candidates) continue;
    let best: { entry: R2RailTrainProfile; bucket: RailBucketTuple } | null = null;
    for (const entry of candidates) {
      const bucket = entry.buckets?.[dayType]?.[hourKey];
      if (!Array.isArray(bucket) || bucket.length < 5 || bucket[0] < 5) continue;
      const agencyMatch = normAgency && normalizeRailAgency(entry.agency) === normAgency;
      if (!best || agencyMatch || bucket[0] > best.bucket[0]) {
        best = { entry, bucket };
        if (agencyMatch) break;
      }
    }
    if (best) {
      return { buckets: best.entry.buckets, minSamples: 5, bucket: best.bucket };
    }
  }

  // 3. Bazowy profil przewoźnika `carriers[agency]` (próbka >= 10).
  if (normAgency) {
    const carrier = index.carriersByAgency.get(normAgency);
    const bucket = carrier?.buckets?.[dayType]?.[hourKey];
    if (carrier && Array.isArray(bucket) && bucket.length >= 5 && bucket[0] >= 10) {
      return { buckets: carrier.buckets, minSamples: 10, bucket };
    }
  }

  // Gdy bieżąca godzina nie ma próbki, zwróć samą mapę bucketów (dla okna 5h w insights).
  if (normAgency) {
    for (const key of keys) {
      const hit = index.byAgencyKey.get(`${normAgency}:${key}`);
      if (hit) return { buckets: hit.buckets, minSamples: 5 };
    }
  }
  for (const key of keys) {
    const hit = index.byTrainKey.get(key)?.[0];
    if (hit) return { buckets: hit.buckets, minSamples: 5 };
  }
  if (normAgency) {
    const carrier = index.carriersByAgency.get(normAgency);
    if (carrier) return { buckets: carrier.buckets, minSamples: 10 };
  }
  return null;
}

/**
 * Synchroniczny odczyt historycznego profilu opóźnień pociągu z Warstwy A.
 * Kolejność dopasowania: `${agency}:${trainNumber}` (>=5), `trainNumber` (>=5),
 * a następnie profil przewoźnika `carriers[agency]` (>=10).
 */
export function getCachedRailTypicalDelay(
  agency: string | undefined,
  trainNumber: string | undefined,
  date?: string,
  departureSec?: number,
): RailTypicalDelayResult | null {
  try {
    if (!railProfileState.data) return null;
    const dayType = polishDayTypeForDate(date ?? new Date());
    const hour =
      typeof departureSec === 'number' && Number.isFinite(departureSec)
        ? Math.floor((((departureSec % 86400) + 86400) % 86400) / 3600)
        : Math.floor(warsawNow().sec / 3600) % 24;
    const resolved = resolveRailProfileBuckets(agency, trainNumber, dayType, String(hour));
    if (!resolved?.bucket) return null;
    const [sampleCount, shrunkDelaySec, p90DelaySec, , cancelRatePct] = resolved.bucket;
    if (!Number.isFinite(sampleCount) || sampleCount < resolved.minSamples) return null;
    return {
      typicalDelaySec: Math.max(0, Math.round(shrunkDelaySec)),
      p90DelaySec: Math.max(0, Math.round(p90DelaySec)),
      sampleCount,
      cancelRatePct: Math.max(0, Math.round(cancelRatePct * 100) / 100),
    };
  } catch {
    return null;
  }
}

/**
 * Synchroniczny odczyt bieżącego opóźnienia i odwołania pociągu ze świeżej
 * Warstwy B (`/polska/rail-live-delays.json`). Zwraca null po wygaśnięciu (>12 min).
 */
export function getCachedRailLiveDelay(
  agency: string | undefined,
  trainNumber: string | undefined,
  nowMs: number = Date.now(),
): RailLiveDelayResult | null {
  try {
    const live = railLiveState.data;
    if (!live || !isLayerBFresh(live.updatedAtMs, live.ttlSec, nowMs)) return null;
    const index = getRailLiveIndex(live);
    const normAgency = normalizeRailAgency(agency);
    const keys = extractRailTrainKeys(trainNumber);
    if (keys.length === 0) return null;

    if (normAgency) {
      for (const key of keys) {
        const hit = index.byAgencyKey.get(`${normAgency}:${key}`);
        if (hit) return toRailLiveResult(hit);
      }
    }
    for (const key of keys) {
      const list = index.byNumber.get(key);
      if (!list || list.length === 0) continue;
      const matched =
        (normAgency
          ? list.find((item) => normalizeRailAgency(item.agency) === normAgency)
          : undefined) ?? list[0];
      return toRailLiveResult(matched);
    }
    return null;
  } catch {
    return null;
  }
}

function toRailLiveResult(entry: R2RailLiveTrain): RailLiveDelayResult {
  return {
    delaySec: Math.round(entry.delaySec),
    cancelled: Boolean(entry.cancelled),
    detour: Boolean(entry.detour),
    platform: entry.platform,
    track: entry.track,
    typicalDelaySec: entry.typicalDelaySec,
  };
}

function wrappedTimeDelta(depSec: number, arrSec: number): number {
  let diff = depSec - arrSec;
  if (diff < -43200) diff += 86400;
  if (diff > 43200) diff -= 86400;
  return diff;
}

function matchRailDisruption(
  disruptions: readonly R2RailDisruption[],
  trainLegs: readonly Leg[],
  cityId: string,
  railUpdatedAtMs: number,
  nowMs: number,
  maxRailLiveDelay: number,
): BackendTrafficAnomaly | undefined {
  if (disruptions.length === 0 || trainLegs.length === 0) return undefined;
  const agencies = new Set<string>();
  const stops = new Set<string>();
  const lines: string[] = [];
  let sampleLat = 0;
  let sampleLon = 0;

  for (const leg of trainLegs) {
    const ag = normalizeRailAgency(leg.railAgency);
    if (ag) agencies.add(ag);
    const fromNorm = normalizeHubName(leg.fromStop);
    const toNorm = normalizeHubName(leg.toStop);
    if (fromNorm) stops.add(fromNorm);
    if (toNorm) stops.add(toNorm);
    const label = (leg.line || leg.trainNumber || leg.railAgency || '').trim();
    if (label && !lines.includes(label)) lines.push(label);
    if (sampleLat === 0 && typeof leg.fromLat === 'number' && typeof leg.fromLon === 'number') {
      sampleLat = leg.fromLat;
      sampleLon = leg.fromLon;
    }
  }

  for (const d of disruptions) {
    const carrierHit = (d.carriers ?? []).some((c) => {
      const norm = normalizeRailAgency(c);
      return norm != null && agencies.has(norm);
    });
    const stationHit = (d.stations ?? []).some((s) => {
      const norm = normalizeHubName(s);
      return Boolean(norm) && stops.has(norm);
    });
    if (!carrierHit && !stationHit) continue;
    const avgDelay = Math.max(maxRailLiveDelay, d.severity === 'blocking' ? 600 : 300);
    return {
      id: d.id,
      city: cityId,
      kind: 'hub_anomaly',
      severity: d.severity,
      mode: 'mixed',
      locationName: d.title,
      lat: sampleLat,
      lon: sampleLon,
      lines,
      stalledVehicles: 0,
      affectedVehicles: Math.max(1, trainLegs.length),
      avgDelaySec: avgDelay,
      maxDelaySec: avgDelay,
      detectedAtMs: d.startedAtMs ?? railUpdatedAtMs,
      updatedAtMs: railUpdatedAtMs,
      durationSec: d.startedAtMs ? Math.max(0, Math.round((nowMs - d.startedAtMs) / 1000)) : 0,
    };
  }
  return undefined;
}

/**
 * Oblicza kompletne `RouteInsightsData` lokalnie offline z Warstwy A
 * (miasto oraz kolej z `rail-delay-profiles`), wzbogacone o hotspoty,
 * anomalie miejskie oraz utrudnienia PDP ze świeżej Warstwy B.
 */
export async function getR2RouteInsights(
  cityId: string,
  connection: Connection,
  signal?: AbortSignal,
): Promise<RouteInsightsData | null> {
  try {
    const cleanCity = (cityId || '').trim();
    const transitLegs = connection.legs.filter(
      (l) =>
        l.mode !== 'walk' &&
        l.mode !== 'bike' &&
        Boolean(l.line?.trim() || l.trainNumber?.trim() || (l.mode === 'train' && l.railAgency?.trim())),
    );
    if (transitLegs.length === 0) return null;

    await ensureDelayTelemetry(cleanCity, signal);

    const nowMs = Date.now();
    const dayType = polishDayTypeForDate(connection.serviceDate ?? new Date(nowMs));
    const focusHour = Math.floor((((connection.departureSec % 86400) + 86400) % 86400) / 3600);
    const focusHourKey = String(focusHour);

    const hist = cleanCity ? cityProfileStates.get(cleanCity)?.data ?? null : null;
    const histIndex = hist && cleanCity ? getCityIndex(cleanCity, hist) : null;
    const cityLiveCandidate = cleanCity ? cityLiveStates.get(cleanCity)?.data ?? null : null;
    const cityLive =
      cityLiveCandidate && isLayerBFresh(cityLiveCandidate.updatedAtMs, cityLiveCandidate.ttlSec, nowMs)
        ? cityLiveCandidate
        : null;
    const railLiveCandidate = railLiveState.data;
    const railLive =
      railLiveCandidate && isLayerBFresh(railLiveCandidate.updatedAtMs, railLiveCandidate.ttlSec, nowMs)
        ? railLiveCandidate
        : null;

    type CandidateProfile = {
      focusLine: string;
      focusMode: string;
      samples: number;
      meanDelay: number;
      p90Delay: number;
      lateProb: number;
      minBucketSamples: number;
      readHour: (hourKey: string) => { avg: number; p90: number; cnt: number };
      score: number;
    };

    let best: CandidateProfile | null = null;
    let maxRailLiveDelay = 0;

    for (const leg of transitLegs) {
      let candidate: CandidateProfile | null = null;

      if (leg.mode === 'train') {
        const liveTrain = getCachedRailLiveDelay(
          leg.railAgency,
          leg.trainNumber ?? leg.line,
          nowMs,
        );
        if (liveTrain && liveTrain.delaySec > maxRailLiveDelay) {
          maxRailLiveDelay = liveTrain.delaySec;
        }
        const resolved = resolveRailProfileBuckets(
          leg.railAgency,
          leg.trainNumber ?? leg.line,
          dayType,
          focusHourKey,
        );
        if (resolved) {
          const minS = resolved.minSamples;
          const b = resolved.bucket;
          const samples = b && b[0] >= minS ? b[0] : 0;
          const meanDelay = b && b[0] >= minS ? Math.max(0, Math.round(b[1])) : 0;
          const p90Delay = b && b[0] >= minS ? Math.max(0, Math.round(b[2])) : 0;
          const lateProb = b && b[0] >= minS ? Math.max(0, Math.min(1, b[3] / 100)) : 0;
          const focusLine = (leg.line || leg.trainNumber || leg.railAgency || '').trim().toUpperCase();
          candidate = {
            focusLine,
            focusMode: 'train',
            samples,
            meanDelay,
            p90Delay,
            lateProb,
            minBucketSamples: minS,
            readHour: (hk) => {
              const row = resolved.buckets?.[dayType]?.[hk];
              if (!Array.isArray(row) || row.length < 4) return { avg: 0, p90: 0, cnt: 0 };
              if (row[0] >= minS) {
                return {
                  avg: Math.max(0, Math.round(row[1])),
                  p90: Math.max(0, Math.round(row[2])),
                  cnt: row[0],
                };
              }
              return { avg: 0, p90: 0, cnt: row[0] };
            },
            score: meanDelay + (samples >= 15 ? 1000 : samples * 10),
          };
        }
      }

      if (!candidate && leg.line) {
        const lineKey = leg.line.trim().toUpperCase();
        const direction = leg.direction?.trim() || undefined;
        const resolved = histIndex
          ? readCityLineBucket(histIndex, lineKey, dayType, focusHourKey, 5, direction)
          : null;
        const bucket = resolved?.bucket;
        const samples = bucket ? bucket[0] : 0;
        const meanDelay = bucket ? Math.max(0, Math.round(bucket[1])) : 0;
        const p90Delay = bucket ? Math.max(0, Math.round(bucket[2])) : 0;
        const lateProb = bucket ? Math.max(0, Math.min(1, bucket[3] / 100)) : 0;
        const lineProfile = histIndex?.linesByUpper.get(lineKey);
        candidate = {
          focusLine: lineKey,
          focusMode: leg.mode,
          samples,
          meanDelay,
          p90Delay,
          lateProb,
          minBucketSamples: resolved?.minSamples ?? 5,
          readHour: (hk) => {
            if (histIndex) {
              const hit = readCityLineBucket(histIndex, lineKey, dayType, hk, 5, direction);
              if (hit) {
                return {
                  avg: Math.max(0, Math.round(hit.bucket[1])),
                  p90: Math.max(0, Math.round(hit.bucket[2])),
                  cnt: hit.bucket[0],
                };
              }
            }
            const row = lineProfile?.buckets?.[dayType]?.[hk];
            if (!Array.isArray(row) || row.length < 4) return { avg: 0, p90: 0, cnt: 0 };
            return { avg: 0, p90: 0, cnt: row[0] };
          },
          score: meanDelay + (samples >= 15 ? 1000 : samples * 10),
        };
      }

      if (candidate && (!best || candidate.score > best.score)) {
        best = candidate;
      }
    }

    if (!best) return null;

    const hourlyProfile: RouteInsightsData['hourlyProfile'] = [];
    let windowSamples = 0;
    for (let offset = -2; offset <= 2; offset++) {
      const h = ((focusHour + offset) % 24 + 24) % 24;
      const point = best.readHour(String(h));
      windowSamples += point.cnt;
      hourlyProfile.push({
        hour: h,
        avgDelaySec: point.avg,
        p90DelaySec: point.p90,
        sampleCount: point.cnt,
        isDepartureHour: offset === 0,
      });
    }

    // Gorący węzeł ze świeżej Warstwy B miasta.
    let hotspot: RouteInsightsData['hotspot'];
    if (cityLive && cityLive.hubs.length > 0) {
      const hubsByNorm = new Map<string, R2CityLiveDelays['hubs'][number]>();
      for (const h of cityLive.hubs) {
        const key = normalizeHubName(h.name);
        if (key && !hubsByNorm.has(key)) hubsByNorm.set(key, h);
      }
      for (const leg of transitLegs) {
        for (const stopName of [leg.fromStop, leg.toStop]) {
          const key = normalizeHubName(stopName);
          if (!key) continue;
          const hub = hubsByNorm.get(key);
          if (hub && hub.avgDelaySec >= 150 && (!hotspot || hub.avgDelaySec > hotspot.avgDelaySec)) {
            hotspot = {
              name: hub.name,
              avgDelaySec: hub.avgDelaySec,
              typicalDelaySec: hub.typicalDelaySec,
              deltaVsTypicalSec: hub.deltaVsTypicalSec,
              delayedCount: hub.delayedCount,
            };
          }
        }
      }
    }

    // Aktywna anomalia ze świeżej Warstwy B (miasto lub utrudnienia PKP PLK).
    const routeLines = new Set(
      transitLegs.map((l) => l.line?.trim().toUpperCase()).filter((s): s is string => Boolean(s)),
    );
    let activeAnomaly: BackendTrafficAnomaly | undefined = cityLive?.anomalies.find((a) =>
      a.lines.some((l) => routeLines.has(l.trim().toUpperCase())),
    );
    if (!activeAnomaly && railLive) {
      const trainLegs = transitLegs.filter((l) => l.mode === 'train');
      activeAnomaly = matchRailDisruption(
        railLive.disruptions,
        trainLegs,
        cleanCity,
        railLive.updatedAtMs,
        nowMs,
        maxRailLiveDelay,
      );
    }

    // Ryzyka przesiadek na podstawie p90 linii zasilającej i realnego zapasu.
    const transferRisks: RouteInsightsData['transferRisks'] = [];
    for (let i = 0; i + 1 < transitLegs.length; i++) {
      const prev = transitLegs[i];
      const next = transitLegs[i + 1];
      const arr =
        prev.scheduledArrivalSec ??
        (prev.arriveAt ? timeStringToSeconds(prev.arriveAt) : undefined);
      const dep =
        next.scheduledDepartureSec ??
        (next.departAt ? timeStringToSeconds(next.departAt) : undefined);
      if (arr === undefined || dep === undefined) continue;
      const margin = wrappedTimeDelta(dep, arr);
      if (margin < 0 || margin > 1800) continue;

      let feederP90 = 0;
      const feederLine = (prev.line || prev.trainNumber || '').trim().toUpperCase();
      if (prev.mode === 'train') {
        const railProf = getCachedRailTypicalDelay(
          prev.railAgency,
          prev.trainNumber ?? prev.line,
          connection.serviceDate,
          prev.scheduledDepartureSec,
        );
        if (railProf) feederP90 = railProf.p90DelaySec;
      } else if (feederLine) {
        const lineProf = histIndex?.linesByUpper.get(feederLine);
        const bucket = lineProf?.buckets?.[dayType]?.[focusHourKey];
        if (Array.isArray(bucket) && bucket.length >= 4 && bucket[0] >= 10) {
          feederP90 = Math.max(0, Math.round(bucket[2]));
        } else {
          const liveLine = cityLive?.lines.find((l) => l.line.trim().toUpperCase() === feederLine);
          if (liveLine) feederP90 = Math.max(0, Math.round(liveLine.p90DelaySec));
        }
      }

      if (feederP90 >= 180 && feederP90 >= margin - 60) {
        transferRisks.push({
          stopName: prev.toStop || next.fromStop || '',
          fromLine: feederLine,
          toLine: (next.line || next.trainNumber || '').trim().toUpperCase(),
          marginSec: margin,
          feederP90DelaySec: feederP90,
          risk: feederP90 >= margin + 60 ? 'risky' : 'tight',
        });
      }
    }

    let expectedDelaySec = best.meanDelay;
    let p90DelaySec = best.p90Delay;
    let lateProb = best.lateProb;

    if (maxRailLiveDelay > 0) {
      expectedDelaySec = Math.max(expectedDelaySec, maxRailLiveDelay);
      p90DelaySec = Math.max(p90DelaySec, maxRailLiveDelay);
      if (maxRailLiveDelay >= 180) lateProb = Math.max(lateProb, 0.7);
    }

    if (activeAnomaly) {
      expectedDelaySec = Math.max(expectedDelaySec, activeAnomaly.avgDelaySec);
      p90DelaySec = Math.max(p90DelaySec, activeAnomaly.maxDelaySec);
      lateProb = Math.max(lateProb, 0.85);
    } else if (hotspot) {
      expectedDelaySec = Math.max(expectedDelaySec, hotspot.avgDelaySec);
      lateProb = Math.max(lateProb, 0.55);
    }

    const hasEnoughHistory = best.samples >= 15 || windowSamples >= 35;
    const ready =
      hasEnoughHistory ||
      Boolean(activeAnomaly) ||
      Boolean(hotspot && hotspot.delayedCount >= 2) ||
      transferRisks.length > 0 ||
      maxRailLiveDelay >= 180;

    if (!ready) return null;

    const riskLevel: RouteInsightsData['riskLevel'] =
      activeAnomaly != null ||
      expectedDelaySec >= 300 ||
      p90DelaySec >= 540 ||
      transferRisks.some((t) => t.risk === 'risky')
        ? 'high'
        : expectedDelaySec >= 150 ||
            p90DelaySec >= 300 ||
            lateProb >= 0.35 ||
            transferRisks.length > 0
          ? 'moderate'
          : 'low';

    return {
      city: cleanCity,
      updatedAt: cityLive?.updatedAtMs ?? railLive?.updatedAtMs ?? hist?.generatedAtMs ?? nowMs,
      ready: true,
      riskLevel,
      dayType,
      focusHour,
      focusLine: best.focusLine,
      focusMode: best.focusMode,
      expectedDelaySec,
      p90DelaySec,
      lateProbability: Math.round(Math.max(0, Math.min(1, lateProb)) * 100) / 100,
      sampleCount: Math.max(best.samples, windowSamples),
      hourlyProfile,
      hotspot,
      transferRisks,
      activeAnomaly,
    };
  } catch {
    return null;
  }
}

/**
 * Synchroniczny odczyt historycznego bucketu linii z Warstwy A dla wskazanej
 * kategorii dnia, godziny odjazdu i opcjonalnego kierunku (z fallbackiem na
 * zbiorczy profil linii).
 */
export function getCachedHistoricalLineBucket(
  cityId: string,
  line: string,
  dayType: DayType,
  hour: number,
  direction?: string,
): {
  sampleCount: number;
  typicalDelaySec: number;
  p90DelaySec: number;
  lateRatePct: number;
  recommendedTransferBufferSec: number;
} | null {
  try {
    const cleanCity = (cityId || '').trim();
    const cleanLine = (line || '').trim().toUpperCase();
    if (!cleanCity || !cleanLine) return null;
    const hist = cityProfileStates.get(cleanCity)?.data ?? null;
    if (!hist) return null;
    const minSamples = Math.max(5, Number.isFinite(hist.minSamples) ? hist.minSamples : 5);
    const index = getCityIndex(cleanCity, hist);
    const normHour = ((Math.floor(hour) % 24) + 24) % 24;
    const resolved = readCityLineBucket(
      index,
      cleanLine,
      dayType,
      String(normHour),
      minSamples,
      direction,
    );
    if (!resolved) return null;
    const [sampleCount, shrunkDelaySec, p90DelaySec, lateRatePct] = resolved.bucket;
    const typicalDelaySec = Math.max(0, Math.round(shrunkDelaySec));
    const p90 = Math.max(0, Math.round(p90DelaySec));
    return {
      sampleCount,
      typicalDelaySec,
      p90DelaySec: p90,
      lateRatePct: Math.max(0, Math.min(100, Math.round(lateRatePct * 100) / 100)),
      recommendedTransferBufferSec: computeTransferBuffer(p90, typicalDelaySec),
    };
  } catch {
    return null;
  }
}

/** Synchroniczny odczyt aktywnych anomalii ze świeżej Warstwy B miasta. */
export function getCachedR2Anomalies(
  cityId: string,
  nowMs: number = Date.now(),
): BackendTrafficAnomaly[] {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return [];
    const live = cityLiveStates.get(cleanCity)?.data ?? null;
    if (!live || !isLayerBFresh(live.updatedAtMs, live.ttlSec, nowMs)) return [];
    return live.anomalies.slice();
  } catch {
    return [];
  }
}

/** Synchroniczny odczyt statusu pociągu ze świeżej Warstwy B kolei. */
export function getCachedRailLiveEntry(
  agency: string | undefined,
  trainNumber: string | undefined,
  nowMs: number = Date.now(),
): { delaySec: number; cancelled: boolean; detour: boolean; typicalDelaySec?: number } | null {
  const res = getCachedRailLiveDelay(agency, trainNumber, nowMs);
  if (!res) return null;
  return {
    delaySec: res.delaySec,
    cancelled: res.cancelled,
    detour: res.detour,
    typicalDelaySec: res.typicalDelaySec,
  };
}

/** Synchroniczny odczyt aktywnych utrudnień kolejowych ze świeżej Warstwy B. */
export function getCachedRailDisruptions(
  nowMs: number = Date.now(),
): Array<{ severity: 'minor' | 'major' | 'blocking'; carriers: string[]; stations: string[] }> {
  try {
    const live = railLiveState.data;
    if (!live || !isLayerBFresh(live.updatedAtMs, live.ttlSec, nowMs)) return [];
    return live.disruptions.map((d) => ({
      severity: d.severity,
      carriers: d.carriers ? d.carriers.slice() : [],
      stations: d.stations ? d.stations.slice() : [],
    }));
  } catch {
    return [];
  }
}

export interface LinePulseHour {
  hour: number;
  sampleCount: number;
  typicalDelaySec: number;
  p90DelaySec: number;
  lateRatePct: number;
}

export interface LinePulseData {
  hours: Array<LinePulseHour | null>;
  startHour: number;
  totalSamples: number;
  populatedHours: number;
  onTimePct: number;
  live: {
    avgDelaySec: number;
    p90DelaySec: number;
    activeVehicles: number;
    updatedAtMs: number;
  } | null;
  weather: {
    tempC: number;
    condition: 'dry' | 'rain' | 'snow' | 'freezing';
    bufferMultiplier: number;
  } | null;
}

/**
 * Synchroniczny odczyt godzinowego rytmu opóźnień linii (05:00-22:00) z Warstwy A,
 * wzbogacony o świeżą Warstwę B (live delta i pogoda). Zwraca null przy zbyt małej próbie.
 */
export function getCachedLinePulse(
  cityId: string,
  line: string,
  dayType: DayType,
  direction?: string,
  nowMs: number = Date.now(),
): LinePulseData | null {
  try {
    const cleanCity = (cityId || '').trim();
    const cleanLine = (line || '').trim().toUpperCase();
    if (!cleanCity || !cleanLine) return null;
    const hist = cityProfileStates.get(cleanCity)?.data ?? null;
    if (!hist) return null;

    const minSamples = Math.max(5, Number.isFinite(hist.minSamples) ? hist.minSamples : 5);
    const index = getCityIndex(cleanCity, hist);
    const startHour = 5;
    const endHour = 22;
    const hours: Array<LinePulseHour | null> = [];
    let totalSamples = 0;
    let populatedHours = 0;
    let weightedLate = 0;

    for (let hour = startHour; hour <= endHour; hour += 1) {
      const resolved = readCityLineBucket(
        index,
        cleanLine,
        dayType,
        String(hour),
        minSamples,
        direction,
      );
      if (!resolved) {
        hours.push(null);
        continue;
      }
      const [sampleCount, shrunkDelaySec, p90DelaySec, lateRatePct] = resolved.bucket;
      const safeSamples = Math.max(0, Math.round(sampleCount));
      const clampedLate = Math.max(0, Math.min(100, lateRatePct));
      hours.push({
        hour,
        sampleCount: safeSamples,
        typicalDelaySec: Math.max(0, Math.round(shrunkDelaySec)),
        p90DelaySec: Math.max(0, Math.round(p90DelaySec)),
        lateRatePct: Math.round(clampedLate * 100) / 100,
      });
      totalSamples += safeSamples;
      populatedHours += 1;
      weightedLate += clampedLate * safeSamples;
    }

    if (totalSamples < 15 || populatedHours < 2) return null;

    const onTimePct = Math.max(0, Math.min(100, Math.round(100 - weightedLate / totalSamples)));
    const liveCandidate = cityLiveStates.get(cleanCity)?.data ?? null;
    const freshLive =
      liveCandidate && isLayerBFresh(liveCandidate.updatedAtMs, liveCandidate.ttlSec, nowMs)
        ? liveCandidate
        : null;
    const liveLine = freshLive?.lines.find(
      (item) => item?.line && item.line.trim().toUpperCase() === cleanLine,
    );
    const weatherRaw = freshLive?.weather;
    const weather =
      weatherRaw &&
      Number.isFinite(weatherRaw.tempC) &&
      Number.isFinite(weatherRaw.bufferMultiplier)
        ? {
            tempC: Math.round(weatherRaw.tempC),
            condition: weatherRaw.condition,
            bufferMultiplier: weatherRaw.bufferMultiplier,
          }
        : null;

    return {
      hours,
      startHour,
      totalSamples,
      populatedHours,
      onTimePct,
      live: liveLine
        ? {
            avgDelaySec: Math.max(0, Math.round(liveLine.avgDelaySec)),
            p90DelaySec: Math.max(0, Math.round(liveLine.p90DelaySec)),
            activeVehicles: Math.max(0, Math.round(liveLine.activeVehicles)),
            updatedAtMs: freshLive!.updatedAtMs,
          }
        : null,
      weather,
    };
  } catch {
    return null;
  }
}

export interface HistoricalDelayHeatPoint {
  id: string;
  name: string;
  lat: number;
  lon: number;
  typicalDelaySec: number;
  p90DelaySec: number;
  sampleCount: number;
  /** Znormalizowana intensywność opóźnień (0.12..1) dla miękkiej heatmapy na mapie live. */
  weight: number;
}

/** Wyznacza miękką wagę heatmapy (0..1) z historycznej średniej i percentyla p90. */
export function computeHistoricalDelayHeatWeight(
  typicalDelaySec: number,
  p90DelaySec = typicalDelaySec,
): number {
  if (!Number.isFinite(typicalDelaySec)) return 0;
  const typ = Math.max(0, typicalDelaySec);
  const p90 = Number.isFinite(p90DelaySec) ? Math.max(typ, p90DelaySec) : typ;
  if (typ < 60 && p90 < 180) return 0;
  const effectiveSec = typ * 0.72 + Math.max(0, p90 - 120) * 0.28;
  if (effectiveSec < 55) return 0;
  const normalized = (effectiveSec - 45) / 360;
  return Math.max(0.14, Math.min(1, Number(normalized.toFixed(3))));
}

/**
 * Synchroniczny odczyt historycznych punktów opóźnień z Warstwy A dla bieżącego
 * typu dnia i godziny (z delikatnym dopełnieniem z sąsiednich godzin w tym samym
 * typie dnia, gdy dokładna godzina ma za mało próbek).
 */
export function getCachedHistoricalDelayHeatmap(
  cityId: string,
  now: Date = new Date(),
): HistoricalDelayHeatPoint[] {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return [];
    const hist = cityProfileStates.get(cleanCity)?.data;
    if (!hist) return [];
    const histIndex = getCityIndex(cleanCity, hist);
    const minSamples = Math.max(5, Number.isFinite(hist.minSamples) ? hist.minSamples : 5);
    const dayType = polishDayTypeForDate(now);
    const hour = Math.floor(warsawNow(now).sec / 3600) % 24;
    const hourKey = String(hour);
    const prevKey = String((hour + 23) % 24);
    const nextKey = String((hour + 1) % 24);

    const out: HistoricalDelayHeatPoint[] = [];
    for (const entry of histIndex.hubsByNorm.values()) {
      const { hub } = entry;
      if (!Number.isFinite(hub.lat) || !Number.isFinite(hub.lon)) continue;
      const dayBuckets = hub.buckets?.[dayType];
      if (!dayBuckets) continue;

      let typicalDelaySec = 0;
      let p90DelaySec = 0;
      let sampleCount = 0;
      let neighborScale = 1;

      const exact = dayBuckets[hourKey];
      if (Array.isArray(exact) && exact.length >= 3 && exact[0] >= minSamples) {
        sampleCount = Math.round(exact[0]);
        typicalDelaySec = Math.max(0, Math.round(exact[1]));
        p90DelaySec = Math.max(typicalDelaySec, Math.round(exact[2]));
      } else {
        const neighbors = [dayBuckets[prevKey], dayBuckets[nextKey]].filter(
          (b): b is HubBucketTuple => Array.isArray(b) && b.length >= 3 && b[0] >= minSamples,
        );
        if (neighbors.length === 0) continue;
        let wSamples = 0;
        let wTyp = 0;
        let wP90 = 0;
        for (const nb of neighbors) {
          wSamples += nb[0];
          wTyp += nb[1] * nb[0];
          wP90 += nb[2] * nb[0];
        }
        if (wSamples <= 0) continue;
        sampleCount = Math.round(wSamples / neighbors.length);
        typicalDelaySec = Math.max(0, Math.round(wTyp / wSamples));
        p90DelaySec = Math.max(typicalDelaySec, Math.round(wP90 / wSamples));
        neighborScale = 0.78;
      }

      const baseWeight = computeHistoricalDelayHeatWeight(typicalDelaySec, p90DelaySec);
      if (baseWeight <= 0) continue;
      const weight = Math.max(0.12, Math.min(1, Number((baseWeight * neighborScale).toFixed(3))));
      out.push({
        id: entry.id,
        name: hub.name,
        lat: hub.lat,
        lon: hub.lon,
        typicalDelaySec,
        p90DelaySec,
        sampleCount,
        weight,
      });
    }

    out.sort((a, b) => b.weight - a.weight || b.typicalDelaySec - a.typicalDelaySec);
    return out;
  } catch {
    return [];
  }
}

interface CityDelaySummaryHour {
  hour: number;
  typicalDelaySec: number;
  p90DelaySec: number;
  lateRatePct: number;
  sampleCount: number;
}

interface CityDelayLineRank {
  line: string;
  mode: string;
  avgDelaySec: number;
  p90DelaySec: number;
  activeVehicles: number;
  trend: 'rising' | 'falling' | 'stable';
}

type BottleneckCause =
  | 'tram_stall'
  | 'bus_congestion'
  | 'mixed_congestion'
  | 'slow_segment'
  | 'above_normal'
  | 'chronic';

interface CityDelayBottleneckLine {
  line: string;
  mode: string;
}

export interface CityDelayBottleneck {
  id: string;
  label: string;
  fromStop?: string;
  toStop?: string;
  lat: number;
  lon: number;
  delaySec: number;
  isGain: boolean;
  affectedVehicles: number;
  stalledVehicles: number;
  mode: string;
  cause: BottleneckCause;
  lines: CityDelayBottleneckLine[];
  deltaVsTypicalSec?: number;
}

export interface CityDelaySummary {
  isLive: boolean;
  updatedAtMs: number | null;
  currentHour: number;
  startHour: number;
  avgDelaySec: number;
  p90DelaySec: number | null;
  typicalDelaySec: number | null;
  onTimePct: number | null;
  activeVehicles: number;
  modeAvgDelaySec: {
    tram: number | null;
    bus: number | null;
  };
  trends: {
    rising: number;
    falling: number;
    stable: number;
  };
  weather: {
    tempC: number;
    condition: 'dry' | 'rain' | 'snow' | 'freezing';
    bufferMultiplier: number;
  } | null;
  hours: Array<CityDelaySummaryHour | null>;
  slowestLines: CityDelayLineRank[];
  bottlenecks: CityDelayBottleneck[];
  lineModes: Record<string, string>;
  anomalies: BackendTrafficAnomaly[];
}

const ANOMALY_SEVERITY_RANK: Record<BackendTrafficAnomaly['severity'], number> = {
  blocking: 3,
  major: 2,
  minor: 1,
};

function isBusLikeMode(mode: string): boolean {
  const m = mode.trim().toLowerCase();
  return m === 'bus' || m === 'trolleybus';
}

function normalizeBottleneckCause(raw: string): BottleneckCause {
  if (raw === 'tram_stall') return 'tram_stall';
  if (raw === 'bus_congestion') return 'bus_congestion';
  if (raw === 'mixed_congestion') return 'mixed_congestion';
  return 'slow_segment';
}

/**
 * Synchroniczne podsumowanie opóźnień dla całego miasta (świeża Warstwa B
 * z opcjonalnym tłem godzinowym z Warstwy A, albo sam profil offline).
 */
export function getCachedCityDelaySummary(
  cityId: string,
  now: Date = new Date(),
): CityDelaySummary | null {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return null;

    const nowMs = now.getTime();
    const currentHour = Math.floor(warsawNow(now).sec / 3600) % 24;
    const dayType = polishDayTypeForDate(now);
    const startHour = 5;
    const endHour = 22;

    const hist = cityProfileStates.get(cleanCity)?.data ?? null;
    const liveCandidate = cityLiveStates.get(cleanCity)?.data ?? null;
    const freshLive =
      liveCandidate && isLayerBFresh(liveCandidate.updatedAtMs, liveCandidate.ttlSec, nowMs)
        ? liveCandidate
        : null;

    const hours: Array<CityDelaySummaryHour | null> = [];
    if (hist) {
      const minSamples = Math.max(5, Number.isFinite(hist.minSamples) ? hist.minSamples : 5);
      for (let hour = startHour; hour <= endHour; hour += 1) {
        const key = String(hour);
        let wSum = 0;
        let delaySum = 0;
        let p90Sum = 0;
        let lateSum = 0;
        for (const entry of Object.values(hist.lines)) {
          const bucket = entry?.buckets?.[dayType]?.[key];
          if (!bucket || bucket[0] < minSamples) continue;
          const samples = Math.max(0, bucket[0]);
          wSum += samples;
          delaySum += Math.max(0, bucket[1]) * samples;
          p90Sum += Math.max(0, bucket[2]) * samples;
          lateSum += Math.max(0, Math.min(100, bucket[3])) * samples;
        }
        if (wSum > 0) {
          hours.push({
            hour,
            typicalDelaySec: Math.round(delaySum / wSum),
            p90DelaySec: Math.round(p90Sum / wSum),
            lateRatePct: Math.round((lateSum / wSum) * 10) / 10,
            sampleCount: Math.round(wSum),
          });
        } else {
          hours.push(null);
        }
      }
    }

    const currentHourSlot = hours.find((slot) => slot?.hour === currentHour) ?? null;

    if (freshLive && freshLive.lines.length > 0) {
      let wTotal = 0;
      let delaySum = 0;
      let p90Sum = 0;
      let lateSum = 0;
      let typWeight = 0;
      let typSum = 0;
      let tramW = 0;
      let tramDelay = 0;
      let busW = 0;
      let busDelay = 0;
      const trends = { rising: 0, falling: 0, stable: 0 };

      for (const line of freshLive.lines) {
        if (!line || !Number.isFinite(line.avgDelaySec)) continue;
        const w = Math.max(1, Number.isFinite(line.activeVehicles) ? line.activeVehicles : 1);
        const avg = Math.max(0, line.avgDelaySec);
        const p90 = Math.max(avg, Number.isFinite(line.p90DelaySec) ? line.p90DelaySec : avg);
        const ratio = Number.isFinite(line.delayedRatio)
          ? Math.max(0, Math.min(1, line.delayedRatio))
          : 0;

        wTotal += w;
        delaySum += avg * w;
        p90Sum += p90 * w;
        lateSum += ratio * w;

        if (typeof line.typicalDelaySec === 'number' && Number.isFinite(line.typicalDelaySec)) {
          typWeight += w;
          typSum += Math.max(0, line.typicalDelaySec) * w;
        }

        const mode = (line.mode || '').trim().toLowerCase();
        if (mode === 'tram') {
          tramW += w;
          tramDelay += avg * w;
        } else if (isBusLikeMode(mode)) {
          busW += w;
          busDelay += avg * w;
        }

        if (line.trend === 'rising') trends.rising += 1;
        else if (line.trend === 'falling') trends.falling += 1;
        else trends.stable += 1;
      }

      if (wTotal <= 0) return null;

      const avgDelaySec = Math.round(delaySum / wTotal);
      const p90DelaySec = Math.round(p90Sum / wTotal);
      const onTimePct = Math.max(0, Math.min(100, Math.round((1 - lateSum / wTotal) * 100)));
      const typicalDelaySec =
        typWeight > 0
          ? Math.round(typSum / typWeight)
          : currentHourSlot
            ? currentHourSlot.typicalDelaySec
            : null;

      const lineModes: Record<string, string> = {};
      for (const l of freshLive.lines) {
        if (l?.line && l.mode) {
          lineModes[l.line.trim().toUpperCase()] = l.mode.trim().toLowerCase();
        }
      }

      const slowestLines: CityDelayLineRank[] = freshLive.lines
        .filter((l) => l && l.line && Number.isFinite(l.avgDelaySec) && l.avgDelaySec > 0)
        .slice()
        .sort((a, b) => b.avgDelaySec - a.avgDelaySec || b.p90DelaySec - a.p90DelaySec)
        .slice(0, 5)
        .map((l) => ({
          line: l.line.trim(),
          mode: l.mode || 'bus',
          avgDelaySec: Math.max(0, Math.round(l.avgDelaySec)),
          p90DelaySec: Math.max(0, Math.round(l.p90DelaySec)),
          activeVehicles: Math.max(0, Math.round(l.activeVehicles)),
          trend: l.trend,
        }));

      const anomalies = (freshLive.anomalies ?? [])
        .slice()
        .sort(
          (a, b) =>
            (ANOMALY_SEVERITY_RANK[b.severity] ?? 0) - (ANOMALY_SEVERITY_RANK[a.severity] ?? 0) ||
            b.durationSec - a.durationSec,
        );

      const resolveLineMode = (line: string, fallback = 'bus') =>
        lineModes[line.trim().toUpperCase()] || fallback;

      const bottlenecks: CityDelayBottleneck[] = [];
      const rawBottlenecks = Array.isArray(freshLive.bottlenecks) ? freshLive.bottlenecks : [];
      for (const b of rawBottlenecks) {
        if (!b || !b.label || !Number.isFinite(b.avgGainSec) || b.avgGainSec <= 0) continue;
        if (isDepotLabel(b.label) || isDepotLabel(b.fromStop) || isDepotLabel(b.toStop)) continue;
        bottlenecks.push({
          id: b.id,
          label: b.label,
          fromStop: b.fromStop,
          toStop: b.toStop,
          lat: b.lat,
          lon: b.lon,
          delaySec: Math.max(0, Math.round(b.avgGainSec)),
          isGain: true,
          affectedVehicles: Math.max(0, Math.round(b.affectedVehicles)),
          stalledVehicles: Math.max(0, Math.round(b.stalledVehicles)),
          mode: b.mode || 'bus',
          cause: normalizeBottleneckCause(b.cause),
          lines: (b.topLines ?? [])
            .filter((l) => l && l.line)
            .slice(0, 4)
            .map((l) => ({
              line: l.line.trim(),
              mode: l.mode || resolveLineMode(l.line, b.mode === 'tram' ? 'tram' : 'bus'),
            })),
          deltaVsTypicalSec:
            typeof b.deltaVsTypicalSec === 'number' && Number.isFinite(b.deltaVsTypicalSec)
              ? Math.round(b.deltaVsTypicalSec)
              : undefined,
        });
      }

      // Fallback dla starszych zrzutów R2 bez pola bottlenecks: tylko potwierdzone
      // wielopojazdowe zatory i węzły (bez pojedynczych kursów na pętlach/zajezdniach).
      if (bottlenecks.length === 0) {
        const seenNames = new Set<string>();
        for (const a of anomalies) {
          if (!a.locationName || isDepotLabel(a.locationName)) continue;
          const norm = normalizePolish(a.locationName).trim();
          if (norm) seenNames.add(norm);
          const cause: BottleneckCause =
            a.kind === 'tram_stall'
              ? 'tram_stall'
              : a.kind === 'bus_congestion'
                ? 'bus_congestion'
                : a.mode === 'mixed'
                  ? 'mixed_congestion'
                  : typeof a.deltaVsNormalSec === 'number' && a.deltaVsNormalSec >= 180
                    ? 'above_normal'
                    : 'slow_segment';
          bottlenecks.push({
            id: a.id,
            label: a.locationName,
            lat: a.lat,
            lon: a.lon,
            delaySec: Math.max(0, Math.round(a.avgDelaySec)),
            isGain: false,
            affectedVehicles: Math.max(0, Math.round(a.affectedVehicles)),
            stalledVehicles: Math.max(0, Math.round(a.stalledVehicles)),
            mode: a.mode || 'bus',
            cause,
            lines: (a.lines ?? []).slice(0, 4).map((line) => ({
              line: line.trim(),
              mode: resolveLineMode(line, a.mode === 'tram' ? 'tram' : 'bus'),
            })),
            deltaVsTypicalSec:
              typeof a.deltaVsNormalSec === 'number' && Number.isFinite(a.deltaVsNormalSec)
                ? Math.round(a.deltaVsNormalSec)
                : undefined,
          });
        }

        const confirmedHubs = (freshLive.hubs ?? [])
          .filter(
            (h) =>
              h &&
              h.name &&
              !isDepotLabel(h.name) &&
              Number.isFinite(h.avgDelaySec) &&
              h.avgDelaySec >= 180 &&
              h.vehicleCount >= 2 &&
              h.delayedCount >= 2,
          )
          .slice()
          .sort(
            (a, b) =>
              (b.deltaVsTypicalSec ?? 0) - (a.deltaVsTypicalSec ?? 0) ||
              b.delayedCount - a.delayedCount ||
              b.avgDelaySec - a.avgDelaySec,
          );

        for (const h of confirmedHubs) {
          if (bottlenecks.length >= 6) break;
          const norm = normalizePolish(h.name).trim();
          if (norm && seenNames.has(norm)) continue;
          if (norm) seenNames.add(norm);
          const cause: BottleneckCause =
            typeof h.deltaVsTypicalSec === 'number' && h.deltaVsTypicalSec >= 180
              ? 'above_normal'
              : typeof h.typicalDelaySec === 'number' && h.typicalDelaySec >= 180
                ? 'chronic'
                : 'slow_segment';
          const lines = (h.topLines ?? []).slice(0, 4).map((line) => ({
            line: line.trim(),
            mode: resolveLineMode(line),
          }));
          const hasTram = lines.some((l) => l.mode === 'tram');
          const hasBus = lines.some((l) => isBusLikeMode(l.mode));
          bottlenecks.push({
            id: h.id,
            label: h.name,
            lat: h.lat,
            lon: h.lon,
            delaySec: Math.max(0, Math.round(h.avgDelaySec)),
            isGain: false,
            affectedVehicles: Math.max(0, Math.round(h.vehicleCount)),
            stalledVehicles: 0,
            mode: hasTram && hasBus ? 'mixed' : hasTram ? 'tram' : 'bus',
            cause,
            lines,
            deltaVsTypicalSec:
              typeof h.deltaVsTypicalSec === 'number' && Number.isFinite(h.deltaVsTypicalSec)
                ? Math.round(h.deltaVsTypicalSec)
                : undefined,
          });
        }
      }

      const weatherRaw = freshLive.weather;
      const weather =
        weatherRaw &&
        Number.isFinite(weatherRaw.tempC) &&
        Number.isFinite(weatherRaw.bufferMultiplier)
          ? {
              tempC: Math.round(weatherRaw.tempC),
              condition: weatherRaw.condition,
              bufferMultiplier: weatherRaw.bufferMultiplier,
            }
          : null;

      return {
        isLive: true,
        updatedAtMs: freshLive.updatedAtMs,
        currentHour,
        startHour,
        avgDelaySec,
        p90DelaySec,
        typicalDelaySec,
        onTimePct,
        activeVehicles: Math.max(0, Math.round(freshLive.activeVehicles)),
        modeAvgDelaySec: {
          tram: tramW > 0 ? Math.round(tramDelay / tramW) : null,
          bus: busW > 0 ? Math.round(busDelay / busW) : null,
        },
        trends,
        weather,
        hours,
        slowestLines,
        bottlenecks: bottlenecks.slice(0, 6),
        lineModes,
        anomalies,
      };
    }

    if (!hist) return null;

    // Fallback offline z Warstwy A: wybieramy bieżącą godzinę albo najbliższy dostępny slot.
    const populated = hours.filter((slot): slot is CityDelaySummaryHour => slot !== null);
    if (!populated.length) return null;
    const fallbackSlot =
      currentHourSlot ??
      populated.reduce((best, slot) =>
        Math.abs(slot.hour - currentHour) < Math.abs(best.hour - currentHour) ? slot : best,
      );
    const refHourKey = String(fallbackSlot.hour);
    const minSamples = Math.max(5, Number.isFinite(hist.minSamples) ? hist.minSamples : 5);

    let tramW = 0;
    let tramDelay = 0;
    let busW = 0;
    let busDelay = 0;
    const histLines: CityDelayLineRank[] = [];

    const lineModes: Record<string, string> = {};
    for (const [lineName, entry] of Object.entries(hist.lines)) {
      const mode = (entry.mode || 'bus').trim().toLowerCase();
      lineModes[lineName.trim().toUpperCase()] = mode;
      const bucket = entry?.buckets?.[dayType]?.[refHourKey];
      if (!bucket || bucket[0] < minSamples) continue;
      const samples = bucket[0];
      const avg = Math.max(0, Math.round(bucket[1]));
      const p90 = Math.max(avg, Math.round(bucket[2]));
      if (mode === 'tram') {
        tramW += samples;
        tramDelay += avg * samples;
      } else if (isBusLikeMode(mode)) {
        busW += samples;
        busDelay += avg * samples;
      }
      if (avg > 0) {
        histLines.push({
          line: lineName,
          mode,
          avgDelaySec: avg,
          p90DelaySec: p90,
          activeVehicles: 0,
          trend: 'stable',
        });
      }
    }

    histLines.sort((a, b) => b.avgDelaySec - a.avgDelaySec || b.p90DelaySec - a.p90DelaySec);

    const histBottlenecks: CityDelayBottleneck[] = [];
    for (const [id, hub] of Object.entries(hist.hubs ?? {})) {
      if (!hub?.name || isDepotLabel(hub.name)) continue;
      const bucket = hub?.buckets?.[dayType]?.[refHourKey];
      if (!bucket || bucket[0] < Math.max(minSamples, 10)) continue;
      const avg = Math.max(0, Math.round(bucket[1]));
      if (avg < 180) continue;
      histBottlenecks.push({
        id,
        label: hub.name,
        lat: hub.lat,
        lon: hub.lon,
        delaySec: avg,
        isGain: false,
        affectedVehicles: 0,
        stalledVehicles: 0,
        mode: 'bus',
        cause: 'chronic',
        lines: [],
      });
    }
    histBottlenecks.sort((a, b) => b.delaySec - a.delaySec);

    return {
      isLive: false,
      updatedAtMs: null,
      currentHour: fallbackSlot.hour,
      startHour,
      avgDelaySec: fallbackSlot.typicalDelaySec,
      p90DelaySec: fallbackSlot.p90DelaySec,
      typicalDelaySec: null,
      onTimePct: Math.max(0, Math.min(100, Math.round(100 - fallbackSlot.lateRatePct))),
      activeVehicles: 0,
      modeAvgDelaySec: {
        tram: tramW > 0 ? Math.round(tramDelay / tramW) : null,
        bus: busW > 0 ? Math.round(busDelay / busW) : null,
      },
      trends: { rising: 0, falling: 0, stable: 0 },
      weather: null,
      hours,
      slowestLines: histLines.slice(0, 5),
      bottlenecks: histBottlenecks.slice(0, 6),
      lineModes,
      anomalies: [],
    };
  } catch {
    return null;
  }
}

export interface TelemetryNewsSignals {
  updatedAtMs: number;
  weather: {
    tempC: number;
    condition: 'dry' | 'rain' | 'snow' | 'freezing';
    snowfallCm: number;
    updatedAtMs: number;
  } | null;
  railCarriers: Array<{
    agency: string;
    activeTrains: number;
    avgDelaySec: number;
    p90DelaySec: number;
    delayedRatio: number;
    cancelledCount: number;
    typicalDelaySec?: number;
  }>;
  railDisruptions: Array<{
    id: string;
    title: string;
    description?: string;
    severity: 'minor' | 'major' | 'blocking';
    carriers: string[];
    stations: string[];
    startedAtMs?: number;
  }>;
}

/** Synchroniczny odczyt świeżych sygnałów z Warstwy B pod zakładkę informacji pasażerskich. */
export function getCachedTelemetryNewsSignals(
  cityId: string,
  nowMs: number = Date.now(),
): TelemetryNewsSignals {
  try {
    const cleanCity = (cityId || '').trim();
    const cityLiveCandidate = cleanCity ? (cityLiveStates.get(cleanCity)?.data ?? null) : null;
    const cityLive =
      cityLiveCandidate &&
      isLayerBFresh(cityLiveCandidate.updatedAtMs, cityLiveCandidate.ttlSec, nowMs)
        ? cityLiveCandidate
        : null;
    const railLiveCandidate = railLiveState.data;
    const railLive =
      railLiveCandidate &&
      isLayerBFresh(railLiveCandidate.updatedAtMs, railLiveCandidate.ttlSec, nowMs)
        ? railLiveCandidate
        : null;

    const rawWeather = cityLive?.weather;
    const weather =
      rawWeather && Number.isFinite(rawWeather.tempC)
        ? {
            tempC: Math.round(rawWeather.tempC),
            condition: rawWeather.condition,
            snowfallCm:
              typeof rawWeather.snowfallCm === 'number' && Number.isFinite(rawWeather.snowfallCm)
                ? rawWeather.snowfallCm
                : 0,
            updatedAtMs: rawWeather.updatedAtMs ?? cityLive!.updatedAtMs,
          }
        : null;

    return {
      updatedAtMs: cityLive?.updatedAtMs ?? railLive?.updatedAtMs ?? nowMs,
      weather,
      railCarriers: railLive ? railLive.carriers.slice() : [],
      railDisruptions: railLive ? railLive.disruptions.slice() : [],
    };
  } catch {
    return {
      updatedAtMs: nowMs,
      weather: null,
      railCarriers: [],
      railDisruptions: [],
    };
  }
}

/** Synchroniczny odczyt bieżącej pogody miasta z Warstwy B pod model UT-Nowcast. */
export function getCachedCityWeather(
  cityId: string,
  nowMs: number = Date.now(),
): {
  tempC: number;
  condition: 'dry' | 'rain' | 'snow' | 'freezing';
  precipMm: number;
  snowfallCm: number;
} | null {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return null;
    const candidate = cityLiveStates.get(cleanCity)?.data ?? null;
    if (!candidate || !isLayerBFresh(candidate.updatedAtMs, candidate.ttlSec, nowMs)) return null;
    const w = candidate.weather;
    if (!w || !Number.isFinite(w.tempC)) return null;
    return {
      tempC: w.tempC,
      condition: w.condition,
      precipMm: typeof w.precipMm === 'number' && Number.isFinite(w.precipMm) ? w.precipMm : 0,
      snowfallCm:
        typeof w.snowfallCm === 'number' && Number.isFinite(w.snowfallCm) ? w.snowfallCm : 0,
    };
  } catch {
    return null;
  }
}

/** Twardy limit wieku zweryfikowanych objazdów (3h), żeby offline nie routował po starych zmianach. */
const VERIFIED_DETOURS_MAX_AGE_MS = 3 * 60 * 60_000;
const MIN_VERIFIED_DETOUR_CONFIRMATIONS = 3;
const MAX_VERIFIED_DETOUR_MAE_SEC = 180;
const MIN_VERIFIED_DETOUR_CONFIDENCE = 0.35;
const MIN_TEMP_LINE_HEADWAY_SEC = 120;
const MAX_TEMP_LINE_HEADWAY_SEC = 7200;

function isValidVerifiedDetour(v: unknown): v is VerifiedDetour {
  if (!isPlainObject(v)) return false;
  if (
    typeof v.id !== 'string' ||
    typeof v.alertId !== 'string' ||
    typeof v.line !== 'string' ||
    typeof v.mode !== 'string' ||
    typeof v.confirmations !== 'number'
  ) {
    return false;
  }
  if (
    v.change !== 'detour' &&
    v.change !== 'shortened' &&
    v.change !== 'stops_skipped' &&
    v.change !== 'cancelled'
  ) {
    return false;
  }
  if (v.confirmations < MIN_VERIFIED_DETOUR_CONFIRMATIONS) return false;
  if (typeof v.maeSec === 'number' && (!Number.isFinite(v.maeSec) || v.maeSec > MAX_VERIFIED_DETOUR_MAE_SEC)) {
    return false;
  }
  if (
    typeof v.confidence === 'number' &&
    (!Number.isFinite(v.confidence) || v.confidence < MIN_VERIFIED_DETOUR_CONFIDENCE)
  ) {
    return false;
  }
  return true;
}

function isValidVerifiedTemporaryLine(v: unknown): v is VerifiedTemporaryLine {
  if (!isPlainObject(v)) return false;
  if (
    typeof v.id !== 'string' ||
    typeof v.alertId !== 'string' ||
    typeof v.line !== 'string' ||
    typeof v.mode !== 'string' ||
    typeof v.confirmations !== 'number' ||
    typeof v.headwaySec !== 'number'
  ) {
    return false;
  }
  if (!Number.isFinite(v.confirmations) || v.confirmations < MIN_VERIFIED_DETOUR_CONFIRMATIONS) {
    return false;
  }
  if (
    !Number.isFinite(v.headwaySec) ||
    v.headwaySec < MIN_TEMP_LINE_HEADWAY_SEC ||
    v.headwaySec > MAX_TEMP_LINE_HEADWAY_SEC
  ) {
    return false;
  }
  return Array.isArray(v.stops) && v.stops.length >= 2;
}

function isLiveWindowFresh(updatedAtMs: number, nowMs: number): boolean {
  if (!Number.isFinite(updatedAtMs) || nowMs - updatedAtMs > VERIFIED_DETOURS_MAX_AGE_MS) {
    return false;
  }
  if (updatedAtMs - nowMs > 5 * 60_000) return false;
  return true;
}

/** Synchroniczny odczyt zweryfikowanych objazdów z Warstwy B pod kompilację sieci RAPTOR. */
export function getCachedVerifiedDetours(
  cityId: string,
  nowMs: number = Date.now(),
): VerifiedDetour[] {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return [];
    const live = cityLiveStates.get(cleanCity)?.data ?? null;
    if (!live || !Array.isArray(live.verifiedDetours) || live.verifiedDetours.length === 0) {
      return [];
    }
    if (!isLiveWindowFresh(live.updatedAtMs, nowMs)) return [];

    const out: VerifiedDetour[] = [];
    for (const raw of live.verifiedDetours) {
      if (!isValidVerifiedDetour(raw)) continue;
      if (typeof raw.validFromMs === 'number' && nowMs + 15 * 60_000 < raw.validFromMs) continue;
      if (typeof raw.validUntilMs === 'number' && nowMs > raw.validUntilMs) continue;
      out.push(raw);
    }
    return out;
  } catch {
    return [];
  }
}

/** Synchroniczny odczyt zweryfikowanych linii zastępczych z Warstwy B pod kompilację sieci RAPTOR. */
export function getCachedVerifiedTemporaryLines(
  cityId: string,
  nowMs: number = Date.now(),
): VerifiedTemporaryLine[] {
  try {
    const cleanCity = (cityId || '').trim();
    if (!cleanCity) return [];
    const live = cityLiveStates.get(cleanCity)?.data ?? null;
    if (
      !live ||
      !Array.isArray(live.verifiedTemporaryLines) ||
      live.verifiedTemporaryLines.length === 0
    ) {
      return [];
    }
    if (!isLiveWindowFresh(live.updatedAtMs, nowMs)) return [];

    const out: VerifiedTemporaryLine[] = [];
    for (const raw of live.verifiedTemporaryLines) {
      if (!isValidVerifiedTemporaryLine(raw)) continue;
      if (typeof raw.validFromMs === 'number' && nowMs + 15 * 60_000 < raw.validFromMs) continue;
      if (typeof raw.validUntilMs === 'number' && nowMs > raw.validUntilMs) continue;
      out.push(raw);
    }
    return out;
  } catch {
    return [];
  }
}

/** Deterministyczna sygnatura aktywnych objazdów i linii zastępczych do klucza cache'a sieci RAPTOR. */
export function getVerifiedDetoursSignature(
  cityId: string,
  nowMs: number = Date.now(),
): string {
  const detours = getCachedVerifiedDetours(cityId, nowMs);
  const tempLines = getCachedVerifiedTemporaryLines(cityId, nowMs);
  if (detours.length === 0 && tempLines.length === 0) return '';
  const parts: string[] = [];
  for (const d of detours) {
    parts.push(
      `d:${d.id}:${d.change}:${d.source ?? 'disruption'}:${d.deltaSec}:${d.stops?.length ?? 0}:${d.geometry?.length ?? 0}:${d.lastConfirmedMs}`,
    );
  }
  for (const t of tempLines) {
    parts.push(
      `t:${t.id}:${t.line}:${t.headwaySec}:${t.stops.length}:${t.lastObservedDepartureSec ?? -1}:${t.geometry?.length ?? 0}:${t.lastConfirmedMs}`,
    );
  }
  return parts.sort().join('|');
}

/** Wstrzykuje zweryfikowane objazdy i linie zastępcze do pamięci RAM (wyłącznie do testów jednostkowych). */
export function setVerifiedDetoursForTests(
  cityId: string,
  detours: VerifiedDetour[] | null,
  updatedAtMs: number = Date.now(),
  temporaryLines?: VerifiedTemporaryLine[],
): void {
  const cleanCity = (cityId || '').trim();
  if (!cleanCity) return;
  if (!detours && (!temporaryLines || temporaryLines.length === 0)) {
    cityLiveStates.delete(cleanCity);
    return;
  }
  const state = getCityLiveState(cleanCity);
  state.data = {
    schemaVersion: 1,
    city: cleanCity,
    updatedAtMs,
    ttlSec: 180,
    dayType: 'weekday',
    hour: 12,
    activeVehicles: 20,
    lines: [],
    hubs: [],
    anomalies: [],
    verifiedDetours: detours ?? [],
    verifiedTemporaryLines: temporaryLines ?? [],
  };
  state.fetchedAt = updatedAtMs;
}

/** Czyści wyłącznie pamięć RAM telemetrii R2 (do testów jednostkowych i symulacji restartu). */
export function resetDelayTelemetryForTests(): void {
  cityProfileStates.clear();
  cityLiveStates.clear();
  cityIndexCache.clear();
  intelMemo.clear();
  railProfileState = createLayerAState<R2RailDelayProfiles>();
  railLiveState = createLayerBState<R2RailLiveDelays>();
  railProfileIndexCache = null;
  railLiveIndexCache = null;
}
