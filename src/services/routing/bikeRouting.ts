import { distanceMeters, secondsToTimeString, shiftWarsawDate, warsawNow } from '../../gtfs/geo';
import { isFareBoundary } from '../../gtfs/fareBoundary';
import {
  fetchBikeStationsForArea,
  type BikeFetchResult,
  type BikeStation,
} from '../bikeShare';
import { getActiveCityIdSync } from '../cityStore';
import { liveTracker } from '../liveTracker';
import { SETTINGS_LIMITS } from '../settings';
import {
  buildSearchSlices,
  mapJourneysToConnections,
  resolveCandidateOrigins,
  resolveNearbyAccessStops,
  type MapCtx,
  type PlanOptions,
} from './engine';
import { deduplicateConnections, stableConnectionId } from './connectionIdentity';
import { classifyTransitMode } from './network';
import { DEFAULT_COST, runRaptorAsync } from './raptor';
import { applyTelemetryToSnapshot, emptyRoutingSnapshot } from './reliability';
import { gtfsStore, polskaStore, type DayIndex, type LocalGtfsStore } from './store';
import type { Connection, Leg, TransitModePreference } from './types';

// ────────────────────────────────────────────────────────────────────────────
// Rozsądne, realistyczne domyślne parametry jazdy rowerem miejskim:
// ciężki rower miejski + światła + skrzyżowania, bez zakładania wyścigu.
// ────────────────────────────────────────────────────────────────────────────

/** Średnia miejska prędkość roweru miejskiego (~13,3 km/h z zatrzymaniami na światłach). */
const BIKE_SPEED_MPS = 3.7;
/** Współczynnik wydłużenia trasy rowerowej po ulicach względem linii prostej. */
const BIKE_DETOUR_FACTOR = 1.25;
/** Domyślny górny limit odcinka rowerem miejskim po drodze (metry). */
export const DEFAULT_MAX_BIKE_M = 5000;
/** Wypożyczenie: zeskanowanie kodu, sprawdzenie stanu i siodełka. */
export const BIKE_PICKUP_OVERHEAD_SEC = 90;
/** Zwrot: zaparkowanie, zapięcie zamka i zakończenie przejazdu. */
export const BIKE_DROPOFF_OVERHEAD_SEC = 60;
/** Spokojny zapas na przesiadkę z roweru na komunikację (bez gonienia autobusu). */
const BIKE_TO_TRANSIT_BUFFER_SEC = 180;
/** Zapas po dojściu z pojazdu do stacji przed rozpoczęciem wypożyczania roweru. */
const TRANSIT_TO_BIKE_BUFFER_SEC = 30;

const WALK_DETOUR_FACTOR = 1.15;
const DEFAULT_WALK_SPEED_MPS = 1.34;
/** Maksymalny spacer do/ze stacji rowerowej na początku lub końcu podróży. */
const MAX_STATION_WALK_M = 650;
/** Maksymalny spacer ze stacji rowerowej na przystanek przesiadkowy. */
const MAX_STATION_TO_STOP_WALK_M = 350;
/** Zapas przy dopasowaniu awaryjnym po `walk_out` / `arriveBy` (metry). */
const FALLBACK_HUB_WALK_M = 500;
/** Poniżej tego dystansu w linii prostej nie warto wypożyczać roweru. */
const MIN_BIKE_STRAIGHT_M = 550;
/** Minimalna odległość w linii prostej, aby rozważać przesiadkę rower + komunikacja. */
const MIN_MULTIMODAL_TRIP_M = 1200;
/** Minimalna długość części komunikacyjnej w wariancie rower + KM (bez bezsensownego 1 przystanku). */
const MIN_TRANSIT_LEG_STRAIGHT_M = 550;
/** Kara punktowa za stację z tylko 1 wolnym rowerem (ryzyko, że ktoś go właśnie weźmie). */
const LOW_BIKE_PENALTY_SEC = 45;
/** Kara punktowa za stację 4G bez wolnego stojaka (można zwrócić obok, ale stojak wygodniejszy). */
const FULL_RACK_4G_PENALTY_SEC = 30;
/** Ile stacji przesiadkowych bierzemy do jednej próby RAPTOR-a (z podziałem na strefy odległości). */
const MAX_HUB_STATIONS = 24;
/** Minimalny odstęp między wybranymi hubami w tej samej strefie odległości (metry). */
const MIN_HUB_SPACING_M = 300;
/** Ile najlepszych wyników z RAPTOR-a analizujemy przed dopasowaniem stacji. */
const MAX_RAPTOR_CANDIDATES = 24;
/** Maksymalna liczba wariantów na kierunek (first-mile i last-mile). */
const MAX_PER_DIRECTION = 2;

type BikePlanStatus = BikeFetchResult['status'] | 'limit';

export interface BikePlanResult {
  connections: Connection[];
  status: BikePlanStatus;
  brandName?: string;
}

function clampMaxBikeM(value?: number): number {
  const n = value != null && Number.isFinite(value) ? value : DEFAULT_MAX_BIKE_M;
  return Math.max(SETTINGS_LIMITS.maxBikeM.min, Math.min(SETTINGS_LIMITS.maxBikeM.max, Math.round(n)));
}

function estimateWalkSec(distM: number, walkSpeedMps: number): number {
  if (distM <= 15) return 0;
  return Math.max(30, Math.round((distM * WALK_DETOUR_FACTOR) / Math.max(0.8, walkSpeedMps)));
}

export function estimateBikeRideMetrics(straightM: number): { roadM: number; rideSec: number } {
  const roadM = Math.max(100, Math.round(straightM * BIKE_DETOUR_FACTOR));
  const rideSec = Math.max(120, Math.round(roadM / BIKE_SPEED_MPS));
  return { roadM, rideSec };
}

function stationAvailabilityPenalty(pickup: BikeStation, dropoff: BikeStation): number {
  let penalty = 0;
  if (pickup.bikesAvailable <= 1) penalty += LOW_BIKE_PENALTY_SEC;
  if (!dropoff.rackLocks && dropoff.freeRacks <= 0) penalty += FULL_RACK_4G_PENALTY_SEC;
  if (dropoff.rackLocks && dropoff.freeRacks <= 1) penalty += LOW_BIKE_PENALTY_SEC;
  return penalty;
}

function formatInterchange(stops: string[]): string | undefined {
  const unique: string[] = [];
  for (const raw of stops) {
    const clean = raw.trim();
    if (!clean || unique.includes(clean)) continue;
    unique.push(clean);
  }
  if (unique.length === 0) return undefined;
  return unique.length === 1 ? `Przesiadka: ${unique[0]}` : `Przesiadki: ${unique.join(' • ')}`;
}

interface CandidateStation {
  station: BikeStation;
  walkM: number;
  walkSec: number;
}

function findNearestBikeStations(
  stations: BikeStation[],
  lat: number,
  lon: number,
  maxWalkM: number,
  walkSpeedMps: number,
  role: 'pickup' | 'dropoff',
  limit = 6,
): CandidateStation[] {
  const out: CandidateStation[] = [];
  for (const station of stations) {
    if (role === 'pickup' && (!station.isRenting || station.bikesAvailable < 1)) continue;
    if (role === 'dropoff' && !station.canReturn) continue;
    const walkM = Math.round(distanceMeters(lat, lon, station.lat, station.lon));
    if (walkM > maxWalkM) continue;
    out.push({
      station,
      walkM,
      walkSec: estimateWalkSec(walkM, walkSpeedMps),
    });
  }
  out.sort((a, b) => {
    const penA =
      role === 'pickup'
        ? a.station.bikesAvailable <= 1
          ? LOW_BIKE_PENALTY_SEC
          : 0
        : a.station.freeRacks <= 0
          ? FULL_RACK_4G_PENALTY_SEC
          : 0;
    const penB =
      role === 'pickup'
        ? b.station.bikesAvailable <= 1
          ? LOW_BIKE_PENALTY_SEC
          : 0
        : b.station.freeRacks <= 0
          ? FULL_RACK_4G_PENALTY_SEC
          : 0;
    return a.walkSec + penA - (b.walkSec + penB);
  });
  return out.slice(0, limit);
}

function makeWalkLeg(
  id: string,
  fromStop: string,
  toStop: string,
  fromStopId: string,
  toStopId: string,
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
  departSec: number,
  arriveSec: number,
  walkM: number,
): Leg {
  return {
    id,
    mode: 'walk',
    fromStop,
    toStop,
    fromStopId,
    toStopId,
    fromLat,
    fromLon,
    toLat,
    toLon,
    departAt: secondsToTimeString(departSec),
    arriveAt: secondsToTimeString(arriveSec),
    scheduledDepartureSec: departSec,
    scheduledArrivalSec: arriveSec,
    stopsCount: 0,
    walkM: Math.max(10, Math.round(walkM)),
    live: false,
  };
}

function makeBikeLeg(
  id: string,
  pickup: BikeStation,
  dropoff: BikeStation,
  departSec: number,
  arriveSec: number,
  roadM: number,
): Leg {
  return {
    id,
    mode: 'bike',
    line: pickup.brand.shortName,
    direction: dropoff.name,
    fromStop: pickup.name,
    toStop: dropoff.name,
    fromStopId: pickup.id,
    toStopId: dropoff.id,
    fromLat: pickup.lat,
    fromLon: pickup.lon,
    toLat: dropoff.lat,
    toLon: dropoff.lon,
    departAt: secondsToTimeString(departSec),
    arriveAt: secondsToTimeString(arriveSec),
    scheduledDepartureSec: departSec,
    scheduledArrivalSec: arriveSec,
    stopsCount: 0,
    walkM: roadM,
    live: false,
    bikeSystemName: pickup.brand.fullName,
    bikeSystemColor: pickup.brand.color,
    bikeAvailable: pickup.bikesAvailable,
    bikeFreeRacks: dropoff.freeRacks,
    bikeRackLocks: dropoff.rackLocks,
  };
}

/**
 * Buduje najlepszy bezpośredni przejazd rowerem miejskim (pieszo -> rower -> pieszo).
 * Zwraca null, jeśli dystans przekracza limit `maxBikeM`, jest za krótki albo brakuje rowerów/miejsc zwrotu.
 */
export function buildDirectBikeConnection(
  options: PlanOptions,
  stations: BikeStation[],
  targetSec: number,
  arrivalMode: boolean,
  currentSec: number,
  walkSpeedMps: number,
  maxWalkM: number,
  serviceDate?: string,
  maxBikeM = options.maxBikeM ?? DEFAULT_MAX_BIKE_M,
): Connection | null {
  const bikeLimitM = clampMaxBikeM(maxBikeM);
  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);
  if (directM < MIN_BIKE_STRAIGHT_M || directM > bikeLimitM) {
    return null;
  }

  const stationWalkLimit = Math.max(350, Math.min(maxWalkM, MAX_STATION_WALK_M));
  const pickups = findNearestBikeStations(
    stations,
    options.fromLat,
    options.fromLon,
    stationWalkLimit,
    walkSpeedMps,
    'pickup',
    5,
  );
  const dropoffs = findNearestBikeStations(
    stations,
    options.toLat,
    options.toLon,
    stationWalkLimit,
    walkSpeedMps,
    'dropoff',
    5,
  );
  if (pickups.length === 0 || dropoffs.length === 0) return null;

  let best: {
    pickup: CandidateStation;
    dropoff: CandidateStation;
    roadM: number;
    bikeSec: number;
    totalSec: number;
    score: number;
  } | null = null;

  for (const p of pickups) {
    for (const d of dropoffs) {
      if (p.station.systemId !== d.station.systemId) continue;
      if (p.station.id === d.station.id) continue;
      const straightBikeM = distanceMeters(p.station.lat, p.station.lon, d.station.lat, d.station.lon);
      if (straightBikeM < MIN_BIKE_STRAIGHT_M) continue;
      // Rower ma sens tylko wtedy, gdy większość dystansu naprawdę jedziemy, a nie idziemy.
      if (p.walkM + d.walkM >= straightBikeM * 0.9) continue;

      const { roadM, rideSec } = estimateBikeRideMetrics(straightBikeM);
      if (roadM > bikeLimitM) continue;
      const bikeSec = BIKE_PICKUP_OVERHEAD_SEC + rideSec + BIKE_DROPOFF_OVERHEAD_SEC;
      const totalSec = p.walkSec + bikeSec + d.walkSec;
      const score = totalSec + p.walkSec * 0.6 + d.walkSec * 0.6 + stationAvailabilityPenalty(p.station, d.station);
      if (!best || score < best.score) {
        best = { pickup: p, dropoff: d, roadM, bikeSec, totalSec, score };
      }
    }
  }

  if (!best) return null;

  const departSec = arrivalMode ? targetSec - best.totalSec : targetSec;
  const arriveSec = departSec + best.totalSec;
  const bikeDepSec = departSec + best.pickup.walkSec;
  const bikeArrSec = bikeDepSec + best.bikeSec;

  const legs: Leg[] = [];
  if (best.pickup.walkM > 25 && best.pickup.walkSec > 0) {
    legs.push(
      makeWalkLeg(
        'bike-direct-w1',
        options.fromTitle,
        best.pickup.station.name,
        'origin',
        best.pickup.station.id,
        options.fromLat,
        options.fromLon,
        best.pickup.station.lat,
        best.pickup.station.lon,
        departSec,
        bikeDepSec,
        best.pickup.walkM,
      ),
    );
  }
  legs.push(
    makeBikeLeg(
      'bike-direct-b1',
      best.pickup.station,
      best.dropoff.station,
      bikeDepSec,
      bikeArrSec,
      best.roadM,
    ),
  );
  if (best.dropoff.walkM > 25 && best.dropoff.walkSec > 0) {
    legs.push(
      makeWalkLeg(
        'bike-direct-w2',
        best.dropoff.station.name,
        options.toTitle,
        best.dropoff.station.id,
        'destination',
        best.dropoff.station.lat,
        best.dropoff.station.lon,
        options.toLat,
        options.toLon,
        bikeArrSec,
        arriveSec,
        best.dropoff.walkM,
      ),
    );
  }

  const conn: Connection = {
    id: `bike-direct-${best.pickup.station.id}-${best.dropoff.station.id}-${departSec}`,
    serviceDate,
    fromTitle: options.fromTitle,
    toTitle: options.toTitle,
    departInMin: Math.max(0, Math.round((departSec - currentSec) / 60)),
    departureSec: departSec,
    arrivalSec: arriveSec,
    departAt: secondsToTimeString(departSec),
    arriveAt: secondsToTimeString(arriveSec),
    durationMin: Math.max(1, Math.round(best.totalSec / 60)),
    transfers: 0,
    delayMin: 0,
    live: false,
    legs,
  };
  conn.id = stableConnectionId(conn);
  return conn;
}

export interface BikeAccessPlan {
  pickup: CandidateStation;
  dropoff: BikeStation;
  roadM: number;
  bikeSec: number;
  walkToStopM: number;
  walkToStopSec: number;
  totalSec: number;
  stopId: string;
}

export interface BikeEgressPlan {
  pickup: BikeStation;
  dropoff: CandidateStation;
  roadM: number;
  bikeSec: number;
  walkFromStopM: number;
  walkFromStopSec: number;
  totalSec: number;
  stopId: string;
}

interface HubCandidate {
  station: BikeStation;
  anchor: CandidateStation;
  bikeM: number;
  roadM: number;
  bikeSec: number;
  score: number;
  nearStops: Array<{ stopId: string; distanceM: number }>;
}

/**
 * Wybiera przestrzennie zróżnicowane stacje przesiadkowe w 3 pasmach odległości
 * (blisko, średnio, dalej), żeby nie skupiać wszystkich kandydatów na skraju limitu.
 */
export function selectDiverseHubCandidates(
  anchors: CandidateStation[],
  otherLat: number,
  otherLon: number,
  stations: BikeStation[],
  directM: number,
  maxBikeM: number,
  role: 'dropoff' | 'pickup',
  store: LocalGtfsStore,
  dayIndex?: DayIndex,
  limit = MAX_HUB_STATIONS,
): HubCandidate[] {
  if (anchors.length === 0) return [];
  const bikeLimitM = clampMaxBikeM(maxBikeM);
  const maxStraightByLimit = Math.floor(bikeLimitM / BIKE_DETOUR_FACTOR);
  const maxStraight = Math.min(maxStraightByLimit, Math.floor(directM * 0.85));
  if (maxStraight < MIN_BIKE_STRAIGHT_M) return [];

  const maxDetourToHub = Math.min(700, directM * 0.25);
  const byStation = new Map<string, HubCandidate>();

  for (const st of stations) {
    if (role === 'dropoff' && !st.canReturn) continue;
    if (role === 'pickup' && (!st.isRenting || st.bikesAvailable < 1)) continue;

    // Znajdź najlepszą stację kotwiczącą (start dla first-mile, cel dla last-mile) w tej samej sieci.
    let bestAnchor: CandidateStation | null = null;
    let bestBikeM = 0;
    let bestRoadM = 0;
    let bestBikeSec = 0;
    let bestAnchorCost = Infinity;
    for (const anchor of anchors) {
      if (st.systemId !== anchor.station.systemId || st.id === anchor.station.id) continue;
      const bikeM = distanceMeters(anchor.station.lat, anchor.station.lon, st.lat, st.lon);
      if (bikeM < MIN_BIKE_STRAIGHT_M || bikeM > maxStraight) continue;
      const { roadM, rideSec } = estimateBikeRideMetrics(bikeM);
      if (roadM > bikeLimitM) continue;
      const bikeSec = BIKE_PICKUP_OVERHEAD_SEC + rideSec + BIKE_DROPOFF_OVERHEAD_SEC;
      const cost = anchor.walkSec + bikeSec;
      if (cost < bestAnchorCost) {
        bestAnchorCost = cost;
        bestAnchor = anchor;
        bestBikeM = bikeM;
        bestRoadM = roadM;
        bestBikeSec = bikeSec;
      }
    }
    if (!bestAnchor) continue;

    const remM = distanceMeters(st.lat, st.lon, otherLat, otherLon);
    if (remM < MIN_TRANSIT_LEG_STRAIGHT_M) continue;
    if (remM > directM + maxDetourToHub) continue;

    const rawStops = store.findNearestStops(st.lat, st.lon, MAX_STATION_TO_STOP_WALK_M, 5);
    const nearStops: Array<{ stopId: string; distanceM: number }> = [];
    let bestRouteCount = 0;
    let hasTrain = false;
    let hasSubway = false;
    let hasTram = false;
    for (const ns of rawStops) {
      if (isFareBoundary(ns.stop.stop_name ?? '')) continue;
      nearStops.push({ stopId: ns.stop.stop_id, distanceM: ns.distanceM });
      const routes = dayIndex?.stopRoutes.get(ns.stop.stop_id);
      if (routes) {
        if (routes.size > bestRouteCount) bestRouteCount = routes.size;
        for (const rId of routes) {
          const r = store.routes?.get(rId);
          if (!r) continue;
          const m = classifyTransitMode(r.route_type, r.route_short_name);
          if (m === 'train') hasTrain = true;
          else if (m === 'subway') hasSubway = true;
          else if (m === 'tram') hasTram = true;
        }
      }
    }
    if (nearStops.length === 0) continue;

    const minStopDist = nearStops[0].distanceM;
    const progress = directM - remM;
    const detour = bestBikeM + remM - directM;
    const availPen =
      role === 'pickup'
        ? st.bikesAvailable <= 1
          ? 120
          : 0
        : st.freeRacks <= 0
          ? 100
          : 0;
    // Premiujemy węzły kolejowe, metra, tramwajowe i wieloliniowe.
    const modeBonus = (hasTrain ? 260 : 0) + (hasSubway ? 220 : 0) + (hasTram ? 80 : 0);
    const hubBonus = Math.min(bestRouteCount, 12) * 35 + modeBonus;
    const score = detour * 0.9 - progress * 0.25 + minStopDist * 0.8 + availPen - hubBonus;

    byStation.set(st.id, {
      station: st,
      anchor: bestAnchor,
      bikeM: bestBikeM,
      roadM: bestRoadM,
      bikeSec: bestBikeSec,
      score,
      nearStops,
    });
  }

  const all = [...byStation.values()];
  if (all.length === 0) return [];

  // 3 pasma odległości, żeby uwzględnić zarówno krótki dojazd do węzła, jak i dłuższy odcinek.
  const span = Math.max(1, maxStraight - MIN_BIKE_STRAIGHT_M);
  const t1 = MIN_BIKE_STRAIGHT_M + span / 3;
  const t2 = MIN_BIKE_STRAIGHT_M + (span * 2) / 3;
  const bands: [HubCandidate[], HubCandidate[], HubCandidate[]] = [[], [], []];
  for (const cand of all) {
    if (cand.bikeM <= t1) bands[0].push(cand);
    else if (cand.bikeM <= t2) bands[1].push(cand);
    else bands[2].push(cand);
  }
  for (const band of bands) band.sort((a, b) => a.score - b.score);

  const selected: HubCandidate[] = [];
  const chosenIds = new Set<string>();
  const isTooClose = (cand: HubCandidate) =>
    selected.some(
      (s) => distanceMeters(s.station.lat, s.station.lon, cand.station.lat, cand.station.lon) < MIN_HUB_SPACING_M,
    );

  // Najpierw round-robin z zachowaniem minimalnego odstępu przestrzennego.
  const bandIdx = [0, 0, 0];
  while (selected.length < limit) {
    let picked = false;
    for (let bi = 0; bi < bands.length && selected.length < limit; bi++) {
      const band = bands[bi];
      while (bandIdx[bi] < band.length) {
        const cand = band[bandIdx[bi]++];
        if (chosenIds.has(cand.station.id) || isTooClose(cand)) continue;
        selected.push(cand);
        chosenIds.add(cand.station.id);
        picked = true;
        break;
      }
    }
    if (!picked) break;
  }

  // Jeśli w gęstym centrum zabrakło odległych hubów, uzupełnij najlepszymi z reszty.
  if (selected.length < limit) {
    all.sort((a, b) => a.score - b.score);
    for (const cand of all) {
      if (selected.length >= limit) break;
      if (chosenIds.has(cand.station.id)) continue;
      selected.push(cand);
      chosenIds.add(cand.station.id);
    }
  }

  return selected;
}

/**
 * Wyznacza przystanki osiągalne dojazdem rowerem miejskim ze startu (first-mile)
 * do stacji zwrotu w pobliżu przystanków komunikacji.
 */
export function buildFirstMileBikeOrigins(
  options: PlanOptions,
  stations: BikeStation[],
  walkSpeedMps: number,
  maxWalkM: number,
  maxBikeM: number,
  store: LocalGtfsStore,
  dayIndex?: DayIndex,
): {
  raptorOrigins: Array<{ stopId: string; walkM: number; walkSec: number }>;
  plans: Map<string, BikeAccessPlan>;
  hubs: HubCandidate[];
} {
  const stationWalkLimit = Math.max(350, Math.min(maxWalkM, MAX_STATION_WALK_M));
  const pickups = findNearestBikeStations(
    stations,
    options.fromLat,
    options.fromLon,
    stationWalkLimit,
    walkSpeedMps,
    'pickup',
    3,
  );
  if (pickups.length === 0) return { raptorOrigins: [], plans: new Map(), hubs: [] };

  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);
  const hubs = selectDiverseHubCandidates(
    pickups,
    options.toLat,
    options.toLon,
    stations,
    directM,
    maxBikeM,
    'dropoff',
    store,
    dayIndex,
  );

  const plans = new Map<string, BikeAccessPlan>();
  const bestStopTime = new Map<string, number>();

  for (const hub of hubs) {
    for (const ns of hub.nearStops) {
      const walkToStopSec = estimateWalkSec(ns.distanceM, walkSpeedMps);
      const totalSec =
        hub.anchor.walkSec + hub.bikeSec + walkToStopSec + BIKE_TO_TRANSIT_BUFFER_SEC;
      const prev = bestStopTime.get(ns.stopId);
      if (prev != null && prev <= totalSec) continue;
      bestStopTime.set(ns.stopId, totalSec);
      plans.set(ns.stopId, {
        pickup: hub.anchor,
        dropoff: hub.station,
        roadM: hub.roadM,
        bikeSec: hub.bikeSec,
        walkToStopM: Math.round(ns.distanceM),
        walkToStopSec,
        totalSec,
        stopId: ns.stopId,
      });
    }
  }

  const raptorOrigins = [...bestStopTime.entries()].map(([stopId, walkSec]) => ({
    stopId,
    walkM: 100,
    walkSec,
  }));
  return { raptorOrigins, plans, hubs };
}

/**
 * Wyznacza przystanki, z których opłaca się przesiąść na rower miejski na ostatni odcinek (last-mile).
 */
export function buildLastMileBikeDestinations(
  options: PlanOptions,
  stations: BikeStation[],
  walkSpeedMps: number,
  maxWalkM: number,
  maxBikeM: number,
  store: LocalGtfsStore,
  dayIndex?: DayIndex,
): {
  raptorDestinations: Array<{ stopId: string; walkM: number; walkSec: number }>;
  plans: Map<string, BikeEgressPlan>;
  hubs: HubCandidate[];
} {
  const stationWalkLimit = Math.max(350, Math.min(maxWalkM, MAX_STATION_WALK_M));
  const dropoffs = findNearestBikeStations(
    stations,
    options.toLat,
    options.toLon,
    stationWalkLimit,
    walkSpeedMps,
    'dropoff',
    3,
  );
  if (dropoffs.length === 0) return { raptorDestinations: [], plans: new Map(), hubs: [] };

  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);
  const hubs = selectDiverseHubCandidates(
    dropoffs,
    options.fromLat,
    options.fromLon,
    stations,
    directM,
    maxBikeM,
    'pickup',
    store,
    dayIndex,
  );

  const plans = new Map<string, BikeEgressPlan>();
  const bestStopTime = new Map<string, number>();

  for (const hub of hubs) {
    for (const ns of hub.nearStops) {
      const walkFromStopSec = estimateWalkSec(ns.distanceM, walkSpeedMps);
      const totalSec =
        TRANSIT_TO_BIKE_BUFFER_SEC + walkFromStopSec + hub.bikeSec + hub.anchor.walkSec;
      const prev = bestStopTime.get(ns.stopId);
      if (prev != null && prev <= totalSec) continue;
      bestStopTime.set(ns.stopId, totalSec);
      plans.set(ns.stopId, {
        pickup: hub.station,
        dropoff: hub.anchor,
        roadM: hub.roadM,
        bikeSec: hub.bikeSec,
        walkFromStopM: Math.round(ns.distanceM),
        walkFromStopSec,
        totalSec,
        stopId: ns.stopId,
      });
    }
  }

  const raptorDestinations = [...bestStopTime.entries()].map(([stopId, walkSec]) => ({
    stopId,
    walkM: 100,
    walkSec,
  }));
  return { raptorDestinations, plans, hubs };
}

/**
 * Dopasowuje plan first-mile nawet w trybie `arriveBy`, gdzie RAPTOR składa
 * początkowy spacer `walk_from -> first_stop` w jedną nogę `origin -> walk_from`.
 */
export function findAccessPlanForConnection(
  conn: Connection,
  firstTransit: Leg,
  plans: Map<string, BikeAccessPlan>,
  hubs: HubCandidate[],
  walkSpeedMps: number,
  maxWalkM: number,
): BikeAccessPlan | null {
  if (firstTransit.fromStopId) {
    const direct = plans.get(firstTransit.fromStopId);
    if (direct) return direct;
  }
  const firstWalk = conn.legs[0];
  const foldedStopId =
    firstWalk?.mode === 'walk' && firstWalk.fromStopId === 'origin' ? firstWalk.toStopId : undefined;
  const folded = foldedStopId ? plans.get(foldedStopId) : undefined;
  if (folded && firstTransit.fromLat != null && firstTransit.fromLon != null) {
    const walkToStopM = Math.round(
      distanceMeters(folded.dropoff.lat, folded.dropoff.lon, firstTransit.fromLat, firstTransit.fromLon),
    );
    const walkLimit = Math.max(MAX_STATION_TO_STOP_WALK_M, Math.min(maxWalkM, FALLBACK_HUB_WALK_M));
    if (walkToStopM <= walkLimit) {
      const walkToStopSec = estimateWalkSec(walkToStopM, walkSpeedMps);
      return {
        ...folded,
        walkToStopM,
        walkToStopSec,
        totalSec: folded.pickup.walkSec + folded.bikeSec + walkToStopSec + BIKE_TO_TRANSIT_BUFFER_SEC,
        stopId: firstTransit.fromStopId ?? folded.stopId,
      };
    }
  }
  if (firstTransit.fromLat == null || firstTransit.fromLon == null) return null;
  const walkLimit = Math.max(MAX_STATION_TO_STOP_WALK_M, Math.min(maxWalkM, FALLBACK_HUB_WALK_M));
  let best: BikeAccessPlan | null = null;
  for (const hub of hubs) {
    const walkToStopM = Math.round(
      distanceMeters(hub.station.lat, hub.station.lon, firstTransit.fromLat, firstTransit.fromLon),
    );
    if (walkToStopM > walkLimit) continue;
    const walkToStopSec = estimateWalkSec(walkToStopM, walkSpeedMps);
    const totalSec = hub.anchor.walkSec + hub.bikeSec + walkToStopSec + BIKE_TO_TRANSIT_BUFFER_SEC;
    if (!best || totalSec < best.totalSec) {
      best = {
        pickup: hub.anchor,
        dropoff: hub.station,
        roadM: hub.roadM,
        bikeSec: hub.bikeSec,
        walkToStopM,
        walkToStopSec,
        totalSec,
        stopId: firstTransit.fromStopId ?? '',
      };
    }
  }
  return best;
}

/**
 * Dopasowuje plan last-mile nawet wtedy, gdy RAPTOR dodał `walk_out` między
 * końcem ostatniego kursu a przystankiem przy stacji rowerowej (`mergeConsecutiveWalks`
 * nadpisuje wtedy ID przystanku docelowego wartością `'destination'`).
 */
export function findEgressPlanForConnection(
  lastTransit: Leg,
  plans: Map<string, BikeEgressPlan>,
  hubs: HubCandidate[],
  walkSpeedMps: number,
  maxWalkM: number,
): BikeEgressPlan | null {
  if (lastTransit.toStopId) {
    const direct = plans.get(lastTransit.toStopId);
    if (direct) return direct;
  }
  if (lastTransit.toLat == null || lastTransit.toLon == null) return null;
  const walkLimit = Math.max(MAX_STATION_TO_STOP_WALK_M, Math.min(maxWalkM, FALLBACK_HUB_WALK_M));
  let best: BikeEgressPlan | null = null;
  for (const hub of hubs) {
    const walkFromStopM = Math.round(
      distanceMeters(lastTransit.toLat, lastTransit.toLon, hub.station.lat, hub.station.lon),
    );
    if (walkFromStopM > walkLimit) continue;
    const walkFromStopSec = estimateWalkSec(walkFromStopM, walkSpeedMps);
    const totalSec = TRANSIT_TO_BIKE_BUFFER_SEC + walkFromStopSec + hub.bikeSec + hub.anchor.walkSec;
    if (!best || totalSec < best.totalSec) {
      best = {
        pickup: hub.station,
        dropoff: hub.anchor,
        roadM: hub.roadM,
        bikeSec: hub.bikeSec,
        walkFromStopM,
        walkFromStopSec,
        totalSec,
        stopId: lastTransit.toStopId ?? '',
      };
    }
  }
  return best;
}

function hasMeaningfulTransitPortion(conn: Connection): boolean {
  const transit = conn.legs.filter((l) => l.mode !== 'walk' && l.mode !== 'bike');
  if (transit.length === 0) return false;
  for (let i = 1; i < transit.length; i++) {
    const prev = transit[i - 1];
    const cur = transit[i];
    if (prev.mode === cur.mode && prev.line && cur.line && prev.line === cur.line) {
      return false;
    }
  }
  if (transit.some((l) => l.mode === 'cable' || l.mode === 'train' || l.mode === 'subway')) {
    return true;
  }
  if (transit.length >= 2) return true;
  const leg = transit[0];
  if (leg.fromLat != null && leg.fromLon != null && leg.toLat != null && leg.toLon != null) {
    if (distanceMeters(leg.fromLat, leg.fromLon, leg.toLat, leg.toLon) < MIN_TRANSIT_LEG_STRAIGHT_M) {
      return false;
    }
  }
  return leg.stopsCount >= 2;
}

export function attachFirstMileBikeLegs(
  conn: Connection,
  options: PlanOptions,
  plan: BikeAccessPlan,
  currentSec: number,
  rawTarget: number,
  arrivalMode: boolean,
): Connection | null {
  const firstTransitIdx = conn.legs.findIndex((l) => l.mode !== 'walk');
  if (firstTransitIdx < 0) return null;
  const firstTransit = conn.legs[firstTransitIdx];
  const boardSec = firstTransit.scheduledDepartureSec != null
    ? firstTransit.scheduledDepartureSec + (firstTransit.delaySec ?? 0)
    : conn.departureSec + plan.totalSec;

  // Odliczamy wstecz od planowanego wsiadania z pełnym buforem na przesiadkę.
  const walkToStopArrSec = boardSec - BIKE_TO_TRANSIT_BUFFER_SEC;
  const walkToStopDepSec = walkToStopArrSec - plan.walkToStopSec;
  const bikeArrSec = walkToStopDepSec;
  const bikeDepSec = bikeArrSec - plan.bikeSec;
  const startSec = bikeDepSec - plan.pickup.walkSec;
  if (!arrivalMode && startSec < rawTarget - 60) return null;

  const prefix: Leg[] = [];
  if (plan.pickup.walkM > 25 && plan.pickup.walkSec > 0) {
    prefix.push(
      makeWalkLeg(
        `${conn.id}-bw0`,
        options.fromTitle,
        plan.pickup.station.name,
        'origin',
        plan.pickup.station.id,
        options.fromLat,
        options.fromLon,
        plan.pickup.station.lat,
        plan.pickup.station.lon,
        startSec,
        bikeDepSec,
        plan.pickup.walkM,
      ),
    );
  }
  prefix.push(
    makeBikeLeg(
      `${conn.id}-b1`,
      plan.pickup.station,
      plan.dropoff,
      bikeDepSec,
      bikeArrSec,
      plan.roadM,
    ),
  );
  if (plan.walkToStopM > 20 && firstTransit.fromLat != null && firstTransit.fromLon != null) {
    prefix.push(
      makeWalkLeg(
        `${conn.id}-bw1`,
        plan.dropoff.name,
        firstTransit.fromStop,
        plan.dropoff.id,
        firstTransit.fromStopId || firstTransit.fromStop,
        plan.dropoff.lat,
        plan.dropoff.lon,
        firstTransit.fromLat,
        firstTransit.fromLon,
        walkToStopDepSec,
        walkToStopArrSec,
        plan.walkToStopM,
      ),
    );
  }

  const tailLegs = conn.legs.slice(firstTransitIdx);
  const newLegs = [...prefix, ...tailLegs];
  const arrivalSec = conn.arrivalSec ?? conn.departureSec + conn.durationMin * 60;
  const totalDurSec = Math.max(60, arrivalSec - startSec);
  const viaStops = newLegs
    .filter((l) => l.mode !== 'walk')
    .slice(0, -1)
    .map((l, idx) => (idx === 0 ? firstTransit.fromStop : l.toStop));
  const updated: Connection = {
    ...conn,
    departureSec: startSec,
    departAt: secondsToTimeString(startSec),
    departInMin: Math.max(0, Math.round((startSec - currentSec) / 60)),
    durationMin: Math.max(1, Math.round(totalDurSec / 60)),
    transfers: conn.transfers + 1,
    interchange: formatInterchange(viaStops),
    legs: newLegs,
  };
  updated.id = stableConnectionId(updated);
  return updated;
}

export function attachLastMileBikeLegs(
  conn: Connection,
  options: PlanOptions,
  plan: BikeEgressPlan,
  rawTarget: number,
  arrivalMode: boolean,
): Connection | null {
  let lastTransitIdx = -1;
  for (let i = conn.legs.length - 1; i >= 0; i--) {
    if (conn.legs[i].mode !== 'walk') {
      lastTransitIdx = i;
      break;
    }
  }
  if (lastTransitIdx < 0) return null;
  const lastTransit = conn.legs[lastTransitIdx];
  const alightSec = lastTransit.scheduledArrivalSec != null
    ? lastTransit.scheduledArrivalSec + (lastTransit.arrivalDelaySec ?? lastTransit.delaySec ?? 0)
    : (conn.arrivalSec ?? conn.departureSec + conn.durationMin * 60) - plan.totalSec;

  // Pasażer rusza ze słupka od razu po wysiadaniu; drobny bufor idzie na wypożyczenie na stacji.
  const walkFromStopDepSec = alightSec;
  const walkFromStopArrSec = walkFromStopDepSec + plan.walkFromStopSec;
  const bikeDepSec = walkFromStopArrSec + TRANSIT_TO_BIKE_BUFFER_SEC;
  const bikeArrSec = bikeDepSec + plan.bikeSec;
  const endSec = bikeArrSec + plan.dropoff.walkSec;
  if (arrivalMode && endSec > rawTarget + 60) return null;

  const suffix: Leg[] = [];
  if (plan.walkFromStopM > 20 && lastTransit.toLat != null && lastTransit.toLon != null) {
    suffix.push(
      makeWalkLeg(
        `${conn.id}-bw2`,
        lastTransit.toStop,
        plan.pickup.name,
        lastTransit.toStopId || lastTransit.toStop,
        plan.pickup.id,
        lastTransit.toLat,
        lastTransit.toLon,
        plan.pickup.lat,
        plan.pickup.lon,
        walkFromStopDepSec,
        walkFromStopArrSec,
        plan.walkFromStopM,
      ),
    );
  }
  suffix.push(
    makeBikeLeg(
      `${conn.id}-b2`,
      plan.pickup,
      plan.dropoff.station,
      bikeDepSec,
      bikeArrSec,
      plan.roadM,
    ),
  );
  if (plan.dropoff.walkM > 25 && plan.dropoff.walkSec > 0) {
    suffix.push(
      makeWalkLeg(
        `${conn.id}-bw3`,
        plan.dropoff.station.name,
        options.toTitle,
        plan.dropoff.station.id,
        'destination',
        plan.dropoff.station.lat,
        plan.dropoff.station.lon,
        options.toLat,
        options.toLon,
        bikeArrSec,
        endSec,
        plan.dropoff.walkM,
      ),
    );
  }

  const headLegs = conn.legs.slice(0, lastTransitIdx + 1);
  const newLegs = [...headLegs, ...suffix];
  const totalDurSec = Math.max(60, endSec - conn.departureSec);
  const viaStops = newLegs
    .filter((l) => l.mode !== 'walk')
    .slice(0, -1)
    .map((l) => l.toStop);
  const updated: Connection = {
    ...conn,
    arrivalSec: endSec,
    arriveAt: secondsToTimeString(endSec),
    durationMin: Math.max(1, Math.round(totalDurSec / 60)),
    transfers: conn.transfers + 1,
    interchange: formatInterchange(viaStops),
    legs: newLegs,
  };
  updated.id = stableConnectionId(updated);
  return updated;
}

function sumWalkMeters(conn: Connection): number {
  let sum = 0;
  for (const l of conn.legs) {
    if (l.mode === 'walk') sum += l.walkM ?? 0;
  }
  return sum;
}

/**
 * Zostawia sensowne warianty rower + komunikacja w trybie rowerowym,
 * jednocześnie odcinając ewidentnie nieopłacalne przesiadki i objazdy.
 */
export function isMultimodalWorthShowing(
  candidate: Connection,
  transitBaseline: Connection[],
  arrivalMode: boolean,
  directBike?: Connection | null,
): boolean {
  const realTransit = transitBaseline.filter((c) => c.legs.some((l) => l.mode !== 'walk' && l.mode !== 'bike'));
  if (realTransit.length === 0) return true;

  const candArr = candidate.arrivalSec ?? candidate.departureSec + candidate.durationMin * 60;
  const candDurSec = Math.max(60, candArr - candidate.departureSec);
  const candWalkM = sumWalkMeters(candidate);
  const candTransit = candidate.legs.filter((l) => l.mode !== 'walk' && l.mode !== 'bike');

  let bestTransitArr = Infinity;
  let bestTransitDep = -Infinity;
  let bestTransitDurSec = Infinity;
  let bestTransitWalkM = Infinity;
  let minTransitTransfers = Infinity;

  for (const t of realTransit) {
    const arr = t.arrivalSec ?? t.departureSec + t.durationMin * 60;
    const dur = Math.max(60, arr - t.departureSec);
    const wM = sumWalkMeters(t);
    if (arr < bestTransitArr) {
      bestTransitArr = arr;
      bestTransitWalkM = wM;
    }
    if (t.departureSec > bestTransitDep) bestTransitDep = t.departureSec;
    if (dur < bestTransitDurSec) bestTransitDurSec = dur;
    if (t.transfers < minTransitTransfers) minTransitTransfers = t.transfers;
  }

  const pureTransitTransfers = Math.max(0, candTransit.length - 1);
  const reducesTransitTransfers = pureTransitTransfers < minTransitTransfers;

  // Jeśli ta sama linia jedzie bezpośrednio bez roweru, przesiadka na rower ma sens
  // tylko bez istotnej straty czasu (<= 3 min) albo przy wyraźnym skróceniu marszu (>= 200 m).
  if (candTransit.length === 1 && candTransit[0].line) {
    const line = candTransit[0].line;
    const mode = candTransit[0].mode;
    for (const t of realTransit) {
      if (t.transfers !== 0) continue;
      const tLeg = t.legs.find((l) => l.mode !== 'walk' && l.mode !== 'bike');
      if (!tLeg || tLeg.line !== line || tLeg.mode !== mode) continue;
      const tArr = t.arrivalSec ?? t.departureSec + t.durationMin * 60;
      const tWalkM = sumWalkMeters(t);
      const savesWalk = candWalkM + 200 <= tWalkM;
      const slower = arrivalMode ? candidate.departureSec < t.departureSec - 180 : candArr > tArr + 180;
      if (slower && !savesWalk) return false;
    }
  }

  const maxLagSec = Math.min(
    600,
    Math.max(reducesTransitTransfers ? 360 : 240, Math.round(bestTransitDurSec * 0.30)),
  );

  if (arrivalMode) {
    if (candidate.departureSec < bestTransitDep - maxLagSec) return false;
  } else if (candArr > bestTransitArr + maxLagSec) {
    return false;
  }

  // Odrzuć wariant jednocześnie wolniejszy (> 3 min) i z dłuższym marszem niż zwykła KM.
  const slowerThanBest = arrivalMode
    ? candidate.departureSec < bestTransitDep - 180
    : candArr > bestTransitArr + 180;
  if (slowerThanBest && !reducesTransitTransfers && candWalkM > bestTransitWalkM + 120) {
    return false;
  }

  if (directBike) {
    const directArr = directBike.arrivalSec ?? directBike.departureSec + directBike.durationMin * 60;
    const directDurSec = Math.max(60, directArr - directBike.departureSec);
    // Przy krótkiej części tranzytowej (< 900 m) i dostępnym bezpośrednim rowerze przesiadka nie ma sensu.
    if (candTransit.length === 1) {
      const leg = candTransit[0];
      if (
        leg.mode !== 'train' &&
        leg.mode !== 'subway' &&
        leg.mode !== 'cable' &&
        leg.fromLat != null &&
        leg.fromLon != null &&
        leg.toLat != null &&
        leg.toLon != null &&
        distanceMeters(leg.fromLat, leg.fromLon, leg.toLat, leg.toLon) < 900
      ) {
        return false;
      }
    }
    const beatsTransitSoon = arrivalMode
      ? candidate.departureSec >= bestTransitDep - 120
      : candArr <= bestTransitArr + 120;
    const muchSlowerThanDirectBike =
      candDurSec > directDurSec + 180 || (!arrivalMode && candArr > directArr + 240);
    if (muchSlowerThanDirectBike && (!beatsTransitSoon || candDurSec > directDurSec + 240)) {
      return false;
    }
  }

  return true;
}

function selectDiverseMultimodal(
  candidates: Connection[],
  arrivalMode: boolean,
  limit = MAX_PER_DIRECTION,
): Connection[] {
  const sorted = deduplicateConnections(candidates).sort((a, b) => {
    const arrA = a.arrivalSec ?? a.departureSec + a.durationMin * 60;
    const arrB = b.arrivalSec ?? b.departureSec + b.durationMin * 60;
    return arrivalMode
      ? b.departureSec - a.departureSec || a.durationMin - b.durationMin
      : arrA - arrB || a.durationMin - b.durationMin;
  });

  const picked: Connection[] = [];
  const seenSignatures = new Set<string>();

  for (const conn of sorted) {
    const sig = conn.legs
      .filter((l) => l.mode !== 'walk')
      .map((l) => (l.mode === 'bike' ? `bike:${l.fromStopId}>${l.toStopId}` : l.line ?? l.mode))
      .join('|');
    if (seenSignatures.has(sig)) continue;
    seenSignatures.add(sig);
    picked.push(conn);
    if (picked.length >= limit) return picked;
  }
  return picked;
}

/**
 * Planuje opcje z rowerem miejskim dla aktywnego zapytania:
 * 1) przejazd bezpośredni rowerem (pieszo -> rower -> pieszo),
 * 2) dojazd rowerem do przystanku + komunikacja (first-mile),
 * 3) komunikacja + dojazd rowerem do celu (last-mile).
 */
export async function planBikeConnections(
  options: PlanOptions,
  transitBaseline: Connection[],
  store: LocalGtfsStore = gtfsStore,
  signal?: AbortSignal,
): Promise<BikePlanResult> {
  if (options.boardedTrip) {
    return { connections: [], status: 'none' };
  }

  const fetched = await fetchBikeStationsForArea(
    options.fromLat,
    options.fromLon,
    options.toLat,
    options.toLon,
    signal,
  );
  if (fetched.status !== 'ok' || fetched.stations.length === 0) {
    return { connections: [], status: fetched.status };
  }

  const brandName = fetched.stations[0]?.brand.fullName;
  const now = new Date();
  const nowWarsaw = warsawNow(now);
  const currentSec = nowWarsaw.sec;
  const arrivalTarget = options.arriveBySec;
  const arrivalMode = arrivalTarget !== undefined && Number.isFinite(arrivalTarget);
  const rawTarget = Math.max(
    -86400 * 2,
    Math.round(arrivalMode ? arrivalTarget : (options.departureTimeSec ?? currentSec)),
  );
  const dayOffsetSec = Math.floor(rawTarget / 86400) * 86400;
  const dayShift = Math.round(dayOffsetSec / 86400);
  const targetWarsaw = dayShift === 0 ? nowWarsaw : shiftWarsawDate(nowWarsaw, dayShift);
  const walkSpeedMps = Math.max(0.8, Math.min(2.0, options.walkSpeedMps ?? DEFAULT_WALK_SPEED_MPS));
  const maxWalkM = Math.max(100, Math.min(2000, Math.round(options.maxWalkM ?? 800)));
  const maxBikeM = clampMaxBikeM(options.maxBikeM);

  const results: Connection[] = [];

  // 1. Bezpośredni przejazd rowerem miejskim (tylko gdy mieści się w limicie maxBikeM).
  const directBike = buildDirectBikeConnection(
    options,
    fetched.stations,
    rawTarget,
    arrivalMode,
    currentSec,
    walkSpeedMps,
    maxWalkM,
    targetWarsaw.isoDate,
    maxBikeM,
  );
  if (directBike) {
    results.push(directBike);
  }

  // 2. Warianty mieszane (rower + komunikacja): first-mile i last-mile niezależnie.
  const maxTransfers = Math.max(0, Math.min(3, Math.round(options.maxTransfers ?? 2)));
  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);

  if (maxTransfers >= 1 && directM >= MIN_MULTIMODAL_TRIP_M && !signal?.aborted) {
    try {
      await store.load();
      if (store.stops.size > 0) {
        // 2h horyzont: rower + czekanie + dojazd tramwajem/pociągiem łatwo przekracza 60 min.
        const slices = await buildSearchSlices(rawTarget, arrivalMode, store, 7200);
        const allow = options.allowedTransferModes;
        const trainsEnabled = allow?.train ?? options.trainsEnabled ?? true;
        const cableEnabled = allow?.cable ?? options.cableEnabled ?? true;
        const trainMinTransferSec = Math.max(0, Math.min(1200, Math.round(options.trainMinTransferSec ?? 300)));
        const minTransferSec = Math.max(0, Math.min(600, Math.round(options.minTransferSec ?? 120)));
        const modes: TransitModePreference =
          options.modes === 'tram' || options.modes === 'bus' ? options.modes : 'all';

        const baseSnapshot =
          slices.dayOffsetSec === 0 && !store.cityId && store !== polskaStore
            ? liveTracker.getRoutingSnapshot(slices.searchIndex, slices.patternOffsets)
            : emptyRoutingSnapshot();
        const snapshot = applyTelemetryToSnapshot(baseSnapshot, slices.searchIndex, store, {
          cityId: store === polskaStore ? 'polska' : (store.cityId ?? getActiveCityIdSync()),
          targetIsoDate: targetWarsaw.isoDate,
          dayOffsetSec: slices.dayOffsetSec,
          arriveBy: arrivalMode,
          patternOffsets: slices.patternOffsets,
        });
        const mapCtx: MapCtx = {
          currentSec,
          dayOffsetSec: slices.dayOffsetSec,
          tripDelays: snapshot.delays,
          confidence: snapshot.confidence,
          typicalDelays: snapshot.typicalDelays,
          p90Delays: snapshot.p90Delays,
          transferBuffers: snapshot.transferBuffers,
          serviceDate: targetWarsaw.isoDate,
        };
        // Bez kary 1.8x na czas jazdy rowerem przekazany jako access/egress w RAPTOR.
        const bikeRaptorCost = { ...DEFAULT_COST, walkReluctance: 1.0 };

        const normalOrigins = resolveCandidateOrigins(
          options.fromLat,
          options.fromLon,
          maxWalkM,
          walkSpeedMps,
          { stopId: options.anchorStopId, lat: options.anchorStopLat, lon: options.anchorStopLon },
          store,
        );
        const normalDestinations = resolveNearbyAccessStops(
          options.toLat,
          options.toLon,
          maxWalkM,
          walkSpeedMps,
          store,
        );

        const commonRaptorOpts = {
          maxTransfers: Math.min(maxTransfers - 1, 1),
          minTransferSec,
          trainsEnabled,
          cableEnabled,
          trainMinTransferSec,
          dayIndex: slices.searchIndex,
          tripDelays: snapshot.delays,
          transferBuffers: snapshot.transferBuffers,
          blockedTripIds: snapshot.blockedTripIds,
          tripPenalties: snapshot.tripPenalties,
          nowSec: currentSec,
          allowedModes: modes,
          patternTimeOffsets: slices.patternOffsets,
          windowSec: 2700,
          walkSpeedMps,
          maxTransferWalkM: maxWalkM,
          cost: bikeRaptorCost,
          latestArrivalSec: arrivalMode ? slices.departureSec : undefined,
          arriveBy: arrivalMode,
        };
        const raptorRefSec = arrivalMode ? slices.departureSec : slices.searchStartSec;

        // First-mile i last-mile są niezależne: odpalamy je równolegle na tym samym wycinku.
        const firstMileTask = (async (): Promise<Connection[]> => {
          if (normalDestinations.length === 0 || signal?.aborted) return [];
          const { raptorOrigins, plans, hubs } = buildFirstMileBikeOrigins(
            options,
            fetched.stations,
            walkSpeedMps,
            maxWalkM,
            maxBikeM,
            store,
            slices.searchIndex,
          );
          if (raptorOrigins.length === 0) return [];
          const raw = await runRaptorAsync(
            store,
            raptorOrigins,
            normalDestinations,
            raptorRefSec,
            commonRaptorOpts,
          );
          const mapped = mapJourneysToConnections(
            raw.slice(0, MAX_RAPTOR_CANDIDATES),
            options,
            mapCtx,
            store,
            true,
          );
          const out: Connection[] = [];
          for (const c of mapped) {
            if (!hasMeaningfulTransitPortion(c)) continue;
            const firstTransit = c.legs.find((l) => l.mode !== 'walk');
            if (!firstTransit) continue;
            const plan = findAccessPlanForConnection(c, firstTransit, plans, hubs, walkSpeedMps, maxWalkM);
            if (!plan) continue;
            const attached = attachFirstMileBikeLegs(c, options, plan, currentSec, rawTarget, arrivalMode);
            if (attached && isMultimodalWorthShowing(attached, transitBaseline, arrivalMode, directBike)) {
              out.push(attached);
            }
          }
          return out;
        })();

        const lastMileTask = (async (): Promise<Connection[]> => {
          if (normalOrigins.length === 0 || signal?.aborted) return [];
          const { raptorDestinations, plans, hubs } = buildLastMileBikeDestinations(
            options,
            fetched.stations,
            walkSpeedMps,
            maxWalkM,
            maxBikeM,
            store,
            slices.searchIndex,
          );
          if (raptorDestinations.length === 0) return [];
          const raw = await runRaptorAsync(
            store,
            normalOrigins,
            raptorDestinations,
            raptorRefSec,
            commonRaptorOpts,
          );
          const mapped = mapJourneysToConnections(
            raw.slice(0, MAX_RAPTOR_CANDIDATES),
            options,
            mapCtx,
            store,
            true,
          );
          const out: Connection[] = [];
          for (const c of mapped) {
            if (!hasMeaningfulTransitPortion(c)) continue;
            const lastTransit = [...c.legs].reverse().find((l) => l.mode !== 'walk');
            if (!lastTransit) continue;
            const plan = findEgressPlanForConnection(lastTransit, plans, hubs, walkSpeedMps, maxWalkM);
            if (!plan) continue;
            const attached = attachLastMileBikeLegs(c, options, plan, rawTarget, arrivalMode);
            if (attached && isMultimodalWorthShowing(attached, transitBaseline, arrivalMode, directBike)) {
              out.push(attached);
            }
          }
          return out;
        })();

        const [firstMileCandidates, lastMileCandidates] = await Promise.all([
          firstMileTask,
          lastMileTask,
        ]);

        results.push(...selectDiverseMultimodal(firstMileCandidates, arrivalMode));
        results.push(...selectDiverseMultimodal(lastMileCandidates, arrivalMode));
      }
    } catch {
      // Błąd wariantu multimodalnego nie może blokować bezpośredniego przejazdu rowerem.
    }
  }

  const finalConnections = deduplicateConnections(results);
  const status: BikePlanStatus =
    finalConnections.length > 0 ? 'ok' : directM * BIKE_DETOUR_FACTOR > maxBikeM ? 'limit' : 'none';

  return {
    connections: finalConnections,
    status,
    brandName,
  };
}
