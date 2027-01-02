// Silnik inferencji Kilometr Duga 0.1 na urządzeniu (Android/iOS/Web/Node, bez zależności natywnych).
// Szacuje bieżące opóźnienie tramwajów i autobusów bez nadajników GPS z 99 uniwersalnych cech
// przestrzenno-czasowych (topologia GTFS, pole ruchu live, wspólny korytarz, całka po trasie,
// pogoda, polskie święta i aktywne komunikaty) oraz zwraca skalibrowany przedział CQR [q10, q90].

import { normalizePolish, warsawNow } from '../../gtfs/geo';
import { UT_NOWCAST_WEIGHTS, type PackedTreeHead } from '../../data/utNowcastWeights';
import type { TrackedVehicle } from '../liveTracker';
import { MAX_SAMPLE_AGE_MS } from '../liveQuality';
import type { MpkNewsItem } from '../mpkNews';
import type { DayIndex } from './store';

interface NowcastWeatherInput {
  tempC: number;
  condition: 'dry' | 'rain' | 'snow' | 'freezing';
  precipMm?: number;
  snowfallCm?: number;
}

export interface NowcastContext {
  weather?: NowcastWeatherInput | null;
  announcements?: readonly MpkNewsItem[] | null;
  /** Wymusza użycie UT-Nowcast nawet dla bardzo małych sieci testowych (< 4 pojazdy). */
  forceMl?: boolean;
}

export interface UtNowcastPrediction {
  /** Punktowa estymacja bieżącego opóźnienia [s]. */
  delaySec: number;
  /** Dolny kwantyl po kalibracji CQR (10%) [s]. */
  q10Sec: number;
  /** Górny kwantyl po kalibracji CQR (90%) [s] (ochrona przesiadek). */
  q90Sec: number;
  /** Skalibrowana pewność precyzji ~ P(|błąd| <= 120 s) w zakresie [0, 1]. */
  confidence: number;
  /** Stosunek sygnału opóźnienia do szerokości przedziału CQR: delay / max(60, q90 - q10). */
  signalToNoise: number;
  /** Pewność samego faktu opóźnienia w [0, 1] (wysoka gdy q10 > 0 i wysokie SNR). */
  delayCertainty: number;
  /** Czy estymacja przekracza próg selektywny (wysoki winrate) do przesunięcia odjazdu. */
  shouldEmitDelay: boolean;
  /** Czy szerokość przedziału CQR mieści się w progu wysokiej precyzji (88,6% w <= 60 s). */
  isHighPrecision: boolean;
  /** Czy użyto rówieśników na tej samej linii i kierunku (Regime A vs Regime B). */
  hasSameLinePeers: boolean;
}

/**
 * Progi selektywnej predykcji dostrojone na 233 846 próbkach grudniowych (11 miast):
 * - dla alertów opóźnień (est >= 120 s, q10 >= 0 s, SNR >= 0.50): >90% trafnych alertów,
 * - dla wysokiej precyzji (confidence >= 0.92): 88,6% w <= 60 s (98,6% w ±2 min, MAE 31,4 s).
 */
const UT_NOWCAST_MIN_DELAY_SEC = 120;
const UT_NOWCAST_MIN_Q10_SEC = 0;
const UT_NOWCAST_MIN_SNR = 0.5;
const UT_NOWCAST_HIGH_PRECISION_CONF = 0.92;

export interface NowcastStoreLike {
  routes: ReadonlyMap<
    string,
    { route_type: number; route_short_name?: string; route_long_name?: string }
  >;
  stopTimes: ReadonlyMap<string, { stop_id: string; departure_sec: number; arrival_sec: number }[]>;
  stops?: ReadonlyMap<string, { stop_name: string; stop_lat?: number; stop_lon?: number }>;
  trips?: ReadonlyMap<
    string,
    { trip_id: string; trip_headsign?: string; direction_id?: number; brigade_id?: string }
  >;
}

// =============================================================================
// DEKODER BINARNYCH TABLIC DRZEW LIGHTGBM (ZERO ALOKACJI W PĘTLI INFERENCJI)
// =============================================================================

interface DecodedHead {
  nTrees: number;
  nodeOffsets: Uint32Array;
  leafOffsets: Uint32Array;
  features: Uint8Array;
  thresholds: Float32Array;
  left: Int16Array;
  right: Int16Array;
  leaves: Float32Array;
}

interface DecodedModel {
  median: DecodedHead;
  q10: DecodedHead;
  q90: DecodedHead;
}

const B64_LOOKUP = (() => {
  const lut = new Uint8Array(128);
  lut.fill(255);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) lut[chars.charCodeAt(i)] = i;
  return lut;
})();

function decodeBase64ToBytes(b64: string): Uint8Array {
  let len = b64.length;
  while (len > 0 && b64.charCodeAt(len - 1) === 61) len--; // '='
  const outLen = (len * 3) >> 2;
  const out = new Uint8Array(outLen);
  let oi = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < len; i++) {
    const code = b64.charCodeAt(i);
    const val = code < 128 ? B64_LOOKUP[code] : 255;
    if (val === 255) continue;
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[oi++] = (acc >>> bits) & 0xff;
    }
  }
  return oi === outLen ? out : out.subarray(0, oi);
}

function decodeTreeHead(head: PackedTreeHead): DecodedHead {
  const raw = decodeBase64ToBytes(head.b64);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const { nTrees, nNodes, nLeaves, leafScale } = head;

  let off = 0;
  const nodeOffsets = new Uint32Array(nTrees);
  for (let i = 0; i < nTrees; i++) {
    nodeOffsets[i] = view.getUint32(off, true);
    off += 4;
  }
  const leafOffsets = new Uint32Array(nTrees);
  for (let i = 0; i < nTrees; i++) {
    leafOffsets[i] = view.getUint32(off, true);
    off += 4;
  }
  const features = new Uint8Array(nNodes);
  features.set(raw.subarray(off, off + nNodes));
  off += nNodes;
  const pad = (4 - (off & 3)) & 3;
  off += pad;

  const thresholds = new Float32Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    thresholds[i] = view.getFloat32(off, true);
    off += 4;
  }
  const left = new Int16Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    left[i] = view.getInt16(off, true);
    off += 2;
  }
  const right = new Int16Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    right[i] = view.getInt16(off, true);
    off += 2;
  }
  const leaves = new Float32Array(nLeaves);
  for (let i = 0; i < nLeaves; i++) {
    leaves[i] = view.getInt16(off, true) * leafScale;
    off += 2;
  }
  return { nTrees, nodeOffsets, leafOffsets, features, thresholds, left, right, leaves };
}

let cachedModel: DecodedModel | null = null;

function getDecodedModel(): DecodedModel {
  if (!cachedModel) {
    cachedModel = {
      median: decodeTreeHead(UT_NOWCAST_WEIGHTS.heads.median),
      q10: decodeTreeHead(UT_NOWCAST_WEIGHTS.heads.q10),
      q90: decodeTreeHead(UT_NOWCAST_WEIGHTS.heads.q90),
    };
  }
  return cachedModel;
}

function evalHead(head: DecodedHead, x: Float32Array): number {
  const { nTrees, nodeOffsets, leafOffsets, features, thresholds, left, right, leaves } = head;
  let sum = 0;
  for (let t = 0; t < nTrees; t++) {
    const nb = nodeOffsets[t];
    let cur = 0;
    while (cur >= 0) {
      const idx = nb + cur;
      cur = x[features[idx]] <= thresholds[idx] ? left[idx] : right[idx];
    }
    sum += leaves[leafOffsets[t] + (-cur - 1)];
  }
  return sum;
}

// =============================================================================
// CECHY POCHODNE (14 INTERAKCJI FIZYCZNYCH, 1:1 Z train_mobile_champion.py)
// =============================================================================

const BASE_DIM = 85;
const TOTAL_DIM = 99;

function fillDerivedFeatures(x: Float32Array): void {
  const isTram = x[0];
  const ela = x[3] > 0 ? x[3] : 0;
  const maxDeg = x[14];
  const dens = x[11];
  const sdCnt = x[17];
  const sdAh = x[22];
  const sdBh = x[24];
  const sdRp = x[26];
  const psCnt = x[31];
  const corrRp = x[37];
  const sp15 = x[42];
  const pathRp = x[49];
  const cityM = x[52];
  const l2 = x[57];
  const l5 = x[58];
  const cityRp = x[60];
  const isFrz = x[77];
  const wSev = x[80];
  const annEm = x[81];

  const peerTrust = sdCnt / (sdCnt + 2.0);
  const corrTrust = psCnt / (psCnt + 3.0);
  const blendedRp =
    peerTrust * sdRp + (1.0 - peerTrust) * (corrTrust * corrRp + (1.0 - corrTrust) * pathRp);

  x[85] = sdRp - cityRp;
  x[86] = pathRp - cityRp;
  x[87] = corrRp - cityRp;
  x[88] = sp15 - cityM;
  x[89] = sdAh - sdBh;
  x[90] = wSev * (1.0 - isTram);
  x[91] = wSev * ela;
  x[92] = isFrz * isTram;
  x[93] = annEm * (ela > 1.0 ? ela : 1.0);
  x[94] = l5 * maxDeg;
  x[95] = l2 * dens;
  x[96] = peerTrust;
  x[97] = corrTrust;
  x[98] = blendedRp;
}

/**
 * Bezpośrednia ewaluacja surowego wektora 85 cech bazowych (używana również w teście
 * zgodności bit-for-bit Python <-> TypeScript).
 */
export function predictFromBaseFeatures(
  xBase85: ArrayLike<number>,
  hasSameLinePeers: boolean,
): UtNowcastPrediction {
  const buf = new Float32Array(TOTAL_DIM);
  for (let i = 0; i < BASE_DIM; i++) buf[i] = xBase85[i] ?? 0;
  fillDerivedFeatures(buf);
  return evaluateFeatureBuffer(buf, hasSameLinePeers);
}

function evaluateFeatureBuffer(buf: Float32Array, hasSameLinePeers: boolean): UtNowcastPrediction {
  const model = getDecodedModel();
  const cal = UT_NOWCAST_WEIGHTS.calibration;

  const med = evalHead(model.median, buf);
  const rawQ10 = Math.min(med - 15, evalHead(model.q10, buf));
  const rawQ90 = Math.max(med + 15, evalHead(model.q90, buf));
  const delta = hasSameLinePeers ? cal.cqr_delta_A : cal.cqr_delta_B;
  const q10 = rawQ10 - delta;
  const q90 = rawQ90 + delta;

  const widthSec = Math.max(60, q90 - q10);
  const width100 = Math.max(10, q90 - q10) / 100;
  const z = Math.max(
    -12,
    Math.min(
      12,
      cal.conf_logit_intercept +
        cal.conf_logit_width_per_100s * width100 +
        cal.conf_logit_has_same_line * (hasSameLinePeers ? 1 : 0),
    ),
  );
  const confidence = 1 / (1 + Math.exp(-z));
  const signalToNoise = med / widthSec;
  // Gładka pewność opóźnienia (0..1): uwzględnia dodatni dolny kwantyl CQR oraz SNR.
  const zDelay = Math.max(-10, Math.min(10, -1.35 + 4.2 * signalToNoise + 0.015 * q10));
  const delayCertainty = med > 0 ? 1 / (1 + Math.exp(-zDelay)) : 0;
  const shouldEmitDelay =
    Math.round(med) >= UT_NOWCAST_MIN_DELAY_SEC &&
    q10 >= UT_NOWCAST_MIN_Q10_SEC &&
    signalToNoise >= UT_NOWCAST_MIN_SNR;

  return {
    delaySec: med,
    q10Sec: q10,
    q90Sec: q90,
    confidence,
    signalToNoise,
    delayCertainty,
    shouldEmitDelay,
    isHighPrecision: confidence >= UT_NOWCAST_HIGH_PRECISION_CONF,
    hasSameLinePeers,
  };
}

// =============================================================================
// GEOMETRIA, KALENDARZ POLSKICH ŚWIĄT, POGODA I KOMUNIKATY (1:1 Z PYTHONEM)
// =============================================================================

const CELL_LAT = 0.016;
const CELL_LON = 0.026;
const DEG_TO_RAD = Math.PI / 180;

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

const EMERGENCY_RE =
  /awari|kolizj|wypadk|wykolej|zablokow|zatrzyman|brak przejazdu|utrudnien|pozar|interwencj|zerwani|uszkodzeni|blokad|wstrzyman|stoj[ae]/i;
const DETOUR_RE =
  /objazd|remont|prace|zamkniet|zmian[ay]?\s+tras|zawieszon|wylaczon|przebudow|roboty/i;
const ENDED_PREFIX_RE = /^\s*zakonczon[eo]\s*[-\u2013\u2014:]*\s*/i;

const movableHolidaysCache = new Map<number, Set<string>>();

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

function getHolidaysSet(year: number): Set<string> {
  const cached = movableHolidaysCache.get(year);
  if (cached) return cached;
  const s = new Set<string>();
  for (const mmdd of FIXED_PL_HOLIDAYS) s.add(`${year}-${mmdd}`);
  const easterMs = easterSundayUtcMs(year);
  for (const d of [0, 1, 49, 60]) {
    s.add(new Date(easterMs + d * 86_400_000).toISOString().slice(0, 10));
  }
  movableHolidaysCache.set(year, s);
  return s;
}

function isPolishHolidayDate(isoDate: string): boolean {
  const year = Number(isoDate.slice(0, 4));
  if (!Number.isFinite(year)) return false;
  return getHolidaysSet(year).has(isoDate);
}

function shiftIsoDate(year: number, month: number, day: number, deltaDays: number): string {
  return new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0)).toISOString().slice(0, 10);
}

function haversineApproxM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dlat = (lat2 - lat1) * 111_320;
  const dlon = (lon2 - lon1) * 111_320 * Math.cos(0.5 * (lat1 + lat2) * DEG_TO_RAD);
  return Math.hypot(dlat, dlon);
}

function bearingRad(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dlat = (lat2 - lat1) * 111_320;
  const dlon = (lon2 - lon1) * 111_320 * Math.cos(0.5 * (lat1 + lat2) * DEG_TO_RAD);
  if (Math.abs(dlat) < 1e-6 && Math.abs(dlon) < 1e-6) return 0;
  return Math.atan2(dlon, dlat);
}

function medianNum(vals: number[]): number {
  const n = vals.length;
  if (n === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const m = n >> 1;
  return (n & 1) === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function quantileNum(vals: number[], q: number): number {
  const n = vals.length;
  if (n === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const idx = Math.min(n - 1, Math.max(0, Math.round((n - 1) * q)));
  return s[idx];
}

function stdNum(vals: number[]): number {
  const n = vals.length;
  if (n < 2) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += vals[i];
  const mean = sum / n;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const d = vals[i] - mean;
    acc += d * d;
  }
  return Math.sqrt(acc / n);
}

function urbanModeForRouteType(routeType: number | undefined): 0 | 1 | null {
  if (routeType === 0 || routeType === 900) return 1; // tramwaj
  if (routeType === 3 || routeType === 11 || routeType === 700 || routeType === 800) return 0; // autobus/trolejbus
  return null;
}

function urbanModeForVehicleType(vtype: TrackedVehicle['type']): 0 | 1 | null {
  if (vtype === 'tram') return 1;
  if (vtype === 'bus' || vtype === 'trolleybus') return 0;
  return null;
}

// =============================================================================
// CACHE TOPOLOGII GTFS PER DAYINDEX (LICZONY RAZ NA ZAŁADOWANIE ROZKŁADU!)
// =============================================================================

interface PatternTopology {
  mode: 0 | 1;
  routeKey: string;
  dirKey: string;
  stopIds: string[];
  lats: Float64Array;
  lons: Float64Array;
  snorms: string[];
  degs: Uint16Array;
  bearings: Float64Array;
  lenKm: number;
  stopDensity: number;
  validCoords: boolean;
  /** Posortowane czasy startu kursów na tym wzorcu do szybkiego wyznaczania headway. */
  sortedStarts: Float64Array;
}

interface DayTopologyCache {
  hasCoords: boolean;
  centerLat: number;
  centerLon: number;
  p90RadiusKm: number;
  stopNormById: Map<string, string>;
  patterns: Map<string, PatternTopology>;
}

const topologyCache = new WeakMap<DayIndex, DayTopologyCache>();

function getOrBuildTopology(index: DayIndex, store: NowcastStoreLike): DayTopologyCache {
  const existing = topologyCache.get(index);
  if (existing) return existing;

  const stopNormById = new Map<string, string>();
  const stopCoordById = new Map<string, { lat: number; lon: number; norm: string }>();
  const allLats: number[] = [];
  const allLons: number[] = [];

  if (store.stops) {
    for (const [sid, st] of store.stops) {
      const norm = normalizePolish(st.stop_name || sid);
      stopNormById.set(sid, norm);
      if (
        typeof st.stop_lat === 'number' &&
        typeof st.stop_lon === 'number' &&
        Number.isFinite(st.stop_lat) &&
        Number.isFinite(st.stop_lon) &&
        (Math.abs(st.stop_lat) > 0.1 || Math.abs(st.stop_lon) > 0.1)
      ) {
        stopCoordById.set(sid, { lat: st.stop_lat, lon: st.stop_lon, norm });
        allLats.push(st.stop_lat);
        allLons.push(st.stop_lon);
      }
    }
  }

  const hasCoords = allLats.length >= 2;
  let centerLat = 52.0;
  let centerLon = 19.0;
  let p90RadiusKm = 10.0;
  if (hasCoords) {
    centerLat = medianNum(allLats);
    centerLon = medianNum(allLons);
    const dists = new Array<number>(allLats.length);
    for (let i = 0; i < allLats.length; i++) {
      dists[i] = haversineApproxM(centerLat, centerLon, allLats[i], allLons[i]) / 1000;
    }
    p90RadiusKm = Math.max(3.0, quantileNum(dists, 0.9));
  }

  // Stopien wezla: ile roznych linii miejskich obsluguje dany przystanek (po nazwie znormalizowanej).
  const routesAtStop = new Map<string, Set<string>>();
  for (const [, raw] of index.patterns) {
    const route = store.routes.get(raw.routeId);
    const mode = urbanModeForRouteType(route?.route_type);
    if (mode === null) continue;
    const rkey = `${mode}:${(route?.route_short_name || raw.routeId).trim().toUpperCase()}`;
    for (let i = 0; i < raw.stopSequence.length; i++) {
      const sn = stopNormById.get(raw.stopSequence[i]);
      if (!sn) continue;
      let set = routesAtStop.get(sn);
      if (!set) {
        set = new Set();
        routesAtStop.set(sn, set);
      }
      set.add(rkey);
    }
  }

  const patterns = new Map<string, PatternTopology>();
  for (const [pid, raw] of index.patterns) {
    const route = store.routes.get(raw.routeId);
    const mode = urbanModeForRouteType(route?.route_type);
    if (mode === null) continue;
    const routeKey = (route?.route_short_name || raw.routeId).trim().toUpperCase();
    const firstTrip = raw.trips[0];
    const tripMeta = firstTrip ? store.trips?.get(firstTrip.trip_id) : undefined;
    const did =
      tripMeta?.direction_id != null
        ? String(tripMeta.direction_id)
        : normalizePolish(tripMeta?.trip_headsign || firstTrip?.trip_headsign || '').slice(0, 24);
    const dirKey = `${routeKey}|${did}`;

    const seq = raw.stopSequence;
    const n = seq.length;
    const lats = new Float64Array(n);
    const lons = new Float64Array(n);
    const snorms = new Array<string>(n);
    const degs = new Uint16Array(n);
    const bearings = new Float64Array(n);

    let coordHits = 0;
    let lastLat = centerLat;
    let lastLon = centerLon;
    for (let i = 0; i < n; i++) {
      const c = stopCoordById.get(seq[i]);
      if (c) {
        lats[i] = c.lat;
        lons[i] = c.lon;
        snorms[i] = c.norm;
        lastLat = c.lat;
        lastLon = c.lon;
        coordHits++;
      } else {
        lats[i] = lastLat;
        lons[i] = lastLon;
        snorms[i] = stopNormById.get(seq[i]) ?? normalizePolish(seq[i]);
      }
      degs[i] = routesAtStop.get(snorms[i])?.size ?? 1;
    }

    let lenM = 0;
    for (let i = 0; i + 1 < n; i++) {
      lenM += haversineApproxM(lats[i], lons[i], lats[i + 1], lons[i + 1]);
      bearings[i] = bearingRad(lats[i], lons[i], lats[i + 1], lons[i + 1]);
    }
    if (n > 0) bearings[n - 1] = n >= 2 ? bearings[n - 2] : 0;

    const lenKm = Math.max(0.3, lenM / 1000);
    const starts: number[] = [];
    for (let i = 0; i < raw.trips.length; i++) {
      const tms = store.stopTimes.get(raw.trips[i].trip_id);
      if (tms && tms.length > 0) starts.push(tms[0].departure_sec);
    }
    starts.sort((a, b) => a - b);

    patterns.set(pid, {
      mode,
      routeKey,
      dirKey,
      stopIds: seq,
      lats,
      lons,
      snorms,
      degs,
      bearings,
      lenKm,
      stopDensity: n / lenKm,
      validCoords: coordHits >= 2,
      sortedStarts: Float64Array.from(starts),
    });
  }

  const built: DayTopologyCache = {
    hasCoords,
    centerLat,
    centerLon,
    p90RadiusKm,
    stopNormById,
    patterns,
  };
  topologyCache.set(index, built);
  return built;
}

// =============================================================================
// INDEKS CHWILOWEGO POLA RUCHU LIVE I ESTYMATOR BATCHOWY
// =============================================================================

interface LiveVehicleNode {
  tripId: string;
  route: string;
  dirKey: string;
  mode: 0 | 1;
  lat: number;
  lon: number;
  bearing: number;
  delay: number;
  tStart: number;
  elapsedMin: number;
  curStop: string;
  edge: string;
}

export interface LiveTrafficField {
  activeUrbanCount: number;
  nowSec: number;
  topology: DayTopologyCache;
  allVehicles: LiveVehicleNode[];
  byMode: [LiveVehicleNode[], LiveVehicleNode[]];
  byRoute: Map<string, LiveVehicleNode[]>;
  byStop: Map<string, LiveVehicleNode[]>;
  byEdge: Map<string, LiveVehicleNode[]>;
  grid: Map<number, LiveVehicleNode[]>;
  // Wstepnie policzone statystyki kalendarza, pogody i komunikatow (wspolne dla snapshotu).
  calFeatures: Float64Array;
  weatherAvail: number;
  tempC: number;
  isFreezing: number;
  precipMm: number;
  snowfallCm: number;
  weatherSeverity: number;
  annLineEmergency: Set<string>;
  annLineDetour: Set<string>;
  annCityEmergency3h: number;
  annCityDisruption24h: number;
  // Wstepnie policzone globalne statystyki per mode (0=bus, 1=tram).
  modeStats: [ModeGlobalStats, ModeGlobalStats];
  allMeanDelay: number;
}

interface ModeGlobalStats {
  count: number;
  mean: number;
  median: number;
  p75: number;
  p90: number;
  std: number;
  late2Frac: number;
  late5Frac: number;
  medianRate: number;
}

function gridKey(gx: number, gy: number): number {
  return (gx + 32768) * 65536 + (gy + 32768);
}

function computeCalendarArray(nowMs: number): Float64Array {
  const w = warsawNow(new Date(nowMs));
  const mm = String(w.month).padStart(2, '0');
  const dd = String(w.day).padStart(2, '0');
  const iso = `${w.year}-${mm}-${dd}`;
  const isHol = isPolishHolidayDate(iso);
  // warsawNow.weekday: 0=Nd, 1=Pn .. 6=Sb -> python weekday: 0=Pn .. 6=Nd
  const pyDow = (w.weekday + 6) % 7;
  const isSat = pyDow === 5 && !isHol ? 1 : 0;
  const isSunOrHol = pyDow === 6 || isHol ? 1 : 0;
  const isFri = pyDow === 4 && !isHol ? 1 : 0;

  const prevIso = shiftIsoDate(w.year, w.month, w.day, -1);
  const nextIso = shiftIsoDate(w.year, w.month, w.day, 1);
  const isBridge =
    !isHol &&
    pyDow < 5 &&
    (isPolishHolidayDate(prevIso) ||
      isPolishHolidayDate(nextIso) ||
      (w.month === 12 && w.day >= 22 && w.day <= 31))
      ? 1
      : 0;
  const isSummer = w.month === 7 || w.month === 8 ? 1 : 0;

  const hourFrac = w.sec / 3600;
  const hRad = (2 * Math.PI * hourFrac) / 24;
  const dowRad = (2 * Math.PI * pyDow) / 7;
  const mRad = (2 * Math.PI * (w.month - 1 + (w.day - 1) / 31)) / 12;

  return Float64Array.from([
    Math.sin(hRad),
    Math.cos(hRad),
    Math.sin(2 * hRad),
    Math.cos(2 * hRad),
    Math.sin(dowRad),
    Math.cos(dowRad),
    isSat,
    isSunOrHol,
    isFri,
    isHol ? 1 : 0,
    isBridge,
    isSummer,
    Math.sin(mRad),
    Math.cos(mRad),
  ]);
}

function classifyWeatherInput(w: NowcastWeatherInput | null | undefined): {
  avail: number;
  tempC: number;
  isFreezing: number;
  precipMm: number;
  snowfallCm: number;
  severity: number;
} {
  if (!w || !Number.isFinite(w.tempC)) {
    return { avail: 0, tempC: 10, isFreezing: 0, precipMm: 0, snowfallCm: 0, severity: 0 };
  }
  const tempC = w.tempC;
  const precipMm = typeof w.precipMm === 'number' && Number.isFinite(w.precipMm) ? Math.max(0, w.precipMm) : 0;
  const snowfallCm =
    typeof w.snowfallCm === 'number' && Number.isFinite(w.snowfallCm) ? Math.max(0, w.snowfallCm) : 0;
  let severity = 0;
  if (w.condition === 'freezing') severity = 3;
  else if (w.condition === 'snow') severity = 2;
  else if (w.condition === 'rain') severity = 1;
  return {
    avail: 1,
    tempC,
    isFreezing: tempC <= 0.5 ? 1 : 0,
    precipMm,
    snowfallCm,
    severity,
  };
}

function computeModeStats(list: LiveVehicleNode[]): ModeGlobalStats {
  const n = list.length;
  if (n === 0) {
    return { count: 0, mean: 0, median: 0, p75: 0, p90: 0, std: 0, late2Frac: 0, late5Frac: 0, medianRate: 0 };
  }
  const delays = new Array<number>(n);
  const rates = new Array<number>(n);
  let sum = 0;
  let late2 = 0;
  let late5 = 0;
  for (let i = 0; i < n; i++) {
    const d = list[i].delay;
    delays[i] = d;
    rates[i] = d / Math.max(5, list[i].elapsedMin);
    sum += d;
    if (d >= 120) late2++;
    if (d >= 300) late5++;
  }
  return {
    count: n,
    mean: sum / n,
    median: medianNum(delays),
    p75: quantileNum(delays, 0.75),
    p90: quantileNum(delays, 0.9),
    std: stdNum(delays),
    late2Frac: late2 / n,
    late5Frac: late5 / n,
    medianRate: medianNum(rates),
  };
}

/**
 * Buduje chwilowe pole ruchu live z aktualnych pojazdów GPS (wywoływane raz na snapshot).
 * Zwraca null, jeśli miasto nie ma wystarczającego kontekstu przestrzennego (< 4 pojazdy
 * lub brak współrzędnych przystanków), chyba że caller ustawił `forceMl: true`.
 */
export function buildLiveTrafficField(
  index: DayIndex,
  store: NowcastStoreLike,
  vehicles: readonly TrackedVehicle[],
  nowMs: number,
  nowSec: number,
  ctx?: NowcastContext,
): LiveTrafficField | null {
  const topology = getOrBuildTopology(index, store);
  if (!topology.hasCoords && !ctx?.forceMl) return null;

  // Mapuj tripId -> patternTopology zeby blyskawicznie wyznaczyc biezacy przystanek/krawedz pojazdu.
  const tripToPattern = new Map<string, PatternTopology>();
  for (const [pid, pat] of topology.patterns) {
    const raw = index.patterns.get(pid);
    if (!raw) continue;
    for (let i = 0; i < raw.trips.length; i++) {
      tripToPattern.set(raw.trips[i].trip_id, pat);
    }
  }

  const allVehicles: LiveVehicleNode[] = [];
  const byMode: [LiveVehicleNode[], LiveVehicleNode[]] = [[], []];
  const byRoute = new Map<string, LiveVehicleNode[]>();
  const byStop = new Map<string, LiveVehicleNode[]>();
  const byEdge = new Map<string, LiveVehicleNode[]>();
  const grid = new Map<number, LiveVehicleNode[]>();

  let allDelaySum = 0;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (
      nowMs - v.updatedAt > MAX_SAMPLE_AGE_MS ||
      v.updatedAt > nowMs ||
      v.delaySec == null ||
      !Number.isFinite(v.delaySec) ||
      v.vehicleId.includes(':')
    ) {
      continue;
    }
    const mode = urbanModeForVehicleType(v.type);
    if (mode === null) continue;
    if (!Number.isFinite(v.lat) || !Number.isFinite(v.lon)) continue;
    const delay = Math.max(-300, Math.min(3600, v.delaySec));
    const route = (v.line || '').trim().toUpperCase();
    if (!route) continue;

    let dirKey = `${route}|`;
    let tStart = nowSec - 600;
    let curStop = '';
    let edge = '';
    let bearing = typeof v.bearing === 'number' && Number.isFinite(v.bearing) ? v.bearing * DEG_TO_RAD : 0;

    if (v.matchedTripId) {
      const pat = tripToPattern.get(v.matchedTripId);
      const times = store.stopTimes.get(v.matchedTripId);
      if (pat) dirKey = pat.dirKey;
      if (times && times.length > 0) {
        tStart = times[0].departure_sec;
        const pos = nowSec - delay;
        let segIdx = 0;
        for (let j = 0; j + 1 < times.length; j++) {
          if (times[j].departure_sec <= pos) segIdx = j;
          else break;
        }
        const curSn = topology.stopNormById.get(times[segIdx].stop_id) ?? '';
        curStop = curSn;
        if (segIdx > 0) {
          const prevSn = topology.stopNormById.get(times[segIdx - 1].stop_id) ?? '';
          if (prevSn && curSn) edge = `${prevSn}>${curSn}`;
        }
        if (v.bearing == null && pat && segIdx < pat.bearings.length) {
          bearing = pat.bearings[segIdx];
        }
      }
    }

    const elapsedMin = Math.max(1, (nowSec - tStart) / 60);
    const node: LiveVehicleNode = {
      tripId: v.matchedTripId ?? v.vehicleId,
      route,
      dirKey,
      mode,
      lat: v.lat,
      lon: v.lon,
      bearing,
      delay,
      tStart,
      elapsedMin,
      curStop,
      edge,
    };

    allVehicles.push(node);
    allDelaySum += delay;
    byMode[mode].push(node);

    let rList = byRoute.get(route);
    if (!rList) {
      rList = [];
      byRoute.set(route, rList);
    }
    rList.push(node);

    if (curStop) {
      let sList = byStop.get(curStop);
      if (!sList) {
        sList = [];
        byStop.set(curStop, sList);
      }
      sList.push(node);
    }
    if (edge) {
      let eList = byEdge.get(edge);
      if (!eList) {
        eList = [];
        byEdge.set(edge, eList);
      }
      eList.push(node);
    }
    const gk = gridKey(Math.floor(v.lat / CELL_LAT), Math.floor(v.lon / CELL_LON));
    let gList = grid.get(gk);
    if (!gList) {
      gList = [];
      grid.set(gk, gList);
    }
    gList.push(node);
  }

  if (allVehicles.length < 4 && !ctx?.forceMl) return null;

  // Ekstrakcja cech komunikatow pasazerskich (scisle przyczynowa: pubDate <= nowMs).
  const annLineEmergency = new Set<string>();
  const annLineDetour = new Set<string>();
  let annCityEmergency3h = 0;
  let annCityDisruption24h = 0;

  if (ctx?.announcements && ctx.announcements.length > 0) {
    for (let i = 0; i < ctx.announcements.length; i++) {
      const item = ctx.announcements[i];
      const pub = item.pubDate;
      if (pub == null || pub > nowMs) continue;
      const ageMs = nowMs - pub;
      if (ageMs > 72 * 3600_000) continue;

      const alert = item.disruption;
      const rawTitle = (item.title || '').replace(ENDED_PREFIX_RE, '');
      const text = normalizePolish(`${rawTitle} ${(item.description || '').slice(0, 400)}`);
      const isEm =
        alert?.severity === 'blocking' ||
        alert?.severity === 'major' ||
        alert?.disruption_type === 'accident' ||
        alert?.disruption_type === 'infrastructure_failure' ||
        EMERGENCY_RE.test(text);
      const isDet = alert?.disruption_type === 'planned_works' || DETOUR_RE.test(text);
      if (!isEm && !isDet) continue;

      if (ageMs <= 24 * 3600_000) annCityDisruption24h++;
      if (ageMs <= 3 * 3600_000 && isEm) {
        annCityEmergency3h++;
        for (let k = 0; k < item.lines.length; k++) {
          const ln = item.lines[k].trim().toUpperCase();
          if (ln) annLineEmergency.add(ln);
        }
      }
      if (isDet) {
        for (let k = 0; k < item.lines.length; k++) {
          const ln = item.lines[k].trim().toUpperCase();
          if (ln) annLineDetour.add(ln);
        }
      }
    }
  }

  const wInfo = classifyWeatherInput(ctx?.weather);

  return {
    activeUrbanCount: allVehicles.length,
    nowSec,
    topology,
    allVehicles,
    byMode,
    byRoute,
    byStop,
    byEdge,
    grid,
    calFeatures: computeCalendarArray(nowMs),
    weatherAvail: wInfo.avail,
    tempC: wInfo.tempC,
    isFreezing: wInfo.isFreezing,
    precipMm: wInfo.precipMm,
    snowfallCm: wInfo.snowfallCm,
    weatherSeverity: wInfo.severity,
    annLineEmergency,
    annLineDetour,
    annCityEmergency3h: Math.min(30, annCityEmergency3h),
    annCityDisruption24h: Math.min(60, annCityDisruption24h),
    modeStats: [computeModeStats(byMode[0]), computeModeStats(byMode[1])],
    allMeanDelay: allVehicles.length > 0 ? allDelaySum / allVehicles.length : 0,
  };
}

function bisectRightTimes(
  times: readonly { arrival_sec: number; departure_sec: number }[],
  sec: number,
): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid].arrival_sec <= sec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lookupHeadwayMin(sortedStarts: Float64Array, tStart: number): number {
  const n = sortedStarts.length;
  if (n < 2) return 15;
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedStarts[mid] < tStart) lo = mid + 1;
    else hi = mid;
  }
  let best = Infinity;
  if (lo > 0) best = Math.min(best, (tStart - sortedStarts[lo - 1]) / 60);
  if (lo + 1 < n) best = Math.min(best, (sortedStarts[lo + 1] - tStart) / 60);
  if (!Number.isFinite(best) || best <= 0) return 15;
  return Math.min(60, Math.max(1, best));
}

// Wspoldzielony bufor roboczy (brak alokacji Float32Array dla kazdego kursu).
const sharedFeatBuf = new Float32Array(TOTAL_DIM);

/**
 * Przewiduje bieżące opóźnienie (i przedział CQR [q10, q90] + pewność) pojedynczego
 * kursu bez nadajnika GPS przy użyciu zbudowanego pola ruchu `field`.
 */
export function predictUntrackedTrip(
  field: LiveTrafficField,
  patternId: string,
  tripId: string,
  times: readonly { stop_id: string; departure_sec: number; arrival_sec: number }[],
): UtNowcastPrediction | null {
  const pat = field.topology.patterns.get(patternId);
  if (!pat || times.length < 2) return null;

  const sec = field.nowSec;
  const tStart = times[0].departure_sec;
  const tEnd = times[times.length - 1].arrival_sec;
  const durMin = Math.max(2, (tEnd - tStart) / 60);
  const elapsedMin = (sec - tStart) / 60;
  const remMin = (tEnd - sec) / 60;
  const isPreDep = sec < tStart + 60 ? 1 : 0;
  const schedProg = Math.max(-0.5, Math.min(1.0, (sec - tStart) / Math.max(60, tEnd - tStart)));

  const nStops = Math.min(times.length, pat.lats.length);
  const { lats, lons, snorms, degs, bearings } = pat;

  const virtualPosAt = (ts: number): [number, number, number, number, number] => {
    const si = bisectRightTimes(times, ts) - 1;
    if (si < 0) return [lats[0], lons[0], bearings[0], degs[0], 0];
    if (si >= nStops - 1) return [lats[nStops - 1], lons[nStops - 1], bearings[nStops - 1], degs[nStops - 1], nStops];
    const span = Math.max(1, times[si + 1].arrival_sec - times[si].arrival_sec);
    const fr = Math.max(0, Math.min(1, (ts - times[si].arrival_sec) / span));
    return [
      lats[si] + fr * (lats[si + 1] - lats[si]),
      lons[si] + fr * (lons[si + 1] - lons[si]),
      bearings[si],
      degs[si],
      si + 1,
    ];
  };

  const [uLat, uLon, uBearing, curDeg, stopsPassed] = virtualPosAt(sec);
  const tEffEnd = Math.max(tStart, Math.min(sec, tEnd));
  const wp0 = virtualPosAt(tStart + 0.25 * (tEffEnd - tStart));
  const wp1 = virtualPosAt(tStart + 0.5 * (tEffEnd - tStart));
  const wp2 = virtualPosAt(tStart + 0.75 * (tEffEnd - tStart));
  const wp3 = virtualPosAt(tEffEnd);
  const waypoints: [number, number, number][] = [
    [wp0[0], wp0[1], wp0[2]],
    [wp1[0], wp1[1], wp1[2]],
    [wp2[0], wp2[1], wp2[2]],
    [wp3[0], wp3[1], wp3[2]],
  ];

  const pastEnd = Math.max(1, Math.min(nStops, stopsPassed));
  let pastMaxDeg = 1;
  let pastDegSum = 0;
  for (let i = 0; i < pastEnd; i++) {
    if (degs[i] > pastMaxDeg) pastMaxDeg = degs[i];
    pastDegSum += degs[i];
  }
  const pastMeanDeg = pastDegSum / pastEnd;

  const { centerLat, centerLon, p90RadiusKm } = field.topology;
  const relDistCenter = haversineApproxM(uLat, uLon, centerLat, centerLon) / 1000 / p90RadiusKm;
  const isInbound = Math.cos(uBearing - bearingRad(uLat, uLon, centerLat, centerLon));
  const hwMin = lookupHeadwayMin(pat.sortedStarts, tStart);

  const uMode = pat.mode;
  const uRoute = pat.routeKey;
  const uDir = pat.dirKey;
  const elaPos = Math.max(1, elapsedMin);

  // Rodzina 5: globalny stan miasta dla danego trybu.
  const ms = field.modeStats[uMode];
  const cmRateProj = ms.medianRate * elaPos;

  // Rodzina 2: pojazdy tej samej linii (same_dir i opp_dir).
  const routeVehicles = field.byRoute.get(uRoute);
  let sdCnt = 0;
  let sdWDelay = 0;
  let sdMed = 0;
  let sdP90 = 0;
  let sdStd = 0;
  let sdAheadD = 0;
  let sdAheadGap = 60;
  let sdBehindD = 0;
  let sdBehindGap = 60;
  let sdRateProj = 0;
  let oppCnt = 0;
  let oppMed = 0;

  if (routeVehicles && routeVehicles.length > 0) {
    const sdDelays: number[] = [];
    const sdRates: number[] = [];
    const oppDelays: number[] = [];
    let wSum = 0;
    let wdSum = 0;
    let aheadGap = Infinity;
    let aheadD = 0;
    let behindGap = Infinity;
    let behindD = 0;

    for (let i = 0; i < routeVehicles.length; i++) {
      const v = routeVehicles[i];
      if (v.tripId === tripId) continue;
      if (v.dirKey === uDir) {
        sdDelays.push(v.delay);
        sdRates.push(v.delay / Math.max(5, v.elapsedMin));
        const dts = (tStart - v.tStart) / 60;
        const w = Math.exp(-Math.abs(dts) / 18);
        wSum += w;
        wdSum += w * v.delay;
        if (dts > 0.2 && dts < aheadGap) {
          aheadGap = dts;
          aheadD = v.delay;
        } else if (dts < -0.2 && -dts < behindGap) {
          behindGap = -dts;
          behindD = v.delay;
        }
      } else {
        oppDelays.push(v.delay);
      }
    }
    sdCnt = sdDelays.length;
    if (sdCnt > 0) {
      sdWDelay = wdSum / Math.max(1e-6, wSum);
      sdMed = medianNum(sdDelays);
      sdP90 = quantileNum(sdDelays, 0.9);
      sdStd = stdNum(sdDelays);
      sdAheadD = Number.isFinite(aheadGap) ? aheadD : sdWDelay;
      sdAheadGap = Number.isFinite(aheadGap) ? Math.min(90, aheadGap) : 45;
      sdBehindD = Number.isFinite(behindGap) ? behindD : sdWDelay;
      sdBehindGap = Number.isFinite(behindGap) ? Math.min(90, behindGap) : 45;
      sdRateProj = medianNum(sdRates) * elaPos;
    }
    oppCnt = oppDelays.length;
    if (oppCnt > 0) oppMed = medianNum(oppDelays);
  }

  // Rodzina 3: wspolny korytarz i przebyte przystanki INNYCH linii.
  let peSum = 0;
  let peCnt = 0;
  const seenEdges = new Set<string>();
  for (let i = 0; i + 1 < pastEnd; i++) {
    const e = `${snorms[i]}>${snorms[i + 1]}`;
    if (seenEdges.has(e)) continue;
    seenEdges.add(e);
    const onE = field.byEdge.get(e);
    if (!onE) continue;
    for (let j = 0; j < onE.length; j++) {
      const v = onE[j];
      if (v.route !== uRoute && v.mode === uMode && v.tripId !== tripId) {
        peSum += v.delay;
        peCnt++;
      }
    }
  }
  const peMean = peCnt > 0 ? peSum / peCnt : 0;

  const psSameD: number[] = [];
  const corrRates: number[] = [];
  let psSameWSum = 0;
  let psSameWD = 0;
  let psMax = 0;
  let psAllSum = 0;
  let psAllCnt = 0;
  const seenStops = new Set<string>();
  for (let i = pastEnd - 1; i >= 0; i--) {
    const sn = snorms[i];
    if (seenStops.has(sn)) continue;
    seenStops.add(sn);
    const onS = field.byStop.get(sn);
    if (!onS) continue;
    const dec = Math.exp(-(pastEnd - 1 - i) / 5);
    for (let j = 0; j < onS.length; j++) {
      const v = onS[j];
      if (v.route === uRoute || v.tripId === tripId) continue;
      psAllSum += v.delay;
      psAllCnt++;
      if (v.mode === uMode) {
        psSameD.push(v.delay);
        if (psSameD.length === 1 || v.delay > psMax) psMax = v.delay;
        psSameWSum += dec;
        psSameWD += dec * v.delay;
        corrRates.push(v.delay / Math.max(5, v.elapsedMin));
      }
    }
  }
  const psCnt = psSameD.length;
  const psRecD = psSameWSum > 0 ? psSameWD / psSameWSum : 0;
  const psP90 = psCnt > 0 ? quantileNum(psSameD, 0.9) : 0;
  const psAllMean = psAllCnt > 0 ? psAllSum / psAllCnt : 0;
  const corrRateProj = corrRates.length > 0 ? medianNum(corrRates) * elaPos : 0;

  let ahSum = 0;
  let ahCnt = 0;
  const ahEnd = Math.min(nStops, pastEnd + 4);
  for (let i = pastEnd; i < ahEnd; i++) {
    const onS = field.byStop.get(snorms[i]);
    if (!onS) continue;
    for (let j = 0; j < onS.length; j++) {
      const v = onS[j];
      if (v.route !== uRoute && v.mode === uMode && v.tripId !== tripId) {
        ahSum += v.delay;
        ahCnt++;
      }
    }
  }
  const ahDelay = ahCnt > 0 ? ahSum / ahCnt : 0;

  // Rodzina 4: wieloskalowe pole przestrzenno-kierunkowe i calka po trasie.
  let sp500Sum = 0;
  let sp500Cnt = 0;
  let sp500AlSum = 0;
  let sp500AlCnt = 0;
  let sp1500Cnt = 0;
  let sp1500W = 0;
  let sp1500WD = 0;
  let sp1500AlCnt = 0;
  let sp1500AlW = 0;
  let sp1500AlWD = 0;
  let sp1500XmW = 0;
  let sp1500XmWD = 0;
  let sp3500W = 0;
  let sp3500WD = 0;

  const ugx = Math.floor(uLat / CELL_LAT);
  const ugy = Math.floor(uLon / CELL_LON);
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      const cell = field.grid.get(gridKey(ugx + dx, ugy + dy));
      if (!cell) continue;
      for (let j = 0; j < cell.length; j++) {
        const v = cell[j];
        if (v.tripId === tripId) continue;
        const dm = haversineApproxM(uLat, uLon, v.lat, v.lon);
        if (dm > 3500) continue;
        const iv = 1 / (dm + 150);
        if (v.mode === uMode) {
          sp3500W += iv;
          sp3500WD += iv * v.delay;
          if (dm <= 1500) {
            sp1500Cnt++;
            sp1500W += iv;
            sp1500WD += iv * v.delay;
            const aligned = Math.cos(v.bearing - uBearing) > 0.5;
            if (aligned) {
              sp1500AlCnt++;
              sp1500AlW += iv;
              sp1500AlWD += iv * v.delay;
            }
            if (dm <= 500) {
              sp500Cnt++;
              sp500Sum += v.delay;
              if (aligned) {
                sp500AlCnt++;
                sp500AlSum += v.delay;
              }
            }
          }
        } else if (dm <= 1500) {
          sp1500XmW += iv;
          sp1500XmWD += iv * v.delay;
        }
      }
    }
  }

  const sp500Delay = sp500Cnt > 0 ? sp500Sum / sp500Cnt : 0;
  const sp500AlDelay = sp500AlCnt > 0 ? sp500AlSum / sp500AlCnt : sp500Delay;
  const sp1500Idw = sp1500W > 0 ? sp1500WD / sp1500W : 0;
  const sp1500AlDelay = sp1500AlW > 0 ? sp1500AlWD / sp1500AlW : 0;
  const sp1500XmDelay = sp1500XmW > 0 ? sp1500XmWD / sp1500XmW : 0;
  const sp3500Idw = sp3500W > 0 ? sp3500WD / sp3500W : 0;

  let wpRateSum = 0;
  let wpRateCnt = 0;
  let pathMaxD = -Infinity;
  let spMidD = sp1500Idw;

  for (let wi = 0; wi < 4; wi++) {
    const [wl, wlo, wb] = waypoints[wi];
    const wgx = Math.floor(wl / CELL_LAT);
    const wgy = Math.floor(wlo / CELL_LON);
    let ww = 0;
    let wwd = 0;
    let wwr = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cell = field.grid.get(gridKey(wgx + dx, wgy + dy));
        if (!cell) continue;
        for (let j = 0; j < cell.length; j++) {
          const v = cell[j];
          if (v.mode !== uMode || v.tripId === tripId) continue;
          const dm = haversineApproxM(wl, wlo, v.lat, v.lon);
          if (dm <= 1200) {
            const ab = Math.cos(v.bearing - wb) > 0.4 ? 1.4 : 0.85;
            const iv = ab / (dm + 150);
            ww += iv;
            wwd += iv * v.delay;
            wwr += iv * (v.delay / Math.max(5, v.elapsedMin));
          }
        }
      }
    }
    if (ww > 0) {
      const locD = wwd / ww;
      wpRateSum += wwr / ww;
      wpRateCnt++;
      if (locD > pathMaxD) pathMaxD = locD;
      if (wi === 1) spMidD = locD;
    }
  }
  const pathIntProj = wpRateCnt > 0 ? (wpRateSum / wpRateCnt) * elaPos : cmRateProj;
  const pathMaxLocal = Number.isFinite(pathMaxD) ? pathMaxD : sp1500Idw;

  let origW = 0;
  let origWD = 0;
  const ogx = Math.floor(lats[0] / CELL_LAT);
  const ogy = Math.floor(lons[0] / CELL_LON);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const cell = field.grid.get(gridKey(ogx + dx, ogy + dy));
      if (!cell) continue;
      for (let j = 0; j < cell.length; j++) {
        const v = cell[j];
        if (v.mode !== uMode || v.tripId === tripId) continue;
        const dm = haversineApproxM(lats[0], lons[0], v.lat, v.lon);
        if (dm <= 1000) {
          const iv = 1 / (dm + 150);
          origW += iv;
          origWD += iv * v.delay;
        }
      }
    }
  }
  const spOrigD = origW > 0 ? origWD / origW : sp1500Idw;

  // Wypelnij 85 bazowych cech w dokladnej kolejnosci FEATURE_NAMES.
  const x = sharedFeatBuf;
  x[0] = uMode;
  x[1] = isPreDep;
  x[2] = schedProg;
  x[3] = elapsedMin;
  x[4] = remMin;
  x[5] = durMin;
  x[6] = nStops;
  x[7] = stopsPassed;
  x[8] = hwMin;
  x[9] = pat.lenKm;
  x[10] = Math.min(80, pat.lenKm / (durMin / 60));
  x[11] = pat.stopDensity;
  x[12] = relDistCenter;
  x[13] = curDeg;
  x[14] = pastMaxDeg;
  x[15] = pastMeanDeg;
  x[16] = isInbound;
  // 2. Ta sama linia
  x[17] = sdCnt;
  x[18] = sdWDelay;
  x[19] = sdMed;
  x[20] = sdP90;
  x[21] = sdStd;
  x[22] = sdAheadD;
  x[23] = sdAheadGap;
  x[24] = sdBehindD;
  x[25] = sdBehindGap;
  x[26] = sdRateProj;
  x[27] = oppCnt;
  x[28] = oppMed;
  // 3. Wspolny korytarz
  x[29] = peCnt;
  x[30] = peMean;
  x[31] = psCnt;
  x[32] = psRecD;
  x[33] = psP90;
  x[34] = psMax;
  x[35] = psAllMean;
  x[36] = ahDelay;
  x[37] = corrRateProj;
  // 4. Pole przestrzenne i calka po trasie
  x[38] = sp500Cnt;
  x[39] = sp500Delay;
  x[40] = sp500AlDelay;
  x[41] = sp1500Cnt;
  x[42] = sp1500Idw;
  x[43] = sp1500AlCnt;
  x[44] = sp1500AlDelay;
  x[45] = sp1500XmDelay;
  x[46] = sp3500Idw;
  x[47] = spMidD;
  x[48] = spOrigD;
  x[49] = pathIntProj;
  x[50] = pathMaxLocal;
  // 5. Stan miasta
  x[51] = ms.count;
  x[52] = ms.mean;
  x[53] = ms.median;
  x[54] = ms.p75;
  x[55] = ms.p90;
  x[56] = ms.std;
  x[57] = ms.late2Frac;
  x[58] = ms.late5Frac;
  x[59] = field.allMeanDelay;
  x[60] = cmRateProj;
  // 6. Czas i kalendarz swiat
  for (let i = 0; i < 14; i++) x[61 + i] = field.calFeatures[i];
  // 7. Pogoda
  x[75] = field.weatherAvail;
  x[76] = field.tempC;
  x[77] = field.isFreezing;
  x[78] = field.precipMm;
  x[79] = field.snowfallCm;
  x[80] = field.weatherSeverity;
  // 8. Komunikaty pasazerskie
  x[81] = field.annLineEmergency.has(uRoute) ? 1 : 0;
  x[82] = field.annLineDetour.has(uRoute) ? 1 : 0;
  x[83] = field.annCityEmergency3h;
  x[84] = field.annCityDisruption24h;

  fillDerivedFeatures(x);
  return evaluateFeatureBuffer(x, sdCnt >= 1);
}
