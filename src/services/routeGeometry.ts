// Geometria przebiegu trasy do narysowania na mapie.
//
// RAPTOR zna tylko przystanki kursu, a mapa potrzebuje realnego przebiegu
// po torach, drogach, buspasach i chodnikach. Dlatego:
//  1. budujemy model trasy natychmiast (prostymi odcinkami między przystankami),
//     żeby ekran nie czekał na kafelki ani sieć,
//  2. w tle wyznaczamy geometrię lokalnie w silniku Rust z kafelków MVT
//     (dla kolei najpierw tniemy oficjalny shape PLK z bazy polska.db,
//     a tramwaj, metro i kolej bez shape idą wyłącznie po szynach;
//     autobusy i trolejbusy idą lokalnie po drogach i buspasach z Viterbi,
//     a OSRM jest tylko awaryjnym fallbackiem z twardą filtracją objazdów i pętli),
//  3. wynik trzymamy w cache, więc drugie otwarcie mapy jest natychmiastowe
//     i działa offline.

import { OSRM_BASE_URL } from '../config';
import { routeBikeLocal, routeFootLocal, routeTransitLocal, routeWheelchairLocal } from './footRouter';
import { kvGet, kvSet } from './storage';
import { mapLineColor, resolveLineBadgeIdentity } from './lineIdentity';
import { inferRailAgency, railBadgeLine } from './railIdentity';
import { shortDistanceMeters, timeStringToSeconds } from '../gtfs/geo';
import { putCacheRecord, selectEvictions, type GeometryCacheRecord } from './geometryEviction';
import type { Connection, Leg } from '../types/models';
import type { MapLeg, MapRoute, MapStop, MapStopRole } from '../map/types';
import { isFareBoundary } from '../gtfs/fareBoundary';
const CACHE_KEY = 'kilometr.map_geometry.v4';
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 60;
const PINS_KEY = 'kilometr.map_geometry.pins.v4';
/** Ile tras trzymamy przypiętych. Powyżej tego najstarsze wypadają. */
const PINS_MAX = 40;
/** Awaryjny fallback OSRM jest wolny przy dużej liczbie waypointów, dzielimy go na porcje. */
const WAYPOINTS_PER_REQUEST = 20;
const REQUEST_TIMEOUT_MS = 8000;

/** Rozdziela cache dróg autobusowych, chodników, rowerów i sieci szynowych. */
type RouteProfile = 'bus' | 'tram' | 'subway' | 'rail' | 'foot' | 'bike' | 'wheelchair';

/** Tylko kolejka linowa zostaje przy prostej linii między stacjami. */
function isApproxOnlyLeg(leg: MapLeg): boolean {
  return leg.mode === 'cable';
}

function legProfile(leg: MapLeg): RouteProfile {
  if (leg.mode === 'train') return 'rail';
  if (leg.mode === 'tram') return 'tram';
  if (leg.mode === 'subway') return 'subway';
  if (leg.mode === 'walk') return leg.wheelchairPath ? 'wheelchair' : 'foot';
  if (leg.mode === 'bike') return 'bike';
  return 'bus';
}

export type Coord = [number, number];

interface CacheEntry {
  k: string;
  ts: number;
  c: Coord[];
}

// ─── Model trasy ───────────────────────────────────────────────────────────

function legStops(leg: Leg): MapStop[] {
  const stops: MapStop[] = [];
  const push = (lat?: number, lon?: number, extra?: Partial<MapStop>) => {
    if (lat == null || lon == null) return;
    stops.push({
      id: `${leg.id}#${stops.length}`,
      legId: leg.id,
      lat,
      lon,
      name: '',
      seq: stops.length,
      role: 'intermediate' as MapStopRole,
      ...extra,
    });
  };

  if (leg.mode === 'walk') {
    push(leg.fromLat, leg.fromLon, { name: leg.fromStop, role: 'walk' });
    push(leg.toLat, leg.toLon, { name: leg.toStop, role: 'walk' });
    return stops;
  }

  const boarded = leg.intermediateStops?.[0];
  const alighted = leg.intermediateStops?.[leg.intermediateStops.length - 1];
  // Bez sekwencji z GTFS zostajemy na końcach nogi (działa też dla kursów
  // spoza wycinka, gdzie intermediateStops bywa puste).
  // Sekwencje końców służą do odróżnienia "to jest board/alight" od
  // "linia pętlowa wraca na ten sam przystanek w połowie trasy".
  const boardSeq = typeof boarded?.seq === 'number' ? boarded.seq : null;
  const alightSeq = typeof alighted?.seq === 'number' ? alighted.seq : null;
  push(leg.fromLat, leg.fromLon, {
    name: leg.fromStop,
    role: 'board',
    arriveSec: boarded?.arriveSec,
  });
  for (const s of leg.intermediateStops ?? []) {
    if (isFareBoundary(s.name)) continue;
    if (s.lat == null || s.lon == null) continue;
    // Z seq: końcówki kursu wycinamy po seq, stops linii pętlowe zostają.
    // Bez seq (starsze cache z backupu): twardy dedupe współrzędnymi jak kiedyś.
    if (boardSeq != null && s.seq === boardSeq) continue;
    if (alightSeq != null && s.seq === alightSeq) continue;
    if (boardSeq == null && s.lat === leg.fromLat && s.lon === leg.fromLon) continue;
    if (alightSeq == null && s.lat === leg.toLat && s.lon === leg.toLon) continue;
    stops.push({
      id: `${leg.id}#${stops.length}`,
      legId: leg.id,
      lat: s.lat,
      lon: s.lon,
      name: s.name,
      seq: s.seq,
      role: 'intermediate',
      arriveSec: s.arriveSec,
      departSec: s.departSec,
    });
  }
  push(leg.toLat, leg.toLon, {
    name: leg.toStop,
    role: 'alight',
    arriveSec: alighted?.arriveSec ?? timeStringToSeconds(leg.arriveAt),
  });
  return stops;
}

function legToMapLeg(leg: Leg): MapLeg {
  const identity = resolveLineBadgeIdentity({
    mode: leg.mode,
    line: railBadgeLine(leg),
    cityId: leg.cityId,
    compact: true,
    railColorOverride: leg.railColor,
    bikeColorOverride: leg.bikeSystemColor,
    railAgencyOverride: inferRailAgency(leg, leg.cityId),
  });
  const stops = legStops(leg);
  return {
    id: leg.id,
    cityId: leg.cityId,
    wheelchairPath: leg.wheelchairPath,
    geometry: leg.geometry,
    mode: leg.mode,
    line: leg.line,
    direction: leg.direction,
    color: leg.mode === 'walk' ? '#BFC9C5' : mapLineColor(identity.bg),
    badgeBg: leg.mode === 'walk' ? undefined : identity.bg,
    badgeFg: leg.mode === 'walk' ? undefined : identity.fg,
    badgeLine: leg.mode === 'walk' ? undefined : identity.normalizedLine,
    railAgency: identity.railAgency,
    fromStop: leg.fromStop,
    toStop: leg.toStop,
    departAt: leg.departAt,
    arriveAt: leg.arriveAt,
    stopsCount: leg.stopsCount,
    walkM: leg.walkM,
    live: leg.live,
    tripId: leg.tripId,
    platformCode: leg.platformCode,
    trackCode: leg.trackCode,
    fromEntrance: leg.fromEntrance,
    toEntrance: leg.toEntrance,
    detour: leg.detour,
    stops,
    approx: !leg.geometry,
  };
}

/** Wspólna lista punktów nogi - to ona idzie do OSRM jako waypointy. */
function legWaypoints(leg: MapLeg): Coord[] {
  return leg.stops.map((s) => [s.lat, s.lon] as Coord);
}

export function buildMapRoute(connection: Connection): MapRoute {
  const hasMultipleLegs = connection.legs.length > 1;
  const filteredLegs = hasMultipleLegs
    ? connection.legs.filter(
        (leg) =>
          !(
            leg.mode === 'walk' &&
            (leg.walkM ?? 0) <= 0 &&
            (leg.departAt === leg.arriveAt || leg.fromStop === leg.toStop)
          ),
      )
    : connection.legs;
  const effectiveLegs = filteredLegs.length > 0 ? filteredLegs : connection.legs;
  const legs = effectiveLegs.map(legToMapLeg);
  const geometry = legs.some((l) => l.approx) ? 'approx' : 'osrm';
  return {
    id: connection.id,
    fromTitle: connection.fromTitle,
    toTitle: connection.toTitle,
    departAt: connection.departAt,
    arriveAt: connection.arriveAt,
    durationMin: connection.durationMin,
    legs,
    geometry,
  };
}

// ─── Geometria z OSRM ──────────────────────────────────────────────────────

function waypointKey(coords: Coord[]): string {
  // 5 m ≈ 4–5 miejsc po przecinku - tyle wystarczy, żeby klucz był stabilny.
  return coords.map(([lat, lon]) => `${lat.toFixed(4)},${lon.toFixed(4)}`).join(';');
}

let cacheLoaded: Promise<Map<string, GeometryCacheRecord>> | null = null;
let pinnedKeys: Set<string> | null = null;

/**
 * Klucze przypięte: geometria tras, które użytkownik faktycznie otworzył albo
 * wyszukał. LRU jej nie wywala, więc ostatnie trasy działają offline nawet po
 * przewertowaniu kilkudziesięciu innych. Bez tego limit 60 wpisów wyrzucał
 * trasę, do której ktoś wraca codziennie, na rzecz jednorazowych.
 */
async function readPins(): Promise<Set<string>> {
  if (pinnedKeys) return pinnedKeys;
  const out = new Set<string>();
  try {
    const raw = await kvGet(PINS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) for (const k of parsed) if (typeof k === 'string') out.add(k);
    }
  } catch (err) {
    console.warn('[routeGeometry] pins read failed:', err);
  }
  pinnedKeys = out;
  return out;
}

async function pinKey(key: string): Promise<void> {
  const pins = await readPins();
  if (pins.has(key)) return;
  pins.add(key);
  // Sufit na przypięte: gdyby rósł bez końca, cache przestałby się mieścić.
  const arr = Array.from(pins);
  if (arr.length > PINS_MAX) {
    for (const k of arr.slice(0, arr.length - PINS_MAX)) pins.delete(k);
  }
  try {
    await kvSet(PINS_KEY, JSON.stringify(Array.from(pins)));
  } catch {
    // best-effort
  }
}

async function readCache(): Promise<Map<string, GeometryCacheRecord>> {
  if (!cacheLoaded) {
    cacheLoaded = (async () => {
      const out = new Map<string, GeometryCacheRecord>();
      try {
        const raw = await kvGet(CACHE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as CacheEntry[];
          const now = Date.now();
          for (const e of Array.isArray(parsed) ? parsed : []) {
            if (e && typeof e.k === 'string' && Array.isArray(e.c) && now - e.ts < CACHE_TTL_MS) {
              out.set(e.k, { c: e.c as Coord[], ts: e.ts });
            }
          }
        }
      } catch (err) {
        console.warn('[routeGeometry] cache read failed:', err);
      }
      return out;
    })();
  }
  return cacheLoaded;
}

let cacheFlushTimer: ReturnType<typeof setTimeout> | null = null;
let cacheToFlush: Map<string, GeometryCacheRecord> | null = null;

function scheduleCacheFlush(cache: Map<string, GeometryCacheRecord>): void {
  cacheToFlush = cache;
  if (cacheFlushTimer !== null) return;
  // Zbieramy sąsiednie nogi tej samej trasy do jednej serializacji JSON zamiast pisać MB na każdą nogę.
  cacheFlushTimer = setTimeout(() => {
    cacheFlushTimer = null;
    const target = cacheToFlush;
    cacheToFlush = null;
    if (!target) return;
    const entries: CacheEntry[] = Array.from(target, ([k, v]) => ({
      k,
      c: v.c,
      ts: v.ts,
    }));
    void kvSet(CACHE_KEY, JSON.stringify(entries));
  }, 250);
}

/**
 * Które klucze wypadają przy przekroczeniu limitu. Wydzielone do
 * geometryEviction.ts, bo tam da się to przetestować bez react-native.
 */
async function writeCache(key: string, coords: Coord[]): Promise<void> {
  const cache = await readCache();
  putCacheRecord(cache, key, coords, Date.now());
  if (cache.size > CACHE_MAX_ENTRIES) {
    const pins = await readPins();
    for (const k of selectEvictions(Array.from(cache.keys()), pins, CACHE_MAX_ENTRIES)) {
      cache.delete(k);
    }
  }
  scheduleCacheFlush(cache);
}

/**
 * Rozgrzewa geometrię całej trasy i przypina ją, żeby została offline.
 * Używamy tego dla tras z ostatnich wyszukiwań oraz dla otwieranej trasy.
 * Zwraca liczbę nóg, których geometrię udało się pobrać.
 */
export async function warmRouteGeometry(route: MapRoute, signal?: AbortSignal): Promise<number> {
  let warmed = 0;
  for (const leg of route.legs) {
    if (signal?.aborted) break;
    if (leg.geometry || leg.wheelchairPath || leg.stops.length < 2 || isApproxOnlyLeg(leg)) continue;
    // Shape'y PLK nie przechodzą przez cache kv (są w bazie), więc nie ma
    // czego przypinać - pinowałby się klucz, którego cache nigdy nie zobaczy.
    if (leg.mode === 'train' && leg.tripId?.startsWith('pl:')) {
      const result = await fetchLegGeometry(leg, signal).catch(() => null);
      if (result && result.coords.length > 1) warmed++;
      continue;
    }
    const result = await fetchLegGeometry(leg, signal).catch(() => null);
    if (!result || result.coords.length < 2) continue;
    const profile = legProfile(leg);
    const key = `${profile}:${waypointKey(legWaypoints(leg))}`;
    // fetchLegGeometry już zapisała, ale LRU mógł ją w międzyczasie wywalić;
    // przypięcie gwarantuje, że zostanie.
    await pinKey(key);
    warmed++;
    // Ta sama pauza co przy normalnym dociąganiu: publiczny serwer ma limit.
    // Cache trafiony z dysku nie rusza sieci, więc nie ma czego ograniczać.
    if (!result.fromCache) await new Promise((r) => setTimeout(r, 250));
  }
  return warmed;
}

/** Oblicza azymut geograficzny (bearing w stopniach 0..359) z p1 do p2. */
export function calcBearing(p1: Coord, p2: Coord): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const toDeg = (r: number) => (r * 180) / Math.PI;
  const dLon = toRad(p2[1] - p1[1]);
  const lat1 = toRad(p1[0]);
  const lat2 = toRad(p2[0]);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.round((toDeg(Math.atan2(y, x)) + 360) % 360);
}

/**
 * Wyznacza parametr bearings dla OSRM na podstawie kierunku korytarza transportowego.
 * Pozwala uniknąć przyciągania do ślepych zaułków, parkingów i prostopadłych alejek.
 */
export function computeBearingsParam(points: Coord[]): string | null {
  if (points.length < 2) return null;
  const angleDiff = (a: number, b: number) => {
    const diff = Math.abs(a - b) % 360;
    return diff > 180 ? 360 - diff : diff;
  };

  return points
    .map((p, i) => {
      if (i === 0) {
        return `${calcBearing(points[0], points[1])},60`;
      }
      if (i === points.length - 1) {
        return `${calcBearing(points[i - 1], points[i])},60`;
      }
      const bIn = calcBearing(points[i - 1], points[i]);
      const bOut = calcBearing(points[i], points[i + 1]);
      if (angleDiff(bIn, bOut) <= 60) {
        return `${bOut},60`;
      }
      return '';
    })
    .join(';');
}

/**
 * Usuwa z geometrii tzw. anteny (wypustki / nawrotki), gdzie router zjechał
 * w ślepą uliczkę/zatoczkę, zawrócił i wrócił tą samą drogą.
 */
export function removeSpurs(pts: Coord[]): Coord[] {
  const res = [...pts];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 1; i < res.length - 1; i++) {
      let back = i - 1;
      let fwd = i + 1;
      let matched = 0;
      while (back >= 0 && fwd < res.length && distanceM(res[back], res[fwd]) < 25) {
        matched++;
        back--;
        fwd++;
      }
      if (matched > 0) {
        res.splice(back + 1, fwd - 1 - (back + 1));
        changed = true;
        break;
      }
    }
  }
  return res;
}

/**
 * Usuwa krótkie zamknięte pętelki (np. nawrotkę wokół wysepki albo zbędne kółko
 * w awaryjnej odpowiedzi OSRM), zachowując właściwy przebieg trasy.
 */
export function removeSelfLoops(pts: Coord[], maxLoopMeters = 350): Coord[] {
  if (pts.length < 5) return pts;
  const res = [...pts];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < res.length - 3; i++) {
      let loopDist = 0;
      for (let j = i + 1; j < res.length; j++) {
        loopDist += distanceM(res[j - 1], res[j]);
        if (loopDist > maxLoopMeters) break;
        if (j >= i + 3 && distanceM(res[i], res[j]) < 18) {
          res.splice(i + 1, j - i);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return res;
}

/**
 * Odległość w metrach między dwoma punktami geograficznymi.
 * Krótkie odcinki: jedno equirect w `src/gtfs/geo.ts` (`shortDistanceMeters`).
 */
export function distanceM(p1: Coord, p2: Coord): number {
  return shortDistanceMeters(p1[0], p1[1], p2[0], p2[1]);
}

/**
 * Odległość punktu P od odcinka AB w metrach (rzut z domknięciem do końców).
 */
export function distanceToSegment(p: Coord, a: Coord, b: Coord): number {
  const [lat, lon] = p;
  const [lat1, lon1] = a;
  const [lat2, lon2] = b;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const midLat = toRad((lat1 + lat2) / 2);
  const kx = Math.cos(midLat);
  const x = toRad(lon - lon1) * kx;
  const y = toRad(lat - lat1);
  const dx = toRad(lon2 - lon1) * kx;
  const dy = toRad(lat2 - lat1);
  const lenSq = dx * dx + dy * dy;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, (x * dx + y * dy) / lenSq)) : 0;
  const pLat = lat1 + t * (lat2 - lat1);
  const pLon = lon1 + t * (lon2 - lon1);
  return distanceM(p, [pLat, pLon]);
}

/**
 * Domyka geometrię odcinka do dokładnych współrzędnych przystanków krańcowych (p1 i p2)
 * oraz eliminuje powtórzenia sąsiadujących punktów.
 */
export function sanitizeLegCoords(coords: Coord[], p1: Coord, p2: Coord): Coord[] {
  if (coords.length < 2) return [p1, p2];
  const cleaned: Coord[] = [p1];
  for (const c of coords) {
    const last = cleaned[cleaned.length - 1];
    if (last[0] !== c[0] || last[1] !== c[1]) {
      cleaned.push(c);
    }
  }
  const last = cleaned[cleaned.length - 1];
  if (last[0] !== p2[0] || last[1] !== p2[1]) {
    cleaned.push(p2);
  }
  return cleaned.length >= 2 ? cleaned : [p1, p2];
}

/**
 * Sprawdza, czy odcinek wyznaczony przez OSRM dla profilu samochodowego
 * nie jest objazdem spowodowanym ograniczeniami ruchu (np. buspas, deptak,
 * zakaz wjazdu dla aut, ulica jednokierunkowa).
 */
export function isOsrmLegDetour(
  p1: Coord,
  p2: Coord,
  osrmDistM: number,
  stepCoords: Coord[],
  hasUturn: boolean = false,
): boolean {
  if (stepCoords.length < 2) return true;
  if (hasUturn) return true;
  const crowDist = distanceM(p1, p2);
  const maxAllowedDist = Math.max(crowDist * 1.85 + 200, 350);
  if (osrmDistM > maxAllowedDist) return true;

  const maxAllowedOffset = Math.max(crowDist * 0.75, 400);
  for (const pt of stepCoords) {
    if (distanceToSegment(pt, p1, p2) > maxAllowedOffset) {
      return true;
    }
  }
  return false;
}

async function fetchOsrmBusChunk(
  points: Coord[],
  signal?: AbortSignal,
): Promise<Coord[] | null> {
  if (points.length < 2) return null;
  const coordsParam = points.map(([lat, lon]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join(';');
  const bearingsParam = computeBearingsParam(points);
  const baseUrl = `${OSRM_BASE_URL}/route/v1/driving/${coordsParam}?overview=false&steps=true&geometries=geojson`;
  const url = bearingsParam ? `${baseUrl}&bearings=${bearingsParam}` : baseUrl;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  // Anulowanie z ekranu ma przerwać także żądanie w locie, nie tylko pętlę.
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    let res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok && bearingsParam) {
      // W razie gdyby OSRM nie dopasował drogi w zadanym kącie, ponów bez bearings
      res = await fetch(baseUrl, { signal: ctrl.signal });
    }
    if (!res.ok) return null;
    const body = (await res.json()) as {
      code?: string;
      routes?: {
        legs?: {
          distance?: number;
          steps?: {
            maneuver?: { modifier?: string };
            geometry?: { coordinates?: [number, number][] };
          }[];
        }[];
      }[];
    };
    if (body.code !== 'Ok' || !body.routes?.[0]?.legs) return null;
    const legs = body.routes[0].legs;
    if (legs.length !== points.length - 1) return null;

    const out: Coord[] = [];
    for (let i = 0; i < legs.length; i++) {
      const p1 = points[i];
      const p2 = points[i + 1];
      const stepCoords: Coord[] = [];
      let hasUturn = false;

      for (const step of legs[i].steps ?? []) {
        if (step.maneuver?.modifier === 'uturn') {
          hasUturn = true;
        }
        for (const [lon, lat] of step.geometry?.coordinates ?? []) {
          stepCoords.push([lat, lon]);
        }
      }

      const cleaned = removeSelfLoops(removeSpurs(stepCoords));
      const detour = isOsrmLegDetour(
        p1,
        p2,
        legs[i].distance ?? 0,
        cleaned,
        hasUturn && cleaned.length === stepCoords.length,
      );
      const legPoints = detour ? [p1, p2] : sanitizeLegCoords(cleaned, p1, p2);

      if (out.length === 0) {
        out.push(...legPoints);
      } else {
        // Sklej bez powtórzenia punktu granicznego
        out.push(...legPoints.slice(1));
      }
    }

    const finalOut = removeSelfLoops(removeSpurs(out));
    return finalOut.length >= 2 ? finalOut : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Dobiera router do trybu transportu. Tryby szynowe (kolej, tramwaj, metro)
 * jadą wyłącznie po torach i nigdy nie spadają do routera samochodowego.
 * Autobusy idą najpierw lokalnym routerem po kafelkach (drogi + buspasy),
 * a OSRM stanowi wyłącznie awaryjny fallback poza zasięgiem kafelków.
 */
const DETOUR_GEOM_MATCH_M = 250;

function findClosestIndex(coords: Coord[], target: Coord): { idx: number; dist: number } {
  let idx = 0;
  let dist = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = distanceM(coords[i], target);
    if (d < dist) {
      dist = d;
      idx = i;
    }
  }
  return { idx, dist };
}

function appendCoords(target: Coord[], part: Coord[]): void {
  for (const pt of part) {
    if (target.length === 0 || distanceM(target[target.length - 1], pt) > 1) {
      target.push(pt);
    }
  }
}

async function routeLocalSegment(
  pts: Coord[],
  profile: RouteProfile,
  signal?: AbortSignal,
): Promise<Coord[] | null> {
  if (pts.length < 2) return null;
  if (profile === 'rail' || profile === 'tram' || profile === 'subway') {
    return routeTransitLocal(pts, profile, signal);
  }
  if (profile === 'foot') return routeFootLocal(pts, signal);
  if (profile === 'bike') return routeBikeLocal(pts, signal);
  return routeTransitLocal(pts, 'bus', signal);
}

/**
 * Składa geometrię odcinka objętego zweryfikowanym objazdem GPS bez zapisu do
 * stałego cache'u i bez zgadywania fragmentu objazdowego przez OSRM.
 */
async function resolveDetourLegGeometry(
  points: Coord[],
  rawDetourGeom: Coord[],
  profile: RouteProfile,
  signal?: AbortSignal,
): Promise<Coord[] | null> {
  if (points.length < 2 || rawDetourGeom.length < 2) return null;

  // 1. Polilinia objazdu obejmuje cały odcinek (lub jest od niego dłuższa).
  const gStart = findClosestIndex(rawDetourGeom, points[0]);
  const gEnd = findClosestIndex(rawDetourGeom, points[points.length - 1]);
  if (gStart.dist <= DETOUR_GEOM_MATCH_M && gEnd.dist <= DETOUR_GEOM_MATCH_M && gStart.idx !== gEnd.idx) {
    const sliced =
      gStart.idx < gEnd.idx
        ? rawDetourGeom.slice(gStart.idx, gEnd.idx + 1)
        : rawDetourGeom.slice(gEnd.idx, gStart.idx + 1).reverse();
    return sliced.length >= 2 ? sliced : null;
  }

  // 2. Polilinia objazdu stanowi środkowy fragment odcinka: sklejamy lokalny MVT przed/po + GPS.
  const wStart = findClosestIndex(points, rawDetourGeom[0]);
  const wEnd = findClosestIndex(points, rawDetourGeom[rawDetourGeom.length - 1]);
  if (wStart.dist > DETOUR_GEOM_MATCH_M || wEnd.dist > DETOUR_GEOM_MATCH_M || wStart.idx === wEnd.idx) {
    return null;
  }

  const orderedMiddle =
    wStart.idx < wEnd.idx ? rawDetourGeom : [...rawDetourGeom].reverse();
  const startIdx = Math.min(wStart.idx, wEnd.idx);
  const endIdx = Math.max(wStart.idx, wEnd.idx);

  const stitched: Coord[] = [];
  if (startIdx >= 1) {
    const prefixPts = points.slice(0, startIdx + 1);
    const prefix = (await routeLocalSegment(prefixPts, profile, signal)) ?? prefixPts;
    appendCoords(stitched, prefix);
  }
  appendCoords(stitched, orderedMiddle);
  if (endIdx < points.length - 1) {
    const suffixPts = points.slice(endIdx);
    const suffix = (await routeLocalSegment(suffixPts, profile, signal)) ?? suffixPts;
    appendCoords(stitched, suffix);
  }
  return stitched.length >= 2 ? stitched : null;
}

async function fetchLegGeometry(
  leg: MapLeg,
  signal?: AbortSignal,
): Promise<{ coords: Coord[]; fromCache: boolean; usedRemoteOsrm?: boolean } | null> {
  if (isApproxOnlyLeg(leg)) return null;
  const points = legWaypoints(leg).filter(
    (p, i, arr) => i === 0 || p[0] !== arr[i - 1][0] || p[1] !== arr[i - 1][1],
  );
  if (points.length < 2) return null;
  const profile = legProfile(leg);
  const key = `${profile}:${waypointKey(points)}`;
  // Pociągi ogólnopolskie i regionalne mają najpierw kształt PLK z bazy polska.db.
  // Gdy brakuje shape'u (albo nie pasuje do stacji pośrednich), spadamy na lokalny
  // router kolejowy po torach w kafelkach MVT.
  if (leg.mode === 'train' && !leg.detour) {
    const coords = await nationalRailShape(leg, signal);
    if (coords && coords.length > 1) {
      rememberMemGeometry(key, coords);
      return { coords, fromCache: true };
    }
  }
  if (profile === 'wheelchair') {
    const { coords } = await routeWheelchairLocal(points, leg.cityId, signal);
    return coords ? { coords, fromCache: false } : null;
  }

  if (leg.detour?.geometry && leg.detour.geometry.length >= 2) {
    const stitched = await resolveDetourLegGeometry(points, leg.detour.geometry, profile, signal);
    if (stitched && stitched.length >= 2) {
      return { coords: stitched, fromCache: false };
    }
  }
  // Profil wchodzi do klucza: te same przystanki tramwajem, autobusem i pieszo
  // mają osobne przebiegi, więc nie mogą się wzajemnie nadpisywać w cache.
  const memHit = liveRouteMemCache.get(key);
  if (memHit && memHit.length >= 2) return { coords: memHit, fromCache: true };
  const cache = await readCache();
  const hit = cache.get(key);
  if (hit) {
    rememberMemGeometry(key, hit.c);
    return { coords: hit.c, fromCache: true };
  }

  let resolved: Coord[] | null = null;
  let usedRemoteOsrm = false;

  if (profile === 'foot') {
    resolved = await routeFootLocal(points, signal);
  } else if (profile === 'bike') {
    resolved = await routeBikeLocal(points, signal);
    if (!resolved && !signal?.aborted) {
      resolved = await routeTransitLocal(points, 'bus', signal);
    }
  } else if (profile === 'rail' || profile === 'tram' || profile === 'subway') {
    resolved = await routeTransitLocal(points, profile, signal);
  } else {
    // Autobus / trolejbus: najpierw lokalny router drogowo-buspasowy (Viterbi).
    resolved = await routeTransitLocal(points, 'bus', signal);
    if (!resolved && !signal?.aborted) {
      usedRemoteOsrm = true;
      const chunks: Coord[] = [];
      for (let i = 0; i < points.length - 1; i += WAYPOINTS_PER_REQUEST - 1) {
        if (signal?.aborted) return null;
        const slice = points.slice(i, i + WAYPOINTS_PER_REQUEST);
        const part = await fetchOsrmBusChunk(slice, signal);
        if (!part) return null;
        chunks.push(...(chunks.length > 0 ? part.slice(1) : part));
      }
      resolved = chunks;
    }
  }

  if (!resolved || resolved.length < 2) return null;
  if (signal?.aborted) return null;
  rememberMemGeometry(key, resolved);
  void writeCache(key, resolved);
  return { coords: resolved, fromCache: false, usedRemoteOsrm };
}

/** Prosty odcinek przez przystanki, natychmiastowa wersja trasy. */
export function straightGeometry(leg: MapLeg): Coord[] {
  if (leg.geometry) return leg.geometry;
  return legWaypoints(leg);
}

// ─── Geometria torów z bazy ogólnopolskiej (shapes PLK) ──────────────────────

/** Cache shape'ów w pamięci: unpack raz, tnie każde otwarcie mapy od nowa. */
const shapeCache = new Map<string, Coord[] | null>();
const SHAPE_CACHE_MAX = 64;
const railSliceCache = new Map<string, Coord[]>();
const RAIL_SLICE_CACHE_MAX = 128;

async function loadShape(shapeId: string): Promise<Coord[] | null> {
  const key = shapeId.replace(/^pl:/, '');
  if (!key) return null;
  if (shapeCache.has(key)) return shapeCache.get(key) ?? null;
  try {
    const { getNationalDb } = await import('./gtfsDatabase');
    const db = await getNationalDb();
    const row = await db.getFirstAsync<{ pts: Uint8Array | ArrayBuffer }>(
      'SELECT pts FROM shapes WHERE shape_id = ? OR shape_id = ? LIMIT 1',
      key,
      `pl:${key}`,
    );
    const raw = row?.pts;
    if (!raw || raw.byteLength < 16) {
      shapeCache.set(key, null);
      return null;
    }
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const n = Math.floor(bytes.byteLength / 8);
    const coords: Coord[] = new Array(n);
    for (let i = 0; i < n; i++) {
      coords[i] = [view.getFloat32(i * 8, true), view.getFloat32(i * 8 + 4, true)];
    }
    shapeCache.set(key, coords);
    if (shapeCache.size > SHAPE_CACHE_MAX) {
      const oldest = shapeCache.keys().next().value;
      if (oldest !== undefined && oldest !== key) shapeCache.delete(oldest);
    }
    return coords;
  } catch {
    return null;
  }
}

/** Uproszczenie Douglas-Peuckerem (iteracyjnie, tolerancja w metrach). */
function simplifyPolyline(pts: Coord[], toleranceM: number): Coord[] {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  const tolSq = toleranceM * toleranceM;
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start < 2) continue;
    const a = pts[start];
    const b = pts[end];
    let maxD = -1;
    let maxI = -1;
    for (let i = start + 1; i < end; i++) {
      const d = distanceToSegment(pts[i], a, b);
      if (d > maxD) {
        maxD = d;
        maxI = i;
      }
    }
    if (maxD * maxD > tolSq && maxI > 0) {
      keep[maxI] = 1;
      stack.push([start, maxI], [maxI, end]);
    }
  }
  const out: Coord[] = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

/**
 * Wycinek torów dla nogi kolejowej z bazy `polska`: shape kursu cięty
 * między stacją wsiadania a wysiadania bezpośrednio w osi toru.
 * Nie doklejamy sztucznie współrzędnych budynku stacji (żeby linia nie
 * uciekała z torów w budynek dworca) i stosujemy minimalną tolerancję (2 m),
 * dzięki czemu geometria zachowuje łuki, rozjazdy i właściwy tor.
 */
async function nationalRailShape(leg: MapLeg, signal?: AbortSignal): Promise<Coord[] | null> {
  const stops = leg.stops;
  if (!stops || stops.length < 2) return null;
  const board = stops[0];
  const alight = stops[stops.length - 1];
  if (!board || !alight) return null;

  const sliceKey = `${leg.tripId ?? ''}|${leg.line ?? ''}|${board.lat.toFixed(4)},${board.lon.toFixed(4)}|${alight.lat.toFixed(4)},${alight.lon.toFixed(4)}|${stops.length}`;
  const cachedSlice = railSliceCache.get(sliceKey);
  if (cachedSlice) return cachedSlice;

  try {
    const { getNationalDb } = await import('./gtfsDatabase');
    const db = await getNationalDb();

    const saveRailSlice = (coords: Coord[]): Coord[] => {
      railSliceCache.set(sliceKey, coords);
      if (railSliceCache.size > RAIL_SLICE_CACHE_MAX) {
        const oldest = railSliceCache.keys().next().value;
        if (oldest !== undefined && oldest !== sliceKey) railSliceCache.delete(oldest);
      }
      return coords;
    };

    const sliceForShape = async (
      sid: string,
    ): Promise<{ coords: Coord[]; score: number } | null> => {
      if (signal?.aborted) return null;
      const shape = await loadShape(sid);
      if (!shape || shape.length < 2) return null;

      let boardIdx = -1;
      let boardDist = Infinity;
      for (let i = 0; i < shape.length; i++) {
        const d = distanceM(shape[i], [board.lat, board.lon]);
        if (d < boardDist) {
          boardDist = d;
          boardIdx = i;
        }
      }
      if (boardIdx < 0 || boardDist > 2500) return null;

      let searchStart = boardIdx;
      let worstDist = boardDist;
      let missedMid = 0;
      const midCount = Math.max(0, stops.length - 2);
      if (midCount > 0) {
        for (let s = 1; s < stops.length - 1; s++) {
          const st = stops[s];
          let midIdx = -1;
          let midDist = Infinity;
          for (let i = searchStart; i < shape.length; i++) {
            const d = distanceM(shape[i], [st.lat, st.lon]);
            if (d < midDist) {
              midDist = d;
              midIdx = i;
            }
          }
          if (midIdx >= searchStart && midDist < 2500) {
            searchStart = midIdx;
            if (midDist > worstDist) worstDist = midDist;
          } else {
            missedMid++;
          }
        }
      }
      const maxMissed = midCount <= 3 ? 0 : Math.floor(midCount * 0.2);
      if (missedMid > maxMissed) return null;

      let alightIdx = -1;
      let alightDist = Infinity;
      for (let i = searchStart + 1; i < shape.length; i++) {
        const d = distanceM(shape[i], [alight.lat, alight.lon]);
        if (d < alightDist) {
          alightDist = d;
          alightIdx = i;
        }
      }
      if (alightIdx < 0 || alightIdx <= boardIdx || alightDist > 2500) return null;
      if (alightDist > worstDist) worstDist = alightDist;

      const slice = shape.slice(boardIdx, alightIdx + 1);
      if (slice.length < 2) return null;
      const clean: Coord[] = [];
      for (const p of slice) {
        if (
          clean.length === 0 ||
          clean[clean.length - 1][0] !== p[0] ||
          clean[clean.length - 1][1] !== p[1]
        ) {
          clean.push(p);
        }
      }
      if (clean.length < 2) return null;
      return { coords: simplifyPolyline(clean, 2), score: worstDist + missedMid * 2000 };
    };

    const pickBestCandidate = async (shapeIds: string[]): Promise<Coord[] | null> => {
      let best: { coords: Coord[]; score: number } | null = null;
      for (const sid of shapeIds) {
        const match = await sliceForShape(sid);
        if (match && (!best || match.score < best.score)) {
          best = match;
          if (best.score < 80) break;
        }
      }
      return best ? saveRailSlice(best.coords) : null;
    };

    // 1. Sprawdź tripId z nogi (jeśli jest).
    if (leg.tripId) {
      const cleanTripId = leg.tripId.replace(/^pl:/, '');
      const trip = await db.getFirstAsync<{ shape: string }>(
        'SELECT shape FROM trips WHERE trip_id = ? OR trip_id = ? OR trip_id = ? LIMIT 1',
        leg.tripId,
        cleanTripId,
        'pl:' + cleanTripId,
      );
      if (trip?.shape) {
        const sliced = await sliceForShape(trip.shape);
        if (sliced) return saveRailSlice(sliced.coords);
      }
    }

    // 2. Jeśli brak dopasowania, sprawdź kandydatów po numerze pociągu w leg.line:
    if (leg.line) {
      const numMatch = leg.line.match(/\b(\d{3,6}(?:\/\d+)?)\b/);
      if (numMatch) {
        const candTrips = await db.getAllAsync<{ shape: string }>(
          'SELECT DISTINCT shape FROM trips WHERE (train_number = ? OR train_number LIKE ?) AND shape != "" LIMIT 8',
          numMatch[1],
          numMatch[1] + '/%',
        );
        const best = await pickBestCandidate(candTrips.map((c) => c.shape));
        if (best) return best;
      }
    }

    // 3. Jeśli nadal brak dopasowania, wybierz najlepszy kurs łączący stację początkową i końcową:
    {
      let boardStopRow = await db.getFirstAsync<{ stop_id: string }>(
        'SELECT stop_id FROM stops WHERE name = ? LIMIT 1',
        board.name,
      );
      if (!boardStopRow) {
        boardStopRow = await db.getFirstAsync<{ stop_id: string }>(
          'SELECT stop_id FROM stops WHERE abs(lat - ?) < 0.02 AND abs(lon - ?) < 0.03 ORDER BY ((lat - ?)*(lat - ?) + (lon - ?)*(lon - ?)*0.36) LIMIT 1',
          board.lat,
          board.lon,
          board.lat,
          board.lon,
        );
      }

      let alightStopRow = await db.getFirstAsync<{ stop_id: string }>(
        'SELECT stop_id FROM stops WHERE name = ? LIMIT 1',
        alight.name,
      );
      if (!alightStopRow) {
        alightStopRow = await db.getFirstAsync<{ stop_id: string }>(
          'SELECT stop_id FROM stops WHERE abs(lat - ?) < 0.02 AND abs(lon - ?) < 0.03 ORDER BY ((lat - ?)*(lat - ?) + (lon - ?)*(lon - ?)*0.36) LIMIT 1',
          alight.lat,
          alight.lon,
          alight.lat,
          alight.lon,
        );
      }

      if (boardStopRow && alightStopRow) {
        const candTrips = await db.getAllAsync<{ shape: string }>(
          `SELECT DISTINCT t.shape
           FROM stop_times st1
           JOIN stop_times st2 ON st1.trip_id = st2.trip_id
           JOIN trips t ON t.trip_id = st1.trip_id
           WHERE st1.stop_id = ? AND st2.stop_id = ? AND st1.seq < st2.seq AND t.shape != ''
           LIMIT 12`,
          boardStopRow.stop_id,
          alightStopRow.stop_id,
        );
        const best = await pickBestCandidate(candTrips.map((c) => c.shape));
        if (best) return best;
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Oś toru nogi kolejowej do dopasowania GPS (trainTrack.ts): geometria
 * z nogi (podróż współdzielona) albo wycinek shape'u PLK z bazy ogólnopolskiej.
 */
export async function loadTrainTrackShape(leg: Leg, signal?: AbortSignal): Promise<Coord[] | null> {
  if (leg.mode !== 'train') return null;
  if (leg.geometry && leg.geometry.length > 1) return leg.geometry;
  if (leg.detour) return null;
  const mapLeg = legToMapLeg(leg);
  if (mapLeg.stops.length < 2) return null;
  return nationalRailShape(mapLeg, signal);
}

function getCachedLegGeometry(leg: MapLeg): Coord[] | null {
  if (leg.geometry && leg.geometry.length >= 2) return leg.geometry;
  if (isApproxOnlyLeg(leg)) return null;
  const profile = legProfile(leg);
  if (profile === 'wheelchair' || leg.detour?.geometry) return null;
  const points = legWaypoints(leg).filter(
    (p, i, arr) => i === 0 || p[0] !== arr[i - 1][0] || p[1] !== arr[i - 1][1],
  );
  if (points.length < 2) return null;
  const key = `${profile}:${waypointKey(points)}`;
  const hit = liveRouteMemCache.get(key);
  return hit && hit.length >= 2 ? hit : null;
}

/** Dokleja z pamięci gotowe polilinie, by sąsiednia trasa nie mignęła prostą kreską. */
export function attachCachedGeometry(route: MapRoute): MapRoute {
  let changed = false;
  const legs = route.legs.map((leg) => {
    if (leg.geometry && leg.geometry.length >= 2) return leg;
    const cached = getCachedLegGeometry(leg);
    if (!cached) return leg;
    changed = true;
    return { ...leg, geometry: cached, approx: false };
  });
  return changed ? { ...route, legs, geometry: legs.some((l) => l.approx) ? 'approx' : 'osrm' } : route;
}

/** Rozgrzewa geometrię trasy w tle do cache pamięciowego i dyskowego. */
export async function preloadRouteGeometry(route: MapRoute, signal?: AbortSignal): Promise<void> {
  await resolveGeometry(route, () => undefined, signal);
}

/**
 * Uzupełnia geometrię nóg po kolei. Piesze, szynowe (kolej, tramwaj, metro)
 * oraz autobusowe liczy lokalnie w Rust z kafelków MVT (kolej najpierw z shapes PLK);
 * publiczny OSRM jest tylko awaryjnym fallbackiem dla autobusów.
 */
export async function resolveGeometry(
  route: MapRoute,
  onLeg: (legId: string, coords: Coord[]) => void,
  signal?: AbortSignal,
): Promise<void> {
  for (const leg of route.legs) {
    if (signal?.aborted) return;
    if (leg.geometry) {
      onLeg(leg.id, leg.geometry);
      continue;
    }
    if (leg.stops.length < 2 || isApproxOnlyLeg(leg)) continue;
    const result = await fetchLegGeometry(leg, signal).catch(() => null);
    if (signal?.aborted) return;
    if (result && result.coords.length > 1) onLeg(leg.id, result.coords);
    // Pauza chroni publiczny OSRM wyłącznie wtedy, gdy faktycznie poszło zapytanie sieciowe.
    if (result?.usedRemoteOsrm) {
      await new Promise((r) => setTimeout(r, 350));
    }
  }
}

/** Skumulowane odległości wzdłuż linii; długość = coords.length + 1. */
function cumulativeDistances(coords: Coord[]): number[] {
  const out = [0];
  for (let i = 0; i < coords.length - 1; i++) {
    out.push(out[i] + distanceM(coords[i], coords[i + 1]));
  }
  return out;
}

export interface Projection {
  /** Najbliższy punkt na linii. */
  lat: number;
  lon: number;
  /** Kurs (azymut) odcinka, na którym leży ten punkt. */
  heading: number;
  /** Odległość od początku linii wzdłuż niej [m]. */
  alongM: number;
  /** 0..1 wzdłuż linii. */
  progress: number;
  /** Dystans od linii [m]. */
  offsetM: number;
  /** Długość całej linii [m]. */
  totalM: number;
}

/**
 * Rzut punktu na linię trasy wraz z postępem (0..1) i dystansem od niej.
 * To jedyne miejsce, w którym liczymy „gdzie wzdłuż trasy coś jest”-
 * strzałka pojazdu, kursor joysticka i dopasowanie live korzystają z tego
 * samego rachunku, więc nic się nie rozjeżdża.
 */
export function projectRoutePoint(coords: Coord[], lat: number, lon: number): Projection | null {
  if (!coords || coords.length === 0) return null;
  const toRad = (d: number) => (d * Math.PI) / 180;
  if (coords.length === 1) {
    return {
      lat: coords[0][0],
      lon: coords[0][1],
      heading: 0,
      alongM: 0,
      progress: 0,
      offsetM: distanceM(coords[0], [lat, lon]),
      totalM: 0,
    };
  }

  const cum = cumulativeDistances(coords);
  let best = Infinity;
  let bestLat = coords[0][0];
  let bestLon = coords[0][1];
  let bestHeading = 0;
  let bestAlong = 0;

  for (let i = 0; i < coords.length - 1; i++) {
    const [lat1, lon1] = coords[i];
    const [lat2, lon2] = coords[i + 1];
    const midLat = toRad((lat1 + lat2) / 2);
    const kx = Math.cos(midLat);
    const x = toRad(lon - lon1) * kx;
    const y = toRad(lat - lat1);
    const dx = toRad(lon2 - lon1) * kx;
    const dy = toRad(lat2 - lat1);
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 0 ? Math.max(0, Math.min(1, (x * dx + y * dy) / lenSq)) : 0;
    const pLat = lat1 + t * (lat2 - lat1);
    const pLon = lon1 + t * (lon2 - lon1);
    const dLat = toRad(pLat - lat);
    const dLon = toRad(pLon - lon) * kx;
    const d = dLat * dLat + dLon * dLon;
    if (d < best) {
      best = d;
      bestLat = pLat;
      bestLon = pLon;
      bestAlong = cum[i] + t * (cum[i + 1] - cum[i]);
      const phi1 = toRad(lat1);
      const phi2 = toRad(lat2);
      const dLambda = toRad(lon2 - lon1);
      const y2 = Math.sin(dLambda) * Math.cos(phi2);
      const x2 =
        Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
      bestHeading = (Math.atan2(y2, x2) * 180) / Math.PI;
    }
  }
  const total = cum[cum.length - 1];
  return {
    lat: bestLat,
    lon: bestLon,
    heading: (bestHeading + 360) % 360,
    alongM: bestAlong,
    progress: total > 0 ? Math.max(0, Math.min(1, bestAlong / total)) : 0,
    offsetM: distanceM([bestLat, bestLon], [lat, lon]),
    totalM: total,
  };
}

function pointAtAlong(coords: Coord[], cum: number[], alongM: number): Coord {
  if (coords.length === 0) return [0, 0];
  if (coords.length === 1 || alongM <= 0) return coords[0];
  const total = cum[cum.length - 1];
  if (alongM >= total) return coords[coords.length - 1];
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= alongM) lo = mid;
    else hi = mid - 1;
  }
  const segLen = cum[lo + 1] - cum[lo];
  const t = segLen > 0 ? Math.max(0, Math.min(1, (alongM - cum[lo]) / segLen)) : 0;
  return [
    coords[lo][0] + t * (coords[lo + 1][0] - coords[lo][0]),
    coords[lo][1] + t * (coords[lo + 1][1] - coords[lo][1]),
  ];
}

function sphericalBearingDeg(a: Coord, b: Coord): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const phi1 = toRad(a[0]);
  const phi2 = toRad(b[0]);
  const dLambda = toRad(b[1] - a[1]);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Rzutuje pozycję na polilinię i wyznacza wygładzony azymut stycznej w oknie ~2*windowM,
 * co eliminuje szum kwantyzacji Float32 (~1.5 m punkty PLK) i ostre załamania wierzchołków.
 */
export function projectRouteTangent(
  coords: Coord[],
  lat: number,
  lon: number,
  maxOffsetM?: number,
  windowM = 35,
): { heading: number; offsetM: number; alongM: number } | null {
  if (!coords || coords.length < 2) return null;
  const proj = projectRoutePoint(coords, lat, lon);
  if (!proj) return null;
  if (maxOffsetM !== undefined && proj.offsetM > maxOffsetM) return null;
  if (proj.totalM < 8) {
    return { heading: proj.heading, offsetM: proj.offsetM, alongM: proj.alongM };
  }
  const cum = cumulativeDistances(coords);
  const pBack = pointAtAlong(coords, cum, Math.max(0, proj.alongM - windowM));
  const pFwd = pointAtAlong(coords, cum, Math.min(proj.totalM, proj.alongM + windowM));
  const heading =
    distanceM(pBack, pFwd) >= 6 ? sphericalBearingDeg(pBack, pFwd) : proj.heading;
  return { heading, offsetM: proj.offsetM, alongM: proj.alongM };
}

const LIVE_ROUTE_MEM_CACHE_MAX = 120;
const liveRouteMemCache = new Map<string, Coord[]>();
const liveRouteInFlight = new Map<string, Promise<Coord[] | null>>();

function rememberMemGeometry(key: string, coords: Coord[]): void {
  if (liveRouteMemCache.has(key)) liveRouteMemCache.delete(key);
  liveRouteMemCache.set(key, coords);
  if (liveRouteMemCache.size > LIVE_ROUTE_MEM_CACHE_MAX) {
    const oldest = liveRouteMemCache.keys().next().value;
    if (oldest !== undefined) liveRouteMemCache.delete(oldest);
  }
}

function liveVehicleRouteCacheKey(
  mode: Exclude<Leg['mode'], 'walk'>,
  stops: ReadonlyArray<{ lat: number; lon: number }>,
): string | null {
  const points = stops
    .map((s) => [s.lat, s.lon] as Coord)
    .filter((p, i, arr) => i === 0 || p[0] !== arr[i - 1][0] || p[1] !== arr[i - 1][1]);
  if (points.length < 2) return null;
  const profile: RouteProfile =
    mode === 'train'
      ? 'rail'
      : mode === 'tram'
        ? 'tram'
        : mode === 'subway'
          ? 'subway'
          : mode === 'bike'
            ? 'bike'
            : 'bus';
  return `${profile}:${waypointKey(points)}`;
}

/** Synchroniczny odczyt z pamięciowego cache, by znane trasy rysowały się bez błysku prostej linii. */
export function getCachedLiveVehicleRouteGeometry(params: {
  mode: Exclude<Leg['mode'], 'walk'>;
  stops: ReadonlyArray<{ lat: number; lon: number }>;
}): Coord[] | null {
  if (params.mode === 'cable') return null;
  const key = liveVehicleRouteCacheKey(params.mode, params.stops);
  if (!key) return null;
  return liveRouteMemCache.get(key) ?? null;
}

/**
 * Uzupełnia geometrię trasy wybranego pojazdu na mapie live (tory PLK / kafelki MVT
 * dla pociągów, tramwajów i metra oraz lokalny przebieg po drogach i buspasach dla autobusów).
 */
export async function resolveLiveVehicleRouteGeometry(params: {
  mode: Exclude<Leg['mode'], 'walk'>;
  line: string;
  tripId?: string;
  color: string;
  stops: Array<{ id: string; name: string; lat: number; lon: number }>;
  signal?: AbortSignal;
}): Promise<Coord[] | null> {
  if (params.stops.length < 2 || params.signal?.aborted) return null;
  const key = liveVehicleRouteCacheKey(params.mode, params.stops);
  if (key) {
    const cached = liveRouteMemCache.get(key);
    if (cached && cached.length >= 2) return cached;
    const pending = liveRouteInFlight.get(key);
    if (pending) return pending;
  }

  const syntheticLeg: MapLeg = {
    id: params.tripId ?? `live:${params.line}`,
    mode: params.mode,
    line: params.line,
    direction: '',
    color: params.color,
    fromStop: params.stops[0].name,
    toStop: params.stops[params.stops.length - 1].name,
    departAt: '',
    arriveAt: '',
    stopsCount: params.stops.length,
    live: true,
    tripId: params.tripId,
    approx: true,
    stops: params.stops.map((st, idx) => ({
      id: st.id,
      legId: params.tripId ?? `live:${params.line}`,
      lat: st.lat,
      lon: st.lon,
      name: st.name,
      seq: idx,
      role: idx === 0 ? 'board' : idx === params.stops.length - 1 ? 'alight' : 'intermediate',
    })),
  };
  if (isApproxOnlyLeg(syntheticLeg)) return null;

  const task = fetchLegGeometry(syntheticLeg, params.signal)
    .then((res) => {
      const coords = res && res.coords.length >= 2 ? res.coords : null;
      if (coords && key) rememberMemGeometry(key, coords);
      return coords;
    })
    .catch(() => null)
    .finally(() => {
      if (key) liveRouteInFlight.delete(key);
    });

  if (key) liveRouteInFlight.set(key, task);
  return task;
}

/**
 * Dzieli polilinię trasy w punkcie rzutu pojazdu na odcinek już przejechany
 * i pozostały. Opcjonalny progressHint (0..1) rozstrzyga linie pętlowe,
 * które jadą tą samą ulicą w obu kierunkach.
 */
export function splitPolylineAtPoint(
  coords: readonly Coord[],
  lat: number,
  lon: number,
  progressHint?: number,
  maxOffsetM = 350,
): { passed: Coord[]; upcoming: Coord[] } {
  if (coords.length < 2 || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return { passed: [], upcoming: [...coords] };
  }

  const cum = cumulativeDistances(coords as Coord[]);
  const total = cum[cum.length - 1];
  if (total <= 0) return { passed: [], upcoming: [...coords] };

  const toRad = (d: number) => (d * Math.PI) / 180;
  let bestScore = Infinity;
  let bestOffset = Infinity;
  let bestSeg = 0;
  let bestPoint: Coord = coords[0];

  for (let i = 0; i < coords.length - 1; i++) {
    const [lat1, lon1] = coords[i];
    const [lat2, lon2] = coords[i + 1];
    const midLat = toRad((lat1 + lat2) / 2);
    const kx = Math.cos(midLat);
    const x = toRad(lon - lon1) * kx;
    const y = toRad(lat - lat1);
    const dx = toRad(lon2 - lon1) * kx;
    const dy = toRad(lat2 - lat1);
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 0 ? Math.max(0, Math.min(1, (x * dx + y * dy) / lenSq)) : 0;
    const pLat = lat1 + t * (lat2 - lat1);
    const pLon = lon1 + t * (lon2 - lon1);
    const offsetM = distanceM([pLat, pLon], [lat, lon]);
    const along = cum[i] + t * (cum[i + 1] - cum[i]);
    const prog = along / total;
    const hintPenalty =
      typeof progressHint === 'number' && Number.isFinite(progressHint)
        ? Math.abs(prog - progressHint) * 45
        : 0;
    const score = offsetM + hintPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestOffset = offsetM;
      bestSeg = i;
      bestPoint = [pLat, pLon];
    }
  }

  if (bestOffset > maxOffsetM) {
    return { passed: [], upcoming: [...coords] };
  }

  const passed: Coord[] = coords.slice(0, bestSeg + 1);
  if (distanceM(passed[passed.length - 1], bestPoint) >= 1) {
    passed.push(bestPoint);
  }
  const upcoming: Coord[] = [bestPoint];
  for (let i = bestSeg + 1; i < coords.length; i++) {
    if (distanceM(upcoming[upcoming.length - 1], coords[i]) >= 1) {
      upcoming.push(coords[i]);
    }
  }

  return {
    passed: passed.length >= 2 ? passed : [],
    upcoming: upcoming.length >= 2 ? upcoming : [...coords],
  };
}
