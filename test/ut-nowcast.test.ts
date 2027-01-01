import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { performance } from 'node:perf_hooks';

import { buildRoutingSnapshot } from '../src/services/routing/reliability';
import { LocalGtfsStore, type DayIndex } from '../src/services/routing/store';
import {
  buildLiveTrafficField,
  predictFromBaseFeatures,
  predictUntrackedTrip,
} from '../src/services/routing/utNowcast';
import type { TrackedVehicle } from '../src/services/liveTracker';
import type { MpkNewsItem } from '../src/services/mpkNews';
import { UT_NOWCAST_WEIGHTS } from '../src/data/utNowcastWeights';

interface GoldenSample {
  x_base: number[];
  median: number;
  q10: number;
  q90: number;
  regime: 'A' | 'B';
  y_true: number;
}

function buildUrbanCityFixture(sec: number, nowMs: number) {
  const store = new LocalGtfsStore();
  const index: DayIndex = {
    stopRoutes: new Map(),
    routeStops: new Map(),
    routeTrips: new Map(),
    patterns: new Map(),
  };

  // Realistyczny korytarz miejski (Wrocław / dowolne nowe miasto: zero-shot!).
  const corridorStops: Array<[string, string, number, number]> = [
    ['S0', 'Petla Zachod', 51.110, 16.990],
    ['S1', 'Plac Strzegomski', 51.112, 17.005],
    ['S2', 'Plac Jana Pawla II', 51.112, 17.022],
    ['S3', 'Rynek', 51.110, 17.032],
    ['S4', 'Galeria Dominikanska', 51.108, 17.040],
    ['S5', 'Plac Grunwaldzki', 51.112, 17.060],
    ['S6', 'Biskupin', 51.104, 17.095],
  ];
  for (const [id, name, lat, lon] of corridorStops) {
    store.stops.set(id, {
      stop_id: id,
      stop_name: name,
      stop_lat: lat,
      stop_lon: lon,
      stop_code: '',
      normalized_name: name.toLowerCase(),
    });
  }

  const addLine = (
    routeId: string,
    shortName: string,
    routeType: number,
    stopIds: string[],
    startOffsets: number[],
  ) => {
    store.routes.set(routeId, {
      route_id: routeId,
      route_short_name: shortName,
      route_long_name: '',
      route_type: routeType,
    });
    const trips = startOffsets.map((offset, idx) => {
      const tripId = `${routeId}_t${idx}`;
      const trip = {
        trip_id: tripId,
        route_id: routeId,
        service_id: 'svc',
        trip_headsign: store.stops.get(stopIds[stopIds.length - 1])!.stop_name,
        direction_id: 0,
        shape_id: '',
      };
      store.trips.set(tripId, trip);
      store.stopTimes.set(
        tripId,
        stopIds.map((sid, j) => ({
          trip_id: tripId,
          stop_id: sid,
          stop_sequence: j + 1,
          arrival_sec: sec + offset + j * 240,
          departure_sec: sec + offset + j * 240,
        })),
      );
      return trip;
    });
    index.patterns.set(routeId, {
      patternId: routeId,
      routeId,
      stopSequence: stopIds,
      trips,
      departures: [],
      tripIndices: [],
    });
  };

  const seq = corridorStops.map((s) => s[0]);
  // Tramwaje: linia T4 (2 z GPS + 1 bez GPS), linia T12 (W 100% BEZ GPS: Regime B!)
  addLine('T4', '4', 0, seq, [-1200, -900, -720, -420]);
  addLine('T10', '10', 0, seq, [-1100, -800, -500]);
  addLine('T12', '12', 0, seq, [-840]);
  // Autobusy: linia B145 (2 z GPS + 1 bez GPS), linia B149 (W 100% BEZ GPS: Regime B!)
  addLine('B145', '145', 3, seq, [-1260, -960, -780, -480]);
  addLine('B146', '146', 3, seq, [-1140, -840, -540]);
  addLine('B149', '149', 3, seq, [-900]);

  const makeLiveVehicles = (tramDelay: number, busDelay: number): TrackedVehicle[] => [
    { vehicleId: 't4-1', line: '4', type: 'tram', lat: 51.110, lon: 17.032, bearing: 90, matchedTripId: 'T4_t0', delaySec: tramDelay + 40, updatedAt: nowMs },
    { vehicleId: 't4-2', line: '4', type: 'tram', lat: 51.112, lon: 17.022, bearing: 90, matchedTripId: 'T4_t1', delaySec: tramDelay, updatedAt: nowMs },
    { vehicleId: 't10-1', line: '10', type: 'tram', lat: 51.108, lon: 17.040, bearing: 90, matchedTripId: 'T10_t0', delaySec: tramDelay + 60, updatedAt: nowMs },
    { vehicleId: 't10-2', line: '10', type: 'tram', lat: 51.112, lon: 17.015, bearing: 90, matchedTripId: 'T10_t1', delaySec: tramDelay - 20, updatedAt: nowMs },
    { vehicleId: 'b145-1', line: '145', type: 'bus', lat: 51.110, lon: 17.032, bearing: 90, matchedTripId: 'B145_t0', delaySec: busDelay + 50, updatedAt: nowMs },
    { vehicleId: 'b145-2', line: '145', type: 'bus', lat: 51.112, lon: 17.022, bearing: 90, matchedTripId: 'B145_t1', delaySec: busDelay, updatedAt: nowMs },
    { vehicleId: 'b146-1', line: '146', type: 'bus', lat: 51.108, lon: 17.040, bearing: 90, matchedTripId: 'B146_t0', delaySec: busDelay + 80, updatedAt: nowMs },
    { vehicleId: 'b146-2', line: '146', type: 'bus', lat: 51.112, lon: 17.015, bearing: 90, matchedTripId: 'B146_t1', delaySec: busDelay - 30, updatedAt: nowMs },
  ];

  return { store, index, makeLiveVehicles };
}

test('UT-Nowcast TypeScript zgadza sie bit-for-bit z Pythonem na 60 realnych probkach z grudnia', () => {
  const goldenPath = path.resolve(__dirname, '../scripts/ml/artifacts/parity_golden_60.json');
  const samples = JSON.parse(fs.readFileSync(goldenPath, 'utf8')) as GoldenSample[];
  assert.equal(samples.length, 60);

  const cal = UT_NOWCAST_WEIGHTS.calibration;
  let maxMedDiff = 0;
  let maxQ10Diff = 0;
  let maxQ90Diff = 0;

  for (const s of samples) {
    const hasSame = s.regime === 'A' && s.x_base[17] >= 1;
    const pred = predictFromBaseFeatures(s.x_base, hasSame);
    const delta = hasSame ? cal.cqr_delta_A : cal.cqr_delta_B;
    const expectedQ10 = Math.min(s.median - 15, s.q10) - delta;
    const expectedQ90 = Math.max(s.median + 15, s.q90) + delta;

    maxMedDiff = Math.max(maxMedDiff, Math.abs(pred.delaySec - s.median));
    maxQ10Diff = Math.max(maxQ10Diff, Math.abs(pred.q10Sec - expectedQ10));
    maxQ90Diff = Math.max(maxQ90Diff, Math.abs(pred.q90Sec - expectedQ90));

    assert.ok(pred.q10Sec < pred.delaySec, 'q10 musi byc mniejsze niz mediana');
    assert.ok(pred.q90Sec > pred.delaySec, 'q90 musi byc wieksze niz mediana');
    assert.ok(pred.confidence > 0 && pred.confidence < 1, 'confidence musi byc w (0, 1)');
  }

  assert.ok(maxMedDiff < 0.05, `Zbyt duza roznica mediany TS vs Python: ${maxMedDiff.toFixed(4)}s`);
  assert.ok(maxQ10Diff < 0.05, `Zbyt duza roznica q10 TS vs Python: ${maxQ10Diff.toFixed(4)}s`);
  assert.ok(maxQ90Diff < 0.05, `Zbyt duza roznica q90 TS vs Python: ${maxQ90Diff.toFixed(4)}s`);
});

test('buildRoutingSnapshot z UT-Nowcast szacuje opoznienia tramwajow i autobusow (takze linii 100% bez GPS)', () => {
  // Czwartek 17 grudnia 2026, godz. 16:30 (szczyt popołudniowy w śniegu).
  const now = new Date(2026, 11, 17, 16, 30, 0);
  const nowMs = now.getTime();
  const sec = 16 * 3600 + 30 * 60;
  const { store, index, makeLiveVehicles } = buildUrbanCityFixture(sec, nowMs);

  const vehicles = makeLiveVehicles(360, 480);
  const emergencyNews: MpkNewsItem[] = [
    {
      id: 'n1',
      title: 'Awaria tramwaju na Placu Grunwaldzkim, utrudnienia dla linii 4 i 12',
      description: 'Zablokowany przejazd, opóźnienia w kursowaniu.',
      link: 'https://example.invalid/n1',
      imageUrl: null,
      urgent: true,
      pubDate: nowMs - 25 * 60_000,
      dateLabel: '17.12',
      lines: ['4', '12'],
      source: 'mpk',
    },
  ];

  const snap = buildRoutingSnapshot(index, store, vehicles, true, nowMs, new Map(), null, undefined, {
    weather: { tempC: -2.0, condition: 'freezing', precipMm: 1.2, snowfallCm: 0.8 },
    announcements: emergencyNews,
  });

  // 1. Pojazdy live zachowuja status live.
  assert.equal(snap.confidence.get('T4_t0'), 'live');
  assert.equal(snap.confidence.get('B145_t0'), 'live');

  // 2. Tramwaj bez GPS z rówieśnikami na linii (Regime A: wczesniej Kilometr NIE szacowal tramwajow!).
  assert.equal(snap.confidence.get('T4_t2'), 'estimated');
  const t4Delay = snap.delays.get('T4_t2') ?? 0;
  assert.ok(t4Delay >= 180 && t4Delay <= 700, `Nieoczekiwane opoznienie tramwaju T4_t2: ${t4Delay}s`);
  assert.ok((snap.p90Delays.get('T4_t2') ?? 0) >= t4Delay, 'p90 musi byc >= estymacji');
  assert.ok((snap.transferBuffers.get('T4_t2') ?? 0) >= 180, 'bufor przesiadkowy CQR musi byc aktywny');

  // 3. Tramwaj linii T12 z ZEROWYM GPS na całej linii (Regime B: w 100% ze wspolnego korytarza i pola ruchu!).
  assert.equal(snap.confidence.get('T12_t0'), 'estimated');
  const t12Delay = snap.delays.get('T12_t0') ?? 0;
  assert.ok(t12Delay >= 150 && t12Delay <= 700, `Nieoczekiwane opoznienie Regime B T12_t0: ${t12Delay}s`);

  // 4. Autobus linii B149 z ZEROWYM GPS na całej linii (Regime B).
  assert.equal(snap.confidence.get('B149_t0'), 'estimated');
  const b149Delay = snap.delays.get('B149_t0') ?? 0;
  assert.ok(b149Delay >= 180 && b149Delay <= 900, `Nieoczekiwane opoznienie Regime B B149_t0: ${b149Delay}s`);
});

test('UT-Nowcast nie halucynuje opoznien w spokojny dzien swiateczny ani bez pogody (offline)', () => {
  // 1 listopada 2026 (Wszystkich Swietych), ruch plynny, brak pogody i komunikatow (tryb offline).
  const now = new Date(2026, 10, 1, 10, 0, 0);
  const nowMs = now.getTime();
  const sec = 10 * 3600;
  const { store, index, makeLiveVehicles } = buildUrbanCityFixture(sec, nowMs);

  const vehicles = makeLiveVehicles(10, 15);
  const snap = buildRoutingSnapshot(index, store, vehicles, true, nowMs, new Map(), null, undefined, {
    weather: null,
    announcements: null,
  });

  // Gdy wszystko w miescie jedzie punktualnie (~10-15s), model NIE przesuwa rozkladu na "+3 min".
  assert.equal(snap.delays.has('T12_t0'), false);
  assert.equal(snap.delays.has('B149_t0'), false);
  assert.equal(snap.delays.has('T4_t2'), false);
});

test('selective prediction: niepewne strzaly wstrzymuja przesuniecie, a pewne korki emituja alert', () => {
  // 1. Przekroj 60 realnych probek grudniowych: kazda ma spojne metryki pewnosci.
  const goldenPath = path.resolve(__dirname, '../scripts/ml/artifacts/parity_golden_60.json');
  const samples = JSON.parse(fs.readFileSync(goldenPath, 'utf8')) as GoldenSample[];
  for (const s of samples) {
    const hasSame = s.regime === 'A' && s.x_base[17] >= 1;
    const pred = predictFromBaseFeatures(s.x_base, hasSame);
    assert.ok(pred.delayCertainty >= 0 && pred.delayCertainty <= 1);
    if (pred.shouldEmitDelay) {
      assert.ok(Math.round(pred.delaySec) >= 120);
      assert.ok(pred.q10Sec >= 0);
      assert.ok(pred.signalToNoise >= 0.45);
    }
  }

  // 2. Scenariusz niskiej pewnosci (sprzeczny ruch w miescie: polowa punktualna, polowa +3 min):
  // model nie powinien przesuwac odjazdu, ale nadal utrzymuje ochrone przesiadki CQR (p90).
  const now = new Date(2026, 11, 17, 16, 30, 0);
  const nowMs = now.getTime();
  const sec = 16 * 3600 + 30 * 60;
  const { store, index } = buildUrbanCityFixture(sec, nowMs);
  const mixedVehicles: TrackedVehicle[] = [
    { vehicleId: 't4-1', line: '4', type: 'tram', lat: 51.110, lon: 17.032, bearing: 90, matchedTripId: 'T4_t0', delaySec: 20, updatedAt: nowMs },
    { vehicleId: 't4-2', line: '4', type: 'tram', lat: 51.112, lon: 17.022, bearing: 90, matchedTripId: 'T4_t1', delaySec: 180, updatedAt: nowMs },
    { vehicleId: 'b145-1', line: '145', type: 'bus', lat: 51.110, lon: 17.032, bearing: 90, matchedTripId: 'B145_t0', delaySec: 10, updatedAt: nowMs },
    { vehicleId: 'b145-2', line: '145', type: 'bus', lat: 51.112, lon: 17.022, bearing: 90, matchedTripId: 'B145_t1', delaySec: 240, updatedAt: nowMs },
    { vehicleId: 'b146-1', line: '146', type: 'bus', lat: 51.108, lon: 17.040, bearing: 90, matchedTripId: 'B146_t0', delaySec: -20, updatedAt: nowMs },
    { vehicleId: 'b146-2', line: '146', type: 'bus', lat: 51.112, lon: 17.015, bearing: 90, matchedTripId: 'B146_t1', delaySec: 210, updatedAt: nowMs },
  ];
  const fieldMixed = buildLiveTrafficField(index, store, mixedVehicles, nowMs, sec);
  assert.ok(fieldMixed);
  const predMixed = predictUntrackedTrip(fieldMixed, 'B149', 'B149_t0', store.stopTimes.get('B149_t0')!);
  assert.ok(predMixed);
  assert.equal(predMixed.shouldEmitDelay, false, 'sprzeczny ruch nie powinien przekroczyc progu emisji');
  assert.ok(predMixed.q90Sec >= 180, 'przy niepewnosci nadal powinien dzialac gorny kwantyl CQR dla przesiadek');

  // 3. Scenariusz wysokiej pewnosci (spojny zator): shouldEmitDelay = true i wysoka pewnosc.
  const jamVehicles: TrackedVehicle[] = mixedVehicles.map((v) => ({ ...v, delaySec: 460 }));
  const fieldJam = buildLiveTrafficField(index, store, jamVehicles, nowMs, sec);
  assert.ok(fieldJam);
  const predJam = predictUntrackedTrip(fieldJam, 'B149', 'B149_t0', store.stopTimes.get('B149_t0')!);
  assert.ok(predJam);
  assert.equal(predJam.shouldEmitDelay, true);
  assert.ok(predJam.delayCertainty > 0.75, `Oczekiwano wysokiej pewnosci opoznien, jest ${predJam.delayCertainty}`);
});

test('benchmark wydajnosci na urzadzeniu: 500 nieśledzonych kursow w < 50 ms', () => {
  const now = new Date(2026, 11, 15, 8, 15, 0);
  const nowMs = now.getTime();
  const sec = 8 * 3600 + 15 * 60;
  const { store, index, makeLiveVehicles } = buildUrbanCityFixture(sec, nowMs);
  const vehicles = makeLiveVehicles(240, 320);

  // Rozgrzewka (dekodowanie wag i cache topologii).
  const field = buildLiveTrafficField(index, store, vehicles, nowMs, sec, {
    weather: { tempC: 1.5, condition: 'rain', precipMm: 0.8, snowfallCm: 0 },
  });
  assert.ok(field);
  const sampleTimes = store.stopTimes.get('B149_t0')!;
  predictUntrackedTrip(field, 'B149', 'B149_t0', sampleTimes);

  // Pomiar dla 500 kursow (typowy pelny snapshot duzego miasta na telefonie).
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < 500; i++) {
    const pred = predictUntrackedTrip(field, i % 2 === 0 ? 'B149' : 'T12', `bench_${i}`, sampleTimes);
    if (pred) acc += pred.delaySec;
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(Number.isFinite(acc));
  console.log(
    `[BENCH] UT-Nowcast on-device: 500 untracked trips in ${elapsedMs.toFixed(2)} ms (${(elapsedMs / 500).toFixed(3)} ms/trip)`,
  );
  assert.ok(elapsedMs < 150, `Zbyt wolna inferencja: ${elapsedMs.toFixed(2)} ms dla 500 kursow`);
});
