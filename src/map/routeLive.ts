import { distanceMeters, timeStringToSeconds } from '../gtfs/geo';
import { tr } from '../i18n/locale';
import type { TrackedVehicle } from '../services/liveTracker';
import { toRouterMode, type LiveMapDelayCorridor } from '../services/liveMapDelays';
import type { LiveMapDisruptionMarker } from '../services/liveMapDisruptions';
import type { LocalGtfsStore } from '../services/routing/store';
import { straightGeometry, type Coord } from '../services/routeGeometry';
import { projectOnPath, slicePathFromProjection } from '../services/turnManeuver';
import type { Leg } from '../types/models';
import { toGeoJson } from './routeViewport';
import type { MapLeg, MapRoute, MapVehicle, RouteIncident } from './types';

function clockDiff(a: number, b: number) {
  return ((a - b + 129600) % 86400) - 43200;
}

// Na pętlach ten sam słupek może wystąpić kilka razy. Rozstrzyga czas rozkładowy.
export function approachStops(
  leg: Leg,
  vehicle: TrackedVehicle,
  store: LocalGtfsStore,
  nowSec: number,
) {
  if (!leg.tripId || vehicle.matchedTripId !== leg.tripId || !leg.fromStopId) return null;
  const times = store.stopTimes.get(leg.tripId);
  if (!times) return null;
  const planned =
    leg.scheduledDepartureSec ?? timeStringToSeconds(leg.departAt) - (leg.delaySec ?? 0);
  const end = times.findIndex(
    (t) => t.stop_id === leg.fromStopId && Math.abs(clockDiff(t.departure_sec, planned)) < 90,
  );
  if (end < 1) return null;
  const untilBoard = clockDiff(times[end].departure_sec + (vehicle.delaySec ?? 0), nowSec);
  if (untilBoard <= 0 || untilBoard > 1800) return null;

  let start = end - 1;
  while (start > 0 && times[start].departure_sec > times[end].departure_sec - untilBoard - 60)
    start--;
  const stops = [];
  for (const time of times.slice(start, end + 1)) {
    const stop = store.stops.get(time.stop_id);
    if (!stop || !Number.isFinite(stop.stop_lat) || !Number.isFinite(stop.stop_lon)) return null;
    stops.push({ id: time.stop_id, name: stop.stop_name, lat: stop.stop_lat, lon: stop.stop_lon });
  }
  return stops;
}

export function approachingVehicle(
  leg: MapLeg,
  v: TrackedVehicle,
  path: Coord[],
): MapVehicle | null {
  const pos = projectOnPath(path, [v.lat, v.lon]);
  if (!pos || pos.offsetM > 180 || pos.progress >= 1 || leg.mode === 'walk' || leg.mode === 'bike') return null;
  const tail = slicePathFromProjection(path, pos);
  return {
    vehicleId: v.vehicleId,
    legId: leg.id,
    line: leg.badgeLine || leg.line || v.line,
    mode: leg.mode,
    color: leg.color,
    badgeBg: leg.badgeBg,
    badgeFg: leg.badgeFg,
    railAgency: leg.railAgency,
    lat: v.lat,
    lon: v.lon,
    heading: v.bearing ?? pos.segmentBearingDeg,
    updatedAt: v.updatedAt,
    delaySec: v.delaySec,
    nextStopName: v.nextStopName,
    approach: toGeoJson([[v.lat, v.lon], ...tail.slice(1)]),
  };
}

export function routeIncidents(
  route: Pick<MapRoute, 'legs'>,
  geometry: Map<string, Coord[]>,
  delays: LiveMapDelayCorridor[],
  disruptions: Pick<
    LiveMapDisruptionMarker,
    'lines' | 'shortLabel' | 'headline' | 'corridorCoords' | 'mode' | 'affectedStops'
  >[],
): RouteIncident[] {
  const items: RouteIncident[] = [];
  const s = tr().liveMap;
  for (const leg of route.legs) {
    if (leg.mode === 'walk' || !leg.line || leg.stops.length < 2) continue;
    const mode = toRouterMode(leg.mode);
    const path = geometry.get(leg.id) ?? leg.geometry ?? straightGeometry(leg);
    const matches = ([lat, lon]: Coord) => {
      let best = -1;
      let radius = 85;
      leg.stops.forEach((stop, index) => {
        const distance = distanceMeters(stop.lat, stop.lon, lat, lon);
        if (distance < radius) {
          best = index;
          radius = distance;
        }
      });
      return best;
    };
    function add(points: Coord[], kind: RouteIncident['kind'], label: string, detail: string) {
      // Wspólny przystanek na skrzyżowaniu nie oznacza wspólnego odcinka.
      const indices = points.map(matches);
      let previous: RouteIncident | undefined;
      for (let i = 1; i < indices.length; i++) {
        const a = indices[i - 1],
          b = indices[i];
        if (a < 0 || b < 0 || a === b || (kind === 'delay' && Math.abs(a - b) !== 1)) {
          previous = undefined;
          continue;
        }
        const from = leg.stops[Math.min(a, b)],
          to = leg.stops[Math.max(a, b)];
        const p = projectOnPath(path, [from.lat, from.lon]);
        const q = projectOnPath(path, [to.lat, to.lon]);
        if (!p || !q || p.offsetM > 100 || q.offsetM > 100 || q.alongM <= p.alongM) {
          previous = undefined;
          continue;
        }
        const coords = toGeoJson(
          [p.snappedPoint, ...path.slice(p.index + 1, q.index + 1), q.snappedPoint].filter(
            ([lat, lon], i, all) => !i || lat !== all[i - 1][0] || lon !== all[i - 1][1],
          ),
        );
        if (previous && indices[i - 2] < a && a < b) previous.coords.push(...coords.slice(1));
        else if (previous && indices[i - 2] > a && a > b)
          previous.coords.unshift(...coords.slice(0, -1));
        else {
          previous = { legId: leg.id, kind, label, detail, coords };
          items.push(previous);
        }
      }
    }
    for (const d of delays) {
      if (mode === d.mode)
        add(d.waypoints, 'delay', s.delayAvgNow(Math.round(d.avgDelaySec / 60)), d.title);
    }
    for (const d of disruptions) {
      if (
        d.lines.length
          ? !d.lines.some((line) => line.trim().toUpperCase() === leg.line?.trim().toUpperCase())
          : mode !== d.mode
      )
        continue;
      const before = items.length;
      add(
        d.corridorCoords.map(([lon, lat]) => [lat, lon]),
        'disruption',
        d.shortLabel,
        d.headline,
      );
      if (before !== items.length) continue;
      const hit = d.affectedStops.find((stop) => matches([stop.lat, stop.lon]) >= 0);
      if (hit)
        items.push({
          legId: leg.id,
          kind: 'disruption',
          label: d.shortLabel,
          detail: d.headline,
          coords: [[hit.lon, hit.lat]],
        });
    }
  }
  return items;
}
