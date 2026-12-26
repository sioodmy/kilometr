import { suggestCityForCoords, type CityId } from '../cities';
import {
  distanceMeters,
  secondsToTimeString,
  timeStringToSeconds,
  warsawNow,
} from '../gtfs/geo';
import type { Connection, LatLon, Leg, LegMode } from '../types/models';
import { fetchBikeStationsForArea } from './bikeShare';
import { getActiveCityIdSync } from './cityStore';
import {
  findNearestNationalStations,
  hasCityDb,
  searchNationalStations,
  searchStops,
} from './gtfsDatabase';
import { nationalTimetableReady } from './nationalTimetable';
import { isTrainLeg } from './railIdentity';
import {
  BIKE_DROPOFF_OVERHEAD_SEC,
  BIKE_PICKUP_OVERHEAD_SEC,
  buildDirectBikeConnection,
  estimateBikeRideMetrics,
} from './routing/bikeRouting';
import { stableConnectionId } from './routing/connectionIdentity';
import { planConnections, SAME_POINT_M, type PlanOptions } from './routing/engine';
import { getCityRoutingStore, gtfsStore, polskaStore } from './routing/store';
import { isOutsideServiceArea } from './serviceArea';
import { getSettingsSync, profileWalkSpeedMps, type RoutingSettings } from './settings';
import { isStationMatch } from './ticketing';
import type { AttachedRailTicket } from './ticketStorage';

export interface ResolvedRailStation {
  stopId?: string;
  name: string;
  lat: number;
  lon: number;
  cityId?: CityId;
}

export interface AccessOrigin extends LatLon {
  title: string;
  stopId?: string;
}

export type StationAccessSafety = 'comfortable' | 'balanced' | 'tight';

export interface StationAccessOption {
  id: string;
  connection: Connection;
  /** Zapas w minutach między przyjazdem na dworzec a odjazdem pociągu. */
  bufferMin: number;
  safety: StationAccessSafety;
  recommended: boolean;
  walkOnly: boolean;
  bikeOnly?: boolean;
}

export type StationAccessResult =
  | {
      status: 'ready';
      station: ResolvedRailStation;
      distanceM: number;
      cityId?: CityId;
      options: StationAccessOption[];
    }
  | {
      status: 'atStation';
      station: ResolvedRailStation;
      distanceM: number;
    }
  | {
      status: 'tooFar';
      station: ResolvedRailStation;
      distanceM: number;
      stationCityId?: CityId;
    }
  | {
      status: 'missingCityDb';
      station: ResolvedRailStation;
      distanceM: number;
      cityId: CityId;
    }
  | {
      status: 'missingRailDb';
    }
  | {
      status: 'stationNotFound';
    }
  | {
      status: 'noRoutes';
      station: ResolvedRailStation;
      distanceM: number;
      cityId?: CityId;
    }
  | {
      status: 'departed';
      station?: ResolvedRailStation;
    };

export interface SmartStationAccessTarget {
  station: ResolvedRailStation;
  trainLeg: Leg;
  distanceM: number;
  trainDepartSec: number;
  serviceDate?: string;
}

/** Poniżej tej odległości użytkownik jest już w obrębie dworca. */
const AT_STATION_RADIUS_M = 380;
/** Powyżej tej odległości dojazd miejski/aglomeracyjny z bieżącej pozycji nie ma sensu. */
const MAX_ACCESS_DISTANCE_M = 80_000;
/** Maksymalny czas dojścia pieszo albo dojazdu rowerem miejskim na dworzec (poniżej 30 minut). */
export const MAX_DIRECT_ACCESS_SEC = 30 * 60;
/** Minimalna odległość w linii prostej, od której opłaca się wypożyczyć rower miejski. */
const MIN_BIKE_ACCESS_M = 550;
/** Górny limit trasy rowerowej dla wariantu < 30 min (ok. 6,7 km po drodze przy 13,3 km/h). */
const MAX_BIKE_ACCESS_ROAD_M = 7000;
const WALK_DETOUR_FACTOR = 1.15;
const MIN_BUFFER_SEC = 5 * 60;
const COMFORT_BUFFER_TARGET_SEC = 18 * 60;
const OPTIMAL_BUFFER_MIN = 15;
const MAX_OPTIONS = 4;

/** Klasyfikacja zapasu czasu na dojście na peron przed odjazdem pociągu. */
export function classifyAccessSafety(bufferMin: number): StationAccessSafety {
  if (bufferMin >= 18) return 'comfortable';
  if (bufferMin >= 10) return 'balanced';
  return 'tight';
}

/**
 * Oblicza przesunięcie dnia (w dniach względem dzisiejszej daty w Warszawie)
 * dla daty YYYY-MM-DD. Zwraca null przy niepoprawnym formacie.
 */
export function calendarDayShiftFromToday(isoDate?: string, now = new Date()): number | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const todayIso = warsawNow(now).isoDate;
  const todayMs = Date.parse(`${todayIso}T12:00:00Z`);
  const targetMs = Date.parse(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(todayMs) || Number.isNaN(targetMs)) return null;
  return Math.round((targetMs - todayMs) / 86_400_000);
}

/** Sekunda odjazdu pociągu w zegarze engine.ts (z przesunięciem doby względem dziś). */
export function resolveTrainDepartSec(
  departTime?: string,
  serviceDate?: string,
  now = new Date(),
): number | null {
  if (!departTime) return null;
  const raw = timeStringToSeconds(departTime.trim());
  if (!Number.isFinite(raw) || raw < 0) return null;
  const shift = calendarDayShiftFromToday(serviceDate, now);
  if (shift === null) {
    // Bez daty przyjmujemy najbliższy odjazd: dziś albo jutro, jeśli godzina już minęła.
    const nowSec = warsawNow(now).sec;
    return raw < nowSec - 15 * 60 ? raw + 86_400 : raw;
  }
  return shift * 86_400 + raw;
}

/** Czy bilet dotyczy kursu, który już odjechał (z 15-minutowym marginesem na opóźnienie). */
export function isTicketDeparted(ticket: AttachedRailTicket, now = new Date()): boolean {
  const dateStr = ticket.tripDate ?? ticket.metadata.departDate;
  const departTime = ticket.metadata.departTime;
  const shift = calendarDayShiftFromToday(dateStr, now);
  if (shift !== null && shift < 0) return true;
  if (shift !== null && shift > 0) return false;
  if (!departTime) return false;
  const depSec = timeStringToSeconds(departTime);
  if (!Number.isFinite(depSec)) return false;
  return depSec < warsawNow(now).sec - 15 * 60;
}

/**
 * Sprawdza, czy w szczegółach połączenia warto pokazać kontekstowy przycisk
 * dojazdu na dworzec z aktualnej lokalizacji GPS (np. trasa Katowice -> Wrocław,
 * a użytkownik znajduje się w Sosnowcu).
 */
export function shouldOfferStationAccess(
  connection: Connection,
  userLocation: LatLon | null | undefined,
  now = new Date(),
): SmartStationAccessTarget | null {
  if (!userLocation || !Number.isFinite(userLocation.lat) || !Number.isFinite(userLocation.lon)) {
    return null;
  }
  if (!connection.legs.length) return null;

  const firstTransitIdx = connection.legs.findIndex((leg) => leg.mode !== 'walk');
  if (firstTransitIdx < 0) return null;
  const firstTransit = connection.legs[firstTransitIdx];
  if (!isTrainLeg(firstTransit)) return null;

  // Jeśli przed pociągiem był już inny środek transportu, dojazd jest gotowy.
  if (firstTransitIdx > 1) return null;
  if (firstTransitIdx === 1 && connection.legs[0].mode !== 'walk') return null;

  if (
    firstTransit.fromLat == null ||
    firstTransit.fromLon == null ||
    !Number.isFinite(firstTransit.fromLat) ||
    !Number.isFinite(firstTransit.fromLon)
  ) {
    return null;
  }

  const distanceM = Math.round(
    distanceMeters(userLocation.lat, userLocation.lon, firstTransit.fromLat, firstTransit.fromLon),
  );
  if (distanceM < AT_STATION_RADIUS_M || distanceM > MAX_ACCESS_DISTANCE_M) {
    return null;
  }

  const trainDepartSec =
    firstTransit.scheduledDepartureSec != null
      ? firstTransit.scheduledDepartureSec + (firstTransit.delaySec ?? 0)
      : resolveTrainDepartSec(firstTransit.departAt, connection.serviceDate, now);

  if (trainDepartSec == null) return null;

  // Nie proponuj dojazdu na pociąg, który odjechał lub zaraz odjeżdża z innego miasta.
  const nowSec = warsawNow(now).sec;
  const shift = calendarDayShiftFromToday(connection.serviceDate, now);
  const absoluteDepartSec =
    shift != null && trainDepartSec < 86_400 && shift !== 0
      ? shift * 86_400 + trainDepartSec
      : trainDepartSec;
  if (absoluteDepartSec < nowSec + 2 * 60) {
    return null;
  }

  const stationCity = suggestCityForCoords(firstTransit.fromLat, firstTransit.fromLon)?.id;
  return {
    station: {
      stopId: firstTransit.fromStopId,
      name: firstTransit.fromStop,
      lat: firstTransit.fromLat,
      lon: firstTransit.fromLon,
      cityId: stationCity,
    },
    trainLeg: firstTransit,
    distanceM,
    trainDepartSec: absoluteDepartSec,
    serviceDate: connection.serviceDate,
  };
}

/**
 * Rozwiązuje nazwę stacji z biletu (np. "Opole Gł.", "Katowice", "Wrocław Główny")
 * na współrzędne i identyfikator stacji w bazie ogólnopolskiej lub lokalnej.
 */
export async function resolveRailStationByName(
  stationName?: string | null,
): Promise<{ station: ResolvedRailStation | null; missingRailDb: boolean }> {
  const query = stationName?.trim();
  if (!query) return { station: null, missingRailDb: false };

  const railReady = await nationalTimetableReady();
  if (railReady) {
    try {
      const hits = await searchNationalStations(query, 10);
      const exact = hits.find((h) => isStationMatch(query, h.name));
      const best = exact ?? hits[0];
      if (best) {
        return {
          station: {
            stopId: best.stop_id,
            name: best.name,
            lat: best.lat,
            lon: best.lon,
            cityId: suggestCityForCoords(best.lat, best.lon)?.id,
          },
          missingRailDb: false,
        };
      }
    } catch {}
  }

  // Fallback offline w aktywnym mieście (np. gdy baza polska nie jest jeszcze pobrana).
  try {
    const activeCity = getActiveCityIdSync();
    const localHits = await searchStops(query, 8, activeCity);
    const localMatch = localHits.find((h) => isStationMatch(query, h.name));
    if (localMatch) {
      return {
        station: {
          stopId: localMatch.stop_id,
          name: localMatch.name,
          lat: localMatch.lat,
          lon: localMatch.lon,
          cityId: activeCity,
        },
        missingRailDb: false,
      };
    }
  } catch {}

  return { station: null, missingRailDb: !railReady };
}

/**
 * Buduje rzetelne połączenie kolejowe z metadanych biletu (bez zmyślonych peronów
 * ani przystanków pośrednich). Jeśli baza `polska` ma dokładnie ten kurs,
 * używa realnego połączenia z rozkładu kolejowego.
 */
export async function resolveTicketBaseConnection(
  ticket: AttachedRailTicket,
  fromStation: ResolvedRailStation | null,
  toStation: ResolvedRailStation | null,
): Promise<Connection> {
  const meta = ticket.metadata;
  const serviceDate = ticket.tripDate ?? meta.departDate ?? warsawNow().isoDate;
  const departSec = resolveTrainDepartSec(meta.departTime, serviceDate) ?? warsawNow().sec;

  // Spróbuj dopasować rzeczywisty kurs w bazie kolejowej `polska`.
  if (fromStation?.stopId && toStation?.stopId && meta.departTime) {
    const shift = calendarDayShiftFromToday(serviceDate);
    if (shift !== null && shift >= 0 && shift <= 6 && (await nationalTimetableReady())) {
      try {
        await polskaStore.load();
        if (polskaStore.stops.has(fromStation.stopId) && polskaStore.stops.has(toStation.stopId)) {
          const candidates = await planConnections(
            {
              fromTitle: fromStation.name,
              fromLat: fromStation.lat,
              fromLon: fromStation.lon,
              toTitle: toStation.name,
              toLat: toStation.lat,
              toLon: toStation.lon,
              originStopIds: [fromStation.stopId],
              destinationStopIds: [toStation.stopId],
              departureTimeSec: Math.max(0, departSec - 600),
              searchAheadSec: 3600,
              modes: 'all',
              maxTransfers: 1,
            },
            polskaStore,
          );
          const ticketDigits = meta.trainNumber?.match(/\d{3,6}/g) ?? [];
          const matched = candidates.find((conn) => {
            const firstTrain = conn.legs.find(isTrainLeg);
            if (!firstTrain) return false;
            if (ticketDigits.length > 0) {
              const legDigits = [
                ...(firstTrain.trainNumber?.match(/\d{3,6}/g) ?? []),
                ...(firstTrain.line?.match(/\d{3,6}/g) ?? []),
                ...(firstTrain.tripId?.match(/\d{3,6}/g) ?? []),
              ];
              if (ticketDigits.some((d) => legDigits.includes(d))) return true;
            }
            return firstTrain.departAt === meta.departTime;
          });
          if (matched) {
            return matched;
          }
        }
      } catch {}
    }
  }

  return buildSyntheticTicketConnection(ticket, fromStation, toStation);
}

/** Syntetyczne połączenie bazowe z samych danych odczytanych z PDF biletu. */
export function buildSyntheticTicketConnection(
  ticket: AttachedRailTicket,
  fromStation: ResolvedRailStation | null,
  toStation: ResolvedRailStation | null,
): Connection {
  const meta = ticket.metadata;
  const fromName = fromStation?.name ?? meta.fromStation ?? '';
  const toName = toStation?.name ?? meta.toStation ?? '';
  const serviceDate = ticket.tripDate ?? meta.departDate;
  const nowSec = warsawNow().sec;
  const departAt = meta.departTime ?? '00:00';
  const departSec = resolveTrainDepartSec(departAt, serviceDate) ?? nowSec;
  let arrivalSec = departSec + 60 * 60;
  let arriveAt = meta.arriveTime ?? secondsToTimeString(arrivalSec);
  if (meta.arriveTime) {
    const rawArr = timeStringToSeconds(meta.arriveTime);
    const dayOffset = Math.floor(departSec / 86_400) * 86_400;
    arrivalSec = dayOffset + rawArr;
    if (arrivalSec < departSec) arrivalSec += 86_400;
    arriveAt = meta.arriveTime;
  }
  const durationMin = Math.max(1, Math.round((arrivalSec - departSec) / 60));
  const lineLabel = meta.trainNumber
    ? meta.trainNumber
    : meta.carrier
      ? meta.carrier
      : 'PKP';

  const trainLeg: Leg = {
    id: `ticket-train-${ticket.id}`,
    mode: 'train',
    line: lineLabel,
    trainNumber: meta.trainNumber,
    trainName: meta.trainName,
    railAgency: meta.carrier,
    direction: toName || undefined,
    fromStop: fromName,
    toStop: toName,
    fromStopId: fromStation?.stopId,
    toStopId: toStation?.stopId,
    fromLat: fromStation?.lat,
    fromLon: fromStation?.lon,
    toLat: toStation?.lat,
    toLon: toStation?.lon,
    departAt,
    arriveAt,
    scheduledDepartureSec: departSec,
    scheduledArrivalSec: arrivalSec,
    stopsCount: 1,
    live: false,
  };

  const conn: Connection = {
    id: ticket.connectionId,
    serviceDate,
    fromTitle: fromName,
    toTitle: toName,
    departInMin: Math.max(0, Math.round((departSec - nowSec) / 60)),
    departureSec: departSec,
    arrivalSec,
    departAt,
    arriveAt,
    durationMin,
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [trainLeg],
  };
  return conn;
}

/** Wybiera najlepsze i wyraźnie różne warianty dojazdu wraz z oceną zapasu czasu. */
export function selectStationAccessOptions(
  candidates: readonly Connection[],
  trainDepartSec: number,
  minBufferSec = MIN_BUFFER_SEC,
  nowSec?: number,
): StationAccessOption[] {
  const seen = new Set<string>();
  const valid: Array<{ conn: Connection; bufferMin: number; walkOnly: boolean; bikeOnly: boolean }> = [];

  for (const conn of candidates) {
    if (!conn.legs.length) continue;
    if (nowSec !== undefined && conn.departureSec < nowSec - 60) continue;
    const arrSec = conn.arrivalSec ?? conn.departureSec + conn.durationMin * 60;
    const bufferSec = trainDepartSec - arrSec;
    if (bufferSec < minBufferSec) continue;
    if (bufferSec > 120 * 60) continue;

    const transitSig = conn.legs
      .filter((l) => l.mode !== 'walk')
      .map((l) => `${l.mode}:${l.line ?? ''}`)
      .join(',');
    const key = `${conn.departAt}|${conn.arriveAt}|${transitSig}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const walkOnly = conn.legs.every((l) => l.mode === 'walk');
    const bikeOnly =
      !walkOnly && conn.legs.every((l) => l.mode === 'walk' || l.mode === 'bike');
    const bufferMin = Math.floor(bufferSec / 60);
    valid.push({ conn, bufferMin, walkOnly, bikeOnly });
  }

  if (valid.length === 0) return [];

  // Zachowaj osobno najlepszy wariant pieszy i rowerowy (< 30 min), żeby komunikacja miejska ich nie wyparła.
  const bestWalk = valid
    .filter((item) => item.walkOnly && item.conn.durationMin < 30)
    .sort((a, b) => Math.abs(a.bufferMin - OPTIMAL_BUFFER_MIN) - Math.abs(b.bufferMin - OPTIMAL_BUFFER_MIN))[0];
  const bestBike = valid
    .filter((item) => item.bikeOnly && item.conn.durationMin < 30)
    .sort((a, b) => Math.abs(a.bufferMin - OPTIMAL_BUFFER_MIN) - Math.abs(b.bufferMin - OPTIMAL_BUFFER_MIN))[0];

  // Usuń zdominowane duplikaty komunikacji miejskiej przyjeżdżające o tej samej minucie.
  const byArrivalBucket = new Map<number, (typeof valid)[number]>();
  for (const item of valid) {
    if (item.walkOnly || item.bikeOnly) continue;
    const bucket = Math.round(item.bufferMin / 3);
    const prev = byArrivalBucket.get(bucket);
    if (
      !prev ||
      item.conn.durationMin < prev.conn.durationMin ||
      (item.conn.durationMin === prev.conn.durationMin && item.conn.transfers < prev.conn.transfers)
    ) {
      byArrivalBucket.set(bucket, item);
    }
  }

  const transitDiverse = Array.from(byArrivalBucket.values())
    .sort((a, b) => a.conn.departureSec - b.conn.departureSec)
    .slice(-MAX_OPTIONS);

  const diverse = [
    ...transitDiverse,
    ...(bestBike ? [bestBike] : []),
    ...(bestWalk ? [bestWalk] : []),
  ].sort((a, b) => a.conn.departureSec - b.conn.departureSec);

  // Polecany wariant: najbliżej 15 min zapasu (preferując bezpieczne >= 10 min, mniej przesiadek i rozsądny czas).
  let bestIdx = 0;
  let bestScore = Infinity;
  for (let i = 0; i < diverse.length; i++) {
    const item = diverse[i];
    const penaltyTight = item.bufferMin < 10 ? 25 : 0;
    const penaltyLongWalk = item.walkOnly && item.conn.durationMin > 15 ? 20 : 0;
    const dist = Math.abs(item.bufferMin - OPTIMAL_BUFFER_MIN);
    const score = dist + penaltyTight + penaltyLongWalk + item.conn.transfers * 4 + item.conn.durationMin * 0.1;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  return diverse.map((item, index) => ({
    id: `${item.conn.id || 'access'}-${index}`,
    connection: item.conn,
    bufferMin: item.bufferMin,
    safety: classifyAccessSafety(item.bufferMin),
    recommended: index === bestIdx,
    walkOnly: item.walkOnly,
    bikeOnly: item.bikeOnly || undefined,
  }));
}

/**
 * Planuje warianty dojazdu z pozycji użytkownika na dworzec kolejowy
 * przed odjazdem pociągu (tryb arriveBy z zapasem na peron).
 */
export async function planStationAccess(params: {
  origin: AccessOrigin;
  station: ResolvedRailStation;
  trainDepartSec: number;
  serviceDate?: string;
  settings?: RoutingSettings;
  now?: Date;
}): Promise<StationAccessResult> {
  const { origin, station, trainDepartSec, serviceDate } = params;
  const now = params.now ?? new Date();
  const settings = params.settings ?? getSettingsSync();
  const nowSec = warsawNow(now).sec;

  const shift = calendarDayShiftFromToday(serviceDate, now);
  const effectiveDepartSec =
    shift != null && trainDepartSec < 86_400 && shift !== 0
      ? shift * 86_400 + trainDepartSec
      : trainDepartSec;

  if (effectiveDepartSec < nowSec + 2 * 60) {
    return { status: 'departed', station };
  }

  const distanceM = Math.round(distanceMeters(origin.lat, origin.lon, station.lat, station.lon));
  if (distanceM < AT_STATION_RADIUS_M) {
    return { status: 'atStation', station, distanceM };
  }
  if (distanceM > MAX_ACCESS_DISTANCE_M) {
    return {
      status: 'tooFar',
      station,
      distanceM,
      stationCityId: station.cityId ?? suggestCityForCoords(station.lat, station.lon)?.id,
    };
  }

  const minBufferSec = Math.max(MIN_BUFFER_SEC, settings.trainMinTransferSec ?? MIN_BUFFER_SEC);
  const latestArrivalSec = effectiveDepartSec - minBufferSec;
  const comfortArrivalSec = effectiveDepartSec - Math.max(COMFORT_BUFFER_TARGET_SEC, minBufferSec + 10 * 60);

  const stationCity = station.cityId ?? suggestCityForCoords(station.lat, station.lon)?.id;
  const originCity = suggestCityForCoords(origin.lat, origin.lon)?.id;
  const targetCity: CityId | undefined =
    stationCity && !isOutsideServiceArea(origin.lat, origin.lon, stationCity)
      ? stationCity
      : originCity && !isOutsideServiceArea(station.lat, station.lon, originCity)
        ? originCity
        : undefined;

  const walkSpeedMps = profileWalkSpeedMps(settings.walkPace);
  const baseOptions: Omit<PlanOptions, 'arriveBySec'> = {
    fromTitle: origin.title,
    fromLat: origin.lat,
    fromLon: origin.lon,
    toTitle: station.name,
    toLat: station.lat,
    toLon: station.lon,
    maxTransfers: settings.maxTransfers,
    minTransferSec: settings.minTransferSec,
    trainsEnabled: settings.trainsEnabled,
    cableEnabled: settings.cableEnabled,
    allowedTransferModes: settings.allowedModes,
    trainMinTransferSec: settings.trainMinTransferSec,
    maxWalkM: settings.maxWalkM,
    walkSpeedMps,
    modes: 'all',
  };

  const walkSpeed = Math.max(0.8, Math.min(2.0, walkSpeedMps));
  const estBike = estimateBikeRideMetrics(distanceM);
  const estBikeTotalSec = estBike.rideSec + BIKE_PICKUP_OVERHEAD_SEC + BIKE_DROPOFF_OVERHEAD_SEC;
  const shouldCheckBike =
    distanceM >= MIN_BIKE_ACCESS_M &&
    estBike.roadM <= MAX_BIKE_ACCESS_ROAD_M &&
    estBikeTotalSec < MAX_DIRECT_ACCESS_SEC;
  const bikeTask = shouldCheckBike
    ? fetchBikeStationsForArea(origin.lat, origin.lon, station.lat, station.lon).catch(() => null)
    : Promise.resolve(null);

  const rawCandidates: Connection[] = [];

  if (targetCity) {
    const activeCity = getActiveCityIdSync();
    const dbReady = targetCity === activeCity ? gtfsStore.isLoaded || (await hasCityDb(targetCity)) : await hasCityDb(targetCity);
    if (!dbReady) {
      return { status: 'missingCityDb', station, distanceM, cityId: targetCity };
    }
    const store = targetCity === activeCity ? gtfsStore : await getCityRoutingStore(targetCity);
    try {
      const firstBatch = await planConnections(
        { ...baseOptions, arriveBySec: latestArrivalSec },
        store,
      );
      rawCandidates.push(...firstBatch);

      // Jeśli brak wariantu z większym zapasem (>= 15 min), dopytaj wcześniej, żeby dać wybór.
      const hasComfortable = firstBatch.some((c) => {
        const arr = c.arrivalSec ?? c.departureSec + c.durationMin * 60;
        return effectiveDepartSec - arr >= 15 * 60;
      });
      if ((!hasComfortable || firstBatch.length < 3) && comfortArrivalSec > nowSec) {
        const secondBatch = await planConnections(
          { ...baseOptions, arriveBySec: comfortArrivalSec },
          store,
        );
        rawCandidates.push(...secondBatch);
      }
    } catch {}
  }

  // Fallback regionalny koleją (np. podmiejska stacja -> dworzec główny).
  if (rawCandidates.length === 0 && station.stopId && (await nationalTimetableReady())) {
    try {
      const nearOrigin = await findNearestNationalStations(origin.lat, origin.lon, 4000, 2);
      const feeder = nearOrigin.find((s) => s.stop_id !== station.stopId);
      if (feeder) {
        await polskaStore.load();
        const railAccess = await planConnections(
          {
            ...baseOptions,
            originStopIds: [feeder.stop_id],
            destinationStopIds: [station.stopId],
            arriveBySec: latestArrivalSec,
          },
          polskaStore,
        );
        rawCandidates.push(...railAccess);
      }
    } catch {}
  }

  const isToday = shift === null || shift === 0;
  const preferredBufferSec = Math.max(minBufferSec, 12 * 60);

  // Dojście pieszo, jeśli droga trwa poniżej 30 minut.
  const walkSec = Math.max(120, Math.round((distanceM * WALK_DETOUR_FACTOR) / walkSpeed));
  if (walkSec < MAX_DIRECT_ACCESS_SEC) {
    let walkArriveSec = effectiveDepartSec - preferredBufferSec;
    let walkDepartSec = walkArriveSec - walkSec;
    if (isToday && walkDepartSec < nowSec - 60) {
      walkArriveSec = effectiveDepartSec - minBufferSec;
      walkDepartSec = walkArriveSec - walkSec;
    }
    if (!isToday || walkDepartSec >= nowSec - 60) {
      const walkConn: Connection = {
        id: `walk-access-${station.stopId ?? station.name}`,
        serviceDate,
        fromTitle: origin.title,
        toTitle: station.name,
        departInMin: Math.max(0, Math.round((walkDepartSec - nowSec) / 60)),
        departureSec: walkDepartSec,
        arrivalSec: walkArriveSec,
        departAt: secondsToTimeString(walkDepartSec),
        arriveAt: secondsToTimeString(walkArriveSec),
        durationMin: Math.max(1, Math.round(walkSec / 60)),
        transfers: 0,
        delayMin: 0,
        live: false,
        legs: [
          {
            id: 'walk-to-station',
            mode: 'walk' as LegMode,
            fromStop: origin.title,
            toStop: station.name,
            fromStopId: 'origin',
            toStopId: station.stopId,
            fromLat: origin.lat,
            fromLon: origin.lon,
            toLat: station.lat,
            toLon: station.lon,
            departAt: secondsToTimeString(walkDepartSec),
            arriveAt: secondsToTimeString(walkArriveSec),
            stopsCount: 0,
            walkM: distanceM,
            live: false,
          },
        ],
      };
      rawCandidates.push(walkConn);
    }
  }

  // Dojazd rowerem miejskim, jeśli stacje są dostępne i cała trasa trwa poniżej 30 minut.
  const bikeFetched = await bikeTask;
  if (bikeFetched && bikeFetched.status === 'ok' && bikeFetched.stations.length > 0) {
    const bikeLimitM = Math.max(settings.maxBikeM ?? 5000, MAX_BIKE_ACCESS_ROAD_M);
    const bikeOptions: PlanOptions = { ...baseOptions, maxBikeM: bikeLimitM };
    let bikeConn = buildDirectBikeConnection(
      bikeOptions,
      bikeFetched.stations,
      effectiveDepartSec - preferredBufferSec,
      true,
      nowSec,
      walkSpeed,
      settings.maxWalkM ?? 800,
      serviceDate,
      bikeLimitM,
    );
    if (bikeConn && isToday && bikeConn.departureSec < nowSec - 60) {
      bikeConn = buildDirectBikeConnection(
        bikeOptions,
        bikeFetched.stations,
        effectiveDepartSec - minBufferSec,
        true,
        nowSec,
        walkSpeed,
        settings.maxWalkM ?? 800,
        serviceDate,
        bikeLimitM,
      );
    }
    if (bikeConn && bikeConn.durationMin < 30 && (!isToday || bikeConn.departureSec >= nowSec - 60)) {
      rawCandidates.push(bikeConn);
    }
  }

  const options = selectStationAccessOptions(
    rawCandidates,
    effectiveDepartSec,
    minBufferSec,
    isToday ? nowSec : undefined,
  );

  if (options.length === 0) {
    return { status: 'noRoutes', station, distanceM, cityId: targetCity };
  }

  return {
    status: 'ready',
    station,
    distanceM,
    cityId: targetCity,
    options,
  };
}

function buildInterchangeLabel(legs: Leg[], transfers: number): string | undefined {
  if (transfers <= 0) return undefined;
  const via = Array.from(
    new Set(
      legs
        .filter((l) => l.mode !== 'walk')
        .slice(0, -1)
        .map((l) => l.toStop)
        .filter(Boolean),
    ),
  );
  return via.length > 0 ? via.join(' • ') : undefined;
}

/**
 * Dokleja wybrany dojazd na dworzec jako początkowy element istniejącego połączenia kolejowego.
 * Aktualizuje czasy, przesiadki, tytuł startu oraz unikalne identyfikatory odcinków.
 */
export function prependStationAccessToConnection(
  baseConnection: Connection,
  accessConnection: Connection,
): Connection {
  const firstTrainIdx = baseConnection.legs.findIndex(isTrainLeg);
  const firstTrain = firstTrainIdx >= 0 ? baseConnection.legs[firstTrainIdx] : baseConnection.legs[0];

  // Zastępujemy ewentualny krótki spacer początkowy nowym pełnym dojazdem z lokalizacji użytkownika.
  const remainingBaseLegs = (
    firstTrainIdx > 0 && baseConnection.legs.slice(0, firstTrainIdx).every((l) => l.mode === 'walk')
      ? baseConnection.legs.slice(firstTrainIdx)
      : baseConnection.legs
  ).map((leg) => ({ ...leg }));

  const accessLegs = accessConnection.legs.map((leg) => ({ ...leg }));
  const totalAccessWalkOnly = accessLegs.every((l) => l.mode === 'walk');
  const totalWalkM = accessLegs.reduce((sum, l) => sum + (l.walkM ?? 0), 0);
  if (totalAccessWalkOnly && totalWalkM <= SAME_POINT_M) {
    return baseConnection;
  }

  // Ostatni spacer dojazdu wpinamy bezpośrednio w stację odjazdu pociągu,
  // żeby oś czasu pokazała przesiadkę i bufor na peron.
  if (firstTrain) {
    for (let i = accessLegs.length - 1; i >= 0; i--) {
      const leg = accessLegs[i];
      if (leg.mode !== 'walk') break;
      leg.toStop = firstTrain.fromStop;
      if (firstTrain.fromStopId) leg.toStopId = firstTrain.fromStopId;
      if (firstTrain.fromLat != null) leg.toLat = firstTrain.fromLat;
      if (firstTrain.fromLon != null) leg.toLon = firstTrain.fromLon;
      break;
    }
  }

  const combinedLegs: Leg[] = [
    ...accessLegs.map((leg, i) => ({ ...leg, id: `station-access-${i + 1}` })),
    ...remainingBaseLegs.map((leg, i) => ({
      ...leg,
      id: leg.id.startsWith('station-access-') ? `rail-leg-${i + 1}` : leg.id,
    })),
  ];

  const departureSec = accessConnection.departureSec;
  let arrivalSec = baseConnection.arrivalSec ?? baseConnection.departureSec + baseConnection.durationMin * 60;
  if (arrivalSec < departureSec) {
    arrivalSec += 86_400;
  }

  const accessHasTransit = accessLegs.some((l) => l.mode !== 'walk');
  const transfers = accessHasTransit
    ? accessConnection.transfers + 1 + baseConnection.transfers
    : baseConnection.transfers;
  const nowSec = warsawNow().sec;

  const merged: Connection = {
    ...baseConnection,
    id: '',
    serviceDate: baseConnection.serviceDate ?? accessConnection.serviceDate,
    fromTitle: accessConnection.fromTitle,
    toTitle: baseConnection.toTitle,
    departInMin: Math.max(0, Math.round((departureSec - nowSec) / 60)),
    departureSec,
    arrivalSec,
    departAt: secondsToTimeString(departureSec),
    arriveAt: secondsToTimeString(arrivalSec),
    durationMin: Math.max(1, Math.round((arrivalSec - departureSec) / 60)),
    transfers,
    delayMin: Math.max(accessConnection.delayMin, baseConnection.delayMin),
    live: accessConnection.live || baseConnection.live,
    legs: combinedLegs,
    interchange: buildInterchangeLabel(combinedLegs, transfers),
  };

  merged.id = stableConnectionId(merged);
  return merged;
}
