import { getSettingsSync, profileWalkSpeedMps } from '../../src/services/settings';
import type { RouteQuery, Suggestion } from '../../src/types/models';

type Endpoint = Pick<Suggestion, 'id' | 'title' | 'lat' | 'lon'>;

type TripTimeChoice = { mode: 'departure' | 'arrival'; seconds?: number };

export function routeQuery(origin: Endpoint, destination: Endpoint, time?: TripTimeChoice): RouteQuery {
  const settings = getSettingsSync();
  return {
    ...settings,
    fromId: origin.id, fromLat: origin.lat, fromLon: origin.lon, fromTitle: origin.title,
    toId: destination.id, toLat: destination.lat, toLon: destination.lon, toTitle: destination.title,
    allowedTransferModes: settings.allowedModes,
    walkSpeedMps: profileWalkSpeedMps(settings.walkPace),
    ...(time?.seconds !== undefined
      ? time.mode === 'arrival'
        ? { arriveBySec: time.seconds, departureTimeSec: undefined }
        : { departureTimeSec: time.seconds, arriveBySec: undefined }
      : {}),
  };
}
