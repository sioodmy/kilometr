import { normalizePolish } from '../../gtfs/geo';
import type { DelayConfidence } from '../../types/models';
import {
  getCachedHistoricalLineBucket,
  getCachedR2Anomalies,
  getCachedRailDisruptions,
  getCachedRailLiveEntry,
  getCachedRailTypicalDelay,
  polishDayTypeForDate,
} from '../delayTelemetry';
import type { BackendDelayIntel, BackendLineDelayProfile } from '../kilometrApi';
import type { TrackedVehicle } from '../liveTracker';
import { MAX_SAMPLE_AGE_MS } from '../liveQuality';
import type { DayIndex } from './store';
import {
  buildLiveTrafficField,
  predictUntrackedTrip,
  type NowcastContext,
} from './utNowcast';

export interface RoutingSnapshot {
  delays: Map<string, number>;
  confidence: Map<string, DelayConfidence>;
  transferBuffers: Map<string, number>;
  typicalDelays: Map<string, number>;
  p90Delays: Map<string, number>;
  blockedTripIds: Set<string>;
  tripPenalties: Map<string, number>;
}

export interface ReliabilityStore {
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

export function emptyRoutingSnapshot(): RoutingSnapshot {
  return {
    delays: new Map(),
    confidence: new Map(),
    transferBuffers: new Map(),
    typicalDelays: new Map(),
    p90Delays: new Map(),
    blockedTripIds: new Set(),
    tripPenalties: new Map(),
  };
}

/**
 * Estymuje opóźnienia kursów bez nadajnika GPS:
 * 1. Lokalnym modelem UT-Nowcast na urządzeniu (tramwaje i autobusy: pole ruchu live,
 *    wspólny korytarz, topologia GTFS, pogoda, polskie święta i komunikaty + CQR p90).
 * 2. Dla bardzo małych sieci (< 4 pojazdy / brak współrzędnych) awaryjnie z dwóch
 *    świeżych pojazdów lokalnych na tym samym kierunku lub odcinku.
 * 3. Awaryjnie ze statystyk Data Science backendu (linie, węzły, profil historyczny),
 *    w tym dla kolei oraz dynamicznego bufora przesiadki z p90.
 */
export function buildRoutingSnapshot(
  index: DayIndex | null,
  store: ReliabilityStore,
  vehicles: TrackedVehicle[],
  feedFresh: boolean,
  now: number,
  offsets = new Map<string, number>(),
  backendIntel?: BackendDelayIntel | null,
  filterRouteIds?: ReadonlySet<string>,
  nowcastCtx?: NowcastContext,
): RoutingSnapshot {
  const result = emptyRoutingSnapshot();
  if (!index) return result;
  const hasBackendIntel = Boolean(backendIntel && backendIntel.byLine.size > 0);
  if (!feedFresh && !hasBackendIntel) return result;

  const clock = new Date(now);
  const sec = clock.getHours() * 3600 + clock.getMinutes() * 60 + clock.getSeconds();
  const samples = new Map<string, { delay: number; start: number; edge?: string }[]>();
  const edgeSamples = new Map<string, { delay: number; start: number }[]>();
  const fresh = new Map<string, TrackedVehicle>();
  let hasUrbanLive = false;
  if (feedFresh) {
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (now - v.updatedAt <= MAX_SAMPLE_AGE_MS && v.updatedAt <= now && v.delaySec != null) {
        if (!hasUrbanLive && !v.vehicleId.includes(':')) hasUrbanLive = true;
        if (v.matchedTripId) {
          fresh.set(v.matchedTripId, v);
          result.delays.set(v.matchedTripId, v.delaySec);
          result.confidence.set(v.matchedTripId, 'live');
        }
      }
    }
  }

  // Gdy caller pyta tylko o konkretne linie (np. widoczne na liście połączeń),
  // możemy pominąć zbieranie próbek, jeśli żadna z tych linii nie ma ani live, ani backendu.
  if (filterRouteIds && filterRouteIds.size === 0) return result;

  // Model UT-Nowcast aktywuje się dla pełnego pola miejskiego (>= 4 pojazdy live + współrzędne),
  // dzięki czemu obsługuje zarówno tramwaje jak i autobusy (także linie w 100% bez GPS).
  const trafficField = hasUrbanLive
    ? buildLiveTrafficField(index, store, vehicles, now, sec, nowcastCtx)
    : null;

  if (hasUrbanLive && !trafficField) {
    for (const [pid, raw] of index.patterns) {
      if (offsets.get(pid)) continue;
      const pattern: { routeId: string; stopSequence: string[]; trips: { trip_id: string }[] } = raw;
      const kind = store.routes.get(pattern.routeId)?.route_type;
      if (kind !== 3 && kind !== 11) continue;
      const list: { delay: number; start: number; edge?: string }[] = [];
      for (const trip of pattern.trips) {
        const v = fresh.get(trip.trip_id);
        const times = store.stopTimes.get(trip.trip_id);
        if (!v || v.delaySec == null || !times?.length) continue;
        const position = sec - v.delaySec;
        const i = times.findIndex(
          (t, i) =>
            i + 1 < times.length &&
            t.departure_sec <= position &&
            times[i + 1].arrival_sec >= position,
        );
        const sample = {
          delay: Math.max(0, v.delaySec),
          start: times[0].departure_sec,
          edge: i < 0 ? undefined : `${times[i].stop_id}>${times[i + 1].stop_id}`,
        };
        list.push(sample);
        if (sample.edge) {
          const onEdge = edgeSamples.get(sample.edge) ?? [];
          onEdge.push(sample);
          edgeSamples.set(sample.edge, onEdge);
        }
      }
      samples.set(pid, list);
    }
  }

  for (const [pid, raw] of index.patterns) {
    if (offsets.get(pid)) continue;
    const pattern: { routeId: string; stopSequence: string[]; trips: { trip_id: string }[] } = raw;
    if (filterRouteIds && !filterRouteIds.has(pattern.routeId)) continue;
    const route = store.routes.get(pattern.routeId);
    const lineKey = route?.route_short_name?.trim().toUpperCase();
    const backendLine = lineKey && backendIntel ? backendIntel.byLine.get(lineKey) : undefined;
    const hasLocalSamples = samples.has(pid);
    const hasMlPattern = Boolean(trafficField && trafficField.topology.patterns.has(pid));

    if (!hasMlPattern && !hasLocalSamples && !backendLine) continue;

    const edges = hasLocalSamples
      ? new Set(
          pattern.stopSequence.slice(1).map((to, i) => `${pattern.stopSequence[i]}>${to}`),
        )
      : null;

    const attachLineStats = (tripId: string, line: BackendLineDelayProfile | undefined) => {
      if (!line) return;
      if (typeof line.typicalDelaySec === 'number' && line.typicalDelaySec >= 120) {
        result.typicalDelays.set(tripId, Math.round(line.typicalDelaySec));
      }
      if (Number.isFinite(line.p90DelaySec) && line.p90DelaySec >= 180) {
        const prevP90 = result.p90Delays.get(tripId) ?? 0;
        if (line.p90DelaySec > prevP90) {
          result.p90Delays.set(tripId, Math.round(line.p90DelaySec));
        }
      }
    };

    for (const trip of pattern.trips) {
      if (fresh.has(trip.trip_id)) {
        attachLineStats(trip.trip_id, backendLine);
        // Nawet dla kursu live dokładamy bufor przesiadki, jeśli p90 linii jest wysokie.
        if (backendLine && backendLine.recommendedTransferBufferSec >= 180) {
          const currentBuf = result.transferBuffers.get(trip.trip_id) ?? 0;
          if (backendLine.recommendedTransferBufferSec > currentBuf) {
            result.transferBuffers.set(trip.trip_id, backendLine.recommendedTransferBufferSec);
          }
        }
        continue;
      }
      const times = store.stopTimes.get(trip.trip_id);
      if (!times?.length) continue;
      const start = times[0].departure_sec;
      const end = times[times.length - 1].arrival_sec;
      if (start > sec + 2700 || end < sec - 5400) continue;

      // 1. Lokalny model UT-Nowcast (tramwaje i autobusy, także bez GPS na tej samej linii).
      if (hasMlPattern && trafficField) {
        const pred = predictUntrackedTrip(trafficField, pid, trip.trip_id, times);
        if (pred) {
          const estDelay = Math.round(pred.delaySec);
          const q90 = Math.max(0, Math.round(pred.q90Sec));
          if (q90 >= 180) {
            result.p90Delays.set(trip.trip_id, q90);
          }
          const cqrBuffer = computeTransferBufferSec(q90, Math.max(0, estDelay));
          if (cqrBuffer >= 180) {
            bumpBuffer(result.transferBuffers, trip.trip_id, cqrBuffer);
          }
          if (pred.shouldEmitDelay) {
            result.delays.set(trip.trip_id, estDelay);
            result.confidence.set(trip.trip_id, 'estimated');
            bumpBuffer(
              result.transferBuffers,
              trip.trip_id,
              Math.max(180, cqrBuffer, backendLine?.recommendedTransferBufferSec ?? 0),
            );
            attachLineStats(trip.trip_id, backendLine);
            continue;
          }
        }
      }

      if (hasLocalSamples) {
        const nearby = (s: { start: number }) => Math.abs(s.start - start) <= 2700;
        let evidence = samples.get(pid)!.filter(nearby);
        if (evidence.length < 2 && edges) {
          evidence = [];
          for (const edge of edges) {
            const onEdge = (edgeSamples.get(edge) ?? []).filter(nearby);
            if (onEdge.length >= 2) {
              evidence = onEdge;
              break;
            }
          }
        }
        if (evidence.length >= 2) {
          const values = evidence.map((s) => s.delay).sort((a, b) => a - b);
          const mid = Math.floor(values.length / 2);
          const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
          const estimate = Math.round(median * 0.8);
          if (estimate >= 120) {
            result.delays.set(trip.trip_id, estimate);
            result.confidence.set(trip.trip_id, 'estimated');
            const buffer = Math.max(180, backendLine?.recommendedTransferBufferSec ?? 0);
            result.transferBuffers.set(trip.trip_id, buffer);
            attachLineStats(trip.trip_id, backendLine);
            continue;
          }
        }
      }

      // Świeża Warstwa B lub VPS: estymacja dla linii bez lokalnych par GPS.
      if (
        backendLine &&
        backendLine.source !== 'r2_history' &&
        backendLine.estimateConfidence >= 0.45 &&
        backendLine.estimatedUntrackedDelaySec >= 120
      ) {
        result.delays.set(trip.trip_id, backendLine.estimatedUntrackedDelaySec);
        result.confidence.set(trip.trip_id, 'estimated');
        result.transferBuffers.set(
          trip.trip_id,
          Math.max(180, backendLine.recommendedTransferBufferSec),
        );
        attachLineStats(trip.trip_id, backendLine);
        continue;
      }

      // Wyłącznie Warstwa A (historia offline): nie przesuwamy rozkładowego odjazdu,
      // przekazujemy wyłącznie normę historyczną, p90 i bufor przesiadkowy dla RAPTOR-a.
      if (backendLine && backendLine.source === 'r2_history') {
        attachLineStats(trip.trip_id, backendLine);
        if (backendLine.recommendedTransferBufferSec >= 180) {
          result.transferBuffers.set(trip.trip_id, backendLine.recommendedTransferBufferSec);
        }
        const typical = backendLine.typicalDelaySec ?? 0;
        if (typical >= 120 || backendLine.p90DelaySec >= 240) {
          result.confidence.set(trip.trip_id, 'historical');
          continue;
        }
      }

      if ((hasLocalSamples || hasMlPattern) && start <= sec - 300 && end >= sec - 5400) {
        result.confidence.set(trip.trip_id, 'untracked');
        bumpBuffer(
          result.transferBuffers,
          trip.trip_id,
          Math.max(180, backendLine?.recommendedTransferBufferSec ?? 0),
        );
        attachLineStats(trip.trip_id, backendLine);
      }
    }
  }
  return result;
}

interface TelemetrySnapshotOptions {
  cityId: string;
  targetIsoDate: string;
  dayOffsetSec: number;
  arriveBy?: boolean;
  patternOffsets?: ReadonlyMap<string, number>;
  nowMs?: number;
  filterRouteIds?: ReadonlySet<string>;
}

const RAIL_AGENCY_PREFIXES: Record<string, string> = {
  IC: 'IC',
  TLK: 'IC',
  EIC: 'IC',
  EIP: 'IC',
  PKP: 'IC',
  PR: 'PR',
  REG: 'PR',
  POLREGIO: 'PR',
  KD: 'KD',
  KM: 'KM',
  KS: 'KS',
  KW: 'KW',
  KML: 'KML',
  LKA: 'LKA',
  AR: 'AR',
  ARRIVA: 'AR',
  SKM: 'SKM',
  SKMT: 'SKMT',
  WKD: 'WKD',
};

const RAIL_AGENCY_FULL_NAMES: Record<string, string> = {
  'PKP INTERCITY': 'IC',
  'PKP IC': 'IC',
  POLREGIO: 'PR',
  'KOLEJE DOLNOSLASKIE': 'KD',
  'KOLEJE MAZOWIECKIE': 'KM',
  'KOLEJE SLASKIE': 'KS',
  'KOLEJE WIELKOPOLSKIE': 'KW',
  'KOLEJE MALOPOLSKIE': 'KML',
  'LODZKA KOLEJ AGLOMERACYJNA': 'LKA',
  ARRIVA: 'AR',
};

function isRailRouteType(routeType: number | undefined): boolean {
  return routeType === 2 || (routeType !== undefined && routeType >= 100 && routeType <= 117);
}

function computeTransferBufferSec(p90Sec: number, typicalSec: number): number {
  const worst = Math.max(p90Sec, typicalSec);
  if (worst >= 480) return 300;
  if (worst >= 240) return 240;
  if (worst >= 120) return 180;
  return 0;
}

function normalizeAgencyKey(raw?: string): string | undefined {
  if (!raw) return undefined;
  const ascii = normalizePolish(raw)
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
  if (!ascii) return undefined;
  if (RAIL_AGENCY_FULL_NAMES[ascii]) return RAIL_AGENCY_FULL_NAMES[ascii];
  const first = ascii.split(' ')[0];
  return RAIL_AGENCY_PREFIXES[first] ?? ascii;
}

function normalizeStationKey(raw?: string): string {
  if (!raw) return '';
  return normalizePolish(raw)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function inferRailIdentity(
  routeId: string,
  route: { route_short_name?: string; route_long_name?: string } | undefined,
  tripId: string,
  brigadeId?: string,
): { agency?: string; trainNumber?: string } {
  const shortName = (route?.route_short_name ?? '').trim();
  let agency: string | undefined;

  if (shortName) {
    const firstToken = shortName.toUpperCase().split(/[\s:/-]+/)[0];
    if (firstToken && RAIL_AGENCY_PREFIXES[firstToken]) {
      agency = RAIL_AGENCY_PREFIXES[firstToken];
    }
  }
  if (!agency) {
    for (const raw of [routeId, tripId]) {
      const stripped = raw.startsWith('pl:') ? raw.slice(3) : raw;
      const head = stripped.toUpperCase().split(/[:_-]+/)[0];
      if (head && RAIL_AGENCY_PREFIXES[head]) {
        agency = RAIL_AGENCY_PREFIXES[head];
        break;
      }
    }
  }
  if (!agency && route?.route_long_name) {
    const longNorm = normalizePolish(route.route_long_name)
      .replace(/[^a-z0-9 ]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
    agency = RAIL_AGENCY_FULL_NAMES[longNorm];
  }

  let trainNumber: string | undefined;
  if (shortName && /\d/.test(shortName)) {
    trainNumber = shortName;
  } else if (brigadeId && /\d/.test(brigadeId)) {
    trainNumber = brigadeId.trim();
  } else {
    const tokens = tripId.toUpperCase().split(/[:_\-\s/]+/);
    for (const tok of tokens) {
      if (/^\d{3,7}$/.test(tok)) {
        trainNumber = tok;
        break;
      }
    }
  }

  return { agency, trainNumber };
}

function bumpPenalty(map: Map<string, number>, key: string, penaltySec: number): void {
  const prev = map.get(key) ?? 0;
  if (penaltySec > prev) map.set(key, penaltySec);
}

function bumpBuffer(map: Map<string, number>, key: string, bufferSec: number): void {
  const prev = map.get(key) ?? 0;
  if (bufferSec > prev) map.set(key, bufferSec);
}

/**
 * Wylicza proporcjonalne kary niezawodności (sekundy) dla Rust RAPTOR-a i `selectJourneys`.
 * Zachowuje minimum `120` s dla samego `transferBuffers = 180` (zgodność wsteczna)
 * oraz sumuje bazową karę historyczną z aktywną karą za anomalię lub utrudnienie (limit 1200 s).
 */
export function buildUncertaintyPenalties(
  snapshot: RoutingSnapshot,
  arriveBy = false,
): Map<string, number> {
  const tripIds = new Set<string>();
  for (const id of snapshot.typicalDelays.keys()) tripIds.add(id);
  for (const id of snapshot.p90Delays.keys()) tripIds.add(id);
  for (const id of snapshot.transferBuffers.keys()) tripIds.add(id);
  for (const id of snapshot.tripPenalties.keys()) tripIds.add(id);

  const penalties = new Map<string, number>();
  for (const tripId of tripIds) {
    const typical = snapshot.typicalDelays.get(tripId) ?? 0;
    const p90 = snapshot.p90Delays.get(tripId) ?? 0;
    const buf = snapshot.transferBuffers.get(tripId) ?? 0;
    const anomalyPen = snapshot.tripPenalties.get(tripId) ?? 0;

    let basePen = 0;
    if (typical > 0 || p90 > 0) {
      basePen = Math.min(360, Math.round(typical * 0.45 + Math.max(0, p90 - typical) * 0.25));
      if (arriveBy) {
        basePen = Math.round(basePen * 1.25);
      }
    } else if (buf > 0 && anomalyPen === 0) {
      basePen = Math.min(360, Math.max(120, Math.round((buf * 2) / 3)));
      if (arriveBy) {
        basePen = Math.round(basePen * 1.25);
      }
    }

    const total = Math.min(1200, basePen + anomalyPen);
    if (total > 0) {
      penalties.set(tripId, total);
    }
  }
  return penalties;
}

/**
 * Wzbogaca snapshot routingu o telemetrię R2:
 * 1. Warstwa A historyczna dla właściwej daty i godziny kursu (także jutro i tryb „bądź na”).
 * 2. Świeże anomalie Warstwy B (miękka kara omijania + bufor przesiadkowy).
 * 3. Kolej PKP PLK PDP (odwołania w `blockedTripIds`, opóźnienia live, utrudnienia, historia).
 * 4. Proporcjonalne kary `tripPenalties` przez `buildUncertaintyPenalties`.
 */
export function applyTelemetryToSnapshot(
  snapshot: RoutingSnapshot,
  index: DayIndex | null,
  store: ReliabilityStore,
  options: TelemetrySnapshotOptions,
): RoutingSnapshot {
  const result: RoutingSnapshot = {
    delays: new Map(snapshot.delays),
    confidence: new Map(snapshot.confidence),
    transferBuffers: new Map(snapshot.transferBuffers),
    typicalDelays: new Map(snapshot.typicalDelays),
    p90Delays: new Map(snapshot.p90Delays),
    blockedTripIds: new Set(snapshot.blockedTripIds),
    tripPenalties: new Map(snapshot.tripPenalties),
  };
  if (!index) {
    result.tripPenalties = buildUncertaintyPenalties(result, Boolean(options.arriveBy));
    return result;
  }

  const nowMs = options.nowMs ?? Date.now();
  const isToday = options.dayOffsetSec === 0;
  const targetDayType = polishDayTypeForDate(options.targetIsoDate);
  const cityId = (options.cityId || '').trim();
  const isUrbanCity = Boolean(cityId) && cityId !== 'polska';

  const anomalyByLine = new Map<string, { penaltySec: number; minBufferSec: number }>();
  if (isToday && isUrbanCity) {
    const anomalies = getCachedR2Anomalies(cityId, nowMs);
    for (const a of anomalies) {
      if (a.severity !== 'major' && a.severity !== 'blocking') continue;
      const pen = a.severity === 'blocking' ? 600 : 360;
      const minBuf = a.severity === 'blocking' ? 360 : 240;
      for (const rawLine of a.lines) {
        const line = rawLine.trim().toUpperCase();
        if (!line) continue;
        const prev = anomalyByLine.get(line);
        if (!prev) {
          anomalyByLine.set(line, { penaltySec: pen, minBufferSec: minBuf });
        } else {
          prev.penaltySec = Math.max(prev.penaltySec, pen);
          prev.minBufferSec = Math.max(prev.minBufferSec, minBuf);
        }
      }
    }
  }

  const disruptionByCarrier = new Map<string, { penaltySec: number; minBufferSec: number }>();
  const disruptionByStation = new Map<string, { penaltySec: number; minBufferSec: number }>();
  if (isToday) {
    const disruptions = getCachedRailDisruptions(nowMs);
    for (const d of disruptions) {
      if (d.severity !== 'major' && d.severity !== 'blocking') continue;
      const pen = d.severity === 'blocking' ? 600 : 360;
      const minBuf = d.severity === 'blocking' ? 360 : 240;
      for (const rawCarrier of d.carriers) {
        const carrier = normalizeAgencyKey(rawCarrier);
        if (!carrier) continue;
        const prev = disruptionByCarrier.get(carrier);
        if (!prev) {
          disruptionByCarrier.set(carrier, { penaltySec: pen, minBufferSec: minBuf });
        } else {
          prev.penaltySec = Math.max(prev.penaltySec, pen);
          prev.minBufferSec = Math.max(prev.minBufferSec, minBuf);
        }
      }
      for (const rawStation of d.stations) {
        const st = normalizeStationKey(rawStation);
        if (!st) continue;
        const prev = disruptionByStation.get(st);
        if (!prev) {
          disruptionByStation.set(st, { penaltySec: pen, minBufferSec: minBuf });
        } else {
          prev.penaltySec = Math.max(prev.penaltySec, pen);
          prev.minBufferSec = Math.max(prev.minBufferSec, minBuf);
        }
      }
    }
  }

  for (const [, raw] of index.patterns) {
    const pattern: { routeId: string; stopSequence: string[]; trips: { trip_id: string }[] } = raw;
    if (options.filterRouteIds && !options.filterRouteIds.has(pattern.routeId)) continue;
    const route = store.routes.get(pattern.routeId);
    const isRail = isRailRouteType(route?.route_type);

    if (isRail) {
      let stationDisruption: { penaltySec: number; minBufferSec: number } | null = null;
      if (isToday && disruptionByStation.size > 0 && store.stops) {
        for (const stopId of pattern.stopSequence) {
          const stopName = store.stops.get(stopId)?.stop_name;
          const hit = stopName ? disruptionByStation.get(normalizeStationKey(stopName)) : undefined;
          if (hit) {
            if (!stationDisruption) {
              stationDisruption = { ...hit };
            } else {
              stationDisruption.penaltySec = Math.max(stationDisruption.penaltySec, hit.penaltySec);
              stationDisruption.minBufferSec = Math.max(
                stationDisruption.minBufferSec,
                hit.minBufferSec,
              );
            }
          }
        }
      }

      for (const trip of pattern.trips) {
        const tripId = trip.trip_id;
        const times = store.stopTimes.get(tripId);
        const start = times?.[0]?.departure_sec;
        const brigadeId = store.trips?.get(tripId)?.brigade_id;
        const { agency, trainNumber } = inferRailIdentity(pattern.routeId, route, tripId, brigadeId);

        if (isToday) {
          const railLive = getCachedRailLiveEntry(agency, trainNumber, nowMs);
          if (railLive?.cancelled) {
            result.blockedTripIds.add(tripId);
            continue;
          }
          if (railLive) {
            if (!result.delays.has(tripId) && railLive.delaySec >= 120) {
              result.delays.set(tripId, railLive.delaySec);
              result.confidence.set(tripId, 'estimated');
            }
            if (railLive.detour) {
              bumpPenalty(result.tripPenalties, tripId, 240);
              bumpBuffer(result.transferBuffers, tripId, 240);
            }
            if (
              typeof railLive.typicalDelaySec === 'number' &&
              railLive.typicalDelaySec >= 120 &&
              !result.typicalDelays.has(tripId)
            ) {
              result.typicalDelays.set(tripId, Math.round(railLive.typicalDelaySec));
            }
          }

          const carrierDis = agency ? disruptionByCarrier.get(agency) : undefined;
          const activeDisPen = Math.max(
            carrierDis?.penaltySec ?? 0,
            stationDisruption?.penaltySec ?? 0,
          );
          const activeDisBuf = Math.max(
            carrierDis?.minBufferSec ?? 0,
            stationDisruption?.minBufferSec ?? 0,
          );
          if (activeDisPen > 0) {
            bumpPenalty(result.tripPenalties, tripId, activeDisPen);
          }
          if (activeDisBuf > 0) {
            bumpBuffer(result.transferBuffers, tripId, activeDisBuf);
          }
        }

        if (result.confidence.get(tripId) !== 'live') {
          const railHist = getCachedRailTypicalDelay(
            agency,
            trainNumber,
            options.targetIsoDate,
            start,
          );
          if (railHist) {
            if (railHist.typicalDelaySec >= 120 && !result.typicalDelays.has(tripId)) {
              result.typicalDelays.set(tripId, railHist.typicalDelaySec);
            }
            if (railHist.p90DelaySec >= 180 && !result.p90Delays.has(tripId)) {
              result.p90Delays.set(tripId, railHist.p90DelaySec);
            }
            const buf = computeTransferBufferSec(railHist.p90DelaySec, railHist.typicalDelaySec);
            if (buf >= 180) {
              bumpBuffer(result.transferBuffers, tripId, buf);
            }
            if (
              !result.confidence.has(tripId) &&
              (railHist.typicalDelaySec >= 120 || railHist.p90DelaySec >= 240)
            ) {
              result.confidence.set(tripId, 'historical');
            }
          }
        }
      }
      continue;
    }

    const lineKey = route?.route_short_name?.trim().toUpperCase();
    if (!lineKey) continue;
    const lineAnomaly = isToday ? anomalyByLine.get(lineKey) : undefined;
    if (!isUrbanCity && !lineAnomaly) continue;

    const bucketByHour = new Map<
      string,
      ReturnType<typeof getCachedHistoricalLineBucket>
    >();

    for (const trip of pattern.trips) {
      const tripId = trip.trip_id;
      const times = store.stopTimes.get(tripId);
      if (!times?.length) continue;

      if (lineAnomaly) {
        bumpPenalty(result.tripPenalties, tripId, lineAnomaly.penaltySec);
        bumpBuffer(result.transferBuffers, tripId, lineAnomaly.minBufferSec);
      }

      if (!isUrbanCity) continue;
      // Kursy dziś z aktywnym live/peer/Warstwą B zachowują wyższy priorytet;
      // dla pozostałych (jutro, za 3h, tryb „bądź na”) sięgamy po profil dla ich godziny.
      const hasFreshDecision =
        isToday &&
        (result.delays.has(tripId) ||
          result.confidence.has(tripId) ||
          result.typicalDelays.has(tripId) ||
          result.p90Delays.has(tripId));
      if (hasFreshDecision) continue;

      const start = times[0].departure_sec;
      const hour = Math.floor((((start % 86400) + 86400) % 86400) / 3600);
      const direction = store.trips?.get(tripId)?.trip_headsign?.trim() || undefined;
      const bucketKey = direction ? `${hour}|${direction}` : String(hour);
      let bucket = bucketByHour.get(bucketKey);
      if (bucket === undefined) {
        bucket = getCachedHistoricalLineBucket(cityId, lineKey, targetDayType, hour, direction);
        bucketByHour.set(bucketKey, bucket);
      }
      if (!bucket) continue;

      if (bucket.typicalDelaySec >= 120) {
        result.typicalDelays.set(tripId, bucket.typicalDelaySec);
      }
      if (bucket.p90DelaySec >= 180) {
        result.p90Delays.set(tripId, bucket.p90DelaySec);
      }
      if (bucket.recommendedTransferBufferSec >= 180) {
        bumpBuffer(result.transferBuffers, tripId, bucket.recommendedTransferBufferSec);
      }
      if (bucket.typicalDelaySec >= 120 || bucket.p90DelaySec >= 240) {
        result.confidence.set(tripId, 'historical');
      }
    }
  }

  result.tripPenalties = buildUncertaintyPenalties(result, Boolean(options.arriveBy));
  return result;
}
