import { connectionCacheKey, loadCachedConnections, rehydrateConnections } from '../../src/services/offlineCache';
import { needsIntercity, scopedRouteCities, toPlanOptions } from '../../src/services/routing/query';
import { boardingDepartureMs, boardingDepartureSec } from '../../src/services/routing/connectionTimes';
import type { Connection, Leg, RouteQuery } from '../../src/types/models';

export type DeparturePreview = {
  leg: Pick<Leg, 'mode' | 'line' | 'routeId' | 'railAgency' | 'railLine' | 'trainNumber' | 'railColor'>;
  departureSec: number;
  boardingAt: number;
  leaveBy: number;
  durationMin: number;
};

const byQuery = new Map<string, { entries: DeparturePreview[]; checkedAt: number }>();

export function departurePreview(connection: Connection, referenceTime: number): DeparturePreview | undefined {
  if (connection.boarded || connection.departureSec < 0) return;
  const leg = connection.legs.find((item) => item.mode !== 'walk');
  if (!leg?.line) return;
  const boardingAt = boardingDepartureMs(connection, new Date(referenceTime));
  if (!Number.isFinite(boardingAt)) return;
  const departureSec = boardingDepartureSec(connection);
  const walkSec = Math.max(0, departureSec - connection.departureSec);
  const { mode, line, routeId, railAgency, railLine, trainNumber, railColor } = leg;
  return {
    leg: { mode, line, routeId, railAgency, railLine, trainNumber, railColor },
    departureSec, boardingAt, leaveBy: boardingAt - walkSec * 1000, durationMin: connection.durationMin,
  };
}

export function rememberDeparturePreviews(city: string, query: RouteQuery, connections: Connection[]) {
  if (query.arriveBySec !== undefined || query.departureTimeSec !== undefined || query.boardedTrip) return;
  const now = Date.now();
  storePreviews(city, query, connections, now, now);
}

function storePreviews(city: string, query: RouteQuery, connections: Connection[], reference: number, now: number) {
  const entries = connections.flatMap((connection) => {
    const preview = departurePreview(connection, reference);
    return preview && preview.leaveBy >= now ? [preview] : [];
  }).sort((a, b) => a.boardingAt - b.boardingAt).slice(0, 4);
  const key = `${city}|${connectionCacheKey(query)}`;
  byQuery.delete(key);
  byQuery.set(key, { entries, checkedAt: now });
  if (byQuery.size > 24) {
    const oldest = byQuery.keys().next().value;
    if (oldest !== undefined) byQuery.delete(oldest);
  }
}

export function getDeparturePreviews(city: string, query: RouteQuery): DeparturePreview[] | undefined {
  const entries = byQuery.get(`${city}|${connectionCacheKey(query)}`)?.entries;
  return entries?.length ? entries : undefined;
}

export async function refreshDeparturePreview(city: string, query: RouteQuery, active: () => boolean) {
  const key = `${city}|${connectionCacheKey(query)}`;
  const now = Date.now();
  const previous = byQuery.get(key);
  if (previous && now - previous.checkedAt < 120_000) return;

  if (!previous) {
    const cached = await loadCachedConnections(query);
    if (!active()) return;
    if (cached) {
      storePreviews(city, query, rehydrateConnections(cached.list, cached.savedAt), cached.savedAt, now);
      if (getDeparturePreviews(city, query)?.length) return;
    }
  }

  const scope = scopedRouteCities(query);
  if (needsIntercity(query) || (scope && (scope.from !== city || scope.to !== city))) return;
  const { planConnections } = await import('../../src/services/routing/engine');
  if (!active()) return;
  // Podpowiedź używa tylko lokalnego rozkładu, bez zapisu historii i rozgrzewania mapy.
  const connections = await planConnections({ ...toPlanOptions(query), searchAheadSec: 3600 });
  if (active() && (byQuery.get(key)?.checkedAt ?? 0) <= now) {
    storePreviews(city, query, connections, now, Date.now());
  }
}

const clockListeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

export function subscribeDepartureClock(listener: () => void) {
  clockListeners.add(listener);
  timer ??= setInterval(() => clockListeners.forEach((notify) => notify()), 15_000);
  return () => {
    clockListeners.delete(listener);
    if (!clockListeners.size) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

export function departureClock() {
  return Math.floor(Date.now() / 15_000) * 15_000;
}
