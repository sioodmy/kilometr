import type { MapRoute } from './types';

// Silnik tras przechowuje [lat, lon], GeoJSON wymaga [lon, lat].
export const toGeoJson = (coords: [number, number][]): [number, number][] =>
  coords.map(([lat, lon]) => [lon, lat]);

// Aktualizacja opóźnień nie powinna resetować kadru trasy.
export function routeBridgeKey(route: MapRoute): string {
  return JSON.stringify([
    route.id,
    route.legs.map((leg) => [
      leg.id,
      leg.mode,
      leg.line ?? '',
      leg.fromStop,
      leg.toStop,
      leg.geometry?.length ?? 0,
      leg.stops.map((stop) => [stop.id, stop.lat, stop.lon]),
    ]),
  ]);
}

/** Oblicza geograficzny środek trasy dla początkowego kadru kamery. */
export function routeCenter(route: MapRoute | null): [number, number] | null {
  if (!route?.legs?.length) return null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let count = 0;
  for (const leg of route.legs) {
    if (leg.stops) {
      for (const s of leg.stops) {
        if (Number.isFinite(s.lat) && Number.isFinite(s.lon) && (s.lat !== 0 || s.lon !== 0)) {
          if (s.lat < minLat) minLat = s.lat;
          if (s.lat > maxLat) maxLat = s.lat;
          if (s.lon < minLon) minLon = s.lon;
          if (s.lon > maxLon) maxLon = s.lon;
          count++;
        }
      }
    }
    if (leg.geometry) {
      for (const p of leg.geometry) {
        const [lat, lon] = p;
        if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          count++;
        }
      }
    }
  }
  if (count === 0) return null;
  return [(minLon + maxLon) / 2, (minLat + maxLat) / 2];
}
