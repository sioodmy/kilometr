import type { Connection, LegMode } from '../../types/models';
import { scheduledBoardingDepartureSec } from './connectionTimes';

export type ModeFilter = 'all' | LegMode;
export type TransferFilter = 'all' | 'max1' | 'direct';

export function availableTransitModes(items: Connection[]) {
  const set = new Set<LegMode>();
  for (const item of items) {
    for (const leg of item.legs) {
      if (leg.mode && leg.mode !== 'walk') {
        set.add(leg.mode);
      }
    }
  }
  const ORDER: LegMode[] = ['tram', 'bus', 'train', 'bike', 'cable', 'trolleybus', 'subway'];
  return ORDER.filter((m) => set.has(m));
}

export function filterConnections(
  liveItems: Connection[], transfersFilter: TransferFilter, liveOnly: boolean, modeFilter: ModeFilter,
) {
  let list = liveItems;
  if (transfersFilter === 'direct') {
    list = list.filter((c) => c.transfers === 0);
  } else if (transfersFilter === 'max1') {
    list = list.filter((c) => c.transfers <= 1);
  }
  if (liveOnly) {
    list = list.filter((c) => c.live);
  }
  if (modeFilter !== 'all') {
    if (modeFilter === 'tram') {
      const hasPure = list.some((c) =>
        c.legs.every((l) => l.mode === 'walk' || l.mode === 'tram'),
      );
      list = list.filter((c) =>
        hasPure
          ? c.legs.every((l) => l.mode === 'walk' || l.mode === 'tram')
          : c.legs.some((l) => l.mode === 'tram'),
      );
    } else if (modeFilter === 'bus') {
      const hasPure = list.some((c) =>
        c.legs.every((l) => l.mode === 'walk' || l.mode === 'bus' || l.mode === 'trolleybus'),
      );
      list = list.filter((c) =>
        hasPure
          ? c.legs.every((l) => l.mode === 'walk' || l.mode === 'bus' || l.mode === 'trolleybus')
          : c.legs.some((l) => l.mode === 'bus' || l.mode === 'trolleybus'),
      );
    } else {
      list = list.filter((c) => c.legs.some((l) => l.mode === modeFilter));
    }
  }
  // Kolejność po planowym odjeździe: live zmienia godziny w kartach, ale nie
  // przestawia listy, więc opóźnienia nie wywołują masowego reorderu.
  const keyed = list.map((connection) => ({
    connection,
    key: scheduledBoardingDepartureSec(connection),
  }));
  keyed.sort(
    (a, b) =>
      a.key - b.key ||
      (a.connection.id < b.connection.id ? -1 : a.connection.id > b.connection.id ? 1 : 0),
  );
  return keyed.map((entry) => entry.connection);
}
