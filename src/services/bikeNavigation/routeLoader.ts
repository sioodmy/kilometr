/**
 * Ładowanie szczegółowego planu nawigacji rowerowej i pieszej 100% lokalnie na urządzeniu.
 * Łączy routing po kafelkach z pakietu offline z lokalną bazą POI miasta.
 */

import { routeBikeDetailedJsonLocal, routeWalkDetailedJsonLocal, routeWheelchairLocal } from '../footRouter';
import { queryPoisInViewport } from '../poiDatabase';
import { buildBikeNavigationPlan, buildWalkNavigationPlan } from './maneuverBuilder';
import type {
  BikeCoord,
  BikeDetailedRoute,
  BikeLandmarkPoi,
  BikeNavigationPlan,
  BikeRouteSegment,
  BikeStationMeta,
  WalkDestinationMeta,
} from './types';

function routeBbox(coords: readonly BikeCoord[]): [number, number, number, number] {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const [lat, lon] of coords) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }
  const pad = 0.0012;
  return [minLon - pad, minLat - pad, maxLon + pad, maxLat + pad];
}

async function loadLocalSqlitePoisAlongRoute(
  coords: readonly BikeCoord[],
  cityId?: string,
): Promise<BikeLandmarkPoi[]> {
  if (coords.length < 2) return [];
  try {
    const bbox = routeBbox(coords);
    const items = await queryPoisInViewport(bbox, 16, cityId, 180);
    return items.map((p) => ({
      name: p.name,
      class: p.category,
      subclass: p.subtype,
      rank: p.rank,
      lat: p.lat,
      lon: p.lon,
      source: 'db' as const,
      street: p.street,
      extId: p.extId,
      navVoice: p.navVoice,
      navSalience: p.navSalience,
      navStreet: p.navStreet,
      navAt: p.navAt,
      navBefore: p.navBefore,
      navAhead: p.navAhead,
    }));
  } catch {
    return [];
  }
}

function parseDetailedRouteJson(raw: string | null): BikeDetailedRoute | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as BikeDetailedRoute;
    if (Array.isArray(parsed.coords) && parsed.coords.length >= 2) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export async function loadBikeNavigationPlan(params: {
  from: BikeCoord;
  to: BikeCoord;
  cityId?: string;
  pickupStation?: BikeStationMeta;
  dropoffStation?: BikeStationMeta;
  signal?: AbortSignal;
}): Promise<BikeNavigationPlan | null> {
  const raw = await routeBikeDetailedJsonLocal([params.from, params.to], params.signal);
  if (params.signal?.aborted) return null;

  const detailed = parseDetailedRouteJson(raw);
  if (!detailed) return null;

  const extraPois = await loadLocalSqlitePoisAlongRoute(detailed.coords, params.cityId);
  if (params.signal?.aborted) return null;

  return buildBikeNavigationPlan(detailed, {
    pickupStation: params.pickupStation,
    dropoffStation: params.dropoffStation,
    extraPois,
  });
}

const UNCLASSIFIED_WALK_SEGMENT: BikeRouteSegment = {
  roadKind: 'unknown',
  brunnel: 'surface',
  unpaved: false,
  oneway: 0,
  dismount: false,
  tramCrossing: false,
  majorCrossing: false,
  streetName: null,
  branchCount: 0,
  branchAngles: [],
  roundabout: false,
};

export async function loadWalkNavigationPlan(params: {
  from: BikeCoord;
  to: BikeCoord;
  cityId?: string;
  walkMeta: WalkDestinationMeta;
  wheelchairMode?: boolean;
  geometry?: BikeCoord[];
  signal?: AbortSignal;
}): Promise<BikeNavigationPlan | null> {
  let detailed: BikeDetailedRoute | null;
  if (params.wheelchairMode) {
    const coords = params.geometry ?? (await routeWheelchairLocal(
      [params.from, params.to], params.cityId, params.signal,
    )).coords;
    if (!coords || coords.length < 2) return null;
    const points = coords.filter((point, index) =>
      index === 0 || point[0] !== coords[index - 1][0] || point[1] !== coords[index - 1][1]);
    if (points.length < 2) return null;
    detailed = {
      coords: points,
      segments: Array<BikeRouteSegment>(points.length - 1).fill(UNCLASSIFIED_WALK_SEGMENT),
      pois: [], waters: [], parks: [],
    };
  } else {
    detailed = parseDetailedRouteJson(await routeWalkDetailedJsonLocal([params.from, params.to], params.signal));
  }
  if (!detailed || params.signal?.aborted) return null;

  const extraPois = await loadLocalSqlitePoisAlongRoute(detailed.coords, params.cityId);
  if (params.signal?.aborted) return null;

  return buildWalkNavigationPlan(detailed, {
    walkMeta: params.walkMeta,
    extraPois,
  });
}
