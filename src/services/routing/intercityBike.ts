import { suggestCityForCoords, type CityId } from '../../cities';
import { distanceMeters, secondsToTimeString, warsawNow } from '../../gtfs/geo';
import type { Connection, Leg } from '../../types/models';
import { getActiveCityIdSync } from '../cityStore';
import { hasCityDb } from '../gtfsDatabase';
import { isTrainLeg } from '../railIdentity';
import { isOutsideServiceArea } from '../serviceArea';
import {
  planBikeConnections,
  type BikePlanResult,
} from './bikeRouting';
import { deduplicateConnections, stableConnectionId } from './connectionIdentity';
import type { PlanOptions } from './engine';
import { getCityRoutingStore, gtfsStore, type LocalGtfsStore } from './store';

/** Minimalna odległość od dworca, żeby w ogóle opłacało się użyć roweru miejskiego. */
const MIN_BIKE_CITY_DIST_M = 550;
/** Ile różnych pociągów z bazowego wyniku dostaje policzony dojazd/odjazd rowerowy. */
const MAX_RAIL_GROUPS = 4;
/** Maksymalny bufor na przesiadkę rower/miasto <-> pociąg. */
const DEFAULT_TRAIN_BUFFER_SEC = 300;
/** Maksymalna liczba wariantów rowerowych dodawanych do jednej podróży kolejowej. */
const MAX_VARIANTS_PER_SIDE = 2;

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

function legDepartureSec(leg: Leg, fallbackSec: number): number {
  if (leg.scheduledDepartureSec != null) {
    return leg.scheduledDepartureSec + (leg.delaySec ?? 0);
  }
  const parts = leg.departAt.split(':').map(Number);
  if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
    const dayOffset = Math.floor(fallbackSec / 86_400) * 86_400;
    return dayOffset + parts[0] * 3600 + parts[1] * 60;
  }
  return fallbackSec;
}

function legArrivalSec(leg: Leg, departSec: number): number {
  if (leg.scheduledArrivalSec != null) {
    const arr = leg.scheduledArrivalSec + (leg.arrivalDelaySec ?? leg.delaySec ?? 0);
    return arr < departSec ? arr + 86_400 : arr;
  }
  const parts = leg.arriveAt.split(':').map(Number);
  if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
    const dayOffset = Math.floor(departSec / 86_400) * 86_400;
    const arr = dayOffset + parts[0] * 3600 + parts[1] * 60;
    return arr < departSec ? arr + 86_400 : arr;
  }
  return departSec;
}

function countTransitTransfers(legs: readonly Leg[]): number {
  const transit = legs.filter((l) => l.mode !== 'walk');
  return Math.max(0, transit.length - 1);
}

/**
 * Skleja odcinek miejski (np. rower albo rower + autobus) przed częścią kolejową.
 * Zawsze zachowuje istniejące odcinki kolejowe i ewentualny odjazd po stronie docelowej.
 */
export function prependCityAccessToIntercity(
  base: Connection,
  access: Connection,
  firstTrainIdx: number,
): Connection {
  const keptLegs = base.legs.slice(firstTrainIdx).map((l) => ({ ...l }));
  const firstTrain = keptLegs[0];
  const accessLegs = access.legs.map((l) => ({ ...l }));

  // Ostatni spacer/odcinek wpinamy w stację odjazdu pociągu dla spójnej osi czasu.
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
    ...accessLegs.map((l, i) => ({ ...l, id: `ic-bike-pre-${i + 1}` })),
    ...keptLegs.map((l, i) => ({ ...l, id: `ic-rail-keep-${i + 1}` })),
  ];

  const departureSec = access.departureSec;
  let arrivalSec = base.arrivalSec ?? base.departureSec + base.durationMin * 60;
  if (arrivalSec < departureSec) arrivalSec += 86_400;

  const transfers = countTransitTransfers(combinedLegs);
  const nowSec = warsawNow().sec;
  const merged: Connection = {
    ...base,
    id: '',
    fromTitle: access.fromTitle,
    toTitle: base.toTitle,
    departInMin: Math.max(0, Math.round((departureSec - nowSec) / 60)),
    departureSec,
    arrivalSec,
    departAt: secondsToTimeString(departureSec),
    arriveAt: secondsToTimeString(arrivalSec),
    durationMin: Math.max(1, Math.round((arrivalSec - departureSec) / 60)),
    transfers,
    delayMin: Math.max(access.delayMin, base.delayMin),
    live: access.live || base.live,
    legs: combinedLegs,
    interchange: buildInterchangeLabel(combinedLegs, transfers),
  };
  merged.id = stableConnectionId(merged);
  return merged;
}

/**
 * Skleja odcinek miejski (np. rower albo autobus + rower) po części kolejowej.
 * Zawsze zachowuje istniejące odcinki kolejowe i ewentualny dojazd po stronie startowej.
 */
export function appendCityEgressToIntercity(
  base: Connection,
  egress: Connection,
  lastTrainIdx: number,
): Connection {
  const keptLegs = base.legs.slice(0, lastTrainIdx + 1).map((l) => ({ ...l }));
  const lastTrain = keptLegs[keptLegs.length - 1];
  const egressLegs = egress.legs.map((l) => ({ ...l }));

  // Pierwszy spacer po wysiadce z pociągu spinamy z nazwą i współrzędnymi stacji.
  if (lastTrain) {
    const first = egressLegs[0];
    if (first && first.mode === 'walk') {
      first.fromStop = lastTrain.toStop;
      if (lastTrain.toStopId) first.fromStopId = lastTrain.toStopId;
      if (lastTrain.toLat != null) first.fromLat = lastTrain.toLat;
      if (lastTrain.toLon != null) first.fromLon = lastTrain.toLon;
    }
  }

  const combinedLegs: Leg[] = [
    ...keptLegs.map((l, i) => ({ ...l, id: `ic-rail-keep-${i + 1}` })),
    ...egressLegs.map((l, i) => ({ ...l, id: `ic-bike-post-${i + 1}` })),
  ];

  const departureSec = base.departureSec;
  let arrivalSec = egress.arrivalSec ?? egress.departureSec + egress.durationMin * 60;
  if (arrivalSec < departureSec) arrivalSec += 86_400;

  const transfers = countTransitTransfers(combinedLegs);
  const nowSec = warsawNow().sec;
  const merged: Connection = {
    ...base,
    id: '',
    fromTitle: base.fromTitle,
    toTitle: egress.toTitle,
    departInMin: Math.max(0, Math.round((departureSec - nowSec) / 60)),
    departureSec,
    arrivalSec,
    departAt: secondsToTimeString(departureSec),
    arriveAt: secondsToTimeString(arrivalSec),
    durationMin: Math.max(1, Math.round((arrivalSec - departureSec) / 60)),
    transfers,
    delayMin: Math.max(base.delayMin, egress.delayMin),
    live: base.live || egress.live,
    legs: combinedLegs,
    interchange: buildInterchangeLabel(combinedLegs, transfers),
  };
  merged.id = stableConnectionId(merged);
  return merged;
}

async function resolveCityStoreForSegment(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): Promise<LocalGtfsStore | undefined> {
  const fromCity = suggestCityForCoords(fromLat, fromLon)?.id;
  const toCity = suggestCityForCoords(toLat, toLon)?.id;
  const candidate: CityId | undefined =
    fromCity && !isOutsideServiceArea(toLat, toLon, fromCity)
      ? fromCity
      : toCity && !isOutsideServiceArea(fromLat, fromLon, toCity)
        ? toCity
        : undefined;
  if (!candidate) return undefined;
  const active = getActiveCityIdSync();
  if (candidate === active) {
    return gtfsStore.isLoaded || (await hasCityDb(candidate)) ? gtfsStore : undefined;
  }
  if (!(await hasCityDb(candidate))) return undefined;
  return getCityRoutingStore(candidate);
}

function syntheticSegmentBaseline(
  base: Connection,
  slice: Leg[],
  fromTitle: string,
  toTitle: string,
): Connection[] {
  if (!slice.some((l) => l.mode !== 'walk')) return [];
  const first = slice[0];
  const last = slice[slice.length - 1];
  const dep = legDepartureSec(first, base.departureSec);
  const arr = legArrivalSec(last, dep);
  return [
    {
      ...base,
      id: `baseline-${base.id}`,
      fromTitle,
      toTitle,
      departureSec: dep,
      arrivalSec: arr,
      departAt: first.departAt,
      arriveAt: last.arriveAt,
      durationMin: Math.max(1, Math.round((arr - dep) / 60)),
      transfers: countTransitTransfers(slice),
      legs: slice,
    },
  ];
}

function trainSpineSignature(trainSlice: readonly Leg[]): string {
  return trainSlice
    .map((l) => `${l.trainNumber ?? l.line ?? ''}:${l.fromStop}:${l.departAt}->${l.toStop}:${l.arriveAt}`)
    .join('|');
}

/**
 * Tryb rowerowy dla połączeń dalekobieżnych: nigdy nie zastępuje pociągu rowerem.
 * Zamiast tego dokłada warianty z rowerem miejskim (bezpośrednio lub jako
 * przesiadka rower + autobus/tramwaj) na odcinku miejskim przed pociągiem lub po nim.
 */
export async function planIntercityBikeConnections(
  options: PlanOptions,
  transitBaseline: Connection[],
  signal?: AbortSignal,
): Promise<BikePlanResult> {
  if (options.boardedTrip || transitBaseline.length === 0) {
    return { connections: [], status: 'none' };
  }

  const bufferSec = Math.max(120, Math.round(options.trainMinTransferSec ?? DEFAULT_TRAIN_BUFFER_SEC));
  const arrivalMode = options.arriveBySec !== undefined && Number.isFinite(options.arriveBySec);
  const minDepSec = arrivalMode ? -Infinity : (options.departureTimeSec ?? warsawNow().sec);
  const maxArrSec = arrivalMode ? (options.arriveBySec as number) : Infinity;

  // Wybierz unikalne pociągi z bazowego wyniku, żeby nie liczyć roweru 2 razy dla tego samego kursu.
  const seenSpines = new Set<string>();
  const targets: Array<{
    base: Connection;
    firstTrainIdx: number;
    lastTrainIdx: number;
    firstTrain: Leg;
    lastTrain: Leg;
    trainSlice: Leg[];
  }> = [];

  for (const conn of transitBaseline) {
    const firstTrainIdx = conn.legs.findIndex(isTrainLeg);
    if (firstTrainIdx < 0) continue;
    let lastTrainIdx = firstTrainIdx;
    for (let i = conn.legs.length - 1; i >= firstTrainIdx; i--) {
      if (isTrainLeg(conn.legs[i])) {
        lastTrainIdx = i;
        break;
      }
    }
    const trainSlice = conn.legs.slice(firstTrainIdx, lastTrainIdx + 1);
    const sig = trainSpineSignature(trainSlice);
    if (seenSpines.has(sig)) continue;
    seenSpines.add(sig);
    targets.push({
      base: conn,
      firstTrainIdx,
      lastTrainIdx,
      firstTrain: conn.legs[firstTrainIdx],
      lastTrain: conn.legs[lastTrainIdx],
      trainSlice,
    });
    if (targets.length >= MAX_RAIL_GROUPS) break;
  }

  if (targets.length === 0) {
    return { connections: [], status: 'none' };
  }

  const combined: Connection[] = [];
  let brandName: string | undefined;
  let sawOffline = false;
  let sawLimit = false;

  for (const target of targets) {
    if (signal?.aborted) break;
    const { base, firstTrainIdx, lastTrainIdx, firstTrain, lastTrain } = target;
    const firstTrainDepSec = legDepartureSec(firstTrain, base.departureSec);
    const lastTrainArrSec = legArrivalSec(lastTrain, firstTrainDepSec);

    const tasks: Promise<void>[] = [];

    // 1. First-mile (rower lub rower + komunikacja miejska przed pociągiem).
    if (firstTrain.fromLat != null && firstTrain.fromLon != null) {
      const distM = distanceMeters(
        options.fromLat,
        options.fromLon,
        firstTrain.fromLat,
        firstTrain.fromLon,
      );
      if (distM >= MIN_BIKE_CITY_DIST_M) {
        tasks.push(
          (async () => {
            const store = await resolveCityStoreForSegment(
              options.fromLat,
              options.fromLon,
              firstTrain.fromLat!,
              firstTrain.fromLon!,
            );
            const existingPre = base.legs.slice(0, firstTrainIdx);
            const segBaseline = syntheticSegmentBaseline(
              base,
              existingPre,
              options.fromTitle,
              firstTrain.fromStop,
            );
            const res = await planBikeConnections(
              {
                ...options,
                toTitle: firstTrain.fromStop,
                toLat: firstTrain.fromLat!,
                toLon: firstTrain.fromLon!,
                toId: undefined,
                departureTimeSec: undefined,
                arriveBySec: firstTrainDepSec - bufferSec,
                searchAheadSec: undefined,
                onProgress: undefined,
                boardedTrip: undefined,
              },
              segBaseline,
              store,
              signal,
            );
            if (!brandName && res.brandName) brandName = res.brandName;
            if (res.status === 'offline') sawOffline = true;
            if (res.status === 'limit') sawLimit = true;

            let added = 0;
            for (const accessConn of res.connections) {
              if (!accessConn.legs.some((l) => l.mode === 'bike')) continue;
              const arrSec = accessConn.arrivalSec ?? accessConn.departureSec + accessConn.durationMin * 60;
              if (arrSec > firstTrainDepSec - bufferSec) continue;
              if (!arrivalMode && accessConn.departureSec < minDepSec - 60) continue;
              combined.push(prependCityAccessToIntercity(base, accessConn, firstTrainIdx));
              added++;
              if (added >= MAX_VARIANTS_PER_SIDE) break;
            }
          })(),
        );
      }
    }

    // 2. Last-mile (komunikacja miejska + rower lub rower po wysiadce z pociągu).
    if (lastTrain.toLat != null && lastTrain.toLon != null) {
      const distM = distanceMeters(
        lastTrain.toLat,
        lastTrain.toLon,
        options.toLat,
        options.toLon,
      );
      if (distM >= MIN_BIKE_CITY_DIST_M) {
        tasks.push(
          (async () => {
            const store = await resolveCityStoreForSegment(
              lastTrain.toLat!,
              lastTrain.toLon!,
              options.toLat,
              options.toLon,
            );
            const existingPost = base.legs.slice(lastTrainIdx + 1);
            const segBaseline = syntheticSegmentBaseline(
              base,
              existingPost,
              lastTrain.toStop,
              options.toTitle,
            );
            const res = await planBikeConnections(
              {
                ...options,
                fromTitle: lastTrain.toStop,
                fromLat: lastTrain.toLat!,
                fromLon: lastTrain.toLon!,
                fromId: undefined,
                departureTimeSec: lastTrainArrSec + bufferSec,
                arriveBySec: undefined,
                anchorStopId: undefined,
                anchorStopLat: undefined,
                anchorStopLon: undefined,
                searchAheadSec: undefined,
                onProgress: undefined,
                boardedTrip: undefined,
              },
              segBaseline,
              store,
              signal,
            );
            if (!brandName && res.brandName) brandName = res.brandName;
            if (res.status === 'offline') sawOffline = true;
            if (res.status === 'limit') sawLimit = true;

            let added = 0;
            for (const egressConn of res.connections) {
              if (!egressConn.legs.some((l) => l.mode === 'bike')) continue;
              if (egressConn.departureSec < lastTrainArrSec + bufferSec) continue;
              const arrSec = egressConn.arrivalSec ?? egressConn.departureSec + egressConn.durationMin * 60;
              if (arrivalMode && arrSec > maxArrSec) continue;
              combined.push(appendCityEgressToIntercity(base, egressConn, lastTrainIdx));
              added++;
              if (added >= MAX_VARIANTS_PER_SIDE) break;
            }
          })(),
        );
      }
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  // Dodatkowe zabezpieczenie: w wyniku mogą być wyłącznie trasy z zachowanym pociągiem i rowerem.
  const valid = deduplicateConnections(
    combined.filter(
      (c) => c.legs.some(isTrainLeg) && c.legs.some((l) => l.mode === 'bike'),
    ),
  );

  const status: BikePlanResult['status'] =
    valid.length > 0 ? 'ok' : sawOffline ? 'offline' : sawLimit ? 'limit' : 'none';

  return {
    connections: valid,
    status,
    brandName,
  };
}
