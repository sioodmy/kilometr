import '../scripts/stub-expo.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyLiveVehicleStanding,
  filterAndSortLiveVehicles,
  isDepotLabel,
  parseLiveSearchQuery,
} from '../src/services/liveVehicleStatus';
import type { TrackedVehicle } from '../src/services/liveTracker';
import { LocalGtfsStore } from '../src/services/routing/store';

function makeStore(): LocalGtfsStore {
  const store = new LocalGtfsStore();
  store.isLoaded = true;
  store.stops.set('s1', {
    stop_id: 's1',
    stop_name: 'Kromera',
    stop_code: '1',
    stop_lat: 51.132,
    stop_lon: 17.078,
    normalized_name: 'kromera',
  });
  store.stops.set('s2', {
    stop_id: 's2',
    stop_name: 'Pl. Grunwaldzki',
    stop_code: '2',
    stop_lat: 51.1114,
    stop_lon: 17.0604,
    normalized_name: 'pl. grunwaldzki',
  });
  store.stops.set('s3', {
    stop_id: 's3',
    stop_name: 'Oporów',
    stop_code: '3',
    stop_lat: 51.084,
    stop_lon: 16.976,
    normalized_name: 'oporow',
  });
  store.stops.set('dep', {
    stop_id: 'dep',
    stop_name: 'Zajezdnia Borek',
    stop_code: '4',
    stop_lat: 51.085,
    stop_lon: 17.008,
    normalized_name: 'zajezdnia borek',
  });

  store.trips.set('t11', {
    trip_id: 't11',
    route_id: 'r11',
    service_id: 'wd',
    trip_headsign: 'Oporów',
    direction_id: 0,
    shape_id: '',
  });
  store.stopTimes.set('t11', [
    { trip_id: 't11', stop_id: 's1', arrival_sec: 36000, departure_sec: 36000, stop_sequence: 1 },
    { trip_id: 't11', stop_id: 's2', arrival_sec: 36600, departure_sec: 36600, stop_sequence: 2 },
    { trip_id: 't11', stop_id: 's3', arrival_sec: 37200, departure_sec: 37200, stop_sequence: 3 },
  ]);

  store.trips.set('t11_depot_out', {
    trip_id: 't11_depot_out',
    route_id: 'r11',
    service_id: 'wd',
    trip_headsign: 'Kromera',
    direction_id: 1,
    shape_id: '',
  });
  store.stopTimes.set('t11_depot_out', [
    { trip_id: 't11_depot_out', stop_id: 'dep', arrival_sec: 36300, departure_sec: 36300, stop_sequence: 1 },
    { trip_id: 't11_depot_out', stop_id: 's2', arrival_sec: 36900, departure_sec: 36900, stop_sequence: 2 },
    { trip_id: 't11_depot_out', stop_id: 's1', arrival_sec: 37500, departure_sec: 37500, stop_sequence: 3 },
  ]);

  store.trips.set('t11_pull_in', {
    trip_id: 't11_pull_in',
    route_id: 'r11',
    service_id: 'wd',
    trip_headsign: 'Zjazd do zajezdni Borek',
    direction_id: 0,
    shape_id: '',
  });
  store.stopTimes.set('t11_pull_in', [
    { trip_id: 't11_pull_in', stop_id: 's1', arrival_sec: 35400, departure_sec: 35400, stop_sequence: 1 },
    { trip_id: 't11_pull_in', stop_id: 'dep', arrival_sec: 36300, departure_sec: 36300, stop_sequence: 2 },
  ]);

  return store;
}

function makeVehicle(overrides: Partial<TrackedVehicle>): TrackedVehicle {
  return {
    vehicleId: '11-101',
    line: '11',
    type: 'tram',
    lat: 51.1114,
    lon: 17.0604,
    delaySec: 0,
    updatedAt: Date.now(),
    ...overrides,
  };
}

test('parseLiveSearchQuery handles mode prefixes and line numbers', () => {
  assert.deepEqual(parseLiveSearchQuery('tramwaj 11'), { mode: 'tram', term: '11' });
  assert.deepEqual(parseLiveSearchQuery('Tram 11'), { mode: 'tram', term: '11' });
  assert.deepEqual(parseLiveSearchQuery('autobus 145'), { mode: 'bus', term: '145' });
  assert.deepEqual(parseLiveSearchQuery('pociąg KD'), { mode: 'train', term: 'kd' });
  assert.deepEqual(parseLiveSearchQuery('linia 11'), { mode: null, term: '11' });
  assert.deepEqual(parseLiveSearchQuery('11'), { mode: null, term: '11' });
  assert.deepEqual(parseLiveSearchQuery('tramwaj'), { mode: 'tram', term: '' });
});

test('isDepotLabel recognizes Polish and German depot labels', () => {
  assert.equal(isDepotLabel('Zajezdnia Borek'), true);
  assert.equal(isDepotLabel('Zaj. Woronicza'), true);
  assert.equal(isDepotLabel('Zjazd do zajezdni'), true);
  assert.equal(isDepotLabel('Wyjazd z zajezdni'), true);
  assert.equal(isDepotLabel('Przejazd techniczny'), true);
  assert.equal(isDepotLabel('Poza trasą'), true);
  assert.equal(isDepotLabel('Betriebshof'), true);
  assert.equal(isDepotLabel('Pl. Grunwaldzki'), false);
  assert.equal(isDepotLabel('Zajęcza'), false);
  assert.equal(isDepotLabel('Zajazd pod Dębem'), false);
});

test('classifyLiveVehicleStanding distinguishes terminus waiting, depot and moving trams', () => {
  const store = makeStore();

  // Stoi na pętli startowej 4 min przed odjazdem mimo delaySec = 0 z feedu.
  const waitingAtLoop = makeVehicle({
    vehicleId: '11-loop',
    lat: 51.132,
    lon: 17.078,
    matchedTripId: 't11',
    delaySec: 0,
  });
  assert.deepEqual(classifyLiveVehicleStanding(waitingAtLoop, store, 36000 - 240), {
    kind: 'terminus_waiting',
    stopName: 'Kromera',
    departureSec: 36000,
    minutesToDeparture: 4,
  });

  // Stoi w zajezdni przed wyjazdem.
  const waitingAtDepot = makeVehicle({
    vehicleId: '11-dep',
    lat: 51.085,
    lon: 17.008,
    matchedTripId: 't11_depot_out',
    delaySec: 0,
  });
  assert.deepEqual(classifyLiveVehicleStanding(waitingAtDepot, store, 36300 - 300), {
    kind: 'depot',
    phase: 'waiting',
    stopName: 'Zajezdnia Borek',
    departureSec: 36300,
    minutesToDeparture: 5,
  });

  // Zjazd do zajezdni.
  const pullIn = makeVehicle({
    vehicleId: '11-in',
    lat: 51.1114,
    lon: 17.0604,
    matchedTripId: 't11_pull_in',
    delaySec: 0,
  });
  assert.equal(classifyLiveVehicleStanding(pullIn, store, 35900).kind, 'depot');

  // Normalny tramwaj w środku trasy jest oznaczony jako moving.
  const moving = makeVehicle({
    vehicleId: '11-mid',
    lat: 51.1114,
    lon: 17.0604,
    matchedTripId: 't11',
    delaySec: 0,
  });
  assert.deepEqual(classifyLiveVehicleStanding(moving, store, 36600), { kind: 'moving' });

  // Tramwaj po dotarciu na pętlę końcową nie dostaje fałszywego "Punktualnie".
  const arrived = makeVehicle({
    vehicleId: '11-end',
    lat: 51.084,
    lon: 16.976,
    matchedTripId: 't11',
    delaySec: 0,
  });
  assert.deepEqual(classifyLiveVehicleStanding(arrived, store, 37260), {
    kind: 'terminus_arrived',
    stopName: 'Oporów',
  });
});

test('classifyLiveVehicleStanding does not flag normal route passing a depot stop as depot', () => {
  const store = makeStore();
  const passing = makeVehicle({
    vehicleId: '11-pass',
    lat: 51.085,
    lon: 17.008,
    matchedTripId: undefined,
    currentStopName: 'Zajezdnia Borek',
    nextStopName: 'Hallera',
    delaySec: 60,
  });
  assert.deepEqual(classifyLiveVehicleStanding(passing, store, 36600), { kind: 'moving' });
});

test('filterAndSortLiveVehicles finds all tram 11 vehicles and ignores bus 11', () => {
  const store = makeStore();
  const vehicles: TrackedVehicle[] = [
    makeVehicle({ vehicleId: 'bus-11', line: '11', type: 'bus', matchedTripId: undefined }),
    makeVehicle({
      vehicleId: 'tram-11-loop',
      line: '11',
      type: 'tram',
      lat: 51.132,
      lon: 17.078,
      matchedTripId: 't11',
      delaySec: 0,
    }),
    makeVehicle({
      vehicleId: 'tram-11-move',
      line: '11',
      type: 'tram',
      lat: 51.1114,
      lon: 17.0604,
      matchedTripId: 't11',
      delaySec: 180,
    }),
    makeVehicle({
      vehicleId: 'tram-111',
      line: '111',
      type: 'tram',
      matchedTripId: undefined,
      delaySec: 0,
    }),
  ];

  const results = filterAndSortLiveVehicles(vehicles, parseLiveSearchQuery('tramwaj 11'), store, 35760);
  assert.deepEqual(
    results.map((r) => r.vehicle.vehicleId),
    ['tram-11-move', 'tram-11-loop', 'tram-111'],
  );
  assert.equal(results[0].standing.kind, 'moving');
  assert.equal(results[0].delayMin, 3);
  assert.equal(results[1].standing.kind, 'terminus_waiting');
});
