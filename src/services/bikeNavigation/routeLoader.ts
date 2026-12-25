/**
 * Ładowanie szczegółowego planu nawigacji rowerowej 100% lokalnie na urządzeniu.
 * Łączy routing po kafelkach z pakietu offline z lokalną bazą POI miasta.
 */

import { routeBikeDetailedJsonLocal } from '../footRouter';
import { queryPoisInViewport } from '../poiDatabase';
import { buildBikeNavigationPlan } from './maneuverBuilder';
import type {
  BikeCoord,
  BikeDetailedRoute,
  BikeLandmarkPoi,
  BikeNavigationPlan,
  BikeStationMeta,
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
    }));
  } catch {
    return [];
  }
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

  let detailed: BikeDetailedRoute | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as BikeDetailedRoute;
      if (Array.isArray(parsed.coords) && parsed.coords.length >= 2) {
        detailed = parsed;
      }
    } catch {
      detailed = null;
    }
  }

  if (!detailed) return null;

  const extraPois = await loadLocalSqlitePoisAlongRoute(detailed.coords, params.cityId);
  if (params.signal?.aborted) return null;

  return buildBikeNavigationPlan(detailed, {
    pickupStation: params.pickupStation,
    dropoffStation: params.dropoffStation,
    extraPois,
  });
}
