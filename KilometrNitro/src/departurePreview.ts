import { connectionCacheKey } from '../../src/services/offlineCache';
import { boardingDepartureMs, boardingDepartureSec } from '../../src/services/routing/connectionTimes';
import type { Connection, Leg, RouteQuery } from '../../src/types/models';

export type DeparturePreview = {
  leg: Pick<Leg, 'mode' | 'line' | 'routeId' | 'railAgency' | 'railLine' | 'trainNumber' | 'railColor'>;
  departureSec: number;
  boardingAt: number;
  leaveBy: number;
};

const byQuery = new Map<string, DeparturePreview[]>();

export function departurePreview(connection: Connection, referenceTime: number): DeparturePreview | undefined {
  if (connection.boarded || connection.departureSec <= 0) return;
  const leg = connection.legs.find((item) => item.mode !== 'walk');
  if (!leg?.line) return;
  const boardingAt = boardingDepartureMs(connection, new Date(referenceTime));
  if (!Number.isFinite(boardingAt)) return;
  const departureSec = boardingDepartureSec(connection);
  const walkSec = Math.max(0, departureSec - connection.departureSec);
  const { mode, line, routeId, railAgency, railLine, trainNumber, railColor } = leg;
  return {
    leg: { mode, line, routeId, railAgency, railLine, trainNumber, railColor },
    departureSec, boardingAt, leaveBy: boardingAt - walkSec * 1000,
  };
}

export function rememberDeparturePreviews(city: string, query: RouteQuery, connections: Connection[]) {
  if (query.arriveBySec !== undefined || query.departureTimeSec !== undefined || query.boardedTrip) return;
  const now = Date.now();
  const entries = connections.flatMap((connection) => {
    const preview = departurePreview(connection, now);
    return preview && preview.leaveBy >= now - 60_000 ? [preview] : [];
  }).sort((a, b) => a.boardingAt - b.boardingAt).slice(0, 4);
  const key = `${city}|${connectionCacheKey(query)}`;
  byQuery.delete(key);
  if (!entries.length) return;
  byQuery.set(key, entries);
  if (byQuery.size > 24) {
    const oldest = byQuery.keys().next().value;
    if (oldest !== undefined) byQuery.delete(oldest);
  }
}

export function getDeparturePreviews(city: string, query: RouteQuery): DeparturePreview[] | undefined {
  return byQuery.get(`${city}|${connectionCacheKey(query)}`);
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
