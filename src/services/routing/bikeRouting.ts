import { distanceMeters, secondsToTimeString, shiftWarsawDate, warsawNow } from '../../gtfs/geo';
import { isFareBoundary } from '../../gtfs/fareBoundary';
import {
  fetchBikeStationsForArea,
  type BikeFetchResult,
  type BikeStation,
} from '../bikeShare';
import { liveTracker } from '../liveTracker';
import {
  buildSearchSlices,
  mapJourneysToConnections,
  resolveCandidateOrigins,
  resolveNearbyAccessStops,
  type MapCtx,
  type PlanOptions,
} from './engine';
import { deduplicateConnections, stableConnectionId } from './connectionIdentity';
import { DEFAULT_COST, runRaptorAsync } from './raptor';
import { emptyRoutingSnapshot } from './reliability';
import { gtfsStore, type LocalGtfsStore } from './store';
import type { Connection, Leg, TransitModePreference } from './types';

// ────────────────────────────────────────────────────────────────────────────
// Rozsądne, realistyczne domyślne parametry jazdy rowerem miejskim:
// ciężki rower miejski + światła + skrzyżowania, bez zakładania wyścigu.
// ────────────────────────────────────────────────────────────────────────────

/** Średnia miejska prędkość roweru miejskiego (~13,3 km/h z zatrzymaniami na światłach). */
const BIKE_SPEED_MPS = 3.7;
/** Współczynnik wydłużenia trasy rowerowej po ulicach względem linii prostej. */
const BIKE_DETOUR_FACTOR = 1.25;
/** Wypożyczenie: zeskanowanie kodu, sprawdzenie stanu i siodełka. */
export const BIKE_PICKUP_OVERHEAD_SEC = 90;
/** Zwrot: zaparkowanie, zapięcie zamka i zakończenie przejazdu. */
export const BIKE_DROPOFF_OVERHEAD_SEC = 60;
/** Spokojny zapas na przesiadkę z roweru na komunikację (bez gonienia autobusu). */
const BIKE_TO_TRANSIT_BUFFER_SEC = 180;
/** Zapas po wyjściu z pojazdu przed dojściem do stacji rowerowej. */
const TRANSIT_TO_BIKE_BUFFER_SEC = 60;

const WALK_DETOUR_FACTOR = 1.15;
const DEFAULT_WALK_SPEED_MPS = 1.34;
/** Maksymalny spacer do/ze stacji rowerowej na początku lub końcu podróży. */
const MAX_STATION_WALK_M = 650;
/** Maksymalny spacer ze stacji rowerowej na przystanek przesiadkowy. */
const MAX_STATION_TO_STOP_WALK_M = 280;
/** Poniżej tego dystansu w linii prostej nie warto wypożyczać roweru. */
const MIN_BIKE_STRAIGHT_M = 550;
/** Maksymalny dystans w linii prostej dla bezpośredniego przejazdu rowerem (~12,5 km drogą). */
const MAX_DIRECT_BIKE_STRAIGHT_M = 10_000;
/** Maksymalny dystans w linii prostej dla odcinka dojazdowego/odjazdowego rowerem (~5,6 km drogą). */
const MAX_MULTIMODAL_BIKE_STRAIGHT_M = 4_500;
/** Minimalny zysk czasowy (s), aby wariant rower+komunikacja pojawił się obok zwykłych połączeń. */
const MIN_MULTIMODAL_GAIN_SEC = 180;
/** Kara punktowa za stację z tylko 1 wolnym rowerem (ryzyko, że ktoś go właśnie weźmie). */
const LOW_BIKE_PENALTY_SEC = 45;
/** Kara punktowa za stację 4G bez wolnego stojaka (można zwrócić obok, ale stojak wygodniejszy). */
const FULL_RACK_4G_PENALTY_SEC = 30;
/** Ile stacji przesiadkowych bierzemy do jednej próby RAPTOR-a (szybko i bez szumu). */
const MAX_HUB_STATIONS = 22;

export interface BikePlanResult {
  connections: Connection[];
  status: BikeFetchResult['status'];
  brandName?: string;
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
 * Zwraca null, jeśli dystans jest za krótki/za długi albo brakuje rowerów/miejsc zwrotu.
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
): Connection | null {
  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);
  if (directM < MIN_BIKE_STRAIGHT_M || directM > MAX_DIRECT_BIKE_STRAIGHT_M) {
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
      if (straightBikeM < MIN_BIKE_STRAIGHT_M || straightBikeM > MAX_DIRECT_BIKE_STRAIGHT_M) continue;
      // Rower ma sens tylko wtedy, gdy większość dystansu naprawdę jedziemy, a nie idziemy.
      if (p.walkM + d.walkM >= straightBikeM * 0.9) continue;

      const { roadM, rideSec } = estimateBikeRideMetrics(straightBikeM);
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

interface BikeAccessPlan {
  pickup: CandidateStation;
  dropoff: BikeStation;
  roadM: number;
  bikeSec: number;
  walkToStopM: number;
  walkToStopSec: number;
  totalSec: number;
}

interface BikeEgressPlan {
  pickup: BikeStation;
  dropoff: CandidateStation;
  roadM: number;
  bikeSec: number;
  walkFromStopM: number;
  walkFromStopSec: number;
  totalSec: number;
}

/**
 * Wyznacza przystanki osiągalne dojazdem rowerem miejskim ze startu (first-mile)
 * do stacji zwrotu w pobliżu przystanków komunikacji.
 */
function buildFirstMileBikeOrigins(
  options: PlanOptions,
  stations: BikeStation[],
  walkSpeedMps: number,
  maxWalkM: number,
  store: LocalGtfsStore,
): {
  raptorOrigins: Array<{ stopId: string; walkM: number; walkSec: number }>;
  plans: Map<string, BikeAccessPlan>;
} {
  const stationWalkLimit = Math.max(350, Math.min(maxWalkM, MAX_STATION_WALK_M));
  const pickups = findNearestBikeStations(
    stations,
    options.fromLat,
    options.fromLon,
    stationWalkLimit,
    walkSpeedMps,
    'pickup',
    2,
  );
  if (pickups.length === 0) return { raptorOrigins: [], plans: new Map() };

  const primaryPickup = pickups[0];
  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);

  // Szukamy stacji zwrotu tej samej sieci w sensownym promieniu, kierując się w stronę celu.
  const dropoffCandidates: Array<{ station: BikeStation; score: number; bikeM: number }> = [];
  for (const st of stations) {
    if (st.systemId !== primaryPickup.station.systemId) continue;
    if (!st.canReturn || st.id === primaryPickup.station.id) continue;
    const bikeM = distanceMeters(primaryPickup.station.lat, primaryPickup.station.lon, st.lat, st.lon);
    if (bikeM < MIN_BIKE_STRAIGHT_M || bikeM > MAX_MULTIMODAL_BIKE_STRAIGHT_M) continue;
    const remM = distanceMeters(st.lat, st.lon, options.toLat, options.toLon);
    // Nie cofamy się znacząco od celu, chyba że stacja jest blisko dużego węzła w zasięgu 1,5 km.
    if (remM > directM + 700) continue;
    if (remM < MIN_BIKE_STRAIGHT_M) continue;
    const progress = directM - remM;
    const score = bikeM * 0.7 - progress + (st.freeRacks <= 0 ? 150 : 0);
    dropoffCandidates.push({ station: st, score, bikeM });
  }
  dropoffCandidates.sort((a, b) => a.score - b.score);

  const plans = new Map<string, BikeAccessPlan>();
  const bestStopTime = new Map<string, number>();

  for (const cand of dropoffCandidates.slice(0, MAX_HUB_STATIONS)) {
    const nearStops = store.findNearestStops(
      cand.station.lat,
      cand.station.lon,
      MAX_STATION_TO_STOP_WALK_M,
      4,
    );
    if (nearStops.length === 0) continue;

    const { roadM, rideSec } = estimateBikeRideMetrics(cand.bikeM);
    const bikeSec = BIKE_PICKUP_OVERHEAD_SEC + rideSec + BIKE_DROPOFF_OVERHEAD_SEC;

    for (const ns of nearStops) {
      if (isFareBoundary(ns.stop.stop_name ?? '')) continue;
      const walkToStopSec = estimateWalkSec(ns.distanceM, walkSpeedMps);
      const totalSec =
        primaryPickup.walkSec + bikeSec + walkToStopSec + BIKE_TO_TRANSIT_BUFFER_SEC;
      const prev = bestStopTime.get(ns.stop.stop_id);
      if (prev != null && prev <= totalSec) continue;
      bestStopTime.set(ns.stop.stop_id, totalSec);
      plans.set(ns.stop.stop_id, {
        pickup: primaryPickup,
        dropoff: cand.station,
        roadM,
        bikeSec,
        walkToStopM: Math.round(ns.distanceM),
        walkToStopSec,
        totalSec,
      });
    }
  }

  const raptorOrigins = [...bestStopTime.entries()].map(([stopId, walkSec]) => ({
    stopId,
    walkM: 100,
    walkSec,
  }));
  return { raptorOrigins, plans };
}

/**
 * Wyznacza przystanki, z których opłaca się przesiąść na rower miejski na ostatni odcinek (last-mile).
 */
function buildLastMileBikeDestinations(
  options: PlanOptions,
  stations: BikeStation[],
  walkSpeedMps: number,
  maxWalkM: number,
  store: LocalGtfsStore,
): {
  raptorDestinations: Array<{ stopId: string; walkM: number; walkSec: number }>;
  plans: Map<string, BikeEgressPlan>;
} {
  const stationWalkLimit = Math.max(350, Math.min(maxWalkM, MAX_STATION_WALK_M));
  const dropoffs = findNearestBikeStations(
    stations,
    options.toLat,
    options.toLon,
    stationWalkLimit,
    walkSpeedMps,
    'dropoff',
    2,
  );
  if (dropoffs.length === 0) return { raptorDestinations: [], plans: new Map() };

  const primaryDropoff = dropoffs[0];
  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);

  const pickupCandidates: Array<{ station: BikeStation; score: number; bikeM: number }> = [];
  for (const st of stations) {
    if (st.systemId !== primaryDropoff.station.systemId) continue;
    if (!st.isRenting || st.bikesAvailable < 1 || st.id === primaryDropoff.station.id) continue;
    const bikeM = distanceMeters(st.lat, st.lon, primaryDropoff.station.lat, primaryDropoff.station.lon);
    if (bikeM < MIN_BIKE_STRAIGHT_M || bikeM > MAX_MULTIMODAL_BIKE_STRAIGHT_M) continue;
    const fromDistM = distanceMeters(options.fromLat, options.fromLon, st.lat, st.lon);
    if (fromDistM > directM + 700) continue;
    if (fromDistM < MIN_BIKE_STRAIGHT_M) continue;
    const progress = directM - fromDistM;
    const score = bikeM * 0.7 - progress + (st.bikesAvailable <= 1 ? 150 : 0);
    pickupCandidates.push({ station: st, score, bikeM });
  }
  pickupCandidates.sort((a, b) => a.score - b.score);

  const plans = new Map<string, BikeEgressPlan>();
  const bestStopTime = new Map<string, number>();

  for (const cand of pickupCandidates.slice(0, MAX_HUB_STATIONS)) {
    const nearStops = store.findNearestStops(
      cand.station.lat,
      cand.station.lon,
      MAX_STATION_TO_STOP_WALK_M,
      4,
    );
    if (nearStops.length === 0) continue;

    const { roadM, rideSec } = estimateBikeRideMetrics(cand.bikeM);
    const bikeSec = BIKE_PICKUP_OVERHEAD_SEC + rideSec + BIKE_DROPOFF_OVERHEAD_SEC;

    for (const ns of nearStops) {
      if (isFareBoundary(ns.stop.stop_name ?? '')) continue;
      const walkFromStopSec = estimateWalkSec(ns.distanceM, walkSpeedMps);
      const totalSec =
        TRANSIT_TO_BIKE_BUFFER_SEC + walkFromStopSec + bikeSec + primaryDropoff.walkSec;
      const prev = bestStopTime.get(ns.stop.stop_id);
      if (prev != null && prev <= totalSec) continue;
      bestStopTime.set(ns.stop.stop_id, totalSec);
      plans.set(ns.stop.stop_id, {
        pickup: cand.station,
        dropoff: primaryDropoff,
        roadM,
        bikeSec,
        walkFromStopM: Math.round(ns.distanceM),
        walkFromStopSec,
        totalSec,
      });
    }
  }

  const raptorDestinations = [...bestStopTime.entries()].map(([stopId, walkSec]) => ({
    stopId,
    walkM: 100,
    walkSec,
  }));
  return { raptorDestinations, plans };
}

function attachFirstMileBikeLegs(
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
  const updated: Connection = {
    ...conn,
    departureSec: startSec,
    departAt: secondsToTimeString(startSec),
    departInMin: Math.max(0, Math.round((startSec - currentSec) / 60)),
    durationMin: Math.max(1, Math.round(totalDurSec / 60)),
    transfers: conn.transfers + 1,
    interchange: conn.interchange
      ? `${firstTransit.fromStop} • ${conn.interchange.replace(/^[^:]+:\s*/, '')}`
      : firstTransit.fromStop,
    legs: newLegs,
  };
  updated.id = stableConnectionId(updated);
  return updated;
}

function attachLastMileBikeLegs(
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

  const walkFromStopDepSec = alightSec + TRANSIT_TO_BIKE_BUFFER_SEC;
  const walkFromStopArrSec = walkFromStopDepSec + plan.walkFromStopSec;
  const bikeDepSec = walkFromStopArrSec;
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
  const updated: Connection = {
    ...conn,
    arrivalSec: endSec,
    arriveAt: secondsToTimeString(endSec),
    durationMin: Math.max(1, Math.round(totalDurSec / 60)),
    transfers: conn.transfers + 1,
    interchange: conn.interchange
      ? `${conn.interchange.replace(/^[^:]+:\s*/, '')} • ${lastTransit.toStop}`
      : lastTransit.toStop,
    legs: newLegs,
  };
  updated.id = stableConnectionId(updated);
  return updated;
}

function isMultimodalWorthShowing(
  candidate: Connection,
  transitBaseline: Connection[],
  arrivalMode: boolean,
): boolean {
  const realTransit = transitBaseline.filter((c) => c.legs.some((l) => l.mode !== 'walk' && l.mode !== 'bike'));
  if (realTransit.length === 0) return true;

  const candArr = candidate.arrivalSec ?? candidate.departureSec + candidate.durationMin * 60;
  let bestTransitArr = Infinity;
  let bestTransitDep = -Infinity;
  let minTransitTransfers = Infinity;

  for (const t of realTransit) {
    const arr = t.arrivalSec ?? t.departureSec + t.durationMin * 60;
    if (arr < bestTransitArr) bestTransitArr = arr;
    if (t.departureSec > bestTransitDep) bestTransitDep = t.departureSec;
    if (t.transfers < minTransitTransfers) minTransitTransfers = t.transfers;
  }

  if (arrivalMode) {
    if (candidate.departureSec >= bestTransitDep + MIN_MULTIMODAL_GAIN_SEC) return true;
    return candidate.transfers < minTransitTransfers && candidate.departureSec >= bestTransitDep - 120;
  }
  if (candArr <= bestTransitArr - MIN_MULTIMODAL_GAIN_SEC) return true;
  return candidate.transfers < minTransitTransfers && candArr <= bestTransitArr + 120;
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

  const results: Connection[] = [];

  // 1. Bezpośredni przejazd rowerem miejskim (zawsze gdy są stacje i dystans ma sens).
  const directBike = buildDirectBikeConnection(
    options,
    fetched.stations,
    rawTarget,
    arrivalMode,
    currentSec,
    walkSpeedMps,
    maxWalkM,
    targetWarsaw.isoDate,
  );
  if (directBike) {
    results.push(directBike);
  }

  // 2. Warianty mieszane (rower + komunikacja): tylko jeśli mamy załadowany GTFS
  // i nie jesteśmy w trybie "tylko bezpośrednie" z limitem 0 przesiadek.
  const maxTransfers = Math.max(0, Math.min(3, Math.round(options.maxTransfers ?? 2)));
  const directM = distanceMeters(options.fromLat, options.fromLon, options.toLat, options.toLon);

  if (maxTransfers >= 1 && directM >= 1400 && !signal?.aborted) {
    try {
      await store.load();
      if (store.stops.size > 0) {
        const slices = await buildSearchSlices(rawTarget, arrivalMode, store, 3600);
        const allow = options.allowedTransferModes;
        const trainsEnabled = allow?.train ?? options.trainsEnabled ?? true;
        const cableEnabled = allow?.cable ?? options.cableEnabled ?? true;
        const trainMinTransferSec = Math.max(0, Math.min(1200, Math.round(options.trainMinTransferSec ?? 300)));
        const minTransferSec = Math.max(0, Math.min(600, Math.round(options.minTransferSec ?? 120)));
        const modes: TransitModePreference =
          options.modes === 'tram' || options.modes === 'bus' ? options.modes : 'all';

        const snapshot =
          slices.dayOffsetSec === 0 && !store.cityId
            ? liveTracker.getRoutingSnapshot(slices.searchIndex, slices.patternOffsets)
            : emptyRoutingSnapshot();
        const mapCtx: MapCtx = {
          currentSec,
          dayOffsetSec: slices.dayOffsetSec,
          tripDelays: snapshot.delays,
          confidence: snapshot.confidence,
          serviceDate: targetWarsaw.isoDate,
        };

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

        const multimodalCandidates: Connection[] = [];

        // 2a. First-mile: rowerem na przystanek -> komunikacja do celu.
        if (normalDestinations.length > 0) {
          const { raptorOrigins, plans } = buildFirstMileBikeOrigins(
            options,
            fetched.stations,
            walkSpeedMps,
            maxWalkM,
            store,
          );
          if (raptorOrigins.length > 0) {
            const raw = await runRaptorAsync(
              store,
              raptorOrigins,
              normalDestinations,
              arrivalMode ? slices.departureSec : slices.searchStartSec,
              {
                maxTransfers: Math.min(maxTransfers - 1, 1),
                minTransferSec,
                trainsEnabled,
                cableEnabled,
                trainMinTransferSec,
                dayIndex: slices.searchIndex,
                tripDelays: snapshot.delays,
                transferBuffers: snapshot.transferBuffers,
                nowSec: currentSec,
                allowedModes: modes,
                patternTimeOffsets: slices.patternOffsets,
                windowSec: 2700,
                walkSpeedMps,
                maxTransferWalkM: maxWalkM,
                cost: DEFAULT_COST,
                latestArrivalSec: arrivalMode ? slices.departureSec : undefined,
                arriveBy: arrivalMode,
              },
            );
            const mapped = mapJourneysToConnections(raw.slice(0, 6), options, mapCtx, store, true);
            for (const c of mapped) {
              const firstTransit = c.legs.find((l) => l.mode !== 'walk');
              const plan = firstTransit?.fromStopId ? plans.get(firstTransit.fromStopId) : undefined;
              if (!plan) continue;
              const attached = attachFirstMileBikeLegs(c, options, plan, currentSec, rawTarget, arrivalMode);
              if (attached && isMultimodalWorthShowing(attached, transitBaseline, arrivalMode)) {
                multimodalCandidates.push(attached);
              }
            }
          }
        }

        // 2b. Last-mile: komunikacja -> przesiadka na rower do celu.
        if (normalOrigins.length > 0 && !signal?.aborted) {
          const { raptorDestinations, plans } = buildLastMileBikeDestinations(
            options,
            fetched.stations,
            walkSpeedMps,
            maxWalkM,
            store,
          );
          if (raptorDestinations.length > 0) {
            const raw = await runRaptorAsync(
              store,
              normalOrigins,
              raptorDestinations,
              arrivalMode ? slices.departureSec : slices.searchStartSec,
              {
                maxTransfers: Math.min(maxTransfers - 1, 1),
                minTransferSec,
                trainsEnabled,
                cableEnabled,
                trainMinTransferSec,
                dayIndex: slices.searchIndex,
                tripDelays: snapshot.delays,
                transferBuffers: snapshot.transferBuffers,
                nowSec: currentSec,
                allowedModes: modes,
                patternTimeOffsets: slices.patternOffsets,
                windowSec: 2700,
                walkSpeedMps,
                maxTransferWalkM: maxWalkM,
                cost: DEFAULT_COST,
                latestArrivalSec: arrivalMode ? slices.departureSec : undefined,
                arriveBy: arrivalMode,
              },
            );
            const mapped = mapJourneysToConnections(raw.slice(0, 6), options, mapCtx, store, true);
            for (const c of mapped) {
              const lastTransit = [...c.legs].reverse().find((l) => l.mode !== 'walk');
              const plan = lastTransit?.toStopId ? plans.get(lastTransit.toStopId) : undefined;
              if (!plan) continue;
              const attached = attachLastMileBikeLegs(c, options, plan, rawTarget, arrivalMode);
              if (attached && isMultimodalWorthShowing(attached, transitBaseline, arrivalMode)) {
                multimodalCandidates.push(attached);
              }
            }
          }
        }

        // Wybieramy maksymalnie 2 najlepsze, różne warianty multimodalne, żeby nie zaśmiecać listy.
        multimodalCandidates.sort((a, b) => {
          const arrA = a.arrivalSec ?? a.departureSec + a.durationMin * 60;
          const arrB = b.arrivalSec ?? b.departureSec + b.durationMin * 60;
          return arrivalMode ? b.departureSec - a.departureSec : arrA - arrB || a.durationMin - b.durationMin;
        });
        const uniqueMulti = deduplicateConnections(multimodalCandidates).slice(0, 2);
        results.push(...uniqueMulti);
      }
    } catch {
      // Błąd wariantu multimodalnego nie może blokować bezpośredniego przejazdu rowerem.
    }
  }

  return {
    connections: deduplicateConnections(results),
    status: 'ok',
    brandName,
  };
}
