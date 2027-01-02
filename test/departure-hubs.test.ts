import '../scripts/stub-expo.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildNearbyDepartureHubs } from '../src/services/liveMapBoard';
import { LocalGtfsStore, type DayIndex } from '../src/services/routing/store';

type RoutePattern = DayIndex['patterns'] extends Map<string, infer V> ? V : never;

interface PoleSpec {
  id: string;
  name: string;
  lat: number;
  lon: number;
  nextId: string;
  nextLat: number;
  nextLon: number;
  routeId: string;
  line: string;
  routeType: number;
  headsign: string;
  deps: number[];
}

function makeFixture(poles: PoleSpec[]): { store: LocalGtfsStore; dayIndex: DayIndex } {
  const store = new LocalGtfsStore();
  store.isLoaded = true;
  const patterns = new Map<string, RoutePattern>();
  const stopRoutes = new Map<string, Set<string>>();

  for (let i = 0; i < poles.length; i++) {
    const p = poles[i];
    store.stops.set(p.id, {
      stop_id: p.id,
      stop_name: p.name,
      stop_code: '',
      stop_lat: p.lat,
      stop_lon: p.lon,
      normalized_name: p.name.toLowerCase(),
    });
    if (!store.stops.has(p.nextId)) {
      store.stops.set(p.nextId, {
        stop_id: p.nextId,
        stop_name: `Next ${p.nextId}`,
        stop_code: '',
        stop_lat: p.nextLat,
        stop_lon: p.nextLon,
        normalized_name: `next ${p.nextId}`,
      });
    }
    store.routes.set(p.routeId, {
      route_id: p.routeId,
      route_short_name: p.line,
      route_long_name: p.line,
      route_type: p.routeType,
    });

    const trips = p.deps.map((_, k) => ({
      trip_id: `t_${i}_${k}`,
      route_id: p.routeId,
      service_id: 'svc',
      trip_headsign: p.headsign,
      direction_id: 0,
      shape_id: '',
    }));
    const patternId = `pat_${i}`;
    patterns.set(patternId, {
      patternId,
      routeId: p.routeId,
      stopSequence: [p.id, p.nextId],
      trips,
      departures: [p.deps, p.deps.map((d) => d + 120)],
      tripIndices: [p.deps.map((_, k) => k), p.deps.map((_, k) => k)],
    });
    let set = stopRoutes.get(p.id);
    if (!set) {
      set = new Set<string>();
      stopRoutes.set(p.id, set);
    }
    set.add(patternId);
  }

  return {
    store,
    dayIndex: {
      patterns,
      stopRoutes,
      transfers: new Map(),
      tripRoutes: new Map(),
      routeStops: new Map(),
      routeTrips: new Map(),
    } as DayIndex,
  };
}

const NOW_SEC = 13 * 3600 + 28 * 60;

test('buildNearbyDepartureHubs rozdziela słupki tramwajowe i autobusowe o tej samej nazwie', () => {
  const { store, dayIndex } = makeFixture([
    {
      id: 't_east', name: 'Bzowa (Centrum Historii Zajezdnia)',
      lat: 51.0950, lon: 16.9890,
      nextId: 'e_t', nextLat: 51.0955, nextLon: 16.9940,
      routeId: 'r4', line: '4', routeType: 0, headsign: 'Biskupin',
      deps: [NOW_SEC + 180, NOW_SEC + 780],
    },
    {
      id: 't_west', name: 'Bzowa (Centrum Historii Zajezdnia)',
      lat: 51.0951, lon: 16.9888,
      nextId: 'w_t', nextLat: 51.0946, nextLon: 16.9840,
      routeId: 'r4', line: '4', routeType: 0, headsign: 'Oporów',
      deps: [NOW_SEC + 240, NOW_SEC + 840],
    },
    {
      id: 'b_east', name: 'Bzowa (Centrum Historii Zajezdnia)',
      lat: 51.0949, lon: 16.9892,
      nextId: 'e_b', nextLat: 51.0952, nextLon: 16.9942,
      routeId: 'r134', line: '134', routeType: 3, headsign: 'Księże Wielkie',
      deps: [NOW_SEC + 120, NOW_SEC + 600],
    },
    {
      id: 'b_west', name: 'Bzowa (Centrum Historii Zajezdnia)',
      lat: 51.0948, lon: 16.9890,
      nextId: 'w_b', nextLat: 51.0945, nextLon: 16.9842,
      routeId: 'r134', line: '134', routeType: 3, headsign: 'Wrocław Nowy Dwór P+R',
      deps: [NOW_SEC + 300, NOW_SEC + 900],
    },
  ]);

  const hubs = buildNearbyDepartureHubs(
    51.0949, 16.9891, store, dayIndex, undefined, [], undefined, NOW_SEC, 'wroclaw', 4, 500,
  );

  assert.equal(hubs.length, 2);
  assert.equal(hubs[0].mode, 'bus');
  assert.equal(hubs[0].directions.length, 2);
  assert.equal(hubs[1].mode, 'tram');
  assert.equal(hubs[1].directions.length, 2);
  assert.notEqual(hubs[0].id, hubs[1].id);
});

test('buildNearbyDepartureHubs scala dwa słupki autobusowe jadące w tym samym kierunku', () => {
  const { store, dayIndex } = makeFixture([
    {
      id: 'b_e1', name: 'Bzowa',
      lat: 51.0950, lon: 16.9890,
      nextId: 'e1', nextLat: 51.0950, nextLon: 16.9940,
      routeId: 'r134', line: '134', routeType: 3, headsign: 'Księże Wielkie',
      deps: [NOW_SEC + 180, NOW_SEC + 600, NOW_SEC + 1200],
    },
    {
      id: 'b_e2', name: 'Bzowa',
      lat: 51.0950, lon: 16.9893,
      nextId: 'e2', nextLat: 51.0953, nextLon: 16.9943,
      routeId: 'r126', line: '126', routeType: 3, headsign: 'Wojszycka',
      deps: [NOW_SEC + 360],
    },
    {
      id: 'b_w', name: 'Bzowa',
      lat: 51.0951, lon: 16.9889,
      nextId: 'w1', nextLat: 51.0951, nextLon: 16.9839,
      routeId: 'r134', line: '134', routeType: 3, headsign: 'Wrocław Nowy Dwór P+R',
      deps: [NOW_SEC + 240, NOW_SEC + 840],
    },
  ]);

  const hubs = buildNearbyDepartureHubs(
    51.0950, 16.9891, store, dayIndex, undefined, [], undefined, NOW_SEC, 'wroclaw', 4, 500,
  );

  assert.equal(hubs.length, 1);
  assert.equal(hubs[0].directions.length, 2);
  const eastDir = hubs[0].directions.find((d) => d.stopIds.includes('b_e1'));
  assert.ok(eastDir);
  assert.deepEqual(eastDir.stopIds.sort(), ['b_e1', 'b_e2']);
  assert.equal(eastDir.label, 'Next e1');
  assert.equal(eastDir.items[0].headsign, 'Księże Wielkie');
  assert.equal(eastDir.items[0].directionLabel, 'Next e1');
});

test('buildNearbyDepartureHubs zachowuje 4 kierunki na skrzyżowaniu czterowlotowym', () => {
  const { store, dayIndex } = makeFixture([
    {
      id: 'n', name: 'Rondo', lat: 51.1002, lon: 17.0000,
      nextId: 'nn', nextLat: 51.1050, nextLon: 17.0000,
      routeId: 'rn', line: '1', routeType: 3, headsign: 'Północ', deps: [NOW_SEC + 120],
    },
    {
      id: 'e', name: 'Rondo', lat: 51.1000, lon: 17.0003,
      nextId: 'ee', nextLat: 51.1000, nextLon: 17.0050,
      routeId: 're', line: '2', routeType: 3, headsign: 'Wschód', deps: [NOW_SEC + 180],
    },
    {
      id: 's', name: 'Rondo', lat: 51.0998, lon: 17.0000,
      nextId: 'ss', nextLat: 51.0950, nextLon: 17.0000,
      routeId: 'rs', line: '3', routeType: 3, headsign: 'Południe', deps: [NOW_SEC + 240],
    },
    {
      id: 'w', name: 'Rondo', lat: 51.1000, lon: 16.9997,
      nextId: 'ww', nextLat: 51.1000, nextLon: 16.9950,
      routeId: 'rw', line: '4', routeType: 3, headsign: 'Zachód', deps: [NOW_SEC + 300],
    },
  ]);

  const hubs = buildNearbyDepartureHubs(
    51.1000, 17.0000, store, dayIndex, undefined, [], undefined, NOW_SEC, 'wroclaw', 4, 500,
  );

  assert.equal(hubs.length, 1);
  assert.equal(hubs[0].directions.length, 4);
});

test('buildNearbyDepartureHubs rozdziela odległe pary słupków autobusowych o tej samej nazwie', () => {
  const { store, dayIndex } = makeFixture([
    {
      id: 'north_e', name: 'Przystanek', lat: 51.1000, lon: 17.0000,
      nextId: 'ne', nextLat: 51.1000, nextLon: 17.0040,
      routeId: 'r1', line: '10', routeType: 3, headsign: 'Wschód A', deps: [NOW_SEC + 120],
    },
    {
      id: 'north_w', name: 'Przystanek', lat: 51.1001, lon: 17.0002,
      nextId: 'nw', nextLat: 51.1001, nextLon: 16.9960,
      routeId: 'r1', line: '10', routeType: 3, headsign: 'Zachód A', deps: [NOW_SEC + 180],
    },
    // ~330 m na południe
    {
      id: 'south_e', name: 'Przystanek', lat: 51.0970, lon: 17.0000,
      nextId: 'se', nextLat: 51.0970, nextLon: 17.0040,
      routeId: 'r2', line: '20', routeType: 3, headsign: 'Wschód B', deps: [NOW_SEC + 150],
    },
    {
      id: 'south_w', name: 'Przystanek', lat: 51.0971, lon: 17.0002,
      nextId: 'sw', nextLat: 51.0971, nextLon: 16.9960,
      routeId: 'r2', line: '20', routeType: 3, headsign: 'Zachód B', deps: [NOW_SEC + 210],
    },
  ]);

  const hubs = buildNearbyDepartureHubs(
    51.0985, 17.0001, store, dayIndex, undefined, [], undefined, NOW_SEC, 'wroclaw', 4, 500,
  );

  assert.equal(hubs.length, 2);
  assert.equal(hubs[0].directions.length, 2);
  assert.equal(hubs[1].directions.length, 2);
});
