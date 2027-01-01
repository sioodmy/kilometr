import { DayIndex, gtfsStore, polskaStore, LocalGtfsStore } from './store';
import {
  classifyTransitMode,
  DEFAULT_COST,
  WHEELCHAIR_COST,
  isPointlessShortRide,
  journeyCost,
  mergeDayIndexes,
  runRaptorAsync,
  selectJourneys,
  transferComfortPenaltySec,
  walkPenaltySec,
  warmupRaptorNet,
  type CostParams,
} from './raptor';
import { AllowedTransferModes, JourneySegment, LegMode, LegStop, RawJourney, TransitModePreference } from './types';
import type { BoardedTripOrigin, Connection, DelayConfidence, Leg } from '../../types/models';
import { distanceMeters, secondsToTimeString, shiftWarsawDate, warsawNow } from '../../gtfs/geo';
import { getActiveCityIdSync } from '../cityStore';
import { getCachedRailTypicalDelay } from '../delayTelemetry';
import { getCachedBackendDelayIntel } from '../kilometrApi';
import { liveTracker } from '../liveTracker';
import { MAX_DELAY_SEC } from '../liveQuality';
import {
  applyTelemetryToSnapshot,
  emptyRoutingSnapshot,
  type RoutingSnapshot,
} from './reliability';
import { deduplicateConnections, stableConnectionId } from './connectionIdentity';
import { isFareBoundary } from '../../gtfs/fareBoundary';
import { refreshConnectionTimes, scheduledLegTimes, type RefreshDelayMeta } from './connectionTimes';
import { predictDelaySec } from './delays';
import { projectRoutePoint } from '../routeGeometry';
import { isLowFloorVehicle, wheelchairBoarding, wheelchairRidePenalty } from './accessibility';
import { fitWheelchairPaths } from './wheelchairPaths';
import {
  extractMetroStationId,
  findOptimalMetroEntrance,
  findReachableMetroStationsByEntrance,
  isWarsawMetroStopId,
  toMetroEntranceRef,
  warmupMetroEntrances,
} from '../metroEntrances';

// ────────────────────────────────────────────────────────────────────────────
// Parametry spacerowe (spójne z raptor.ts i store.ts)
// ────────────────────────────────────────────────────────────────────────────
const WALK_SPEED_MPS = 1.34;
const WALK_DETOUR_FACTOR = 1.15;
/** Poniżej tego dystansu start i cel to praktycznie ten sam punkt (spacer, nie przejazd). */
export const SAME_POINT_M = 40;
/** Do ilu sekund spaceru wolno wycinać warianty z przesiadką wolniejsze od marszu. */
const WALK_BEATS_TRANSIT_MAX_SEC = 15 * 60;
/**
 * Ile przystanków w zasięgu dojścia bierzemy pod uwagę. Dawne 12 najbliższych
 * w centrum sięgało ledwie 300 m, więc dalszy przystanek z tramwajem prosto
 * pod cel w ogóle nie był kandydatem, a planer dokładał spacer przez inny
 * słupek.
 */
const MAX_ACCESS_STOPS = 80;

/** Nocny indeks zunifikowany per para wycinków (dziś, wczoraj/jutro): kompilacja raz. */
const mergedCache = new WeakMap<DayIndex, WeakMap<DayIndex, { index: DayIndex; offsets: Map<string, number> }>>();
function mergedOvernight(today: DayIndex, other: DayIndex, prefix = 'y_', offsetSec = -86400) {
  let inner = mergedCache.get(today);
  if (!inner) {
    inner = new WeakMap();
    mergedCache.set(today, inner);
  }
  let hit = inner.get(other);
  if (!hit) {
    hit = mergeDayIndexes(today, other, prefix, offsetSec);
    inner.set(other, hit);
  }
  return hit;
}

/** Pełna sekwencja przystanków kursu (cała linia) z GTFS stop_times + stops.
 * Kursy `pl:` (kolej ogólnopolska) czyta z magazynu polskaStore. */
export async function buildTripStops(tripId: string, store: LocalGtfsStore = tripId.startsWith('pl:') ? polskaStore : gtfsStore): Promise<LegStop[]> {
  const isNational = store === polskaStore || tripId.startsWith('pl:');
  const mem = store.stopTimes.get(tripId);
  const toLegStops = (times: { stop_id: string; arrival_sec: number; departure_sec: number;
    stop_sequence: number; requestStop?: boolean }[]) =>
    times.map((t) => {
      const s = store.stops.get(t.stop_id);
      return {
        stopId: t.stop_id,
        name: s?.stop_name || t.stop_id,
        requestStop: t.requestStop,
        lat: s?.stop_lat,
        lon: s?.stop_lon,
        seq: t.stop_sequence,
        arriveSec: t.arrival_sec,
        departSec: t.departure_sec,
      };
    });
  if (mem && mem.length > 0 && !isNational) return toLegStops(mem);
  // Kurs spoza aktywnego wycinka (albo kolej ogólnopolska z peronami/torami na każdej stacji):
  // dociągnij z SQLite razem z nazwami i peronami.
  try {
    const { getTripStopTimes } = await import('../gtfsDatabase');
    const rows = await getTripStopTimes(tripId, isNational);
    if (rows.length > 0) {
      return rows.map((r) => ({
        stopId: r.stop_id,
        name: r.name || r.stop_id,
        requestStop: r.pickup_type === 3 || r.drop_off_type === 3,
        lat: r.lat ?? undefined,
        lon: r.lon ?? undefined,
        seq: r.seq,
        arriveSec: r.arr_sec,
        departSec: r.dep_sec,
        platform: r.platform || undefined,
        track: r.track || undefined,
      }));
    }
  } catch {
    // ignoruj - fallback do pamięci niżej
  }
  if (mem && mem.length > 0) return toLegStops(mem);
  return [];
}

/** Wycinek (i nocny merge) na parametry wyszukiwania: jedno źródło prawdy */
interface SearchSlices {
  /** Porą dnia (bez przesunięcia dnia serwisowego). */
  departureSec: number;
  /** Sekundy od teraz co dzień docelowego (dodawane do wyników, nie do RAPTOR-a). */
  dayOffsetSec: number;
  searchStartSec: number;
  searchIndex: DayIndex;
  /** Offsets zegara nocnego (patternTimeOffsets w opcjach RAPTOR-a). */
  patternOffsets?: Map<string, number>;
}

/**
 * Buduje wycinek planera dla odjazdu (lub przyjazdu) o rawTargetSec - pełny
 * czas RAW (pora dnia + offset dni). planConnections i rozgrzewka idą przez
 * TEN SAM kod, żeby rozgrzany indeks był dokładnie tym, na który wyszukiwanie
 * zaraz wpadnie (w tym nocny merge przed 07:00).
 */
export async function buildSearchSlices(
  rawTargetSec: number,
  arrivalMode = false,
  store: LocalGtfsStore = gtfsStore,
  horizonSec = 10800,
): Promise<SearchSlices> {
  const now = new Date();
  const nowWarsaw = warsawNow(now);
  // departureTimeSec / arriveBySec mogą wskazywać jutro (DepartureTimeSheet
  // dodaje +86400). RAPTOR jeździ po porze dnia, a offset dokładamy do wyników.
  const dayOffsetSec = Math.floor(rawTargetSec / 86400) * 86400;
  let departureSec = rawTargetSec % 86400;
  if (departureSec < 0) departureSec += 86400;
  const dayShift = Math.round(dayOffsetSec / 86400);
  const targetWarsaw = dayShift === 0 ? nowWarsaw : shiftWarsawDate(nowWarsaw, dayShift);
  const weekday = targetWarsaw.weekday;
  const dateStr = targetWarsaw.dateStr;
  // Wycinek horyzontu zamiast pełnej doby: okna RAPTOR-a sięgają +3600 s,
  // a przesiadkowe nogi jeszcze dalej, bierzemy zapas do +3 h.
  // Przyjazd obejmuje też wyjście przed północą poprzedniego dnia.
  // Kolej (store=polskaStore) dostaje szerszy horyzont: pociągi jeżdżą
  // rzadziej niż tramwaje i pierwszy sensowny odjazd bywa poza +3 h.
  const searchStartSec = arrivalMode ? departureSec - horizonSec : departureSec;
  const dayIndex = arrivalMode
    ? await store.getDayIndexSlice(weekday, dateStr, searchStartSec - MAX_DELAY_SEC, departureSec + 600)
    : await store.getDayIndexSlice(weekday, dateStr, departureSec - MAX_DELAY_SEC, departureSec + horizonSec);

  // Nocny indeks ZUNIFIKOWANY (mergeDayIndexes): po północy kursy 24:xx+
  // należą do wczorajszego dnia serwisowego, ale nogi z obu dni muszą łączyć
  // się w JEDNEJ podróży (np. 145 dziś + 255 wczoraj o 04:30).
  let searchIndex = dayIndex;
  let patternOffsets: Map<string, number> | undefined;
  if (searchStartSec < 7 * 3600) {
    const yWarsaw = shiftWarsawDate(targetWarsaw, -1);
    const overnightIdx = await store.getDayIndexSlice(
      yWarsaw.weekday,
      yWarsaw.dateStr,
      86400 + Math.min(-7200, searchStartSec - MAX_DELAY_SEC),
      86400 + (arrivalMode ? departureSec + 600 : departureSec + horizonSec),
    );
    const merged = mergedOvernight(dayIndex, overnightIdx);
    searchIndex = merged.index;
    patternOffsets = merged.offsets;
  } else if (!arrivalMode && departureSec + horizonSec > 86400) {
    // Lustro nocnego merge'a: wieczorem horyzont sięga po północy, a część
    // feedów (np. GZM) zapisuje kursy 00:xx w jutrzejszym dniu serwisowym.
    const tWarsaw = shiftWarsawDate(targetWarsaw, 1);
    const tomorrowIdx = await store.getDayIndexSlice(
      tWarsaw.weekday,
      tWarsaw.dateStr,
      0,
      departureSec + horizonSec - 86400,
    );
    const merged = mergedOvernight(dayIndex, tomorrowIdx, 't_', 86400);
    searchIndex = merged.index;
    patternOffsets = merged.offsets;
  }
  return { departureSec, dayOffsetSec, searchStartSec, searchIndex, patternOffsets };
}

/**
 * Synchronicznie buduje SearchSlices wyłącznie z już załadowanych wycinków w pamięci.
 * Pozwala pierwszemu wyszukiwaniu od razu użyć 1-godzinnego wycinka z warmupRouting().
 */
function tryBuildCachedSearchSlices(
  rawTargetSec: number,
  store: LocalGtfsStore,
  horizonSec: number,
): SearchSlices | null {
  const now = new Date();
  const nowWarsaw = warsawNow(now);
  const dayOffsetSec = Math.floor(rawTargetSec / 86400) * 86400;
  let departureSec = rawTargetSec % 86400;
  if (departureSec < 0) departureSec += 86400;
  const dayShift = Math.round(dayOffsetSec / 86400);
  const targetWarsaw = dayShift === 0 ? nowWarsaw : shiftWarsawDate(nowWarsaw, dayShift);
  const dayIndex = store.getCachedDayIndexSlice(
    targetWarsaw.weekday,
    targetWarsaw.dateStr,
    departureSec - MAX_DELAY_SEC,
    departureSec + horizonSec,
  );
  if (!dayIndex) return null;

  let searchIndex = dayIndex;
  let patternOffsets: Map<string, number> | undefined;
  if (departureSec < 7 * 3600) {
    const yWarsaw = shiftWarsawDate(targetWarsaw, -1);
    const overnightIdx = store.getCachedDayIndexSlice(
      yWarsaw.weekday,
      yWarsaw.dateStr,
      86400 + Math.min(-7200, departureSec - MAX_DELAY_SEC),
      86400 + departureSec + horizonSec,
    );
    if (!overnightIdx) return null;
    const merged = mergedOvernight(dayIndex, overnightIdx);
    searchIndex = merged.index;
    patternOffsets = merged.offsets;
  } else if (departureSec + horizonSec > 86400) {
    const tWarsaw = shiftWarsawDate(targetWarsaw, 1);
    const tomorrowIdx = store.getCachedDayIndexSlice(
      tWarsaw.weekday,
      tWarsaw.dateStr,
      0,
      departureSec + horizonSec - 86400,
    );
    if (!tomorrowIdx) return null;
    const merged = mergedOvernight(dayIndex, tomorrowIdx, 't_', 86400);
    searchIndex = merged.index;
    patternOffsets = merged.offsets;
  }
  return { departureSec, dayOffsetSec, searchStartSec: departureSec, searchIndex, patternOffsets };
}

/**
 * Rozgrzewka po starcie / imporcie: buduje wycinek na bieżącą porę w tle,
 * żeby pierwsze wyszukiwanie nie płaciło pełnego kosztu budowy indeksu.
 * Idzie przez buildSearchSlices, więc obejmuje też nocny merge przed 07:00.
 */
export async function warmupRouting(): Promise<void> {
  try {
    await gtfsStore.load();
    const now = new Date();
    const currentSec = warsawNow(now).sec;
    // Tylko godzina w przód, dokładnie jak liveTracker i pierwsze wyszukiwanie
    // „Teraz". Trzygodzinny wycinek na starcie ważył 6 s JS i nie był nikomu
    // potrzebny, zanim użytkownik przewinął listę albo wybrał późniejszą porę.
    const slices = await buildSearchSlices(currentSec, false, gtfsStore, 3600);
    await warmupRaptorNet(gtfsStore, slices.searchIndex, slices.patternOffsets);
  } catch (err) {
    console.warn('[Routing] warmup failed:', err);
  }
}

/** Przystanki kursu TYLKO od boardStop do alightStop (to co użytkownik widzi).
 * `delaySec` i `nowSec` to prognoza opóźnienia z RAPTOR-a: czasy segmentów są
 * już efektywne, więc cofamy je tą samą prognozą przed dopasowaniem
 * przystanku. Bez tego pętla z opóźnieniem łapie pierwsze wystąpienie
 * przystanku i pokazuje cały kurs. */
export function buildLegStops(
  tripId: string,
  boardStopId: string,
  alightStopId: string,
  departSec?: number,
  arriveSec?: number,
  delaySec?: number,
  nowSec?: number,
  mode?: LegMode,
  store: LocalGtfsStore = tripId.startsWith('pl:') ? polskaStore : gtfsStore,
): LegStop[] {
  // Legi pochodzą z aktywnego wycinka, więc kurs jest w pamięci (sync, bez IO).
  const times = store.stopTimes.get(tripId);
  if (!times || times.length === 0) return [];

  const hasDelay = delaySec !== undefined && nowSec !== undefined;
  const vehicleClock = hasDelay ? nowSec - delaySec : 0;
  const expectedTimeSec = (t: { arrival_sec: number; departure_sec: number }, use: 'board' | 'arrive'): number | undefined => {
    const scheduled = use === 'board' ? t.departure_sec : t.arrival_sec;
    if (scheduled === undefined) return undefined;
    if (!hasDelay) return scheduled;
    return scheduled + predictDelaySec(delaySec, scheduled - vehicleClock, use, mode);
  };

  let boardIdx = -1;
  if (departSec !== undefined) {
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      if (t.stop_id !== boardStopId) continue;
      const expected = expectedTimeSec(t, 'board');
      if (expected !== undefined && Math.abs(expected - departSec) <= 120) {
        boardIdx = i;
        break;
      }
    }
  }
  if (boardIdx < 0) {
    for (let i = 0; i < times.length; i++) {
      if (times[i].stop_id === boardStopId) {
        boardIdx = i;
        break;
      }
    }
  }

  let alightIdx = -1;
  if (arriveSec !== undefined && boardIdx >= 0) {
    for (let i = boardIdx + 1; i < times.length; i++) {
      const t = times[i];
      if (t.stop_id !== alightStopId) continue;
      const expected = expectedTimeSec(t, 'arrive');
      if (expected !== undefined && Math.abs(expected - arriveSec) <= 120) {
        alightIdx = i;
        break;
      }
    }
  }
  if (alightIdx < 0 && boardIdx >= 0) {
    for (let i = boardIdx + 1; i < times.length; i++) {
      if (times[i].stop_id === alightStopId) {
        alightIdx = i;
        break;
      }
    }
  }
  if (alightIdx < 0) {
    for (let i = 0; i < times.length; i++) {
      if (times[i].stop_id === alightStopId) {
        alightIdx = i;
        break;
      }
    }
  }

  const startIdx = boardIdx >= 0 && alightIdx > boardIdx ? boardIdx : 0;
  const endIdx = boardIdx >= 0 && alightIdx > boardIdx ? alightIdx : times.length - 1;
  const out = new Array<LegStop>(endIdx - startIdx + 1);
  for (let i = startIdx; i <= endIdx; i++) {
    const t = times[i];
    const s = store.stops.get(t.stop_id);
    out[i - startIdx] = {
      stopId: t.stop_id,
      name: s?.stop_name || t.stop_id,
      requestStop: t.requestStop,
      lat: s?.stop_lat,
      lon: s?.stop_lon,
      seq: t.stop_sequence,
      arriveSec: t.arrival_sec,
      departSec: t.departure_sec,
    };
  }
  return out;
}

export interface PlanOptions {
  fromId?: string;
  fromTitle: string;
  fromLat: number;
  fromLon: number;
  toTitle: string;
  toLat: number;
  toLon: number;
  toId?: string;
  departureTimeSec?: number;
  /** Przyjazd najpóźniej o tej godzinie. RAPTOR szuka wstecz od celu. */
  arriveBySec?: number;
  /** 0–3, default 2. 0 = tylko bezpośrednie. */
  maxTransfers?: number;
  /** Jednorazowy filtr pojazdów, default 'all'. Wpuszczane tylko kursy danego typu. */
  modes?: TransitModePreference;
  /** Pociągi KD w trybie 'all' (default true). Szybki filtr ich nie rusza. */
  trainsEnabled?: boolean;
  /** Koleje linowe (Polinka) w trybie 'all' (default true). Jak trainsEnabled. */
  cableEnabled?: boolean;
  /**
   * Na które pojazdy wolno się przesiadać (default wszystko true).
   * Wyłączony środek nie pojawia się w wynikach wcale.
   */
  allowedTransferModes?: Partial<AllowedTransferModes>;
  /** sekundy, default 300. Minimalny zapas na wsiadanie do pociągu po przesiadce. */
  trainMinTransferSec?: number;
  /** Minimalny czas na przesiadkę, domyślnie 120 s. */
  minTransferSec?: number;
  /** metry, default 800. Jak daleko wolno iść na przystanek / z przystanku. */
  maxWalkM?: number;
  /** metry po drodze, default 5000. Maksymalny dystans odcinka rowerem miejskim. */
  maxBikeM?: number;
  wheelchairMode?: boolean;
  /** m/s, default 1.34. Tempo chodzenia użytkownika (dojścia i przesiadki). */
  walkSpeedMps?: number;
  /**
   * Preferowany przystanek startowy (kotwica). fromLat/fromLon to PRAWDZIWA
   * pozycja (GPS) - silnik liczy realny spacer do kotwicy i daje jej tylko
   * mały bonus rozstrzygający remisy, zamiast zerować koszt dojścia.
   */
  anchorStopId?: string;
  anchorStopLat?: number;
  anchorStopLon?: number;
  /**
   * Progresywne oddawanie wyników: wywoływane po każdym oknie czasowym
   * RAPTOR-a z połączeniami policzonymi dotąd. UI podmienia listę na
   * bieżąco ("po kolei"), zamiast trzymać pełny spinner do samego końca.
   */
  onProgress?: (partial: Connection[]) => void;
  /**
   * Jak daleko w przód szukać wsiadania (sekundy). Default 10800 (3 h).
   * Kolej ogólnopolska podaje 6 h: pociągi dalekobieżne jeżdżą rzadko.
   * Steruje też szerokością wycinka (buildSearchSlices) i okien RAPTOR-a.
   */
  searchAheadSec?: number;
  /**
   * Jawne przystanki startowe (omijają szukanie po współrzędnych).
   * Intercity: stacje kolejowe bramowe miasta, patrz routing/intercity.ts.
   */
  originStopIds?: string[];
  /** Jawne przystanki docelowe (omijają szukanie po współrzędnych). */
  destinationStopIds?: string[];
  /** Aktywny pojazd jako punkt startowy podróży (bez szukania dojścia na przystanek). */
  boardedTrip?: BoardedTripOrigin;
  /** Opcjonalny indeks dnia (np. do testów jednostkowych bez SQLite). */
  dayIndex?: DayIndex;
}


export interface MapCtx {
  currentSec: number;
  dayOffsetSec: number;
  tripDelays: Map<string, number>;
  confidence: RoutingSnapshot['confidence'];
  typicalDelays?: RoutingSnapshot['typicalDelays'];
  p90Delays?: RoutingSnapshot['p90Delays'];
  transferBuffers?: RoutingSnapshot['transferBuffers'];
  serviceDate?: string;
}

/** Stosuje pełne wagi kosztu (czas, progresywny marsz, komfort przesiadek) także na liście wyników.
 * Dla przyjazdu premiuje późniejsze wyjście przed terminem. */
export function sortConnectionsByCost(
  connections: Connection[],
  walkSpeedMps: number,
  arriveBySec?: number,
  cost: CostParams = DEFAULT_COST,
): Connection[] {
  const speed = Math.max(0.8, walkSpeedMps);
  const costOf = (c: Connection) => {
    const arrSec = c.arrivalSec ?? c.departureSec + c.durationMin * 60;
    const base = arriveBySec !== undefined ? arriveBySec - c.departureSec : arrSec;
    let walkPen = 0;
    let comfortPen = 0;
    let sameLinePen = 0;
    let microLegPen = 0;
    let uncertainty = 0;

    let transitTotal = 0;
    for (let i = 0; i < c.legs.length; i++) {
      const m = c.legs[i].mode;
      if (m !== 'walk' && m !== 'bike') transitTotal++;
    }
    let transitSeen = 0;
    let prevTransit: Leg | null = null;
    let transferWalkSec = 0;

    for (let i = 0; i < c.legs.length; i++) {
      const leg = c.legs[i];
      if (leg.delayConfidence === 'estimated' || leg.delayConfidence === 'untracked') {
        uncertainty += 120;
      }
      if (leg.mode === 'walk') {
        const wSec =
          leg.walkM != null && leg.walkM > 0
            ? (leg.walkM * WALK_DETOUR_FACTOR) / speed
            : Math.max(0, (leg.scheduledArrivalSec ?? 0) - (leg.scheduledDepartureSec ?? 0));
        const isTransferWalk = prevTransit !== null && transitSeen < transitTotal;
        if (isTransferWalk) {
          transferWalkSec += wSec;
        } else {
          walkPen += walkPenaltySec(wSec, cost.walkReluctance, false);
        }
        continue;
      }
      if (leg.mode === 'bike') {
        prevTransit = null;
        transferWalkSec = 0;
        continue;
      }
      transitSeen++;
      if (cost.wheelchairMode) {
        uncertainty += wheelchairRidePenalty(leg.wheelchairAccessibility, isLowFloorVehicle(leg.vehicleModel, leg.mode));
      }
      if (prevTransit !== null) {
        walkPen += walkPenaltySec(transferWalkSec, cost.walkReluctance, true);
        const prevArr =
          prevTransit.scheduledArrivalSec != null
            ? prevTransit.scheduledArrivalSec + (prevTransit.arrivalDelaySec ?? prevTransit.delaySec ?? 0)
            : null;
        const nextDep =
          leg.scheduledDepartureSec != null
            ? leg.scheduledDepartureSec + (leg.delaySec ?? 0)
            : null;
        const slack = prevArr != null && nextDep != null ? nextDep - prevArr - transferWalkSec : 180;
        comfortPen += transferComfortPenaltySec(slack, transferWalkSec, prevTransit.mode, leg.mode);
        if (
          prevTransit.mode === leg.mode &&
          prevTransit.line &&
          leg.line &&
          prevTransit.line === leg.line
        ) {
          sameLinePen += 540;
        }
        if (
          transitSeen === transitTotal &&
          leg.stopsCount <= 1 &&
          leg.mode !== 'train' &&
          leg.mode !== 'subway' &&
          leg.mode !== 'cable' &&
          (transferWalkSec >= 60 || slack >= 180)
        ) {
          microLegPen += 240;
        }
      }
      prevTransit = leg;
      transferWalkSec = 0;
    }

    const travelDur = Math.max(0, arrSec - c.departureSec);
    return (
      base +
      walkPen +
      c.transfers * cost.transferPenaltySec +
      comfortPen +
      sameLinePen +
      microLegPen +
      0.1 * travelDur +
      uncertainty
    );
  };
  const costs = new Map(connections.map((c) => [c, costOf(c)]));
  connections.sort((a, b) => {
    const d = costs.get(a)! - costs.get(b)!;
    if (Math.abs(d) > 1e-6) return d;
    if (a.transfers !== b.transfers) return a.transfers - b.transfers;
    return arriveBySec !== undefined ? b.departureSec - a.departureSec : a.departureSec - b.departureSec;
  });
  return connections;
}

/**
 * Dla odcinków pieszych dochodzących do stacji metra warszawskiego lub z niej wychodzących
 * przypina współrzędne i dystans do najbardziej optymalnego wejścia/wyjścia.
 * Przesiadki podziemne między liniami metra na tej samej stacji (np. Świętokrzyska M1<->M2)
 * pozostają pod ziemią i nie dostają ulicznego wejścia.
 */
export function snapMetroEntranceLegs(
  legs: Leg[],
  endpoints?: {
    fromLat?: number;
    fromLon?: number;
    toLat?: number;
    toLon?: number;
    boardedTrip?: boolean;
    wheelchairMode?: boolean;
  },
): void {
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const prev = i > 0 ? legs[i - 1] : undefined;
    const next = i + 1 < legs.length ? legs[i + 1] : undefined;

    if (leg.mode === 'walk') {
      const sameMetroStation =
        prev?.mode === 'subway' &&
        next?.mode === 'subway' &&
        Boolean(extractMetroStationId(prev.toStopId)) &&
        extractMetroStationId(prev.toStopId) === extractMetroStationId(next.fromStopId);
      if (sameMetroStation) continue;

      if (next?.mode === 'subway' && leg.fromLat !== undefined && leg.fromLon !== undefined) {
        const hit = findOptimalMetroEntrance(next.fromStopId, leg.fromLat, leg.fromLon, undefined, endpoints?.wheelchairMode);
        if (hit) {
          leg.toLat = hit.entrance.lat;
          leg.toLon = hit.entrance.lon;
          leg.walkM = hit.distanceM;
          const ref = toMetroEntranceRef(hit.entrance);
          leg.toEntrance = ref;
          next.fromEntrance = ref;
        }
      }
      if (prev?.mode === 'subway' && leg.toLat !== undefined && leg.toLon !== undefined) {
        const hit = findOptimalMetroEntrance(prev.toStopId, leg.toLat, leg.toLon, undefined, endpoints?.wheelchairMode);
        if (hit) {
          leg.fromLat = hit.entrance.lat;
          leg.fromLon = hit.entrance.lon;
          leg.walkM = hit.distanceM;
          const ref = toMetroEntranceRef(hit.entrance);
          leg.fromEntrance = ref;
          prev.toEntrance = ref;
        }
      }
      continue;
    }

    if (leg.mode === 'subway') {
      if (!leg.fromEntrance) {
        if (i === 0 && !endpoints?.boardedTrip && endpoints?.fromLat !== undefined && endpoints?.fromLon !== undefined) {
          const hit = findOptimalMetroEntrance(leg.fromStopId, endpoints.fromLat, endpoints.fromLon, undefined, endpoints?.wheelchairMode);
          if (hit) leg.fromEntrance = toMetroEntranceRef(hit.entrance);
        } else if (prev && prev.mode !== 'walk' && prev.mode !== 'subway' && prev.toLat !== undefined && prev.toLon !== undefined) {
          const hit = findOptimalMetroEntrance(leg.fromStopId, prev.toLat, prev.toLon, undefined, endpoints?.wheelchairMode);
          if (hit) leg.fromEntrance = toMetroEntranceRef(hit.entrance);
        }
      }
      if (!leg.toEntrance) {
        if (i === legs.length - 1 && endpoints?.toLat !== undefined && endpoints?.toLon !== undefined) {
          const hit = findOptimalMetroEntrance(leg.toStopId, endpoints.toLat, endpoints.toLon, undefined, endpoints?.wheelchairMode);
          if (hit) leg.toEntrance = toMetroEntranceRef(hit.entrance);
        } else if (next && next.mode !== 'walk' && next.mode !== 'subway' && next.fromLat !== undefined && next.fromLon !== undefined) {
          const hit = findOptimalMetroEntrance(leg.toStopId, next.fromLat, next.fromLon, undefined, endpoints?.wheelchairMode);
          if (hit) leg.toEntrance = toMetroEntranceRef(hit.entrance);
        }
      }
    }
  }
}

export function resolveNearbyAccessStops(
  lat: number,
  lon: number,
  maxWalkM: number,
  userWalkSpeed: number,
  store: LocalGtfsStore,
  wheelchairMode = false,
): Array<{ stopId: string; walkM: number; walkSec: number }> {
  const nearby = store.findNearestStops(lat, lon, maxWalkM, MAX_ACCESS_STOPS);
  const seen = new Set<string>();
  const out: Array<{ stopId: string; walkM: number; walkSec: number }> = [];

  for (const n of nearby) {
    if (wheelchairMode && n.stop.wheelchair_boarding === 2) continue;
    let distM = n.distanceM;
    if (isWarsawMetroStopId(n.stop.stop_id)) {
      const hit = findOptimalMetroEntrance(n.stop.stop_id, lat, lon, undefined, wheelchairMode);
      if (hit) distM = hit.distanceM;
      if (wheelchairMode && distM > maxWalkM) continue;
    }
    seen.add(n.stop.stop_id);
    out.push({
      stopId: n.stop.stop_id,
      walkM: distM,
      walkSec: Math.max(30, Math.round((distM * WALK_DETOUR_FACTOR) / userWalkSpeed)),
    });
  }

  for (const reach of findReachableMetroStationsByEntrance(lat, lon, maxWalkM, undefined, wheelchairMode)) {
    for (const suffix of [':P1', ':P2']) {
      const platformId = `${reach.stationId}${suffix}`;
      if (seen.has(platformId) || !store.stops.has(platformId)) continue;
      seen.add(platformId);
      out.push({
        stopId: platformId,
        walkM: reach.distanceM,
        walkSec: Math.max(30, Math.round((reach.distanceM * WALK_DETOUR_FACTOR) / userWalkSpeed)),
      });
    }
  }

  return out;
}

async function maybeWarmupMetroEntrances(options: PlanOptions, store: LocalGtfsStore): Promise<void> {
  const inWarsawBox =
    (options.fromLat >= 52.0 && options.fromLat <= 52.4 && options.fromLon >= 20.7 && options.fromLon <= 21.3) ||
    (options.toLat >= 52.0 && options.toLat <= 52.4 && options.toLon >= 20.7 && options.toLon <= 21.3);
  if (inWarsawBox || store.stops.has('7014M:P1') || store.stops.has('7013M:P1')) {
    await warmupMetroEntrances();
  }
}

export function mergeConsecutiveWalkLegs(legs: Leg[]): Leg[] {
  const out: Leg[] = [];
  for (const leg of legs) {
    const prev = out[out.length - 1];
    if (prev && prev.mode === "walk" && leg.mode === "walk") {
      prev.toStop = leg.toStop;
      prev.toStopId = leg.toStopId;
      prev.toLat = leg.toLat;
      prev.toLon = leg.toLon;
      prev.arriveAt = leg.arriveAt;
      prev.walkM = (prev.walkM ?? 0) + (leg.walkM ?? 0);
    } else {
      out.push({ ...leg });
    }
  }
  return out;
}

export function mapJourneysToConnections(
  journeys: RawJourney[],
  options: PlanOptions,
  ctx: MapCtx,
  store: LocalGtfsStore = gtfsStore,
  skipPointlessCheck = false,
  finalize = true,
): Connection[] {
  const connections: Connection[] = [];

  for (let idx = 0; idx < journeys.length; idx++) {
    const rj = journeys[idx];
    // Kotwica nie może wymuszać bezsensu: "wsiądź i wysiądź po 1 przystanku,
    // resztę idź z buta" odrzucamy niezależnie od preferencji startu.
    if (!options.wheelchairMode && !skipPointlessCheck && isPointlessShortRide(rj)) continue;
    // Przejazd w jedną stronę i z powrotem (ten sam przystanek dwa razy)
    // nic nie daje, a RAPTOR potrafi go zaproponować przy bliskim celu.
    if (revisitsStops(rj)) continue;
    const legs: Leg[] = [];
    let overallLive = false;
    let maxDelayMin = 0;

    for (let lIdx = 0; lIdx < rj.segments.length; lIdx++) {
      const seg = rj.segments[lIdx];
      let legLive = false;

      if (seg.type === 'transit') {
        // Ten sam snapshot opóźnień co w RAPTOR-ze: czasy segmentów są już
        // efektywne (NIE dodajemy opóźnienia drugi raz). Tu tylko flaga live
        // i wartość do wyświetlenia.
        const dSec = ctx.tripDelays.get(seg.tripId ?? '');
        if (dSec !== undefined && ctx.confidence.get(seg.tripId ?? '') === 'live') {
          legLive = true;
          overallLive = true;
        }
      }

      // Czasy już finalne (efektywne) - prosto z segmentów.
      const adjDepartSec = seg.departSec;
      const adjArriveSec = seg.arriveSec;
      // Ostatnia noga piesza do celu dziedziczy nazwę celu podróży.
      const toName =
        seg.toStopId === 'destination' ? options.toTitle : seg.toStopName;
      const fromName =
        seg.fromStopId === 'origin' ? options.fromTitle : seg.fromStopName;

      const fromStopObj = store.stops.get(seg.fromStopId);
      const toStopObj = store.stops.get(seg.toStopId);

      const fromLat = seg.fromStopId === 'origin' ? options.fromLat : fromStopObj?.stop_lat;
      const fromLon = seg.fromStopId === 'origin' ? options.fromLon : fromStopObj?.stop_lon;
      const toLat = seg.toStopId === 'destination' ? options.toLat : toStopObj?.stop_lat;
      const toLon = seg.toStopId === 'destination' ? options.toLon : toStopObj?.stop_lon;

      // Intermediate stops: TYLKO board→alight, nie cały kurs
      const tripDelaySec =
        seg.type === 'transit' && seg.tripId ? ctx.tripDelays.get(seg.tripId) : undefined;
      const intermediateStops =
        seg.type === 'transit' && seg.detourStops && seg.detourStops.length >= 2
          ? seg.detourStops
          : seg.type === 'transit' && seg.tripId && seg.fromStopId && seg.toStopId
            ? buildLegStops(
                seg.tripId,
                seg.fromStopId,
                seg.toStopId,
                seg.departSec,
                seg.arriveSec,
                tripDelaySec,
                ctx.currentSec,
                seg.mode,
                store,
              )
            : undefined;

      let legGeometry: [number, number][] | undefined;
      if (
        seg.type === 'transit' &&
        seg.detourGeometry &&
        seg.detourGeometry.length >= 2 &&
        fromLat != null &&
        fromLon != null &&
        toLat != null &&
        toLon != null
      ) {
        const first = seg.detourGeometry[0];
        const last = seg.detourGeometry[seg.detourGeometry.length - 1];
        if (
          distanceMeters(first[0], first[1], fromLat, fromLon) <= 250 &&
          distanceMeters(last[0], last[1], toLat, toLon) <= 250
        ) {
          legGeometry = seg.detourGeometry;
        }
      }

      const leg: Leg = {
        id: `c${idx + 1}l${lIdx + 1}`,
        cityId: store.cityId,
        geometry: legGeometry,
        mode: seg.type === 'walk' ? 'walk' : seg.mode || 'bus',
        wheelchairPath: seg.type === 'walk' && options.wheelchairMode ? true : undefined,
        wheelchairAccessibility: seg.wheelchairAccessibility,
        vehicleModel: seg.vehicleModel,
        line: seg.line,
        direction: seg.direction,
        fromStop: fromName,
        toStop: toName,
        fromStopId: seg.fromStopId,
        toStopId: seg.toStopId,
        fromLat,
        fromLon,
        toLat,
        toLon,
        platformCode: fromStopObj?.stop_code,
        departAt: secondsToTimeString(adjDepartSec),
        arriveAt: secondsToTimeString(adjArriveSec),
        stopsCount: seg.stopsCount,
        walkM: seg.walkMeters,
        live: legLive,
        delayConfidence: seg.type === 'transit' ? (ctx.confidence.get(seg.tripId ?? '') ?? 'scheduled') : undefined,
        tripId: seg.type === 'transit' ? seg.tripId : undefined,
        routeId: seg.type === 'transit' ? seg.routeId : undefined,
        intermediateStops,
        detour: seg.type === 'transit' ? seg.detour : undefined,
      };
      if (seg.type === 'transit') {
        const tripKey = seg.tripId ?? '';
        const scheduled = scheduledLegTimes(leg, adjDepartSec + ctx.dayOffsetSec);
        leg.scheduledDepartureSec = scheduled.departure;
        leg.scheduledArrivalSec = scheduled.arrival;
        leg.delaySec = scheduled.departure == null ? undefined : adjDepartSec + ctx.dayOffsetSec - scheduled.departure;
        leg.arrivalDelaySec = scheduled.arrival == null ? undefined : adjArriveSec + ctx.dayOffsetSec - scheduled.arrival;
        const typicalDelay = ctx.typicalDelays?.get(tripKey);
        const p90Delay = ctx.p90Delays?.get(tripKey);
        const transferBuffer = ctx.transferBuffers?.get(tripKey);
        if (typicalDelay !== undefined) leg.typicalDelaySec = typicalDelay;
        if (p90Delay !== undefined) leg.p90DelaySec = p90Delay;
        if (transferBuffer !== undefined) leg.recommendedTransferBufferSec = transferBuffer;
        if (leg.mode === 'train' && !legLive && !ctx.tripDelays.has(tripKey) && leg.typicalDelaySec === undefined) {
          const railTypical = getCachedRailTypicalDelay(
            leg.railAgency,
            leg.trainNumber ?? leg.line,
            ctx.serviceDate,
            scheduled.departure,
          );
          if (railTypical && railTypical.sampleCount >= 5 && railTypical.typicalDelaySec >= 120) {
            leg.typicalDelaySec = railTypical.typicalDelaySec;
            leg.p90DelaySec = railTypical.p90DelaySec;
            if (leg.delayConfidence === 'scheduled') {
              leg.delayConfidence = 'historical';
            }
          }
        }
        const delayMin = Math.round((leg.delaySec ?? ctx.tripDelays.get(tripKey) ?? 0) / 60);
        if (Math.abs(delayMin) > Math.abs(maxDelayMin)) maxDelayMin = delayMin;
      }
      legs.push(leg);
    }

    const mergedLegs = mergeConsecutiveWalkLegs(legs);
    snapMetroEntranceLegs(mergedLegs, {
      fromLat: options.fromLat,
      fromLon: options.fromLon,
      toLat: options.toLat,
      toLon: options.toLon,
      boardedTrip: Boolean(options.boardedTrip),
      wheelchairMode: options.wheelchairMode,
    });
    const transitLegs = mergedLegs.filter((l) => l.mode !== 'walk');
    if (transitLegs.length === 0) continue;

    // Czasy z RAPTOR-a są już efektywne (z opóźnieniami GPS) - dokładamy
    // tylko offset dnia (zapytanie o jutro): RAPTOR liczył porą dnia.
    const adjDepartureSec = rj.departureSec + ctx.dayOffsetSec;
    const adjArrivalSec = rj.arrivalSec + ctx.dayOffsetSec;
    const durationMin = Math.max(1, Math.round((adjArrivalSec - adjDepartureSec) / 60));
    const departInMin = Math.max(0, Math.round((adjDepartureSec - ctx.currentSec) / 60));

    // Interchange description if transfers exist
    let interchange: string | undefined;
    if (rj.transfers > 0) {
      const via = Array.from(new Set(transitLegs.slice(0, -1).map((l) => l.toStop)));
      if (via.length > 0) {
        interchange = via.length === 1 ? `Przesiadka: ${via[0]}` : `Przesiadki: ${via.join(' • ')}`;
      }
    }

    connections.push({
      id: `conn-${idx + 1}-${rj.departureSec + ctx.dayOffsetSec}`,
      fromTitle: options.fromTitle,
      toTitle: options.toTitle,
      departInMin,
      departureSec: adjDepartureSec,
      arrivalSec: adjArrivalSec,
      departAt: secondsToTimeString(adjDepartureSec),
      arriveAt: secondsToTimeString(adjArrivalSec),
      durationMin,
      transfers: rj.transfers,
      delayMin: maxDelayMin,
      live: overallLive,
      legs: mergedLegs,
      interchange,
      serviceDate: ctx.serviceDate,
    });
  }

  if (!finalize) return connections;
  for (const connection of connections) {
    connection.id = stableConnectionId(connection);
  }
  return deduplicateConnections(connections);
}

/** Odświeża godziny i flagi live. Niezmienione połączenia zachowują referencje. */
export function applyLiveDelays(
  connections: Connection[],
  tripDelays: Map<string, number>,
  arrivalDelays: ReadonlyMap<string, number> = new Map(),
): Connection[] {
  if (connections.length === 0) return connections;
  const neededTripIds = new Set<string>();
  const missingRouteIds = new Set<string>();
  let hasMissingTrips = false;
  const delays = new Map<string, number>();
  const confidence = new Map<string, DelayConfidence>();

  for (const connection of connections) {
    for (const leg of connection.legs) {
      if (leg.mode === 'walk' || !leg.tripId) continue;
      if (neededTripIds.has(leg.tripId)) continue;
      neededTripIds.add(leg.tripId);
      const direct = tripDelays.get(leg.tripId);
      if (direct !== undefined) {
        delays.set(leg.tripId, direct);
        confidence.set(leg.tripId, 'live');
      } else {
        hasMissingTrips = true;
        if (leg.routeId) missingRouteIds.add(leg.routeId);
      }
    }
  }

  // Gdy wszystkie kursy z listy mają już bezpośrednie opóźnienie live (lub brak
  // feedu i brak profili R2), omijamy budowanie snapshotu dla całego miasta.
  let meta: RefreshDelayMeta | undefined;
  const hasCachedIntel = Boolean(getCachedBackendDelayIntel(getActiveCityIdSync()));
  if (hasMissingTrips && (tripDelays.size > 0 || hasCachedIntel)) {
    const snapshot = liveTracker.getRoutingSnapshot(
      undefined,
      undefined,
      missingRouteIds.size > 0 ? missingRouteIds : undefined,
    );
    const typicalDelays = new Map<string, number>();
    const p90Delays = new Map<string, number>();
    const transferBuffers = new Map<string, number>();
    for (const tripId of neededTripIds) {
      const typical = snapshot.typicalDelays.get(tripId);
      if (typical !== undefined) typicalDelays.set(tripId, typical);
      const p90 = snapshot.p90Delays.get(tripId);
      if (p90 !== undefined) p90Delays.set(tripId, p90);
      const buffer = snapshot.transferBuffers.get(tripId);
      if (buffer !== undefined) transferBuffers.set(tripId, buffer);
      if (delays.has(tripId)) continue;
      const snapDelay = snapshot.delays.get(tripId);
      if (snapDelay !== undefined) delays.set(tripId, snapDelay);
      const snapConfidence = snapshot.confidence.get(tripId);
      if (snapConfidence !== undefined) confidence.set(tripId, snapConfidence);
    }
    meta = { typicalDelays, p90Delays, transferBuffers };
  }
  const now = new Date();
  const updated = connections.map((connection) =>
    refreshConnectionTimes(connection, delays, now, confidence, arrivalDelays, meta),
  );
  return updated.every((connection, index) => connection === connections[index]) ? connections : updated;
}

/**
 * Wyznacza kandydatów przystanków początkowych (origins) wokół pozycji startu.
 * Celowo szeroko (wszystko do maxWalkM): dalszy przystanek z bezpośrednim
 * odjazdem wygrywa z najbliższym słupkiem wymagającym 3 przesiadek.
 * Kotwica jako ułatwienie może wyjść minimalnie poza limit (do +20%),
 * ale odległa kotwica (np. 1+ km) nie może wypierać bliższych przystanków.
 */
export function resolveCandidateOrigins(
  fromLat: number,
  fromLon: number,
  maxWalkM: number,
  userWalkSpeed: number,
  anchor?: { stopId?: string; lat?: number; lon?: number },
  store: LocalGtfsStore = gtfsStore,
  wheelchairMode = false,
): Array<{ stopId: string; walkM: number; walkSec: number }> {
  const origins = resolveNearbyAccessStops(fromLat, fromLon, maxWalkM, userWalkSpeed, store, wheelchairMode);

  if (
    !wheelchairMode &&
    (anchor?.stopId || (anchor?.lat !== undefined && anchor?.lon !== undefined)) &&
    Number.isFinite(fromLat) && Number.isFinite(fromLon)
  ) {
    let anchorStop: { stop_id: string; stop_lat: number; stop_lon: number } | undefined;
    if (anchor?.stopId) {
      const byId = store.stops.get(anchor.stopId);
      if (byId && !isFareBoundary(byId.stop_name ?? '')) anchorStop = { stop_id: byId.stop_id, stop_lat: byId.stop_lat, stop_lon: byId.stop_lon };
    }
    if (!anchorStop && anchor?.lat !== undefined && anchor?.lon !== undefined) {
      const near = store.findNearestStops(anchor.lat, anchor.lon, 400, 1);
      if (near.length > 0) {
        anchorStop = { stop_id: near[0].stop.stop_id, stop_lat: near[0].stop.stop_lat, stop_lon: near[0].stop.stop_lon };
      }
    }
    if (anchorStop) {
      const trueDistM = Math.round(
        distanceMeters(fromLat, fromLon, anchorStop.stop_lat, anchorStop.stop_lon)
      );
      if (trueDistM <= maxWalkM * 1.2) {
        const trueWalkSec = Math.max(30, Math.round((trueDistM * WALK_DETOUR_FACTOR) / userWalkSpeed));
        const bonusWalkSec = Math.max(30, trueWalkSec - 30);
        const existing = origins.find((o) => o.stopId === anchorStop!.stop_id);
        if (existing) {
          existing.walkSec = Math.min(existing.walkSec, bonusWalkSec);
        } else {
          origins.push({ stopId: anchorStop.stop_id, walkM: trueDistM, walkSec: bonusWalkSec });
        }
      }
    }
  }

  return origins;
}

/**
 * Podróż wraca po własnych śladach: ten sam przystanek dwa razy, np. kurs
 * w jedną stronę i z powrotem, żeby dojść pieszo. Takie warianty tylko
 * marnują czas, więc odrzucamy je przed mapowaniem na UI.
 */
function revisitsStops(rj: RawJourney): boolean {
  const seen = new Set<string>();
  let prev = '';
  for (const seg of rj.segments) {
    if (seg.type !== 'transit') continue;
    for (const id of [seg.fromStopId, seg.toStopId]) {
      if (!id || id === prev) continue;
      if (seen.has(id)) return true;
      seen.add(id);
      prev = id;
    }
  }
  return false;
}

/** Pojedyncza noga piesza jako połączenie. Używane też dla startu = celu. */
function buildWalkOnlyConnection(
  options: PlanOptions,
  directM: number,
  walkDepSec: number,
  walkArrSec: number,
  walkSec: number,
  currentSec: number,
  serviceDate?: string,
): Connection {
  const walkInMin = Math.max(0, Math.round((walkDepSec - currentSec) / 60));
  return {
    id: `walk-only-${walkDepSec}`,
    fromTitle: options.fromTitle,
    toTitle: options.toTitle,
    departInMin: walkInMin,
    departureSec: walkDepSec,
    arrivalSec: walkArrSec,
    departAt: secondsToTimeString(walkDepSec),
    arriveAt: secondsToTimeString(walkArrSec),
    durationMin: Math.max(1, Math.round(walkSec / 60)),
    transfers: 0,
    delayMin: 0,
    live: false,
    serviceDate,
    legs: [
      {
        id: 'walk-only-l1',
        mode: 'walk',
        wheelchairPath: options.wheelchairMode || undefined,
        fromStop: options.fromTitle,
        toStop: options.toTitle,
        fromStopId: 'origin',
        toStopId: 'destination',
        fromLat: options.fromLat,
        fromLon: options.fromLon,
        toLat: options.toLat,
        toLon: options.toLon,
        departAt: secondsToTimeString(walkDepSec),
        arriveAt: secondsToTimeString(walkArrSec),
        stopsCount: 0,
        walkM: directM,
        live: false,
      },
    ],
  };
}


interface BoardedStopFeed {
  alightIdx: number;
  alightStop: LegStop;
  alightSec: number;
  walkM: number;
  walkSec: number;
  readySec: number;
}

function resolveTelemetryCityId(store: LocalGtfsStore): string {
  if (store === polskaStore) return 'polska';
  return store.cityId ?? getActiveCityIdSync();
}

function buildPlanSnapshot(
  store: LocalGtfsStore,
  searchIndex: DayIndex,
  patternOffsets: Map<string, number> | undefined,
  dayOffsetSec: number,
  targetIsoDate: string,
  arriveBy: boolean,
): RoutingSnapshot {
  const base =
    dayOffsetSec === 0 && !store.cityId && store !== polskaStore
      ? liveTracker.getRoutingSnapshot(searchIndex, patternOffsets)
      : emptyRoutingSnapshot();
  return applyTelemetryToSnapshot(base, searchIndex, store, {
    cityId: resolveTelemetryCityId(store),
    targetIsoDate,
    dayOffsetSec,
    arriveBy,
    patternOffsets,
  });
}

function mergeRoutingSnapshots(prev: RoutingSnapshot, next: RoutingSnapshot): RoutingSnapshot {
  const delays = new Map(prev.delays);
  for (const [k, v] of next.delays) delays.set(k, v);
  const confidence = new Map(prev.confidence);
  for (const [k, v] of next.confidence) confidence.set(k, v);
  const transferBuffers = new Map(prev.transferBuffers);
  for (const [k, v] of next.transferBuffers) {
    transferBuffers.set(k, Math.max(transferBuffers.get(k) ?? 0, v));
  }
  const typicalDelays = new Map(prev.typicalDelays);
  for (const [k, v] of next.typicalDelays) typicalDelays.set(k, v);
  const p90Delays = new Map(prev.p90Delays);
  for (const [k, v] of next.p90Delays) {
    p90Delays.set(k, Math.max(p90Delays.get(k) ?? 0, v));
  }
  const blockedTripIds = new Set(prev.blockedTripIds);
  for (const id of next.blockedTripIds) blockedTripIds.add(id);
  const tripPenalties = new Map(prev.tripPenalties);
  for (const [k, v] of next.tripPenalties) {
    tripPenalties.set(k, Math.max(tripPenalties.get(k) ?? 0, v));
  }
  return {
    delays,
    confidence,
    transferBuffers,
    typicalDelays,
    p90Delays,
    blockedTripIds,
    tripPenalties,
  };
}

function selectBoardedJourneys(
  journeys: RawJourney[],
  refSec: number,
  cost: CostParams,
  uncertaintyPenalty: ReadonlyMap<string, number>,
  p90Delays?: ReadonlyMap<string, number>,
  limit = 12,
): RawJourney[] {
  const walkSecOf = (j: RawJourney) =>
    j.segments.reduce((sum, s) => (s.type === "walk" ? sum + Math.max(0, s.arriveSec - s.departSec) : sum), 0);
  const scored = journeys.map((j) => {
    const walk = walkSecOf(j);
    const transit = j.segments.filter((s) => s.type === "transit");
    let transferP90Pen = 0;
    if (p90Delays && p90Delays.size > 0) {
      let prevTransit: JourneySegment | null = null;
      let transferWalkSec = 0;
      for (let i = 0; i < j.segments.length; i++) {
        const s = j.segments[i];
        if (s.type === "walk") {
          if (prevTransit !== null) transferWalkSec += Math.max(0, s.arriveSec - s.departSec);
          continue;
        }
        if (prevTransit !== null && prevTransit.tripId) {
          const feederP90 = p90Delays.get(prevTransit.tripId) ?? 0;
          if (feederP90 >= 180) {
            const slack = s.departSec - prevTransit.arriveSec - transferWalkSec;
            const effectiveSlack = slack - Math.round(feederP90 * 0.5);
            const rawPen = transferComfortPenaltySec(slack, transferWalkSec, prevTransit.mode, s.mode);
            const adjPen = transferComfortPenaltySec(effectiveSlack, transferWalkSec, prevTransit.mode, s.mode);
            transferP90Pen += Math.max(0, adjPen - rawPen);
          }
        }
        prevTransit = s;
        transferWalkSec = 0;
      }
    }
    const c =
      j.arrivalSec -
      refSec +
      (Math.max(1, cost.walkReluctance) - 1) * walk +
      j.transfers * cost.transferPenaltySec +
      transit.reduce((sum, s) => sum + (uncertaintyPenalty.get(s.tripId ?? "") ?? 0), 0) +
      transferP90Pen;
    return {
      j,
      cost: c,
      walk,
      chain: transit.map((s) => `${s.tripId ?? ""}@${s.fromStopId}>${s.toStopId}`).join("|"),
      combo: transit.map((s) => s.line ?? "").join("+"),
    };
  });

  scored.sort((a, b) => a.cost - b.cost || a.j.transfers - b.j.transfers || a.j.arrivalSec - b.j.arrivalSec);

  const byChain = new Set<string>();
  const unique = scored.filter((x) => {
    if (byChain.has(x.chain)) return false;
    byChain.add(x.chain);
    return true;
  });

  const front = unique.filter(
    (x) =>
      !unique.some(
        (y) =>
          y !== x &&
          y.j.arrivalSec <= x.j.arrivalSec &&
          y.j.transfers <= x.j.transfers &&
          y.walk <= x.walk + 30 &&
          y.cost <= x.cost &&
          (y.j.arrivalSec < x.j.arrivalSec ||
            y.j.transfers < x.j.transfers ||
            y.walk < x.walk - 30 ||
            y.cost < x.cost),
      ),
  );

  const perCombo = new Map<string, number>();
  const result: RawJourney[] = [];
  for (const x of front) {
    const count = perCombo.get(x.combo) ?? 0;
    if (count >= 3) continue;
    perCombo.set(x.combo, count + 1);
    result.push(x.j);
    if (result.length >= limit) break;
  }

  if (result.length > 0 && front.length > 0) {
    let fastest = front[0].j;
    for (const x of front) {
      if (x.j.arrivalSec < fastest.arrivalSec) fastest = x.j;
    }
    if (!result.includes(fastest)) {
      if (result.length >= limit) result.pop();
      result.push(fastest);
    }
  }
  return result;
}

/**
 * Planuje dalszą podróż z pokładu jadącego pojazdu: zwraca opcje bez przesiadki
 * (wysiadka przy celu + dojście) oraz warianty z 1+ przesiadkami od kolejnych
 * przystanków na trasie kursu (włącznie z sąsiednimi słupkami w zasięgu spaceru).
 */
async function planFromBoardedTrip(
  options: PlanOptions,
  store: LocalGtfsStore = gtfsStore,
): Promise<Connection[]> {
  const boarded = options.boardedTrip!;
  const now = new Date();
  const nowWarsaw = warsawNow(now);
  const currentSec = nowWarsaw.sec;

  const rawTarget = Math.max(-86400 * 2, Math.round(options.departureTimeSec ?? currentSec));
  const horizonSec = options.searchAheadSec ?? 10800;
  const slices = options.dayIndex
    ? {
        departureSec: ((rawTarget % 86400) + 86400) % 86400,
        dayOffsetSec: Math.floor(rawTarget / 86400) * 86400,
        searchStartSec: ((rawTarget % 86400) + 86400) % 86400,
        searchIndex: options.dayIndex,
        patternOffsets: undefined,
      }
    : await buildSearchSlices(rawTarget, false, store, horizonSec);

  const { dayOffsetSec, searchStartSec, searchIndex, patternOffsets } = slices;
  const dayShift = Math.round(dayOffsetSec / 86400);
  const targetWarsaw = dayShift === 0 ? nowWarsaw : shiftWarsawDate(nowWarsaw, dayShift);

  const maxTransfers = Math.max(0, Math.min(3, Math.round(options.maxTransfers ?? 2)));
  const modes: TransitModePreference =
    options.modes === "tram" || options.modes === "bus" ? options.modes : "all";
  const minTransferSec = Math.max(0, Math.min(600, Math.round(options.minTransferSec ?? 120)));
  const allow = options.allowedTransferModes;
  const trainsEnabled = allow?.train ?? options.trainsEnabled ?? true;
  const cableEnabled = allow?.cable ?? options.cableEnabled ?? true;
  const trainMinTransferSec = Math.max(0, Math.min(1200, Math.round(options.trainMinTransferSec ?? 300)));
  const maxWalkM = Math.max(100, Math.min(2000, Math.round(options.maxWalkM ?? 800)));
  const userWalkSpeed = Math.max(0.8, Math.min(2.0, options.walkSpeedMps ?? WALK_SPEED_MPS));
  const cost = options.wheelchairMode ? WHEELCHAIR_COST : DEFAULT_COST;

  await liveTracker.ensureFresh();
  const vehicleModels = options.wheelchairMode && dayOffsetSec === 0 && store === gtfsStore
    ? currentVehicleModels()
    : undefined;
  const snapshot = buildPlanSnapshot(
    store,
    searchIndex,
    patternOffsets,
    dayOffsetSec,
    targetWarsaw.isoDate,
    options.arriveBySec !== undefined && Number.isFinite(options.arriveBySec),
  );

  const tripStops = await buildTripStops(boarded.tripId, store);
  if (tripStops.length < 2) return [];

  const trip = store.trips.get(boarded.tripId);
  const route = trip
    ? store.routes.get(trip.route_id)
    : boarded.routeId
      ? store.routes.get(boarded.routeId)
      : undefined;
  const line = boarded.line || route?.route_short_name || "MPK";
  const mode: LegMode = boarded.mode ?? classifyTransitMode(route?.route_type, line);
  const direction = boarded.direction || trip?.trip_headsign || "";
  const routeId = boarded.routeId || trip?.route_id || route?.route_id;

  const tripDelays = new Map(snapshot.delays);
  const confidence = new Map(snapshot.confidence);
  if (boarded.delaySec !== undefined && !tripDelays.has(boarded.tripId)) {
    tripDelays.set(boarded.tripId, boarded.delaySec);
    confidence.set(boarded.tripId, "live");
  }
  const rawDelaySec = tripDelays.get(boarded.tripId) ?? 0;
  const delayRefSec = options.departureTimeSec !== undefined ? searchStartSec : currentSec;

  // stop_times mogą mieć godziny 24:xx+ (nocny kurs z poprzedniej doby).
  // Sprowadź cały kurs do doby punktu startowego, inaczej porównania z
  // searchStartSec (0..86399) dają przyjazd +1 dzień i ogromny czas podróży.
  const firstSchedSec = tripStops[0].arriveSec ?? tripStops[0].departSec ?? searchStartSec;
  const tripDayShiftSec = Math.round((searchStartSec - firstSchedSec) / 86400) * 86400;
  const delayRefTripSec = delayRefSec + tripDayShiftSec;

  const effArr: number[] = [];
  const effDep: number[] = [];
  for (let i = 0; i < tripStops.length; i++) {
    const st = tripStops[i];
    const schedArr = (st.arriveSec ?? st.departSec ?? searchStartSec) + tripDayShiftSec;
    const schedDep = (st.departSec ?? st.arriveSec ?? searchStartSec) + tripDayShiftSec;
    let a =
      rawDelaySec === 0
        ? schedArr
        : schedArr + predictDelaySec(rawDelaySec, schedArr - (delayRefTripSec - rawDelaySec), "arrive", mode);
    let d =
      rawDelaySec === 0
        ? schedDep
        : schedDep + predictDelaySec(rawDelaySec, schedDep - (delayRefTripSec - rawDelaySec), "board", mode);
    if (i > 0) {
      a = Math.max(a, effArr[i - 1]);
      d = Math.max(d, a);
    } else {
      d = Math.max(d, a);
    }
    effArr.push(a);
    effDep.push(d);
  }

  // Zbuduj dystanse narastające wzdłuż przystanków kursu (dla projekcji pozycji pojazdu/usera).
  const cumDist: number[] = new Array(tripStops.length).fill(0);
  const polyCoords: [number, number][] = [];
  const polyStopIndices: number[] = [];
  for (let i = 0; i < tripStops.length; i++) {
    const st = tripStops[i];
    if (st.lat !== undefined && st.lon !== undefined && Number.isFinite(st.lat) && Number.isFinite(st.lon)) {
      if (polyCoords.length > 0) {
        const prev = polyCoords[polyCoords.length - 1];
        const segD = distanceMeters(prev[0], prev[1], st.lat, st.lon);
        cumDist[i] = cumDist[polyStopIndices[polyStopIndices.length - 1]] + segD;
      }
      polyCoords.push([st.lat, st.lon]);
      polyStopIndices.push(i);
    } else if (i > 0) {
      cumDist[i] = cumDist[i - 1];
    }
  }

  const refLat = boarded.currentLat ?? (boarded.boardStopId ? undefined : options.fromLat);
  const refLon = boarded.currentLon ?? (boarded.boardStopId ? undefined : options.fromLon);
  const proj =
    refLat !== undefined &&
    refLon !== undefined &&
    Number.isFinite(refLat) &&
    Number.isFinite(refLon) &&
    polyCoords.length >= 2
      ? projectRoutePoint(polyCoords, refLat, refLon)
      : null;
  const hasSpatialPos = Boolean(proj && proj.offsetM <= 500);

  let boardIdx = -1;
  if (boarded.boardStopId) {
    let bestScore = Infinity;
    for (let i = 0; i < tripStops.length - 1; i++) {
      if (tripStops[i].stopId !== boarded.boardStopId) continue;
      const score = hasSpatialPos
        ? Math.abs((cumDist[i] ?? 0) - proj!.alongM)
        : Math.abs(effDep[i] - searchStartSec);
      if (score < bestScore) {
        bestScore = score;
        boardIdx = i;
      }
    }
  }
  if (boardIdx < 0 && hasSpatialPos) {
    boardIdx = 0;
    for (let i = 0; i < tripStops.length - 1; i++) {
      if (cumDist[i] <= proj!.alongM + 35) boardIdx = i;
    }
  }
  if (boardIdx < 0) {
    boardIdx = 0;
    for (let i = 0; i < tripStops.length - 1; i++) {
      if (effDep[i] <= searchStartSec) boardIdx = i;
    }
  }

  let minAlightIdx = Math.min(tripStops.length - 1, boardIdx + 1);
  if (hasSpatialPos) {
    if (proj!.alongM > proj!.totalM + 100 && effArr[tripStops.length - 1] < searchStartSec - 60) {
      return [];
    }
    while (
      minAlightIdx < tripStops.length - 1 &&
      (cumDist[minAlightIdx] - proj!.alongM < 60 || effArr[minAlightIdx] < searchStartSec - 120)
    ) {
      minAlightIdx++;
    }
  } else {
    while (minAlightIdx < tripStops.length - 1 && effArr[minAlightIdx] < searchStartSec + 15) {
      minAlightIdx++;
    }
  }

  const alightSec: number[] = new Array(tripStops.length).fill(0);
  for (let i = minAlightIdx; i < tripStops.length; i++) {
    let t = effArr[i];
    if (hasSpatialPos) {
      const remM = Math.max(0, cumDist[i] - proj!.alongM);
      const minTravel = remM > 0 ? Math.max(15, Math.round(remM / 6.0)) : 15;
      t = Math.max(t, searchStartSec + minTravel);
    } else {
      t = Math.max(t, searchStartSec + 15);
    }
    if (i > minAlightIdx) {
      t = Math.max(t, alightSec[i - 1] + 10);
    }
    alightSec[i] = t;
  }

  const boardStop = tripStops[boardIdx];
  const boardDepartSec = effDep[boardIdx];

  const isBanned = (m: string | undefined): boolean => {
    if (!m || m === "walk") return false;
    if (m === "train") return !trainsEnabled;
    if (m === "cable") return !cableEnabled;
    const v = (allow as Record<string, boolean | undefined> | undefined)?.[m];
    return v === false;
  };
  const transferAllowed = (j: RawJourney): boolean => {
    const transit = j.segments.filter((s) => s.type === "transit");
    if (transit.some((s) => isBanned(s.mode))) return false;
    if (modes === "all") return true;
    return transit.every((s) => s.mode === modes || (modes === "bus" && s.mode === "trolleybus"));
  };

  const makeBoardedSeg = (alightStop: LegStop, arrSec: number, stopsCount: number): JourneySegment => ({
    type: "transit",
    tripId: boarded.tripId,
    vehicleModel: vehicleModels?.get(boarded.tripId),
    wheelchairAccessibility: options.wheelchairMode
      ? wheelchairBoarding(store.trips.get(boarded.tripId)?.wheelchair_accessible, 1, store.stops.get(alightStop.stopId)?.wheelchair_boarding)
      : undefined,
    routeId,
    line,
    mode,
    direction,
    fromStopId: boardStop.stopId,
    fromStopName: boardStop.name,
    toStopId: alightStop.stopId,
    toStopName: alightStop.name,
    departSec: boardDepartSec,
    arriveSec: arrSec,
    stopsCount,
  });

  const combinedJourneys: RawJourney[] = [];

  // 1. Opcje bez przesiadek: jedź dalej tym samym pojazdem aż pod cel.
  const destStopIdSet = options.destinationStopIds?.length ? new Set(options.destinationStopIds) : null;
  for (let i = minAlightIdx; i < tripStops.length; i++) {
    const s = tripStops[i];
    if (options.wheelchairMode && store.stops.get(s.stopId)?.wheelchair_boarding === 2) continue;
    if (isFareBoundary(s.name) && s.stopId !== options.toId && !destStopIdSet?.has(s.stopId)) {
      continue;
    }
    let walkM = 0;
    let walkSec = 0;
    if (destStopIdSet) {
      if (!destStopIdSet.has(s.stopId)) continue;
    } else if (s.stopId === options.toId) {
      const d =
        s.lat !== undefined && s.lon !== undefined
          ? Math.round(distanceMeters(s.lat, s.lon, options.toLat, options.toLon))
          : 0;
      walkM = Math.min(d, 50);
      walkSec = walkM <= 20 ? 0 : Math.max(30, Math.round((walkM * WALK_DETOUR_FACTOR) / userWalkSpeed));
    } else if (s.lat !== undefined && s.lon !== undefined) {
      const entranceHit = isWarsawMetroStopId(s.stopId) ? findOptimalMetroEntrance(s.stopId, options.toLat, options.toLon) : null;
      const d = entranceHit ? entranceHit.distanceM : Math.round(distanceMeters(s.lat, s.lon, options.toLat, options.toLon));
      if (d > maxWalkM) continue;
      walkM = d;
      walkSec = walkM <= 20 ? 0 : Math.max(30, Math.round((walkM * WALK_DETOUR_FACTOR) / userWalkSpeed));
    } else {
      continue;
    }

    const segs: JourneySegment[] = [makeBoardedSeg(s, alightSec[i], i - boardIdx)];
    if (walkM > 20 || walkSec > 0) {
      segs.push({
        type: "walk",
        fromStopId: s.stopId,
        fromStopName: s.name,
        toStopId: "destination",
        toStopName: options.toTitle,
        departSec: alightSec[i],
        arriveSec: alightSec[i] + walkSec,
        stopsCount: 0,
        walkMeters: walkM,
      });
    }
    combinedJourneys.push({
      departureSec: searchStartSec,
      arrivalSec: alightSec[i] + walkSec,
      transfers: 0,
      segments: segs,
    });
  }

  // 2. Opcje z przesiadkami (1..maxTransfers) od kolejnych przystanków na trasie kursu.
  if (maxTransfers >= 1) {
    const destinations = options.destinationStopIds?.length
      ? options.destinationStopIds.map((stopId) => ({ stopId, walkM: 0, walkSec: 0 }))
      : resolveNearbyAccessStops(options.toLat, options.toLon, maxWalkM, userWalkSpeed, store, options.wheelchairMode);

    if (destinations.length > 0) {
      const bestFeedByStop = new Map<string, BoardedStopFeed>();
      const registerFeed = (targetStopId: string, candidate: BoardedStopFeed) => {
        const prev = bestFeedByStop.get(targetStopId);
        if (!prev || candidate.readySec < prev.readySec) {
          bestFeedByStop.set(targetStopId, candidate);
        }
      };

      const transferWalkCap = Math.min(maxWalkM, 800);
      for (let i = minAlightIdx; i < tripStops.length; i++) {
        const s = tripStops[i];
        if (isFareBoundary(s.name) || (options.wheelchairMode && store.stops.get(s.stopId)?.wheelchair_boarding === 2)) continue;
        const arr = alightSec[i];

        registerFeed(s.stopId, {
          alightIdx: i,
          alightStop: s,
          alightSec: arr,
          walkM: 0,
          walkSec: 0,
          readySec: arr + minTransferSec,
        });

        const fps = store.footpaths.get(s.stopId);
        if (fps && fps.length > 0) {
          for (const fp of fps) {
            if (!fp.fixed && fp.distance_m > transferWalkCap) continue;
            const toStop = store.stops.get(fp.to_stop_id);
            if (!toStop || isFareBoundary(toStop.stop_name ?? "")) continue;
            const walkSec = fp.fixed
              ? fp.duration_sec
              : Math.max(45, Math.round((fp.distance_m * WALK_DETOUR_FACTOR) / userWalkSpeed));
            registerFeed(fp.to_stop_id, {
              alightIdx: i,
              alightStop: s,
              alightSec: arr,
              walkM: fp.distance_m,
              walkSec,
              readySec: arr + Math.max(minTransferSec, walkSec + 60),
            });
          }
        } else if (s.lat !== undefined && s.lon !== undefined) {
          const near = store.findNearestStops(s.lat, s.lon, Math.min(transferWalkCap, 500), 20);
          for (const n of near) {
            if (n.stop.stop_id === s.stopId) continue;
            if (isFareBoundary(n.stop.stop_name ?? "")) continue;
            const walkSec = Math.max(45, Math.round((n.distanceM * WALK_DETOUR_FACTOR) / userWalkSpeed));
            registerFeed(n.stop.stop_id, {
              alightIdx: i,
              alightStop: s,
              alightSec: arr,
              walkM: n.distanceM,
              walkSec,
              readySec: arr + Math.max(minTransferSec, walkSec + 60),
            });
          }
        }
      }

      const MAX_BOARD_AHEAD_SEC = Math.max(7200, horizonSec);
      const raptorOrigins = Array.from(bestFeedByStop.entries())
        .filter(([, feed]) => feed.readySec <= searchStartSec + MAX_BOARD_AHEAD_SEC)
        .map(([stopId, feed]) => ({
          stopId,
          walkSec: Math.max(0, feed.readySec - searchStartSec),
          walkM: 0,
        }));

      if (raptorOrigins.length > 0) {
        const batch = await runRaptorAsync(store, raptorOrigins, destinations, searchStartSec, {
          wheelchairMode: options.wheelchairMode,
          vehicleModels,
          maxTransfers: maxTransfers - 1,
          minTransferSec,
          trainsEnabled,
          cableEnabled,
          trainMinTransferSec,
          dayIndex: searchIndex,
          tripDelays,
          transferBuffers: snapshot.transferBuffers,
          blockedTripIds: snapshot.blockedTripIds,
          tripPenalties: snapshot.tripPenalties,
          nowSec: currentSec,
          allowedModes: modes,
          patternTimeOffsets: patternOffsets,
          windowSec: Math.min(MAX_BOARD_AHEAD_SEC, 5400),
          walkSpeedMps: userWalkSpeed,
          maxTransferWalkM: maxWalkM,
          cost,
        });

        for (const rj of batch) {
          if (rj.transfers > maxTransfers - 1) continue;
          if (!transferAllowed(rj)) continue;
          const transit = rj.segments.filter((seg) => seg.type === "transit");
          if (transit.length === 0) continue;
          if (transit.some((seg) => seg.tripId === boarded.tripId)) continue;

          const firstTransit = transit[0];
          const feed = bestFeedByStop.get(firstTransit.fromStopId);
          if (!feed || feed.alightIdx <= boardIdx) continue;
          if (firstTransit.departSec < feed.readySec) continue;
          if (firstTransit.mode === "train") {
            const needTrain = Math.max(trainMinTransferSec, feed.walkSec > 0 ? feed.walkSec + 60 : 0);
            if (firstTransit.departSec < feed.alightSec + needTrain) continue;
          }

          const segs: JourneySegment[] = [
            makeBoardedSeg(feed.alightStop, feed.alightSec, feed.alightIdx - boardIdx),
          ];
          if (firstTransit.fromStopId !== feed.alightStop.stopId) {
            segs.push({
              type: "walk",
              fromStopId: feed.alightStop.stopId,
              fromStopName: feed.alightStop.name,
              toStopId: firstTransit.fromStopId,
              toStopName: firstTransit.fromStopName,
              departSec: feed.alightSec,
              arriveSec: feed.alightSec + feed.walkSec,
              stopsCount: 0,
              walkMeters: feed.walkM,
            });
          }
          segs.push(...rj.segments);

          const candidate: RawJourney = {
            departureSec: searchStartSec,
            arrivalSec: rj.arrivalSec,
            transfers: rj.transfers + 1,
            segments: segs,
          };
          if (!revisitsStops(candidate)) {
            combinedJourneys.push(candidate);
          }
        }
      }
    }
  }

  if (combinedJourneys.length === 0) return [];

  const uncertaintyPenalty = snapshot.tripPenalties;
  const selected = selectBoardedJourneys(
    combinedJourneys,
    searchStartSec,
    cost,
    uncertaintyPenalty,
    snapshot.p90Delays,
  );
  const mapCtx: MapCtx = {
    currentSec,
    dayOffsetSec,
    tripDelays,
    confidence,
    typicalDelays: snapshot.typicalDelays,
    p90Delays: snapshot.p90Delays,
    transferBuffers: snapshot.transferBuffers,
    serviceDate: targetWarsaw.isoDate,
  };
  const connections = mapJourneysToConnections(selected, options, mapCtx, store, true);
  const nowStartSec = searchStartSec + dayOffsetSec;
  for (const c of connections) {
    c.boarded = true;
    c.departureSec = nowStartSec;
    c.departAt = secondsToTimeString(nowStartSec);
    c.departInMin = 0;
    c.durationMin = Math.max(1, Math.round(((c.arrivalSec ?? nowStartSec) - nowStartSec) / 60));
    c.id = stableConnectionId(c);
  }
  const arriveBySec = options.arriveBySec;
  const fitted = options.wheelchairMode
    ? await fitWheelchairPaths(connections, userWalkSpeed, nowStartSec, arriveBySec, maxWalkM)
    : connections;
  const deduped = sortConnectionsByCost(deduplicateConnections(fitted), userWalkSpeed, undefined, cost);
  // "Bądź na" obowiązuje też z pokładu.
  const result =
    arriveBySec !== undefined && Number.isFinite(arriveBySec)
      ? deduped.filter((c) => (c.arrivalSec ?? Infinity) <= arriveBySec)
      : deduped;
  if (options.onProgress && result.length > 0) {
    options.onProgress(result);
  }
  return result;
}

function currentVehicleModels(): Map<string, string> {
  const models = new Map<string, string>();
  for (const vehicle of liveTracker.snapshot()) {
    if (vehicle.matchedTripId && vehicle.model && isLowFloorVehicle(vehicle.model, vehicle.type)) {
      models.set(vehicle.matchedTripId, vehicle.model);
    }
  }
  return models;
}

export async function planConnections(
  options: PlanOptions,
  store: LocalGtfsStore = gtfsStore,
): Promise<Connection[]> {
  await store.load();
  await maybeWarmupMetroEntrances(options, store);

  if (options.boardedTrip) {
    return planFromBoardedTrip(options, store);
  }

  const now = new Date();
  const nowWarsaw = warsawNow(now);
  const currentSec = nowWarsaw.sec;

  // Wycinek dnia (+ nocny merge) przez SHARED buildSearchSlices: rozgrzewka
  // uruchamiana tym samym kodem, co samo wyszukiwanie.
  const arrivalTarget = options.arriveBySec;
  const arrivalMode = arrivalTarget !== undefined && Number.isFinite(arrivalTarget);
  const rawTarget = Math.max(
    -86400 * 2,
    Math.round(arrivalMode ? arrivalTarget : (options.departureTimeSec ?? currentSec)),
  );
  // Horyzont wypychania: tramwaje jeżdżą często (3 h), kolej rzadko (6 h,
  // pierwszy pociąg do celu bywa poza standardowym zapasem).
  const horizonSec = options.searchAheadSec ?? 10800;
  // Jeśli pełny horyzont nie leży w cache, ale 1-godzinny wycinek z rozgrzewki już jest
  // (albo mamy onProgress w mieście), liczymy najpierw pierwszą godzinę bez czekania na
  // pełny 3h odczyt SQLite i kompilację.
  const fullCached = !arrivalMode ? tryBuildCachedSearchSlices(rawTarget, store, horizonSec) : null;
  const warmOneHour =
    !arrivalMode && !fullCached && horizonSec > 3600
      ? tryBuildCachedSearchSlices(rawTarget, store, 3600)
      : null;
  const splitFirstHour =
    !arrivalMode && !fullCached && horizonSec > 3600 && (Boolean(warmOneHour) || (Boolean(options.onProgress) && store !== polskaStore));
  let loadedHorizonSec = splitFirstHour ? 3600 : horizonSec;
  const slices =
    fullCached ??
    warmOneHour ??
    (await buildSearchSlices(rawTarget, arrivalMode, store, loadedHorizonSec));
  let { departureSec, dayOffsetSec, searchStartSec, searchIndex, patternOffsets } = slices;
  const dayShift = Math.round(dayOffsetSec / 86400);
  const targetWarsaw = dayShift === 0 ? nowWarsaw : shiftWarsawDate(nowWarsaw, dayShift);
  // Przyjazd na jutro: kurs może wyjechać jeszcze dziś wieczorem, więc dolna
  // granica to „teraz” w zegarze dnia docelowego, a nie start okna przyjazdu.
  const earliestDepartureSec = arrivalMode && rawTarget >= currentSec
    ? currentSec - dayOffsetSec
    : searchStartSec;

  const maxTransfers = Math.max(0, Math.min(3, Math.round(options.maxTransfers ?? 2)));
  const modes: TransitModePreference =
    options.modes === 'tram' || options.modes === 'bus' ? options.modes : 'all';
  const minTransferSec = Math.max(0, Math.min(600, Math.round(options.minTransferSec ?? 120)));
  // Pille z ustawień wygrywają ze starymi przełącznikami: jawny wpis w
  // allowedTransferModes nadpisuje trainsEnabled i cableEnabled.
  const allow = options.allowedTransferModes;
  const trainsEnabled = allow?.train ?? options.trainsEnabled ?? true;
  const cableEnabled = allow?.cable ?? options.cableEnabled ?? true;
  const trainMinTransferSec = Math.max(0, Math.min(1200, Math.round(options.trainMinTransferSec ?? 300)));
  const maxWalkM = Math.max(100, Math.min(2000, Math.round(options.maxWalkM ?? 800)));
  const userWalkSpeed = Math.max(0.8, Math.min(2.0, options.walkSpeedMps ?? WALK_SPEED_MPS));
  const cost = options.wheelchairMode ? WHEELCHAIR_COST : DEFAULT_COST;

  // Start i cel w tym samym miejscu: RAPTOR umie tu wymyślić przejazd w jedną
  // stronę i z powrotem, a to zwykły spacer. Jedna noga piesza i koniec.
  const directM = Math.round(
    distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon)
  );
  const directWalkSec = Math.max(60, Math.round((directM * WALK_DETOUR_FACTOR) / userWalkSpeed));
  const walkArrSec = arrivalMode ? rawTarget : departureSec + dayOffsetSec + directWalkSec;
  const walkDepSec = walkArrSec - directWalkSec;
  const confirmWalks = (list: Connection[]) => options.wheelchairMode
    ? fitWheelchairPaths(list, userWalkSpeed, earliestDepartureSec + dayOffsetSec, arrivalTarget, maxWalkM)
    : Promise.resolve(list);
  if (directM <= SAME_POINT_M) {
    return confirmWalks([buildWalkOnlyConnection(options, directM, walkDepSec, walkArrSec, directWalkSec, currentSec, targetWarsaw.isoDate)]);
  }

  // 1. Resolve candidate boarding stops near origin. Jawne id (intercity:
  // stacje kolejowe z magazynu polska) pomijają szukanie po współrzędnych.
  const origins = options.originStopIds?.length
    ? options.originStopIds.map((stopId) => ({ stopId, walkM: 0, walkSec: 0 }))
    : resolveCandidateOrigins(
        options.fromLat,
        options.fromLon,
        maxWalkM,
        userWalkSpeed,
        {
          stopId: options.anchorStopId,
          lat: options.anchorStopLat,
          lon: options.anchorStopLon,
        },
        store,
        options.wheelchairMode,
      );

  // 2. Resolve candidate alighting stops near destination
  const destinations = options.destinationStopIds?.length
    ? options.destinationStopIds.map((stopId) => ({ stopId, walkM: 0, walkSec: 0 }))
    : resolveNearbyAccessStops(options.toLat, options.toLon, maxWalkM, userWalkSpeed, store, options.wheelchairMode);

  if (!origins.length || !destinations.length) {
    return options.wheelchairMode && directM <= maxWalkM
      ? confirmWalks([buildWalkOnlyConnection(options, directM, walkDepSec, walkArrSec, directWalkSec, currentSec, targetWarsaw.isoDate)])
      : [];
  }

  // 3. Range RAPTOR (z limitami z ustawień, na rozkładzie właściwego dnia).
  // Opóźnienia GPS tylko dla dzisiejszych kursów: ten sam trip_id jutro to
  // inny kurs. Tracker odświeża się w tle; planowanie nigdy nie czeka na sieć.
  await liveTracker.ensureFresh();
  const vehicleModels = options.wheelchairMode && dayOffsetSec === 0 && store === gtfsStore
    ? currentVehicleModels()
    : undefined;
  let snapshot = buildPlanSnapshot(
    store,
    searchIndex,
    patternOffsets,
    dayOffsetSec,
    targetWarsaw.isoDate,
    arrivalMode,
  );
  let tripDelays = snapshot.delays;
  let uncertaintyPenalty = snapshot.tripPenalties;
  const rawJourneys: RawJourney[] = [];
  // Jedno okno 1h daje w Ruście ~8 ms (szybciej niż podwójny split [0,900]+[900,2700]
  // i re-render), a przy pełnym cache bez onProgress liczymy cały horyzont jednym przebiegiem.
  const timeWindows: [number, number][] = arrivalMode
    ? [[0, 3600]]
    : (() => {
        const total = Math.max(0, horizonSec);
        if (total <= 3600) {
          return [[0, total]];
        }
        if (fullCached && !options.onProgress) {
          return [[0, total]];
        }
        return [
          [0, 3600],
          [3600, total - 3600],
        ];
      })();

  // Siatka bezpieczeństwa: gdyby klasyfikacja na poziomie segmentu rozjechała
  // się z klasyfikacją wzorca, odrzuć podróże z niedozwolonym pojazdem.
  // Pociągi (mode 'train') i metro (mode 'subway') wypadają z wąskich filtrów
  // same, bo nigdy nie są równe 'tram' ani 'bus'. Trolejbus jedzie z filtrem
  // autobusowym.
  // Pille z ustawień odcinają zbanowane środki na poziomie podróży: wyłączony
  // pojazd nie pojawia się w wynikach wcale (ani na start, ani na przesiadce).
  const isBanned = (mode: string | undefined): boolean => {
    if (!mode || mode === 'walk') return false;
    if (mode === 'train') return !trainsEnabled;
    if (mode === 'cable') return !cableEnabled;
    const v = (allow as Record<string, boolean | undefined> | undefined)?.[mode];
    return v === false;
  };
  const applyModeFilter = (list: RawJourney[]) => {
    const out: RawJourney[] = [];
    for (let i = 0; i < list.length; i++) {
      const j = list[i];
      let ok = true;
      for (let si = 0; si < j.segments.length; si++) {
        const s = j.segments[si];
        if (s.type !== 'transit') continue;
        if (isBanned(s.mode)) {
          ok = false;
          break;
        }
        if (modes !== 'all' && s.mode !== modes && !(modes === 'bus' && s.mode === 'trolleybus')) {
          ok = false;
          break;
        }
      }
      if (ok) out.push(j);
    }
    return out;
  };
  const mapCtx: MapCtx = {
    currentSec,
    dayOffsetSec,
    tripDelays,
    confidence: snapshot.confidence,
    typicalDelays: snapshot.typicalDelays,
    p90Delays: snapshot.p90Delays,
    transferBuffers: snapshot.transferBuffers,
    serviceDate: targetWarsaw.isoDate,
  };
  const sortPartial = (list: Connection[]) =>
    sortConnectionsByCost(list, userWalkSpeed, arrivalMode ? rawTarget : undefined, cost);
  const select = (list: RawJourney[]) => {
    const allowed = applyModeFilter(list);
    const selection = {
      cost,
      uncertaintyPenalty,
      p90Delays: snapshot.p90Delays,
      arriveBySec: arrivalMode ? departureSec : undefined,
    };
    const primary = selectJourneys(allowed, searchStartSec, selection);
    if (!options.wheelchairMode || !vehicleModels?.size) return primary;
    // Zachowaj rozwiązania dla filtra, gdy szybszy kurs ma podnośnik.
    const allLow = allowed.filter((journey) => journey.segments.every((segment) =>
      segment.type === 'walk' || isLowFloorVehicle(segment.vehicleModel, segment.mode)));
    const lowFloor = selectJourneys(allLow, searchStartSec, { ...selection, limit: 4 });
    return [...new Set([...primary, ...lowFloor])];
  };

  // Brak górnego limitu wsiadania w RAPTOR-ze: „pierwszy kurs po przybyciu"
  // bywa wiele godzin później (np. zapytanie 07:20 → wsiadanie 23:29, bo to
  // pierwszy kurs danego wzorca na tym przystanku). Wszystko ponad +2 h od
  // startu wyszukiwania to nie propozycja dla użytkownika: odrzucamy od razu,
  // żeby takie kursy nie psuły listy wariantów (też częściowej w onProgress).
  // Kolej (searchAheadSec) sięga dalej: pociągi dalekobieżne jeżdżą rzadko.
  const MAX_BOARD_AHEAD_SEC = Math.max(7200, horizonSec);
  const costOpts = { cost, uncertaintyPenalty, p90Delays: snapshot.p90Delays };
  let finalSelected: RawJourney[] | null = null;

  for (let wi = 0; wi < timeWindows.length; wi++) {
    const [offsetSec, windowSec] = timeWindows[wi];
    // Dociągamy tylko brakujący ogon horyzontu (bez ponownego czytania i kompilacji
    // pierwszej godziny z SQLite). Przy przekroczeniu północy wracamy do pełnego wycinka.
    if (!arrivalMode && offsetSec + windowSec > loadedHorizonSec) {
      const tailHorizon = Math.max(0, horizonSec - loadedHorizonSec);
      const tailSlices =
        tailHorizon > 0
          ? await buildSearchSlices(rawTarget + loadedHorizonSec, false, store, tailHorizon)
          : null;
      const usedTail = Boolean(tailSlices && tailSlices.dayOffsetSec === dayOffsetSec);
      if (usedTail && tailSlices) {
        searchIndex = tailSlices.searchIndex;
        patternOffsets = tailSlices.patternOffsets;
      } else {
        const fullSlices = await buildSearchSlices(rawTarget, false, store, horizonSec);
        departureSec = fullSlices.departureSec;
        dayOffsetSec = fullSlices.dayOffsetSec;
        searchStartSec = fullSlices.searchStartSec;
        searchIndex = fullSlices.searchIndex;
        patternOffsets = fullSlices.patternOffsets;
      }
      loadedHorizonSec = horizonSec;
      const tailDayShift = Math.round(dayOffsetSec / 86400);
      const tailTargetIso =
        tailDayShift === 0 ? nowWarsaw.isoDate : shiftWarsawDate(nowWarsaw, tailDayShift).isoDate;
      const nextSnap = buildPlanSnapshot(
        store,
        searchIndex,
        patternOffsets,
        dayOffsetSec,
        tailTargetIso,
        arrivalMode,
      );
      if (usedTail) {
        // Zachowujemy opóźnienia i pewność z pierwszego okna, żeby
        // końcowe mapowanie podróży sprzed granicy ogona nie traciło flag live.
        snapshot = mergeRoutingSnapshots(snapshot, nextSnap);
      } else {
        snapshot = nextSnap;
      }
      tripDelays = snapshot.delays;
      uncertaintyPenalty = snapshot.tripPenalties;
      mapCtx.tripDelays = tripDelays;
      mapCtx.confidence = snapshot.confidence;
      mapCtx.typicalDelays = snapshot.typicalDelays;
      mapCtx.p90Delays = snapshot.p90Delays;
      mapCtx.transferBuffers = snapshot.transferBuffers;
      costOpts.uncertaintyPenalty = uncertaintyPenalty;
      costOpts.p90Delays = snapshot.p90Delays;
    }
    const batch = await runRaptorAsync(store, origins, destinations, (arrivalMode ? departureSec : searchStartSec) + offsetSec, {
      wheelchairMode: options.wheelchairMode,
      vehicleModels,
      maxTransfers,
      minTransferSec,
      trainsEnabled,
      cableEnabled,
      trainMinTransferSec,
      dayIndex: searchIndex,
      tripDelays,
      transferBuffers: snapshot.transferBuffers,
      blockedTripIds: snapshot.blockedTripIds,
      tripPenalties: snapshot.tripPenalties,
      nowSec: currentSec,
      allowedModes: modes,
      patternTimeOffsets: patternOffsets,
      windowSec,
      walkSpeedMps: userWalkSpeed,
      maxTransferWalkM: maxWalkM,
      cost,
      latestArrivalSec: arrivalMode ? departureSec : undefined,
      arriveBy: arrivalMode,
    });
    for (let i = 0; i < batch.length; i++) {
      const j = batch[i];
      const inWindow = arrivalMode
        ? j.arrivalSec <= departureSec && j.departureSec >= earliestDepartureSec
        : j.departureSec <= searchStartSec + MAX_BOARD_AHEAD_SEC;
      if (j.transfers <= maxTransfers && inWindow) {
        rawJourneys.push(j);
      }
    }

    const hasNextWindow = wi + 1 < timeWindows.length;
    let stopEarly = false;
    let selectedNow: RawJourney[] | null = null;

    // Bezstratny early-exit: jeśli bieżąca dziesiątka ma 10 wariantów i koszt
    // każdego z nich mieści się w nextOffsetSec, późniejszy odjazd nie poprawi top-10.
    if (!arrivalMode && hasNextWindow && rawJourneys.length >= 10) {
      selectedNow = select(rawJourneys);
      if (selectedNow.length >= 10) {
        const nextOffsetSec = timeWindows[wi + 1][0];
        let allWithinNext = true;
        for (let i = 0; i < selectedNow.length; i++) {
          if (journeyCost(selectedNow[i], searchStartSec, costOpts) > nextOffsetSec) {
            allWithinNext = false;
            break;
          }
        }
        if (allWithinNext) {
          stopEarly = true;
          finalSelected = selectedNow;
        }
      }
    }

    // Progres emitujemy tylko przed kolejnym oknem: na ostatnim oknie od razu
    // zwracamy wynik finalny, bez powtarzania selekcji, mapowania i setTimeout(0).
    if (options.onProgress && rawJourneys.length > 0 && hasNextWindow && !stopEarly) {
      const partial = sortPartial(
        await confirmWalks(mapJourneysToConnections(selectedNow ?? select(rawJourneys), options, mapCtx, store)),
      );
      if (partial.length > 0) {
        options.onProgress(partial);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    if (stopEarly) break;
  }

  // Jedna wspólna selekcja (dominacja + różnorodność) na CAŁYM zbiorze
  // (osobno na okno dublowałyby się te same kursy).
  const filtered = finalSelected ?? select(rawJourneys);

  // 4. Map into Connection model (bez duplikowania stableConnectionId/deduplicateConnections przed końcowym sortowaniem)
  const connections = mapJourneysToConnections(filtered, options, mapCtx, store, false, false);

  // Opcja "na piechotę" dla bliskich celów (jak w Jakdojade) - jeśli prosto
  // jest w zasięgu spaceru z ustawień, dokładamy ją do listy.
  const canStartWalk = !arrivalMode || walkDepSec >= earliestDepartureSec + dayOffsetSec;
  const walkAdded = directM > 0 && directM <= maxWalkM && canStartWalk;
  if (walkAdded) {
    connections.push(buildWalkOnlyConnection(options, directM, walkDepSec, walkArrSec, directWalkSec, currentSec, targetWarsaw.isoDate));
  }

  // Marsz bije przesiadki: gdy pieszo docierasz równie szybko jak wariantem
  // z przesiadką, taki wariant jest tylko stratą czasu (typowy przypadek:
  // cel o jeden przystanek, a RAPTOR proponuje jazdę tam i z powrotem).
  // Tylko dla krótkich spacerów, żeby nie wycinać kursów, które ktoś woła
  // wybrać zamiast 20 minut na nogach.
  if (!options.wheelchairMode && walkAdded && directWalkSec <= WALK_BEATS_TRANSIT_MAX_SEC) {
    for (let i = connections.length - 1; i >= 0; i--) {
      const c = connections[i];
      if (c.id.startsWith('walk-only-') || c.transfers === 0) continue;
      const arrivalSec = c.arrivalSec ?? c.departureSec + c.durationMin * 60;
      const worse = arrivalMode ? c.departureSec <= walkDepSec : arrivalSec >= walkArrSec;
      if (worse) connections.splice(i, 1);
    }
  }

  const finalConnections = sortPartial(await confirmWalks(connections));
  for (const connection of finalConnections) {
    connection.id = stableConnectionId(connection);
  }
  return deduplicateConnections(finalConnections);
}
