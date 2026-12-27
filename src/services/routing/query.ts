import type { Connection, RouteQuery } from '../../types/models';
import { getActiveCityIdSync } from '../cityStore';
import { parseCityStopId } from '../cityRouteScope';
import { isOutsideServiceArea } from '../serviceArea';
import type { PlanOptions } from './engine';
import { getSettingsSync } from '../settings';

/**
 * Czy podróż wymaga planera między miastami (noga kolejowa z bazy `polska`):
 * cel to ogólnopolska stacja kolejowa albo punkt/stacja poza strefą miasta,
 * albo zaczynamy poza strefą (dojazd "z najbliższej stacji"). Stacja w
 * granicach aktywnego miasta zostaje na zwykłym wyszukiwaniu (KD siedzi
 * w bazie miasta i dojazd tramwajem liczy ten sam silnik).
 */
type EndpointQuery = Pick<RouteQuery, 'fromLat' | 'fromLon' | 'toLat' | 'toLon' | 'boardedTrip'> &
  Partial<Pick<RouteQuery, 'fromId' | 'toId'>>;

export function scopedRouteCities(query: EndpointQuery) {
  const from = parseCityStopId(query.fromId);
  const to = parseCityStopId(query.toId);
  if (!from && !to) return;
  const active = getActiveCityIdSync();
  return {
    from: from?.cityId ?? (query.boardedTrip || !isOutsideServiceArea(query.fromLat, query.fromLon) ? active : undefined),
    to: to?.cityId ?? (!isOutsideServiceArea(query.toLat, query.toLon) ? active : undefined),
  };
}

export function needsIntercity(query: EndpointQuery & Pick<RouteQuery, 'trainsEnabled'>): boolean {
  const scoped = scopedRouteCities(query);
  if (scoped) return scoped.from !== scoped.to;
  if (query.trainsEnabled === false) return false;
  const destOutside = isOutsideServiceArea(query.toLat, query.toLon);
  const originOutside = query.boardedTrip ? false : isOutsideServiceArea(query.fromLat, query.fromLon);
  return destOutside || originOutside;
}

export function toPlanOptions(query: RouteQuery, onProgress?: (partial: Connection[]) => void): PlanOptions {
  return {
    fromId: query.fromId,
    fromTitle: query.fromTitle,
    fromLat: query.fromLat,
    fromLon: query.fromLon,
    toTitle: query.toTitle,
    toLat: query.toLat,
    toLon: query.toLon,
    toId: query.toId,
    departureTimeSec: query.departureTimeSec,
    arriveBySec: query.arriveBySec,
    maxTransfers: query.maxTransfers,
    modes: query.modes,
    minTransferSec: query.minTransferSec,
    trainsEnabled: query.trainsEnabled,
    cableEnabled: query.cableEnabled,
    allowedTransferModes: query.allowedTransferModes,
    trainMinTransferSec: query.trainMinTransferSec,
    maxWalkM: query.maxWalkM,
    maxBikeM: query.maxBikeM,
    wheelchairMode: query.wheelchairMode ?? getSettingsSync().wheelchairMode,
    walkSpeedMps: query.walkSpeedMps,
    searchAheadSec: query.searchAheadSec,
    anchorStopId: query.anchorStopId,
    anchorStopLat: query.anchorStopLat,
    anchorStopLon: query.anchorStopLon,
    boardedTrip: query.boardedTrip,
    onProgress,
  };
}
