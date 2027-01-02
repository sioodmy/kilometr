// Logika mapy live w stylu zbiorkom.live:
// - spójna tożsamość kolorów z LineBadge o wysokim kontraście WCAG AA,
// - budowa warstwy przystanków z kierunkiem odjazdu (strzałka z geometrii linii),
// - tablice odjazdów, kolejne przystanki oraz przebieg trasy wybranego pojazdu.

import { bearingDegrees, distanceMeters, normalizePolish, shiftWarsawDate, warsawNow } from '../gtfs/geo';
import { isFareBoundary } from '../gtfs/fareBoundary';
import { inferTransitMode, mapLineColor, resolveLineBadgeIdentity } from './lineIdentity';
import { getCachedBackendDelayIntel } from './kilometrApi';
import type { TrackedVehicle } from './liveTracker';
import { projectRoutePoint } from './routeGeometry';
import { classifyTransitMode, mergeDayIndexes } from './routing/raptor';
import { gtfsStore, type DayIndex, type LocalGtfsStore } from './routing/store';
import type { RoutingSnapshot } from './routing/reliability';
import type { LiveMapStopItem } from '../map/liveVehiclesMapDocument';
import type { LegMode } from '../types/models';

export interface StopDepartureItem {
  tripId: string;
  routeId: string;
  line: string;
  mode: Exclude<LegMode, 'walk'>;
  bg: string;
  fg: string;
  headsign: string;
  scheduledSec: number;
  expectedSec: number;
  delayMin: number | null;
  /** Historyczne typowe opóźnienie (min) dla kursów bez GPS, bez zmiany rozkładowego odjazdu. */
  typicalDelayMin?: number;
  /** true gdy opóźnienie pochodzi z szacunku modelu (Duga 0.1), bez własnego GPS. */
  estimated?: boolean;
  live: boolean;
  vehicleId?: string;
}

export interface VehicleStopEta {
  stopId: string;
  stopName: string;
  stopCode?: string;
  scheduledSec: number;
  expectedSec: number;
  delayMin: number | null;
  isNext: boolean;
}

interface LiveVehicleRouteStop {
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  passed: boolean;
  isNext: boolean;
}

export interface LiveVehicleRoute {
  tripId?: string;
  mode: Exclude<LegMode, 'walk'>;
  line: string;
  color: string;
  coords: [number, number][];
  stops: LiveVehicleRouteStop[];
}

export interface LiveMapScheduleContext {
  dayIndex: DayIndex;
  offsets?: Map<string, number>;
  nowSec: number;
}

const MODE_PRIORITY: Record<Exclude<LegMode, 'walk'>, number> = {
  train: 4,
  subway: 4,
  cable: 3,
  tram: 2,
  trolleybus: 1,
  bus: 1,
  bike: 0,
};

/**
 * Kolory pojazdów i przystanków na mapie na żywo współdzielone z LineBadge.
 * Każde tło ma gwarancję kontrastu >= 4.5:1 z wyznaczonym tekstem `fg`.
 */
export function getLiveMapModeColors(
  mode: Exclude<LegMode, 'walk'>,
  line: string | undefined,
  cityId: string,
): { bg: string; fg: string } {
  const { bg, fg } = resolveLineBadgeIdentity({ mode, line, cityId });
  return { bg, fg };
}

/**
 * Ładuje wycinek rozkładu na bieżące okno czasowe mapy live (z obsługą
 * kursów nocnych po północy).
 */
export async function loadLiveMapSchedule(
  store: LocalGtfsStore = gtfsStore,
  now: Date = new Date(),
): Promise<LiveMapScheduleContext | null> {
  if (!store.isLoaded) {
    await store.load();
  }
  if (!store.isLoaded) return null;

  const nowWarsaw = warsawNow(now);
  const nowSec = nowWarsaw.sec;
  const dayIndex = await store.getDayIndexSlice(
    nowWarsaw.weekday,
    nowWarsaw.dateStr,
    nowSec - 1800,
    nowSec + 7200,
  );
  if (nowSec >= 7 * 3600) {
    return { dayIndex, nowSec };
  }
  const prevWarsaw = shiftWarsawDate(nowWarsaw, -1);
  const overnight = await store.getDayIndexSlice(
    prevWarsaw.weekday,
    prevWarsaw.dateStr,
    86400 + nowSec - 1800,
    86400 + nowSec + 7200,
  );
  const merged = mergeDayIndexes(dayIndex, overnight, 'y_', -86400);
  return { dayIndex: merged.index, offsets: merged.offsets, nowSec };
}

/**
 * Buduje listę przystanków do rysowania na mapie na żywo wraz z typem
 * dominującego środka transportu i kierunkiem odjazdów (jeśli słupki są kierunkowe).
 */
export function buildLiveMapStops(
  store: LocalGtfsStore,
  dayIndex: DayIndex | null,
  cityId: string,
): LiveMapStopItem[] {
  const modeByStop = new Map<string, Exclude<LegMode, 'walk'>>();
  const vecByStop = new Map<string, { sinSum: number; cosSum: number; count: number }>();

  if (dayIndex) {
    // Wiele wzorców dzieli ten sam odcinek między dwoma przystankami: liczymy dystans i kierunek raz.
    const pairVecCache = new Map<string, { sin: number; cos: number } | null>();
    for (const pattern of dayIndex.patterns.values()) {
      const route = store.routes.get(pattern.routeId);
      const rawMode = route
        ? classifyTransitMode(route.route_type, route.route_short_name)
        : 'bus';
      const inferred = inferTransitMode(rawMode, route?.route_short_name, cityId);
      const mode: Exclude<LegMode, 'walk'> = inferred === 'walk' ? 'bus' : inferred;
      const prio = MODE_PRIORITY[mode] ?? 1;

      const seq = pattern.stopSequence;
      for (let i = 0; i < seq.length; i++) {
        const stopId = seq[i];
        const currentMode = modeByStop.get(stopId);
        if (!currentMode || prio > (MODE_PRIORITY[currentMode] ?? 0)) {
          modeByStop.set(stopId, mode);
        }

        if (i < seq.length - 1) {
          const nextId = seq[i + 1];
          const pairKey = `${stopId}\0${nextId}`;
          let pairVec = pairVecCache.get(pairKey);
          if (pairVec === undefined) {
            const s1 = store.stops.get(stopId);
            const s2 = store.stops.get(nextId);
            if (
              s1 &&
              s2 &&
              Number.isFinite(s1.stop_lat) &&
              Number.isFinite(s1.stop_lon) &&
              Number.isFinite(s2.stop_lat) &&
              Number.isFinite(s2.stop_lon) &&
              distanceMeters(s1.stop_lat, s1.stop_lon, s2.stop_lat, s2.stop_lon) >= 12
            ) {
              const deg = bearingDegrees(s1.stop_lat, s1.stop_lon, s2.stop_lat, s2.stop_lon);
              const rad = (deg * Math.PI) / 180;
              pairVec = { sin: Math.sin(rad), cos: Math.cos(rad) };
            } else {
              pairVec = null;
            }
            pairVecCache.set(pairKey, pairVec);
          }
          if (pairVec) {
            const acc = vecByStop.get(stopId);
            if (acc) {
              acc.sinSum += pairVec.sin;
              acc.cosSum += pairVec.cos;
              acc.count += 1;
            } else {
              vecByStop.set(stopId, { sinSum: pairVec.sin, cosSum: pairVec.cos, count: 1 });
            }
          }
        }
      }
    }
  }

  const modeColorCache = new Map<Exclude<LegMode, 'walk'>, { bg: string; fg: string }>();
  const out: LiveMapStopItem[] = [];
  for (const stop of store.stops.values()) {
    if (!Number.isFinite(stop.stop_lat) || !Number.isFinite(stop.stop_lon)) continue;
    const name = (stop.stop_name || '').trim();
    if (!name || isFareBoundary(name)) continue;

    const mode = modeByStop.get(stop.stop_id) ?? 'bus';
    const vec = vecByStop.get(stop.stop_id);
    let bearing: number | undefined;
    if (vec && vec.count > 0) {
      const len = Math.hypot(vec.sinSum, vec.cosSum) / vec.count;
      if (len >= 0.68) {
        const angle = (Math.atan2(vec.sinSum, vec.cosSum) * 180) / Math.PI;
        bearing = Math.round(((angle % 360) + 360) % 360);
      }
    }

    let colors = modeColorCache.get(mode);
    if (!colors) {
      colors = getLiveMapModeColors(mode, undefined, cityId);
      modeColorCache.set(mode, colors);
    }
    out.push({
      id: stop.stop_id,
      name,
      code: stop.stop_code?.trim() || undefined,
      lat: stop.stop_lat,
      lon: stop.stop_lon,
      mode,
      bg: colors.bg,
      fg: colors.fg,
      bearing,
    });
  }
  return out;
}

/**
 * Zwraca najbliższe odjazdy z wybranego przystanku w horyzoncie 3 godzin,
 * połączone z danymi live (opóźnienia i dopasowane pojazdy).
 */
export function getStopDepartureBoard(
  stopId: string,
  store: LocalGtfsStore,
  dayIndex: DayIndex | null,
  offsets: Map<string, number> | undefined,
  vehicles: readonly TrackedVehicle[],
  tripDelays: Map<string, number> | undefined,
  nowSec: number,
  cityId: string,
  limit = 20,
  routingSnapshot?: Pick<RoutingSnapshot, 'delays' | 'confidence'>,
): StopDepartureItem[] {
  if (!dayIndex || !stopId) return [];
  const patternIds = dayIndex.stopRoutes.get(stopId);
  if (!patternIds || patternIds.size === 0) return [];

  const vehicleByTrip = new Map<string, TrackedVehicle>();
  for (const v of vehicles) {
    if (v.matchedTripId) {
      vehicleByTrip.set(v.matchedTripId, v);
    }
  }

  const seenTrips = new Set<string>();
  const items: StopDepartureItem[] = [];
  const minSec = nowSec - 60;
  const maxSec = nowSec + 3 * 3600;
  const delayIntel = getCachedBackendDelayIntel(cityId);

  for (const patternId of patternIds) {
    const pattern = dayIndex.patterns.get(patternId);
    if (!pattern) continue;
    const offset = offsets?.get(patternId) ?? 0;
    const route = store.routes.get(pattern.routeId);
    const line = (route?.route_short_name || route?.route_long_name || '?').trim();
    const rawMode = route
      ? classifyTransitMode(route.route_type, route.route_short_name)
      : 'bus';
    const inferred = inferTransitMode(rawMode, line, cityId);
    const mode: Exclude<LegMode, 'walk'> = inferred === 'walk' ? 'bus' : inferred;
    const { bg, fg } = getLiveMapModeColors(mode, line, cityId);
    const lineIntel = delayIntel?.byLine.get(line.toUpperCase());
    const typicalSec =
      lineIntel?.source === 'r2_live' && lineIntel.estimatedUntrackedDelaySec >= 180
        ? lineIntel.estimatedUntrackedDelaySec
        : typeof lineIntel?.typicalDelaySec === 'number' && lineIntel.typicalDelaySec >= 180
          ? lineIntel.typicalDelaySec
          : undefined;

    for (let sIdx = 0; sIdx < pattern.stopSequence.length - 1; sIdx++) {
      if (pattern.stopSequence[sIdx] !== stopId) continue;
      const deps = pattern.departures[sIdx];
      const tIndices = pattern.tripIndices[sIdx];
      if (!deps || !tIndices) continue;

      // Wyszukiwanie binarne od minSec - 5400 (maksymalne opóźnienie) i wczesne przerwanie po maxSec + 600.
      const searchLo = minSec - 5400 - offset;
      const searchHi = maxSec + 600 - offset;
      let lo = 0;
      let hi = deps.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (deps[mid] < searchLo) lo = mid + 1;
        else hi = mid;
      }

      for (let k = lo; k < deps.length; k++) {
        if (deps[k] > searchHi) break;
        const trip = pattern.trips[tIndices[k]];
        if (!trip || seenTrips.has(trip.trip_id)) continue;

        const scheduledSec = deps[k] + offset;
        const veh = vehicleByTrip.get(trip.trip_id);
        const isLive = Boolean(veh || (tripDelays && tripDelays.has(trip.trip_id)));
        const estDelaySec =
          !isLive &&
          routingSnapshot?.confidence.get(trip.trip_id) === 'estimated' &&
          routingSnapshot.delays.has(trip.trip_id)
            ? routingSnapshot.delays.get(trip.trip_id)!
            : null;
        const isEstimated = !isLive && estDelaySec != null && Math.round(estDelaySec / 60) !== 0;
        const delaySec =
          veh?.delaySec ??
          (tripDelays?.has(trip.trip_id)
            ? tripDelays.get(trip.trip_id)!
            : isEstimated
              ? estDelaySec
              : null);
        const expectedSec = scheduledSec + (delaySec ?? 0);
        if (expectedSec < minSec || expectedSec > maxSec) continue;

        seenTrips.add(trip.trip_id);
        const lastStopId = pattern.stopSequence[pattern.stopSequence.length - 1];
        const headsign =
          trip.trip_headsign?.trim() ||
          store.stops.get(lastStopId)?.stop_name?.trim() ||
          line;

        items.push({
          tripId: trip.trip_id,
          routeId: pattern.routeId,
          line,
          mode,
          bg,
          fg,
          headsign,
          scheduledSec,
          expectedSec,
          delayMin: delaySec != null ? Math.round(delaySec / 60) : null,
          ...(!isLive && !isEstimated && typicalSec !== undefined
            ? { typicalDelayMin: Math.round(typicalSec / 60) }
            : {}),
          ...(isEstimated ? { estimated: true } : {}),
          live: isLive,
          vehicleId: veh?.vehicleId,
        });
      }
    }
  }

  items.sort((a, b) => a.expectedSec - b.expectedSec);
  return items.slice(0, limit);
}

export interface DepartureBoardRow extends StopDepartureItem {
  directionId: string;
  directionLabel: string;
}

interface DepartureDirectionGroup {
  id: string;
  label: string;
  stopIds: string[];
  items: DepartureBoardRow[];
  distanceM: number;
}

export interface DepartureHub {
  id: string;
  name: string;
  distanceM: number;
  lat: number;
  lon: number;
  stopIds: string[];
  directions: DepartureDirectionGroup[];
  allItems: DepartureBoardRow[];
}

function dominantHeadsign(items: readonly StopDepartureItem[]): string | null {
  if (!items.length) return null;
  const counts = new Map<string, { label: string; count: number; firstSec: number }>();
  for (const item of items) {
    const raw = item.headsign.trim();
    if (!raw) continue;
    const key = normalizePolish(raw);
    const prev = counts.get(key);
    if (prev) prev.count += 1;
    else counts.set(key, { label: raw, count: 1, firstSec: item.expectedSec });
  }
  let best: { label: string; count: number; firstSec: number } | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count || (entry.count === best.count && entry.firstSec < best.firstSec)) {
      best = entry;
    }
  }
  return best?.label ?? null;
}

/**
 * Grupuje pobliskie słupki GTFS w węzły według nazwy przystanku i łączy je w czytelne
 * kierunki na podstawie najczęstszego kierunku najbliższych odjazdów.
 */
export function buildNearbyDepartureHubs(
  lat: number,
  lon: number,
  store: LocalGtfsStore,
  dayIndex: DayIndex | null,
  offsets: Map<string, number> | undefined,
  vehicles: readonly TrackedVehicle[],
  tripDelays: Map<string, number> | undefined,
  nowSec: number,
  cityId: string,
  maxHubs = 4,
  radiusM = 500,
  routingSnapshot?: Pick<RoutingSnapshot, 'delays' | 'confidence'>,
): DepartureHub[] {
  if (!dayIndex || !Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  const nearest = store.findNearestStops(lat, lon, radiusM, 28);
  if (!nearest.length) return [];

  const grouped = new Map<string, {
    id: string;
    name: string;
    distanceM: number;
    lat: number;
    lon: number;
    poles: { stopId: string; distanceM: number }[];
  }>();

  for (const entry of nearest) {
    const rawName = entry.stop.stop_name?.trim();
    if (!rawName) continue;
    const key = normalizePolish(rawName);
    const existing = grouped.get(key);
    if (existing) {
      existing.poles.push({ stopId: entry.stop.stop_id, distanceM: entry.distanceM });
      if (entry.distanceM < existing.distanceM) {
        existing.distanceM = entry.distanceM;
        existing.lat = entry.stop.stop_lat;
        existing.lon = entry.stop.stop_lon;
      }
    } else {
      grouped.set(key, {
        id: key,
        name: rawName,
        distanceM: entry.distanceM,
        lat: entry.stop.stop_lat,
        lon: entry.stop.stop_lon,
        poles: [{ stopId: entry.stop.stop_id, distanceM: entry.distanceM }],
      });
    }
  }

  const orderedHubs = [...grouped.values()].sort((a, b) => a.distanceM - b.distanceM).slice(0, maxHubs * 2);
  const out: DepartureHub[] = [];

  for (const rawHub of orderedHubs) {
    if (out.length >= maxHubs) break;
    const dirMap = new Map<string, DepartureDirectionGroup>();
    const stopIds: string[] = [];

    for (const pole of rawHub.poles) {
      const board = getStopDepartureBoard(
        pole.stopId, store, dayIndex, offsets, vehicles, tripDelays, nowSec, cityId, 10, routingSnapshot,
      );
      if (!board.length) continue;
      stopIds.push(pole.stopId);
      const label = dominantHeadsign(board) ?? rawHub.name;
      const dirId = normalizePolish(label) || pole.stopId;
      const tagged: DepartureBoardRow[] = board.map((item) => ({
        ...item,
        directionId: dirId,
        directionLabel: label,
      }));
      const prevDir = dirMap.get(dirId);
      if (prevDir) {
        if (!prevDir.stopIds.includes(pole.stopId)) prevDir.stopIds.push(pole.stopId);
        prevDir.distanceM = Math.min(prevDir.distanceM, pole.distanceM);
        prevDir.items.push(...tagged);
      } else {
        dirMap.set(dirId, {
          id: dirId,
          label,
          stopIds: [pole.stopId],
          items: tagged,
          distanceM: pole.distanceM,
        });
      }
    }

    if (!dirMap.size) continue;
    const directions = [...dirMap.values()]
      .map((dir) => {
        const seen = new Set<string>();
        const deduped = dir.items
          .sort((a, b) => a.expectedSec - b.expectedSec)
          .filter((item) => {
            const k = `${item.tripId}:${item.expectedSec}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        return { ...dir, items: deduped.slice(0, 8) };
      })
      .sort((a, b) => (a.items[0]?.expectedSec ?? Infinity) - (b.items[0]?.expectedSec ?? Infinity))
      .slice(0, 6);

    const seenAll = new Set<string>();
    const allItems = directions
      .flatMap((dir) => dir.items)
      .sort((a, b) => a.expectedSec - b.expectedSec)
      .filter((item) => {
        const k = `${item.tripId}:${item.expectedSec}`;
        if (seenAll.has(k)) return false;
        seenAll.add(k);
        return true;
      })
      .slice(0, 12);

    out.push({
      id: rawHub.id,
      name: rawHub.name,
      distanceM: Math.round(rawHub.distanceM),
      lat: rawHub.lat,
      lon: rawHub.lon,
      stopIds,
      directions,
      allItems,
    });
  }

  return out;
}

/**
 * Zwraca kolejne przystanki wraz z prognozowanym czasem odjazdu/przyjazdu
 * dla wybranego pojazdu na podstawie jego dopasowanego kursu GTFS i opóźnienia.
 */
export function getVehicleUpcomingBoard(
  vehicle: TrackedVehicle,
  store: LocalGtfsStore,
  nowSec: number,
): VehicleStopEta[] {
  const tripId = vehicle.matchedTripId;
  if (!tripId) return [];
  const times = store.stopTimes.get(tripId);
  if (!times || times.length === 0) return [];

  const offset =
    nowSec < 7 * 3600 && times[times.length - 1].departure_sec >= 24 * 3600 ? -86400 : 0;

  const coords: [number, number][] = [];
  const timeIdxByCoord: number[] = [];
  for (let i = 0; i < times.length; i++) {
    const s = store.stops.get(times[i].stop_id);
    if (!s || !Number.isFinite(s.stop_lat) || !Number.isFinite(s.stop_lon)) continue;
    coords.push([s.stop_lat, s.stop_lon]);
    timeIdxByCoord.push(i);
  }

  let startTimeIdx = 0;
  if (coords.length >= 2) {
    const cumDist: number[] = [0];
    for (let i = 1; i < coords.length; i++) {
      cumDist.push(
        cumDist[i - 1] + distanceMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]),
      );
    }
    const proj = projectRoutePoint(coords, vehicle.lat, vehicle.lon);
    if (proj) {
      let passedCoordIdx = 0;
      for (let i = 0; i < cumDist.length - 1; i++) {
        if (cumDist[i] <= proj.alongM + 35) passedCoordIdx = i;
      }
      const nextCoordIdx =
        passedCoordIdx === 0 && proj.alongM < 30
          ? 0
          : Math.min(coords.length - 1, passedCoordIdx + 1);
      startTimeIdx = timeIdxByCoord[nextCoordIdx] ?? 0;
    }
  }

  const delaySec = vehicle.delaySec ?? 0;
  const delayMin = vehicle.delaySec != null ? Math.round(vehicle.delaySec / 60) : null;
  const out: VehicleStopEta[] = [];

  for (let i = startTimeIdx; i < times.length; i++) {
    const st = times[i];
    const stop = store.stops.get(st.stop_id);
    if (!stop) continue;
    const rawSec = i === times.length - 1 ? st.arrival_sec : st.departure_sec;
    const scheduledSec = rawSec + offset;
    out.push({
      stopId: st.stop_id,
      stopName: stop.stop_name || st.stop_id,
      stopCode: stop.stop_code?.trim() || undefined,
      scheduledSec,
      expectedSec: scheduledSec + delaySec,
      delayMin,
      isNext: out.length === 0,
    });
  }
  return out;
}

function buildRouteStopsWithProgress(
  rawStops: Array<{ stopId: string; stopName: string; lat: number; lon: number }>,
  vehicleLat: number,
  vehicleLon: number,
): LiveVehicleRouteStop[] {
  const coords: [number, number][] = rawStops.map((s) => [s.lat, s.lon]);
  let nextIdx = 0;
  if (coords.length >= 2) {
    const cumDist: number[] = [0];
    for (let i = 1; i < coords.length; i++) {
      cumDist.push(
        cumDist[i - 1] + distanceMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]),
      );
    }
    const proj = projectRoutePoint(coords, vehicleLat, vehicleLon);
    if (proj) {
      let passedCoordIdx = 0;
      for (let i = 0; i < cumDist.length - 1; i++) {
        if (cumDist[i] <= proj.alongM + 35) passedCoordIdx = i;
      }
      nextIdx =
        passedCoordIdx === 0 && proj.alongM < 30
          ? 0
          : Math.min(coords.length - 1, passedCoordIdx + 1);
    }
  }

  return rawStops.map((s, idx) => ({
    stopId: s.stopId,
    stopName: s.stopName,
    lat: s.lat,
    lon: s.lon,
    passed: idx < nextIdx,
    isNext: idx === nextIdx,
  }));
}

function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Buduje trasę i przystanki wybranego pojazdu z lokalnego GTFS (kurs dopasowany
 * lub najbliższy wariant linii z aktywnego rozkładu).
 */
export function buildSelectedVehicleRoute(
  vehicle: TrackedVehicle,
  store: LocalGtfsStore,
  dayIndex: DayIndex | null,
  cityId: string,
  bearing?: number,
): LiveVehicleRoute | null {
  const identity = resolveLineBadgeIdentity({ mode: vehicle.type, line: vehicle.line, cityId });
  const resolvedMode: Exclude<LegMode, 'walk'> =
    identity.resolvedMode === 'walk' ? vehicle.type : identity.resolvedMode;
  const line = identity.normalizedLine || vehicle.line || '?';
  const color = mapLineColor(identity.bg);

  let stopIds: string[] | null = null;
  let tripId = vehicle.matchedTripId;

  if (tripId) {
    const times = store.stopTimes.get(tripId);
    if (times && times.length >= 2) {
      stopIds = times.map((t) => t.stop_id);
    }
  }

  if (!stopIds && dayIndex && vehicle.line) {
    const targetLine = vehicle.line.trim().toUpperCase();
    const targetNorm = line.trim().toUpperCase();
    const nextHint = vehicle.nextStopName?.trim().toLowerCase();
    let bestScore = Infinity;

    for (const pattern of dayIndex.patterns.values()) {
      const route = store.routes.get(pattern.routeId);
      const rLine = (route?.route_short_name || '').trim().toUpperCase();
      if (!rLine || (rLine !== targetLine && rLine !== targetNorm)) continue;
      if (pattern.stopSequence.length < 2) continue;

      const coords: [number, number][] = [];
      for (const sid of pattern.stopSequence) {
        const st = store.stops.get(sid);
        if (st && Number.isFinite(st.stop_lat) && Number.isFinite(st.stop_lon)) {
          coords.push([st.stop_lat, st.stop_lon]);
        }
      }
      if (coords.length < 2) continue;
      const proj = projectRoutePoint(coords, vehicle.lat, vehicle.lon);
      if (!proj || proj.offsetM > 400) continue;

      let score = proj.offsetM;
      if (typeof bearing === 'number' && Number.isFinite(bearing)) {
        const diff = angleDiffDeg(bearing, proj.heading);
        if (diff > 105) continue;
        score += diff * 1.5;
      }
      if (nextHint) {
        const hasNext = pattern.stopSequence.some((sid) =>
          (store.stops.get(sid)?.stop_name || '').toLowerCase().includes(nextHint),
        );
        if (hasNext) score -= 80;
      }
      if (score < bestScore) {
        bestScore = score;
        stopIds = pattern.stopSequence;
        tripId = pattern.trips[0]?.trip_id;
      }
    }
  }

  if (!stopIds || stopIds.length < 2) return null;

  const rawStops: Array<{ stopId: string; stopName: string; lat: number; lon: number }> = [];
  for (const sid of stopIds) {
    const stop = store.stops.get(sid);
    if (!stop || !Number.isFinite(stop.stop_lat) || !Number.isFinite(stop.stop_lon)) continue;
    const stopName = (stop.stop_name || '').trim();
    if (!stopName || isFareBoundary(stopName)) continue;
    rawStops.push({ stopId: stop.stop_id, stopName, lat: stop.stop_lat, lon: stop.stop_lon });
  }
  if (rawStops.length < 2) return null;

  const stops = buildRouteStopsWithProgress(rawStops, vehicle.lat, vehicle.lon);
  return {
    tripId,
    mode: resolvedMode,
    line,
    color,
    coords: stops.map((s) => [s.lat, s.lon]),
    stops,
  };
}

/**
 * Rozwiązuje trasę oraz tablicę kolejnych stacji dla pociągów krajowych (PLK/Polska DB),
 * gdy kurs nie występuje w lokalnym rozkładzie miejskim.
 */
export async function resolveNationalTrainVehicleRoute(
  vehicle: TrackedVehicle,
  cityId: string,
  nowSec: number,
  signal?: AbortSignal,
): Promise<{ route: LiveVehicleRoute; upcoming: VehicleStopEta[] } | null> {
  if (signal?.aborted) return null;
  const identity = resolveLineBadgeIdentity({ mode: vehicle.type, line: vehicle.line, cityId });
  if (identity.resolvedMode !== 'train') return null;

  try {
    const { getNationalDb } = await import('./gtfsDatabase');
    const db = await getNationalDb();
    if (signal?.aborted) return null;

    let tripId: string | null = null;
    let shapeId: string | null = null;

    if (vehicle.matchedTripId) {
      const cleanId = vehicle.matchedTripId.replace(/^pl:/, '');
      const row = await db.getFirstAsync<{ trip_id: string; shape: string }>(
        'SELECT trip_id, shape FROM trips WHERE trip_id = ? OR trip_id = ? OR trip_id = ? LIMIT 1',
        vehicle.matchedTripId,
        cleanId,
        `pl:${cleanId}`,
      );
      if (row) {
        tripId = row.trip_id;
        shapeId = row.shape ? row.shape.replace(/^pl:/, '') : null;
      }
    }

    type NationalStopRow = {
      stop_id: string;
      name: string;
      lat: number;
      lon: number;
      arrival_sec: number;
      departure_sec: number;
    };
    let winningRows: NationalStopRow[] | null = null;

    if (!tripId) {
      const numMatch = `${vehicle.line} ${vehicle.vehicleId}`.match(/\b(\d{3,6}(?:\/\d+)?)\b/);
      if (numMatch) {
        const candidates = await db.getAllAsync<{ trip_id: string; shape: string }>(
          'SELECT trip_id, shape FROM trips WHERE train_number = ? OR train_number LIKE ? LIMIT 12',
          numMatch[1],
          `${numMatch[1]}/%`,
        );
        if (candidates.length > 0 && !signal?.aborted) {
          // Jedno zapytanie wsadowe dla wszystkich kandydatów zamiast pętli N+1.
          const candIds = candidates.map((c) => c.trip_id);
          const allStops = await db.getAllAsync<NationalStopRow & { trip_id: string }>(
            `SELECT st.trip_id, st.stop_id, s.name, s.lat, s.lon, st.arr_sec AS arrival_sec, st.dep_sec AS departure_sec
             FROM stop_times st
             JOIN stops s ON s.stop_id = st.stop_id
             WHERE st.trip_id IN (${candIds.map(() => '?').join(',')})
             ORDER BY st.trip_id, st.seq`,
            ...candIds,
          );
          const byTrip = new Map<string, NationalStopRow[]>();
          for (const row of allStops) {
            let list = byTrip.get(row.trip_id);
            if (!list) {
              list = [];
              byTrip.set(row.trip_id, list);
            }
            list.push(row);
          }

          const nextHint = vehicle.nextStopName?.trim().toLowerCase();
          const curHint = vehicle.currentStopName?.trim().toLowerCase();
          let bestScore = Infinity;
          for (const cand of candidates) {
            if (signal?.aborted) return null;
            const stRows = byTrip.get(cand.trip_id);
            if (!stRows || stRows.length < 2) continue;
            const proj = projectRoutePoint(
              stRows.map((r) => [r.lat, r.lon] as [number, number]),
              vehicle.lat,
              vehicle.lon,
            );
            if (!proj || proj.offsetM > 15000) continue;
            let score = proj.offsetM;
            if (nextHint && stRows.some((r) => r.name.toLowerCase().includes(nextHint))) {
              score -= 2000;
            }
            if (curHint && stRows.some((r) => r.name.toLowerCase().includes(curHint))) {
              score -= 1000;
            }
            if (cand.shape) score -= 200;
            if (score < bestScore) {
              bestScore = score;
              tripId = cand.trip_id;
              shapeId = cand.shape ? cand.shape.replace(/^pl:/, '') : null;
              winningRows = stRows;
            }
          }
        }
      }
    }

    if (!tripId || signal?.aborted) return null;

    const rows =
      winningRows ??
      (await db.getAllAsync<NationalStopRow>(
        `SELECT st.stop_id, s.name, s.lat, s.lon, st.arr_sec AS arrival_sec, st.dep_sec AS departure_sec
         FROM stop_times st
         JOIN stops s ON s.stop_id = st.stop_id
         WHERE st.trip_id = ?
         ORDER BY st.seq`,
        tripId,
      ));
    if (rows.length < 2 || signal?.aborted) return null;

    const rawStops = rows
      .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon) && r.name)
      .map((r) => ({
        stopId: `pl:${r.stop_id}`,
        stopName: r.name,
        lat: r.lat,
        lon: r.lon,
      }));
    if (rawStops.length < 2) return null;

    const stops = buildRouteStopsWithProgress(rawStops, vehicle.lat, vehicle.lon);
    const nextIdx = Math.max(
      0,
      stops.findIndex((s) => s.isNext),
    );
    const delaySec = vehicle.delaySec ?? 0;
    const delayMin = vehicle.delaySec != null ? Math.round(vehicle.delaySec / 60) : null;
    const lastDep = rows[rows.length - 1]?.departure_sec ?? 0;
    const offset = nowSec < 7 * 3600 && lastDep >= 24 * 3600 ? -86400 : 0;

    const upcoming: VehicleStopEta[] = [];
    for (let i = nextIdx; i < rows.length; i++) {
      const r = rows[i];
      const rawSec = i === rows.length - 1 ? r.arrival_sec : r.departure_sec;
      const scheduledSec = rawSec + offset;
      upcoming.push({
        stopId: `pl:${r.stop_id}`,
        stopName: r.name,
        scheduledSec,
        expectedSec: scheduledSec + delaySec,
        delayMin,
        isNext: upcoming.length === 0,
      });
    }

    const line = identity.normalizedLine || vehicle.line || '?';
    const color = mapLineColor(identity.bg);
    let coords: [number, number][] = stops.map((s) => [s.lat, s.lon]);

    const fullTripId = tripId.startsWith('pl:') ? tripId : `pl:${tripId}`;
    const { resolveLiveVehicleRouteGeometry } = await import('./routeGeometry');
    const geom = await resolveLiveVehicleRouteGeometry({
      mode: 'train',
      line,
      tripId: shapeId ? fullTripId : fullTripId,
      color,
      stops: stops.map((s) => ({ id: s.stopId, name: s.stopName, lat: s.lat, lon: s.lon })),
      signal,
    });
    if (geom && geom.length >= 2) {
      coords = geom;
    }

    return {
      route: {
        tripId: fullTripId,
        mode: 'train',
        line,
        color,
        coords,
        stops,
      },
      upcoming,
    };
  } catch {
    return null;
  }
}
