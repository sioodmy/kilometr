import type { Connection, RouteQuery } from '../../types/models';
import { isOutsideServiceArea } from '../serviceArea';
import type { PlanOptions } from './engine';

/**
 * Czy podróż wymaga planera między miastami (noga kolejowa z bazy `polska`):
 * cel to ogólnopolska stacja kolejowa albo punkt/stacja poza strefą miasta,
 * albo zaczynamy poza strefą (dojazd "z najbliższej stacji"). Stacja w
 * granicach aktywnego miasta zostaje na zwykłym wyszukiwaniu (KD siedzi
 * w bazie miasta i dojazd tramwajem liczy ten sam silnik).
 */
export function needsIntercity(query: Pick<RouteQuery, 'fromLat' | 'fromLon' | 'toLat' | 'toLon' | 'trainsEnabled' | 'boardedTrip'>): boolean {
  // Wyłączone pociągi w ustawieniach = nie planujemy kolei między miastami.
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
    walkSpeedMps: query.walkSpeedMps,
    searchAheadSec: query.searchAheadSec,
    anchorStopId: query.anchorStopId,
    anchorStopLat: query.anchorStopLat,
    anchorStopLon: query.anchorStopLon,
    boardedTrip: query.boardedTrip,
    onProgress,
  };
}
