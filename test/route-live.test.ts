import '../scripts/stub-expo.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { approachingVehicle, approachStops, routeIncidents } from '../src/map/routeLive';
import { vehicleLabelsScript } from '../src/map/vehicleLabels';
import type { MapLeg } from '../src/map/types';
import type { LiveMapDelayCorridor } from '../src/services/liveMapDelays';
import type { TrackedVehicle } from '../src/services/liveTracker';
import type { LocalGtfsStore } from '../src/services/routing/store';
import type { Leg } from '../src/types/models';

const vehicle: TrackedVehicle = {
  vehicleId: 'v',
  line: 'A',
  matchedTripId: 't',
  type: 'tram',
  delaySec: 120,
  updatedAt: 0,
  lat: 51,
  lon: 17.005,
};

const leg: Leg & MapLeg = {
  id: 'a',
  mode: 'tram',
  line: 'A',
  color: '#ffffff',
  tripId: 't',
  fromStopId: 's2',
  departAt: '00:03',
  scheduledDepartureSec: 86460,
  stopsCount: 2,
  fromStop: 'A',
  toStop: 'B',
  arriveAt: '00:10',
  live: true,
  approx: false,
  stops: [17.02, 17.03, 17.04].map((lon, seq) => ({
    id: String(seq),
    name: String(seq),
    role: 'intermediate' as const,
    legId: 'a',
    seq,
    lat: 51,
    lon,
  })),
};

test('Dojazd po północy uwzględnia opóźnienie i kończy się na właściwym wystąpieniu słupka', () => {
  const store = {
    stops: new Map(
      ['s0', 's1', 's2'].map((id, i) => [
        id,
        { stop_lat: 51, stop_lon: 17 + i / 100, stop_name: id },
      ]),
    ),
    stopTimes: new Map([
      [
        't',
        ['s2', 's0', 's1', 's2', 's0'].map((stop_id, i) => ({
          stop_id,
          departure_sec: 86100 + i * 120,
        })),
      ],
    ]),
  } as LocalGtfsStore;
  const stops = approachStops(leg, vehicle, store, 30);
  assert.deepEqual(
    stops?.map((s) => s.id),
    ['s0', 's1', 's2'],
  );
  assert.equal(approachStops(leg, vehicle, store, 181), null);
  assert.equal(approachStops(leg, { ...vehicle, matchedTripId: 'inna' }, store, 30), null);
  assert.equal(approachStops(leg, vehicle, store, 83000), null);
});

test('Linia dojazdu zaczyna się przy pojeździe, odrzuca pozycje poza trasą', () => {
  const path: [number, number][] = [
    [51, 17],
    [51, 17.01],
    [51, 17.02],
  ];
  const position = approachingVehicle(leg, vehicle, path);
  assert.deepEqual(position?.approach, [
    [17.005, 51],
    [17.01, 51],
    [17.02, 51],
  ]);
  assert.equal(approachingVehicle(leg, { ...vehicle, lat: 52 }, path), null);
  assert.equal(approachingVehicle(leg, { ...vehicle, lon: 17.021 }, path), null);
});

test('Opóźnienie wymaga wspólnego odcinka i środka transportu, zachowuje geometrię trasy', () => {
  const route = { legs: [leg] };
  const delay = {
    mode: 'tram',
    title: 'A',
    avgDelaySec: 300,
    waypoints: [
      [51, 17.03],
      [51, 17.02],
    ],
  } as LiveMapDelayCorridor;
  const geometry = new Map<string, [number, number][]>([
    [
      'a',
      [
        [51, 17.02],
        [51.001, 17.025],
        [51, 17.03],
        [51, 17.04],
      ],
    ],
  ]);
  const found = routeIncidents(
    route,
    geometry,
    [
      delay,
      { ...delay, mode: 'bus' },
      {
        ...delay,
        waypoints: [
          [51, 17.02],
          [51.01, 17.02],
        ],
      },
    ],
    [],
  );
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].coords, [
    [17.02, 51],
    [17.025, 51.001],
    [17.03, 51],
  ]);
});

test('Kolejne odcinki korytarza w przeciwnym kierunku mają wspólną etykietę', () => {
  const waypoints: [number, number][] = [
    [51, 17.04],
    [51, 17.03],
    [51, 17.02],
  ];
  const delay = { mode: 'tram', title: 'A', avgDelaySec: 300, waypoints } as LiveMapDelayCorridor;
  const found = routeIncidents({ legs: [leg] }, new Map(), [delay], []);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].coords, [
    [17.02, 51],
    [17.03, 51],
    [17.04, 51],
  ]);
});

test('Utrudnienie na innej linii nie trafia na trasę, punktowe zgłoszenie pozostaje punktem', () => {
  const alert = {
    lines: ['A'],
    shortLabel: 'A',
    headline: 'A',
    corridorCoords: [],
    mode: 'tram' as const,
    affectedStops: [{ name: 'A', lat: 51, lon: 17.02 }],
  };
  const found = routeIncidents({ legs: [leg] }, new Map(), [], [alert, { ...alert, lines: ['B'] }]);
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'disruption');
  assert.deepEqual(found[0].coords, [[17.02, 51]]);
});

test('Numery pojazdów uwzględniają szerokość długiej etykiety, strzałki i granice komórek', () => {
  const reserve = runInNewContext(vehicleLabelsScript + ';createLabelGrid(14)');
  assert.ok(reserve({ x: 78, y: 61 }, 90, 22));
  assert.equal(reserve({ x: 134, y: 70 }, 36, 22), false);
  assert.equal(reserve({ x: 80, y: 99 }, 36, 22), false);
  assert.ok(reserve({ x: 80, y: 115 }, 36, 22));
  assert.ok(reserve({ x: 180, y: 50 }, 36, 22));
});
