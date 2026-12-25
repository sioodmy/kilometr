/**
 * Reguły kwalifikacji odcinków trasy do nawigacji GPS (pieszej i rowerowej).
 *
 * Dla pieszych filtrujemy krótkie przejścia między słupkami przystankowymi
 * (np. 50 m na przesiadce), gdzie właściwsza jest wskazówka przystankowa
 * albo widok 3D węzła niż pełna nawigacja zakręt po zakręcie.
 */

import { shortDistanceMeters } from '../../gtfs/geo';
import type { Connection, Leg } from '../../types/models';
import type { TripProgress } from '../notifications/types';

/** Minimalna długość odcinka pieszego w trasie mieszanej, żeby oferować nawigację. */
const MIN_WALK_NAV_DISTANCE_M = 180;

/** Minimalna długość samodzielnej trasy pieszej (bez pojazdów komunikacji). */
const MIN_WALK_ONLY_DISTANCE_M = 120;

/** Minimalna odległość w linii prostej (odcina 50 m przejścia między słupkami). */
const MIN_STRAIGHT_LINE_M = 85;

/** Próg dla przejścia między słupkami o tej samej nazwie przystanku. */
const MIN_SAME_STOP_WALK_M = 220;

function hasValidEndpoints(leg: Pick<Leg, 'fromLat' | 'fromLon' | 'toLat' | 'toLon'>): boolean {
  return (
    leg.fromLat != null &&
    leg.fromLon != null &&
    leg.toLat != null &&
    leg.toLon != null &&
    Number.isFinite(leg.fromLat) &&
    Number.isFinite(leg.fromLon) &&
    Number.isFinite(leg.toLat) &&
    Number.isFinite(leg.toLon)
  );
}

function normalizeStopName(name?: string): string {
  return (name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+\d+[a-z]?$/i, '')
    .replace(/\s+/g, ' ');
}

export function estimateLegWalkMeters(leg: Pick<Leg, 'walkM' | 'fromLat' | 'fromLon' | 'toLat' | 'toLon'>): number {
  const straight = hasValidEndpoints(leg)
    ? shortDistanceMeters(leg.fromLat!, leg.fromLon!, leg.toLat!, leg.toLon!)
    : 0;
  if (leg.walkM != null && Number.isFinite(leg.walkM) && leg.walkM > 0) {
    return Math.round(Math.max(leg.walkM, straight));
  }
  return Math.round(straight * 1.25);
}

export function isBikeNavEligible(leg: Leg): boolean {
  return leg.mode === 'bike' && hasValidEndpoints(leg);
}

export function isWalkNavEligible(leg: Leg, connection?: Connection): boolean {
  if (leg.mode !== 'walk' || !hasValidEndpoints(leg)) return false;
  const straightM = shortDistanceMeters(leg.fromLat!, leg.fromLon!, leg.toLat!, leg.toLon!);
  if (straightM < MIN_STRAIGHT_LINE_M) return false;

  const walkM = estimateLegWalkMeters(leg);
  const fromNorm = normalizeStopName(leg.fromStop);
  const toNorm = normalizeStopName(leg.toStop);
  const sameStop = fromNorm.length > 0 && fromNorm === toNorm;
  if (sameStop && walkM < MIN_SAME_STOP_WALK_M) return false;

  const isWalkOnlyConnection = Boolean(
    connection && connection.legs.length > 0 && connection.legs.every((item) => item.mode === 'walk'),
  );
  const threshold = isWalkOnlyConnection ? MIN_WALK_ONLY_DISTANCE_M : MIN_WALK_NAV_DISTANCE_M;
  return walkM >= threshold;
}

export function isLegNavigable(leg: Leg, connection?: Connection): 'bike' | 'walk' | null {
  if (isBikeNavEligible(leg)) return 'bike';
  if (isWalkNavEligible(leg, connection)) return 'walk';
  return null;
}

/**
 * Zwraca aktywny, sensowny odcinek pieszy podczas śledzenia podróży.
 * Uwaga: w fazie `walking` pole `progress.leg` wskazuje czasem na pierwszy pojazd
 * (do którego pasażer właśnie idzie), więc sprawdzamy także poprzedzający odcinek `walk`.
 */
export function findActiveWalkLegForProgress(
  connection: Connection,
  progress: TripProgress,
): { leg: Leg; index: number; nextTransitLeg?: Leg } | null {
  if (progress.phase !== 'walking' && progress.phase !== 'transfer') return null;

  const legs = connection.legs;
  const candidates: number[] = [];
  if (progress.legIndex >= 0 && progress.legIndex < legs.length) {
    candidates.push(progress.legIndex);
    if (progress.legIndex > 0) candidates.push(progress.legIndex - 1);
  } else if (progress.phase === 'walking' && legs.length > 0) {
    candidates.push(0);
  }

  for (const idx of candidates) {
    const leg = legs[idx];
    if (!leg || leg.mode !== 'walk') continue;
    if (!isWalkNavEligible(leg, connection)) continue;
    const nextTransitLeg = legs.slice(idx + 1).find((item) => item.mode !== 'walk' && item.mode !== 'bike');
    return { leg, index: idx, nextTransitLeg };
  }
  return null;
}
