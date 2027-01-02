import type { CityId } from '../../src/cities';
import type { TransferThresholds } from '../../src/components/connectionInsights';
import { RoutingService } from '../../src/services/api';
import { isLowFloorConnection } from '../../src/services/routing/accessibility';
import { groupConnections, type ConnectionGroupOption } from '../../src/services/routing/connectionGroups';
import {
  deduplicateConnections,
  mergeConnections,
  normalizeConnectionId,
} from '../../src/services/routing/connectionIdentity';
import { loadEarlierConnections } from '../../src/services/routing/earlierConnections';
import {
  filterConnections,
  type ModeFilter,
  type TransferFilter,
} from '../../src/services/routing/routeFilters';
import type { Connection, RouteQuery } from '../../src/types/models';

export interface ConnectionDeckItem {
  key: string;
  connection: Connection;
  options?: ConnectionGroupOption[];
}

interface ConnectionDeckFilters {
  modeFilter: ModeFilter;
  transferFilter: TransferFilter;
  liveOnly: boolean;
  wheelchairMode: boolean;
  lowFloorOnly: boolean;
  bikeMode: boolean;
  bikeConnections: Connection[];
  walkMps: number;
  thresholds: TransferThresholds;
}

export interface ConnectionDeckState {
  id: string;
  city: CityId;
  query: RouteQuery;
  rawConnections: Connection[];
  items: ConnectionDeckItem[];
  canLoadEarlier: boolean;
  canLoadLater: boolean;
  filters: ConnectionDeckFilters;
}

const MAX_DECKS = 6;
const decks = new Map<string, ConnectionDeckState>();
const inFlightLoads = new Map<string, Promise<ConnectionDeckState | null>>();
let deckCounter = 0;

function trimDecks() {
  while (decks.size > MAX_DECKS) {
    const oldest = decks.keys().next().value;
    if (oldest === undefined) break;
    decks.delete(oldest);
  }
}

export function createConnectionDeck(
  input: Omit<ConnectionDeckState, 'id'>,
): string {
  deckCounter += 1;
  const id = `deck:${Date.now()}:${deckCounter}`;
  decks.set(id, {
    ...input,
    id,
    rawConnections: [...input.rawConnections],
    items: input.items.map((item) => ({ ...item })),
  });
  trimDecks();
  return id;
}

export function getConnectionDeck(id: string | undefined): ConnectionDeckState | undefined {
  if (!id) return undefined;
  return decks.get(id);
}

export function findDeckItemIndex(
  items: readonly ConnectionDeckItem[],
  connectionId: string,
): number {
  const target = normalizeConnectionId(connectionId);
  return items.findIndex((item) => {
    if (normalizeConnectionId(item.connection.id) === target) return true;
    return Boolean(item.options?.some((opt) => normalizeConnectionId(opt.connection.id) === target));
  });
}

function rebuildDeckItems(
  rawConnections: Connection[],
  previousItems: readonly ConnectionDeckItem[],
  filters: ConnectionDeckFilters,
): ConnectionDeckItem[] {
  const combined = filters.bikeMode && filters.bikeConnections.length > 0
    ? deduplicateConnections([...filters.bikeConnections, ...rawConnections])
    : rawConnections;
  const base = filters.wheelchairMode && filters.lowFloorOnly
    ? combined.filter(isLowFloorConnection)
    : combined;
  const groups = groupConnections(
    filterConnections(base, filters.transferFilter, filters.liveOnly, filters.modeFilter),
    filters.walkMps,
    filters.thresholds,
    filters.wheelchairMode,
  );
  const previousByKey = new Map<string, ConnectionDeckItem>();
  for (const item of previousItems) previousByKey.set(item.key, item);
  return groups.map((group) => {
    const existing = previousByKey.get(group.key);
    const keepSelected = existing && group.options.some(
      (opt) => normalizeConnectionId(opt.connection.id) === normalizeConnectionId(existing.connection.id),
    );
    return {
      key: group.key,
      connection: keepSelected ? existing.connection : group.primary,
      options: group.options,
    };
  });
}

/** Dociąga wcześniejsze lub późniejsze połączenia dla talii w szczegółach bez duplikowania zapytań. */
export function loadDeckEdge(
  deckId: string,
  edge: 'earlier' | 'later',
  isCancelled: () => boolean = () => false,
): Promise<ConnectionDeckState | null> {
  const key = `${deckId}:${edge}`;
  const existing = inFlightLoads.get(key);
  if (existing) return existing;

  const task = (async (): Promise<ConnectionDeckState | null> => {
    const deck = decks.get(deckId);
    if (!deck || !deck.rawConnections.length) return null;
    if (edge === 'earlier' && (!deck.canLoadEarlier || deck.query.arriveBySec !== undefined)) {
      return null;
    }
    if (edge === 'later' && !deck.canLoadLater) return null;

    const merged = edge === 'earlier' && deck.query.arriveBySec === undefined
      ? await loadEarlierConnections(
          deck.rawConnections,
          (departureTimeSec, searchAheadSec) =>
            RoutingService.getConnections({ ...deck.query, departureTimeSec, searchAheadSec }),
          isCancelled,
        )
      : mergeConnections(
          deck.rawConnections,
          await RoutingService.getConnections({
            ...deck.query,
            departureTimeSec: deck.query.arriveBySec === undefined
              ? Math.max(...deck.rawConnections.map((c) => c.departureSec)) + 60
              : undefined,
            arriveBySec: deck.query.arriveBySec === undefined
              ? undefined
              : Math.min(...deck.rawConnections.map((c) => c.arrivalSec ?? c.departureSec + c.durationMin * 60)) - 1,
          }),
        );

    if (isCancelled()) return null;
    const latest = decks.get(deckId);
    if (!latest) return null;

    if (!merged || merged.added === 0) {
      const updated: ConnectionDeckState = {
        ...latest,
        canLoadEarlier: edge === 'earlier' ? false : latest.canLoadEarlier,
        canLoadLater: edge === 'later' ? false : latest.canLoadLater,
      };
      decks.set(deckId, updated);
      return updated;
    }

    const items = rebuildDeckItems(merged.list, latest.items, latest.filters);
    const updated: ConnectionDeckState = {
      ...latest,
      rawConnections: merged.list,
      items: items.length > 0 ? items : latest.items,
    };
    decks.set(deckId, updated);
    return updated;
  })()
    .catch(() => null)
    .finally(() => {
      if (inFlightLoads.get(key) === task) inFlightLoads.delete(key);
    });

  inFlightLoads.set(key, task);
  return task;
}
