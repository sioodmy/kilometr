import '../scripts/stub-expo.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getCachedVerifiedDetours,
  getCachedVerifiedTemporaryLines,
  getVerifiedDetoursSignature,
  resetDelayTelemetryForTests,
  setVerifiedDetoursForTests,
  type VerifiedDetour,
  type VerifiedTemporaryLine,
} from '../src/services/delayTelemetry';
import { clearRaptorNetCache, getRaptorNet } from '../src/services/routing/network';
import { runRaptor } from '../src/services/routing/raptor';
import { LocalGtfsStore, type DayIndex } from '../src/services/routing/store';

function buildFixtureStore(): { store: LocalGtfsStore; index: DayIndex } {
  const store = new LocalGtfsStore();

  const stops: Array<[string, string, number, number]> = [
    ['sA', 'Kazimierza Wielkiego', 51.109, 17.028],
    ['sB', 'Rynek', 51.11, 17.032],
    ['sC', 'Świdnicka', 51.1095, 17.035],
    ['sD', 'Oławska', 51.1085, 17.039],
    ['sE', 'Galeria Dominikańska', 51.108, 17.043],
    ['sX', 'Krupnicza', 51.106, 17.0295],
    ['sY', 'Plac Teatralny', 51.1055, 17.0345],
  ];

  for (const [id, name, lat, lon] of stops) {
    store.stops.set(id, {
      stop_id: id,
      stop_code: id,
      stop_name: name,
      stop_lat: lat,
      stop_lon: lon,
      normalized_name: name.toLowerCase(),
    });
  }

  store.routes.set('r3', {
    route_id: 'r3',
    route_short_name: '3',
    route_long_name: 'Linia 3',
    route_type: 0,
  });

  const seq = ['sA', 'sB', 'sC', 'sD', 'sE'];
  // Dwa kursy: 12:00 i 19:00 (pozwala sprawdzić okna godzinowe `hours`).
  const tripsSpec = [
    { id: 't_12', times: seq.map((_, i) => 12 * 3600 + i * 120) },
    { id: 't_19', times: seq.map((_, i) => 19 * 3600 + i * 120) },
  ];

  const patternTrips = tripsSpec.map((tr) => {
    const trip = {
      trip_id: tr.id,
      route_id: 'r3',
      service_id: 'svc',
      trip_headsign: 'Księże Małe',
      direction_id: 0,
      shape_id: '',
    };
    store.trips.set(tr.id, trip);
    store.stopTimes.set(
      tr.id,
      seq.map((stopId, idx) => ({
        trip_id: tr.id,
        stop_id: stopId,
        stop_sequence: idx + 1,
        arrival_sec: tr.times[idx],
        departure_sec: tr.times[idx],
      })),
    );
    return trip;
  });

  const index: DayIndex = {
    stopRoutes: new Map(),
    routeStops: new Map([['p3', seq]]),
    routeTrips: new Map([['p3', patternTrips]]),
    patterns: new Map([
      [
        'p3',
        {
          patternId: 'p3',
          routeId: 'r3',
          stopSequence: seq,
          trips: patternTrips,
          departures: seq.map((_, sIdx) => tripsSpec.map((tr) => tr.times[sIdx])),
          tripIndices: seq.map(() => tripsSpec.map((_, i) => i)),
        },
      ],
    ]),
  };

  for (const s of seq) {
    index.stopRoutes.set(s, new Set(['p3']));
  }

  return { store, index };
}

function sampleVerifiedDetour(overrides: Partial<VerifiedDetour> = {}): VerifiedDetour {
  const now = Date.now();
  return {
    id: 'detour:a1:3:0:0',
    alertId: 'a1',
    headline: 'Objazd linii 3 przez Plac Teatralny',
    line: '3',
    mode: 'tram',
    direction: 'Księże Małe',
    change: 'detour',
    fromStop: { stopId: 'sA', name: 'Kazimierza Wielkiego', lat: 51.109, lon: 17.028 },
    toStop: { stopId: 'sD', name: 'Oławska', lat: 51.1085, lon: 17.039 },
    stops: [
      { stopId: 'sA', name: 'Kazimierza Wielkiego', lat: 51.109, lon: 17.028, offsetSec: 0, isTemporary: false },
      { stopId: 'sX', name: 'Krupnicza', lat: 51.106, lon: 17.0295, offsetSec: 150, isTemporary: true },
      { stopId: 'sY', name: 'Plac Teatralny', lat: 51.1055, lon: 17.0345, offsetSec: 300, isTemporary: true },
      { stopId: 'sD', name: 'Oławska', lat: 51.1085, lon: 17.039, offsetSec: 480, isTemporary: false },
    ],
    omittedStops: [
      { stopId: 'sB', name: 'Rynek', lat: 51.11, lon: 17.032 },
      { stopId: 'sC', name: 'Świdnicka', lat: 51.1095, lon: 17.035 },
    ],
    normalDurationSec: 360,
    detourDurationSec: 480,
    deltaSec: 120,
    confirmations: 4,
    verifiedAtMs: now - 60_000,
    lastConfirmedMs: now - 10_000,
    ...overrides,
  };
}

test('delayTelemetry odrzuca objazdy z mniej niż 3 potwierdzeniami lub przeterminowane', () => {
  resetDelayTelemetryForTests();
  const now = Date.now();
  setVerifiedDetoursForTests(
    'wroclaw',
    [sampleVerifiedDetour({ confirmations: 2 }), sampleVerifiedDetour({ id: 'ok', confirmations: 3 })],
    now,
  );
  const active = getCachedVerifiedDetours('wroclaw', now);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'ok');

  // Starsze niż 3 godziny -> odrzucone.
  const stale = getCachedVerifiedDetours('wroclaw', now + 4 * 3600_000);
  assert.equal(stale.length, 0);
  resetDelayTelemetryForTests();
});

test('RAPTOR routuje przez przystanki objazdowe, uziemia po nazwie/koordynatach i przesuwa czasy', () => {
  resetDelayTelemetryForTests();
  clearRaptorNetCache();
  const { store, index } = buildFixtureStore();

  // Celowo podajemy obce stopId z RPi, żeby zweryfikować uziemienie po (name, lat, lon).
  setVerifiedDetoursForTests('wroclaw', [
    sampleVerifiedDetour({
      fromStop: { stopId: 'remote_A', name: 'Kazimierza Wielkiego', lat: 51.10901, lon: 17.02801 },
      toStop: { stopId: 'remote_D', name: 'Oławska', lat: 51.10851, lon: 17.03901 },
      stops: [
        { stopId: 'remote_A', name: 'Kazimierza Wielkiego', lat: 51.10901, lon: 17.02801, offsetSec: 0, isTemporary: false },
        { stopId: 'remote_X', name: 'Krupnicza', lat: 51.10601, lon: 17.02951, offsetSec: 150, isTemporary: true },
        { stopId: 'remote_Y', name: 'Plac Teatralny', lat: 51.10551, lon: 17.03451, offsetSec: 300, isTemporary: true },
        { stopId: 'remote_D', name: 'Oławska', lat: 51.10851, lon: 17.03901, offsetSec: 480, isTemporary: false },
      ],
    }),
  ]);

  const t0 = 11 * 3600 + 55 * 60;

  // 1. Podróż na przystanek objazdowy sY (Plac Teatralny) wcześniej niemożliwa bez objazdu.
  const journeysToDetour = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sY', walkSec: 0, walkM: 0 }],
    t0,
    { dayIndex: index, windowSec: 1800 },
  );
  assert.ok(journeysToDetour.length >= 1, 'Powinna znaleźć trasę na przystanek objazdowy sY');
  const seg = journeysToDetour[0].segments.find((s) => s.type === 'transit');
  assert.ok(seg);
  assert.equal(seg.toStopId, 'sY');
  assert.equal(seg.arriveSec, 12 * 3600 + 300);
  assert.equal(seg.detour?.alertId, 'a1');
  assert.equal(seg.detour?.alightsOnDetour, true);
  assert.equal(seg.detour?.estimatedTimes, true);
  assert.ok(seg.detourStops && seg.detourStops.length === 3);
  assert.equal(seg.detourStops[1].isDetour, true);
  assert.equal(seg.detourStops[1].isEstimatedTime, true);

  // 2. Podróż do sE (za to_stop) ma przesunięty czas o deltaSec = +120s (z 12:08 na 12:10).
  const journeysPastDetour = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sE', walkSec: 0, walkM: 0 }],
    t0,
    { dayIndex: index, windowSec: 1800 },
  );
  assert.ok(journeysPastDetour.length >= 1);
  const segPast = journeysPastDetour[0].segments.find((s) => s.type === 'transit');
  assert.ok(segPast);
  assert.equal(segPast.arriveSec, 12 * 3600 + 4 * 120 + 120);
  assert.equal(segPast.detour?.deltaSec, 120);

  // 3. Stary pominięty przystanek sB (Rynek) nie jest już obsługiwany przez linię 3.
  const journeysToOmitted = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sB', walkSec: 0, walkM: 0 }],
    t0,
    { dayIndex: index, windowSec: 1800 },
  );
  assert.equal(journeysToOmitted.length, 0);

  resetDelayTelemetryForTests();
  clearRaptorNetCache();
});

test('okna godzinowe (hours) rozdzielają kursy na stałe i objazdowe', () => {
  resetDelayTelemetryForTests();
  clearRaptorNetCache();
  const { store, index } = buildFixtureStore();

  // Objazd tylko wieczorem 18:00-23:00: kurs o 12:00 jedzie starą trasą, kurs o 19:00 objazdem.
  setVerifiedDetoursForTests('wroclaw', [
    sampleVerifiedDetour({ hours: [{ from: '18:00', to: '23:00' }] }),
  ]);

  const net = getRaptorNet(store, index);
  assert.equal(net.patterns.length, 2);
  const normalPat = net.patterns.find((p) => !p.detour);
  const detourPat = net.patterns.find((p) => Boolean(p.detour));
  assert.ok(normalPat && detourPat);
  assert.deepEqual(normalPat.tripIds, ['t_12']);
  assert.deepEqual(detourPat.tripIds, ['t_19']);

  resetDelayTelemetryForTests();
  clearRaptorNetCache();
});

test('obsługa skrócenia trasy (shortened) i zawieszenia linii (cancelled)', () => {
  resetDelayTelemetryForTests();
  clearRaptorNetCache();
  const { store, index } = buildFixtureStore();
  const t0 = 11 * 3600 + 55 * 60;

  // Skrócenie do sC (Świdnicka): brak dojazdu do sE, ale jest dojazd do sC.
  setVerifiedDetoursForTests('wroclaw', [
    sampleVerifiedDetour({
      id: 'detour:short:3',
      change: 'shortened',
      toStop: { stopId: 'sC', name: 'Świdnicka', lat: 51.1095, lon: 17.035 },
      stops: [],
      deltaSec: 0,
    }),
  ]);
  const toEnd = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sE', walkSec: 0, walkM: 0 }],
    t0,
    { dayIndex: index, windowSec: 1800 },
  );
  assert.equal(toEnd.length, 0);

  const toShort = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sC', walkSec: 0, walkM: 0 }],
    t0,
    { dayIndex: index, windowSec: 1800 },
  );
  const shortTransit = toShort
    .flatMap((j) => j.segments)
    .find((s) => s.type === 'transit');
  assert.ok(shortTransit, 'Powinna znaleźć przejazd tramwajem na skróconej trasie');
  assert.equal(shortTransit.detour?.change, 'shortened');

  // Pominięcie przystanku (stops_skipped): brak dojazdu na sB, ale jest dojazd na sC.
  setVerifiedDetoursForTests('wroclaw', [
    sampleVerifiedDetour({
      id: 'detour:skip:3',
      change: 'stops_skipped',
      omittedStops: [{ stopId: 'sB', name: 'Rynek', lat: 51.11, lon: 17.032 }],
      stops: [],
      deltaSec: 0,
    }),
  ]);
  const toSkipped = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sB', walkSec: 0, walkM: 0 }],
    t0,
    { dayIndex: index, windowSec: 1800 },
  );
  assert.equal(toSkipped.length, 0);

  // Zawieszenie (cancelled): brak wzorców tej linii.
  setVerifiedDetoursForTests('wroclaw', [
    sampleVerifiedDetour({
      id: 'detour:cancel:3',
      change: 'cancelled',
      stops: [],
      deltaSec: 0,
    }),
  ]);
  const cancelled = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sC', walkSec: 0, walkM: 0 }],
    t0,
    { dayIndex: index, windowSec: 1800 },
  );
  assert.equal(
    cancelled.flatMap((j) => j.segments).filter((s) => s.type === 'transit').length,
    0,
  );

  resetDelayTelemetryForTests();
  clearRaptorNetCache();
});

test('delayTelemetry odrzuca objazdy z wysokim MAE lub niskim confidence oraz nieprawidłowe linie zastępcze', () => {
  resetDelayTelemetryForTests();
  const now = Date.now();
  setVerifiedDetoursForTests(
    'wroclaw',
    [
      sampleVerifiedDetour({ id: 'bad_mae', maeSec: 181, confidence: 0.9 }),
      sampleVerifiedDetour({ id: 'bad_conf', maeSec: 45, confidence: 0.34 }),
      sampleVerifiedDetour({ id: 'edge_ok', maeSec: 180, confidence: 0.35 }),
      sampleVerifiedDetour({ id: 'no_metrics', maeSec: undefined, confidence: undefined }),
    ],
    now,
  );
  const active = getCachedVerifiedDetours('wroclaw', now);
  assert.deepEqual(
    active.map((d) => d.id),
    ['edge_ok', 'no_metrics'],
  );

  const validTemp: VerifiedTemporaryLine = {
    id: 'tl:701:ok',
    alertId: 'a_701',
    headline: 'Linia zastępcza 701 za tramwaj',
    line: '701',
    mode: 'bus',
    direction: 'Plac Teatralny',
    stops: [
      { stopId: 'sB', name: 'Rynek', lat: 51.11, lon: 17.032, offsetSec: 0, isTemporary: true },
      { stopId: 'sY', name: 'Plac Teatralny', lat: 51.1055, lon: 17.0345, offsetSec: 240, isTemporary: true },
    ],
    headwaySec: 600,
    lastObservedDepartureSec: 12 * 3600 + 300,
    confirmations: 4,
    verifiedAtMs: now - 60_000,
    lastConfirmedMs: now - 5_000,
  };
  setVerifiedDetoursForTests('wroclaw', [], now, [
    { ...validTemp, id: 'tl:low_conf', confirmations: 2 },
    { ...validTemp, id: 'tl:fast', headwaySec: 90 },
    { ...validTemp, id: 'tl:slow', headwaySec: 8000 },
    { ...validTemp, id: 'tl:one_stop', stops: [validTemp.stops[0]] },
    validTemp,
  ]);
  const activeTemp = getCachedVerifiedTemporaryLines('wroclaw', now);
  assert.deepEqual(
    activeTemp.map((t) => t.id),
    ['tl:701:ok'],
  );
  assert.ok(getVerifiedDetoursSignature('wroclaw', now).includes('tl:701:ok'));
  assert.equal(getCachedVerifiedTemporaryLines('wroclaw', now + 4 * 3600_000).length, 0);

  resetDelayTelemetryForTests();
});

test('linia zastępcza 701 spoza GTFS pozwala na przesiadkę z tramwaju 3 z kursami co 10 min', () => {
  resetDelayTelemetryForTests();
  clearRaptorNetCache();
  const { store, index } = buildFixtureStore();
  const now = Date.now();

  const temp701: VerifiedTemporaryLine = {
    id: 'tl:701:0',
    alertId: 'a_701',
    headline: 'Za tramwaj',
    line: '701',
    mode: 'bus',
    direction: 'Plac Teatralny',
    stops: [
      { stopId: 'sB', name: 'Rynek', lat: 51.11, lon: 17.032, offsetSec: 0, isTemporary: true },
      { stopId: 'sX', name: 'Krupnicza', lat: 51.106, lon: 17.0295, offsetSec: 180, isTemporary: true },
      { stopId: 'sY', name: 'Plac Teatralny', lat: 51.1055, lon: 17.0345, offsetSec: 360, isTemporary: true },
    ],
    headwaySec: 600,
    lastObservedDepartureSec: 12 * 3600 + 300,
    confirmations: 5,
    verifiedAtMs: now - 60_000,
    lastConfirmedMs: now - 5_000,
  };

  setVerifiedDetoursForTests('wroclaw', [], now, [temp701]);

  // Tramwaj 3: sA 12:00 -> sB 12:02. Min. przesiadka 120s -> gotowy o 12:04 -> łapie 701 o 12:05 -> sY 12:11.
  const journeys = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sY', walkSec: 0, walkM: 0 }],
    11 * 3600 + 55 * 60,
    { dayIndex: index, windowSec: 1800, maxTransfers: 2 },
  );
  assert.ok(journeys.length >= 1, 'Powinna znaleźć przesiadkę 3 -> 701');
  const transit = journeys[0].segments.filter((s) => s.type === 'transit');
  assert.equal(transit.length, 2);
  assert.equal(transit[0].line, '3');
  assert.equal(transit[1].line, '701');
  assert.equal(transit[1].mode, 'bus');
  assert.equal(transit[1].detour?.change, 'temporary_line');
  assert.equal(transit[1].detour?.headwaySec, 600);
  assert.equal(transit[1].departSec, 12 * 3600 + 300);
  assert.equal(transit[1].arriveSec, 12 * 3600 + 660);
  assert.ok(transit[1].detourStops && transit[1].detourStops.length === 3);
  assert.equal(transit[1].detourStops[0].stopId, 'sB');
  assert.equal(transit[1].detourStops[2].stopId, 'sY');
  assert.equal(transit[1].detourStops[1].isDetour, true);
  assert.equal(transit[1].detourStops[1].isEstimatedTime, true);

  const net = getRaptorNet(store, index);
  const tempPat = net.patterns.find((p) => p.detour?.info.change === 'temporary_line');
  assert.ok(tempPat && tempPat.nTrips >= 3);
  assert.equal(tempPat.dep[tempPat.n] - tempPat.dep[0], 600);
  assert.equal(tempPat.dep[2 * tempPat.n] - tempPat.dep[tempPat.n], 600);

  resetDelayTelemetryForTests();
  clearRaptorNetCache();
});

test('objazd GPS (source: gps_detected) przekazuje source i przyciętą geometrię na segment', () => {
  resetDelayTelemetryForTests();
  clearRaptorNetCache();
  const { store, index } = buildFixtureStore();
  const now = Date.now();

  const fullGeom: [number, number][] = [
    [51.109, 17.028], // sA
    [51.1075, 17.0288],
    [51.106, 17.0295], // sX
    [51.1057, 17.032],
    [51.1055, 17.0345], // sY
    [51.107, 17.037],
    [51.1085, 17.039], // sD
  ];

  setVerifiedDetoursForTests(
    'wroclaw',
    [
      sampleVerifiedDetour({
        id: 'detour:gps:3',
        source: 'gps_detected',
        maeSec: 52,
        confidence: 0.86,
        geometry: fullGeom,
      }),
    ],
    now,
  );

  const journeys = runRaptor(
    store,
    [{ stopId: 'sA', walkSec: 0, walkM: 0 }],
    [{ stopId: 'sY', walkSec: 0, walkM: 0 }],
    11 * 3600 + 55 * 60,
    { dayIndex: index, windowSec: 1800 },
  );
  assert.ok(journeys.length >= 1);
  const seg = journeys[0].segments.find((s) => s.type === 'transit');
  assert.ok(seg);
  assert.equal(seg.detour?.source, 'gps_detected');
  assert.equal(seg.detour?.maeSec, 52);
  assert.equal(seg.detour?.confidence, 0.86);
  // Geometria przycięta dokładnie do odcinka sA..sY (pierwsze 5 punktów).
  assert.deepEqual(seg.detourGeometry, fullGeom.slice(0, 5));

  resetDelayTelemetryForTests();
  clearRaptorNetCache();
});
