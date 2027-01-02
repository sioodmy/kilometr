// Status postoju pojazdu (pętla, zajezdnia, kurs techniczny) oraz parser
// wyszukiwania pojazdów na mapie na żywo. Współdzielony przez UI i filtry opóźnień.

import { distanceMeters, normalizePolish } from '../gtfs/geo';
import type { LegMode } from '../types/models';
import type { TrackedVehicle } from './liveTracker';
import { projectRoutePoint } from './routeGeometry';
import type { LocalGtfsStore } from './routing/store';

export type LiveSearchMode = 'tram' | 'bus' | 'train';

export interface ParsedLiveSearch {
  mode: LiveSearchMode | null;
  term: string;
}

export type LiveVehicleStanding =
  | { kind: 'moving' }
  | {
      kind: 'depot';
      phase: 'waiting' | 'pull_in' | 'service';
      stopName?: string;
      departureSec?: number;
      minutesToDeparture?: number;
    }
  | {
      kind: 'terminus_waiting';
      stopName?: string;
      departureSec?: number;
      minutesToDeparture?: number;
    }
  | {
      kind: 'terminus_arrived';
      stopName?: string;
    };

export interface LiveVehicleSummary {
  vehicle: TrackedVehicle;
  direction?: string;
  currentStop?: string;
  nextStop?: string;
  standing: LiveVehicleStanding;
  delayMin: number | null;
}

const MODE_KEYWORDS: Array<{ tokens: readonly string[]; mode: LiveSearchMode }> = [
  {
    mode: 'tram',
    tokens: ['tramwaj', 'tramwaje', 'tram', 'tramway', 'strassenbahn', 'трамвай'],
  },
  {
    mode: 'bus',
    tokens: [
      'autobus',
      'autobusy',
      'bus',
      'buses',
      'trolejbus',
      'trolejbusy',
      'trolleybus',
      'obus',
      'автобус',
      'тролейбус',
    ],
  },
  {
    mode: 'train',
    tokens: [
      'pociag',
      'pociagi',
      'kolej',
      'train',
      'trains',
      'rail',
      'zug',
      'sbahn',
      'metro',
      'subway',
      'ubahn',
      'потяг',
      'поїзд',
      'електричка',
      'метро',
    ],
  },
];

const IGNORED_PREFIX_TOKENS = new Set(['linia', 'line', 'linie', 'лінія', 'nr', 'no']);

/** Wykrywa kursy zjazdowe do zajezdni i przejazdy techniczne po normalizacji polskich znaków. */
export function isDepotLabel(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = normalizePolish(raw).trim();
  if (!norm) return false;
  if (
    norm.includes('zajezdni') ||
    norm.includes('przejazd techniczny') ||
    norm.includes('kurs techniczny') ||
    norm.includes('kurs sluzbowy') ||
    norm.includes('przejazd sluzbowy') ||
    norm.includes('baza mpk') ||
    norm.includes('baza ztm') ||
    norm.includes('baza mzk') ||
    norm.includes('baza pkm') ||
    norm.includes('baza autobusowa') ||
    norm.includes('baza tramwajowa') ||
    norm.includes('poza trasa') ||
    norm.includes('brak pasazerow') ||
    norm.includes('bez pasazerow') ||
    norm.includes('out of service') ||
    norm.includes('not in service') ||
    norm.includes('stacja postojowa') ||
    norm.includes('tor postojowy') ||
    norm.includes('stacja obslugi') ||
    norm.includes('wyjazd z ') ||
    norm.includes('wyjazd do ') ||
    norm.includes('zjazd do ')
  ) {
    return true;
  }
  return /\b(zaj|zajezd|zjazd|zjazdowy|zjazdowa|zjazdowe|wyjazd|wyjazdowy|wyjazdowa|depot|betriebshof|betriebsfahrt|dienstfahrt)\b/.test(
    norm,
  );
}

/** Wykrywa jednoznaczne określenia kursu technicznego lub zjazdowego bez nazwy przystanku. */
function isDepotServiceText(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = normalizePolish(raw).trim();
  if (!norm) return false;
  if (
    norm.includes('przejazd techniczny') ||
    norm.includes('kurs techniczny') ||
    norm.includes('kurs sluzbowy') ||
    norm.includes('przejazd sluzbowy') ||
    norm.includes('baza mpk') ||
    norm.includes('baza ztm') ||
    norm.includes('baza mzk') ||
    norm.includes('baza pkm') ||
    norm.includes('baza autobusowa') ||
    norm.includes('baza tramwajowa') ||
    norm.includes('poza trasa') ||
    norm.includes('brak pasazerow') ||
    norm.includes('bez pasazerow') ||
    norm.includes('out of service') ||
    norm.includes('not in service') ||
    norm.includes('stacja postojowa') ||
    norm.includes('tor postojowy') ||
    norm.includes('stacja obslugi') ||
    norm.includes('wyjazd z ') ||
    norm.includes('wyjazd do ') ||
    norm.includes('zjazd do ')
  ) {
    return true;
  }
  return /\b(zaj|zajezd|zjazd|zjazdowy|zjazdowa|zjazdowe|wyjazd|wyjazdowy|wyjazdowa|depot|betriebshof|betriebsfahrt|dienstfahrt)\b/.test(
    norm,
  );
}

/** Rozdziela zapytanie typu "tramwaj 11" lub "autobus 145" na filtr typu i numer/frazę. */
export function parseLiveSearchQuery(rawQuery: string): ParsedLiveSearch {
  const normalized = normalizePolish(rawQuery).replace(/-/g, '').trim();
  if (!normalized) return { mode: null, term: '' };

  const parts = normalized.split(/\s+/).filter(Boolean);
  let mode: LiveSearchMode | null = null;
  const rest: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    if (i === 0 && IGNORED_PREFIX_TOKENS.has(token)) continue;
    if (mode === null && rest.length === 0) {
      const hit = MODE_KEYWORDS.find((entry) => entry.tokens.includes(token));
      if (hit) {
        mode = hit.mode;
        continue;
      }
      if (IGNORED_PREFIX_TOKENS.has(token)) continue;
    }
    if (rest.length === 0 && IGNORED_PREFIX_TOKENS.has(token)) continue;
    rest.push(token);
  }

  return { mode, term: rest.join(' ') };
}

export function matchesLiveVehicleMode(vehicleMode: LegMode, filter: LiveSearchMode | null): boolean {
  if (!filter) return true;
  return (
    vehicleMode === filter ||
    (filter === 'bus' && vehicleMode === 'trolleybus') ||
    (filter === 'train' && (vehicleMode === 'subway' || vehicleMode === 'cable'))
  );
}

/** Sprawdza, czy pojazd pasuje do sparsowanego zapytania wyszukiwania na mapie live. */
export function matchVehicleLine(
  vehicle: TrackedVehicle,
  term: string,
): 'exact' | 'prefix' | 'contains' | null {
  if (!term) return 'contains';
  const names = [vehicle.line, ...(vehicle.aliases ?? [])];
  let best: 'exact' | 'prefix' | 'contains' | null = null;
  for (const name of names) {
    const norm = normalizePolish(name);
    if (!norm) continue;
    if (norm === term) return 'exact';
    if (norm.startsWith(term)) best = 'prefix';
    else if (best === null && norm.includes(term)) best = 'contains';
  }
  return best;
}

/**
 * Określa, czy pojazd stoi na pętli (czeka na wyjazd lub zakończył kurs),
 * w zajezdni albo jedzie kursem zjazdowym. Chroni przed fałszywym statusem
 * „Punktualnie”, gdy feed zwraca delay=0 dla stojącego tramwaju/autobusu.
 */
export function classifyLiveVehicleStanding(
  vehicle: TrackedVehicle,
  store: Pick<LocalGtfsStore, 'stops' | 'trips' | 'stopTimes'> | null | undefined,
  nowSec: number,
  direction?: string,
): LiveVehicleStanding {
  const trip = vehicle.matchedTripId ? store?.trips.get(vehicle.matchedTripId) : undefined;
  const headsign = direction ?? trip?.trip_headsign ?? undefined;
  const times = vehicle.matchedTripId ? store?.stopTimes.get(vehicle.matchedTripId) : undefined;

  if (times && times.length >= 2 && store) {
    const firstSt = times[0];
    const lastSt = times[times.length - 1];
    const firstStop = store.stops.get(firstSt.stop_id);
    const lastStop = store.stops.get(lastSt.stop_id);
    const offset = nowSec < 7 * 3600 && lastSt.departure_sec >= 24 * 3600 ? -86400 : 0;
    const firstDepSec = (firstSt.departure_sec ?? firstSt.arrival_sec) + offset;
    const lastArrSec = (lastSt.arrival_sec ?? lastSt.departure_sec) + offset;

    const coords: [number, number][] = [];
    for (let i = 0; i < times.length; i++) {
      const stop = store.stops.get(times[i].stop_id);
      if (stop && Number.isFinite(stop.stop_lat) && Number.isFinite(stop.stop_lon)) {
        coords.push([stop.stop_lat, stop.stop_lon]);
      }
    }
    const proj = coords.length >= 2 ? projectRoutePoint(coords, vehicle.lat, vehicle.lon) : null;
    const distFirst =
      firstStop && Number.isFinite(firstStop.stop_lat) && Number.isFinite(firstStop.stop_lon)
        ? distanceMeters(vehicle.lat, vehicle.lon, firstStop.stop_lat, firstStop.stop_lon)
        : Infinity;
    const distLast =
      lastStop && Number.isFinite(lastStop.stop_lat) && Number.isFinite(lastStop.stop_lon)
        ? distanceMeters(vehicle.lat, vehicle.lon, lastStop.stop_lat, lastStop.stop_lon)
        : Infinity;

    const nearFirst = distFirst <= 220 || (proj != null && proj.alongM < 70 && proj.progress < 0.03);
    const nearFirstTight = distFirst <= 100 || (proj != null && proj.alongM < 45 && proj.progress < 0.02);
    const nearLast = distLast <= 140 || (proj != null && proj.progress >= 0.97);

    // Kurs zjazdowy / wyjazdowy oznaczony w headsignie.
    if (isDepotLabel(headsign)) {
      return {
        kind: 'depot',
        phase: 'pull_in',
        stopName: lastStop?.stop_name ?? vehicle.nextStopName ?? vehicle.currentStopName,
      };
    }

    // Wyjazd z zajezdni (pierwszy przystanek kursu jest zajezdnią i pojazd jeszcze nie ruszył).
    if (isDepotLabel(firstStop?.stop_name) && nearFirst && nowSec <= firstDepSec + 180) {
      const secsLeft = firstDepSec - nowSec;
      return {
        kind: 'depot',
        phase: 'waiting',
        stopName: firstStop?.stop_name,
        departureSec: firstDepSec,
        minutesToDeparture: secsLeft > 30 ? Math.max(1, Math.round(secsLeft / 60)) : 0,
      };
    }

    // Zjazd do zajezdni (ostatni przystanek kursu jest zajezdnią i pojazd jest tuż przy końcu).
    if (isDepotLabel(lastStop?.stop_name) && nearLast && nowSec >= lastArrSec - 180) {
      return {
        kind: 'depot',
        phase: 'pull_in',
        stopName: lastStop?.stop_name,
      };
    }

    // Oczekiwanie na pętli początkowej przed wyjazdem lub w chwili planowego odjazdu.
    if (nearFirst) {
      const secsLeft = firstDepSec - nowSec;
      if (secsLeft > 20) {
        return {
          kind: 'terminus_waiting',
          stopName: firstStop?.stop_name,
          departureSec: firstDepSec,
          minutesToDeparture: Math.max(1, Math.round(secsLeft / 60)),
        };
      }
      if (nearFirstTight && secsLeft >= -120) {
        return {
          kind: 'terminus_waiting',
          stopName: firstStop?.stop_name,
          departureSec: firstDepSec,
          minutesToDeparture: 0,
        };
      }
      if (
        nearFirstTight &&
        secsLeft < -120 &&
        vehicle.delaySec != null &&
        vehicle.delaySec >= 120
      ) {
        return {
          kind: 'terminus_waiting',
          stopName: firstStop?.stop_name,
          departureSec: firstDepSec,
          minutesToDeparture: 0,
        };
      }
    }

    // Dojazd / postój na pętli końcowej.
    if (nearLast && nowSec >= lastArrSec - 120) {
      return {
        kind: 'terminus_arrived',
        stopName: lastStop?.stop_name,
      };
    }

    return { kind: 'moving' };
  }

  // Brak dopasowanego kursu GTFS: sprawdzamy jednoznaczne etykiety zajezdni / przejazdu technicznego.
  if (isDepotLabel(headsign)) {
    return {
      kind: 'depot',
      phase: 'service',
      stopName: vehicle.nextStopName ?? vehicle.currentStopName,
    };
  }
  if (isDepotServiceText(vehicle.nextStopName) || isDepotServiceText(vehicle.currentStopName)) {
    return {
      kind: 'depot',
      phase: 'service',
      stopName: vehicle.nextStopName ?? vehicle.currentStopName,
    };
  }
  if (
    vehicle.nextStopName &&
    isDepotLabel(vehicle.nextStopName) &&
    (vehicle.delaySec === null || vehicle.delaySec === 0)
  ) {
    return {
      kind: 'depot',
      phase: 'service',
      stopName: vehicle.nextStopName,
    };
  }

  return { kind: 'moving' };
}

/** Buduje zwarty opis pojazdu do listy wyszukiwania na mapie live. */
function buildLiveVehicleSummary(
  vehicle: TrackedVehicle,
  store: Pick<LocalGtfsStore, 'stops' | 'trips' | 'stopTimes'> | null | undefined,
  nowSec: number,
): LiveVehicleSummary {
  const trip = vehicle.matchedTripId ? store?.trips.get(vehicle.matchedTripId) : undefined;
  const direction = trip?.trip_headsign?.trim() || undefined;
  const standing = classifyLiveVehicleStanding(vehicle, store, nowSec, direction);
  const currentStop = vehicle.currentStopName?.trim() || undefined;
  const nextStop = vehicle.nextStopName?.trim() || undefined;
  const delayMin = vehicle.delaySec == null ? null : Math.round(vehicle.delaySec / 60);

  return {
    vehicle,
    direction,
    currentStop,
    nextStop,
    standing,
    delayMin,
  };
}

/**
 * Zwraca listę pojazdów pasujących do zapytania (np. "tramwaj 11" albo "11"),
 * posortowanych tak, aby najpierw pojawiały się dokładne trafienia linii
 * i pojazdy aktywne w trasie.
 */
export function filterAndSortLiveVehicles(
  vehicles: readonly TrackedVehicle[],
  parsed: ParsedLiveSearch,
  store: Pick<LocalGtfsStore, 'stops' | 'trips' | 'stopTimes'> | null | undefined,
  nowSec: number,
): LiveVehicleSummary[] {
  const matched: Array<{ summary: LiveVehicleSummary; rank: number }> = [];
  for (const vehicle of vehicles) {
    if (!matchesLiveVehicleMode(vehicle.type, parsed.mode)) continue;
    const matchKind = matchVehicleLine(vehicle, parsed.term);
    if (!matchKind) continue;
    const rank = matchKind === 'exact' ? 0 : matchKind === 'prefix' ? 1 : 2;
    matched.push({ summary: buildLiveVehicleSummary(vehicle, store, nowSec), rank });
  }

  const standingRank = (s: LiveVehicleStanding): number => {
    if (s.kind === 'moving') return 0;
    if (s.kind === 'terminus_waiting') return 1;
    if (s.kind === 'terminus_arrived') return 2;
    return 3;
  };

  matched.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const lineCmp = a.summary.vehicle.line.localeCompare(b.summary.vehicle.line, 'pl', {
      numeric: true,
    });
    if (lineCmp !== 0) return lineCmp;
    const sCmp = standingRank(a.summary.standing) - standingRank(b.summary.standing);
    if (sCmp !== 0) return sCmp;
    const dirA = a.summary.direction ?? '';
    const dirB = b.summary.direction ?? '';
    const dCmp = dirA.localeCompare(dirB, 'pl');
    if (dCmp !== 0) return dCmp;
    return (b.summary.delayMin ?? -999) - (a.summary.delayMin ?? -999);
  });

  return matched.map((entry) => entry.summary);
}
