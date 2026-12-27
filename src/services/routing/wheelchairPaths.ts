import { distanceMeters, secondsToTimeString } from '../../gtfs/geo';
import { routeWheelchairLocal, type FootCoord } from '../footRouter';
import type { Connection } from './types';

export async function fitWheelchairPaths(
  connections: Connection[],
  speed: number,
  earliestDeparture: number,
  arriveBy?: number,
  maxWalkM = Infinity,
): Promise<Connection[]> {
  const checked = new Map<string, Awaited<ReturnType<typeof routeWheelchairLocal>>>();
  const result: Connection[] = [];
  for (const connection of connections) {
    const legs = [...connection.legs];
    let departureSec = connection.departureSec;
    let arrivalSec = connection.arrivalSec ?? departureSec + connection.durationMin * 60;
    let feasible = true;
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      if (leg.mode !== 'walk' || leg.geometry || !leg.wheelchairPath) continue;
      const { fromLat, fromLon, toLat, toLon } = leg;
      if (fromLat == null || fromLon == null || toLat == null || toLon == null ||
        distanceMeters(fromLat, fromLon, toLat, toLon) < 20) continue;

      const key = [leg.cityId, fromLat, fromLon, toLat, toLon].join('|');
      let path = checked.get(key);
      if (!path) {
        path = await routeWheelchairLocal([[fromLat, fromLon], [toLat, toLon]], leg.cityId, undefined, true);
        checked.set(key, path);
      }
      if (path.blocked) {
        feasible = false;
        break;
      }
      if (!path.coords) continue;

      const geometry: FootCoord[] = [[fromLat, fromLon], ...path.coords, [toLat, toLon]];
      let meters = 0;
      for (let point = 1; point < geometry.length; point++) {
        const a = geometry[point - 1];
        const b = geometry[point];
        meters += distanceMeters(a[0], a[1], b[0], b[1]);
      }

      const seconds = Math.ceil(meters / speed);
      const next = legs[i + 1];
      const prev = legs[i - 1];
      const prevArrival = prev?.scheduledArrivalSec;
      const nextDeparture = next?.scheduledDepartureSec;
      const availableUntil = nextDeparture == null ? undefined : nextDeparture + (next.delaySec ?? 0);
      let start = prevArrival == null ? departureSec : prevArrival + (prev.arrivalDelaySec ?? prev.delaySec ?? 0);
      if (i === 0 && availableUntil != null) {
        start = Math.min(start, availableUntil - seconds);
      } else if (legs.length === 1 && arriveBy != null) {
        start = arriveBy - seconds;
      }
      const end = start + seconds;
      if (meters > maxWalkM || start < earliestDeparture ||
        (availableUntil != null && end + (prev ? 45 : 0) > availableUntil) ||
        (arriveBy != null && end > arriveBy)) {
        feasible = false;
        break;
      }
      legs[i] = {
        ...leg, geometry, walkM: Math.round(meters),
        departAt: secondsToTimeString(start), arriveAt: secondsToTimeString(end),
        scheduledDepartureSec: start, scheduledArrivalSec: end,
      };
      if (i === 0) departureSec = start;
      if (i === legs.length - 1) arrivalSec = end;
    }
    if (feasible) {
      result.push({
        ...connection, legs, departureSec, arrivalSec,
        departAt: secondsToTimeString(departureSec), arriveAt: secondsToTimeString(arrivalSec),
        departInMin: Math.max(0, connection.departInMin + Math.round((departureSec - connection.departureSec) / 60)),
        durationMin: Math.max(1, Math.round((arrivalSec - departureSec) / 60)),
      });
    }
  }
  return result;
}
