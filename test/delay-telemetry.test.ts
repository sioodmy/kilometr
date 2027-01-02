import '../scripts/stub-expo.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, strToU8 } from 'fflate';
import {
  computeHistoricalDelayHeatWeight,
  ensureDelayTelemetry,
  getCachedCityDelaySummary,
  getCachedHistoricalDelayHeatmap,
  getCachedHistoricalLineBucket,
  getCachedLinePulse,
  getCachedR2DelayIntel,
  getCachedRailLiveDelay,
  getCachedRailTypicalDelay,
  getR2Anomalies,
  getR2DelayHubs,
  getR2RouteInsights,
  polishDayTypeForDate,
  resetDelayTelemetryForTests,
} from '../src/services/delayTelemetry';
import {
  fetchBackendDelayHubs,
  fetchBackendRouteInsights,
  resetKilometrApiCircuit,
  type BackendDelayIntel,
} from '../src/services/kilometrApi';
import { getStopDepartureBoard } from '../src/services/liveMapBoard';
import type { TrackedVehicle } from '../src/services/liveTracker';
import { refreshConnectionTimes } from '../src/services/routing/connectionTimes';
import { buildRoutingSnapshot } from '../src/services/routing/reliability';
import { LocalGtfsStore, type DayIndex } from '../src/services/routing/store';
import { kvRemove } from '../src/services/storage';
import type { Connection } from '../src/types/models';

async function clearTelemetryAndKv(cityIds: string[] = []): Promise<void> {
  resetDelayTelemetryForTests();
  resetKilometrApiCircuit();
  await kvRemove('kilometr:rail_delay_profiles:v1');
  for (const city of cityIds) {
    await kvRemove(`kilometr:delay_profiles:v1:${city}`);
  }
}

function makeGzipResponse(payload: unknown, etag = '"v1"'): Response {
  const bytes = gzipSync(strToU8(JSON.stringify(payload)));
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      ETag: etag,
    },
  });
}

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('polishDayTypeForDate rozpoznaje stale i ruchome polskie swieta oraz strefe Warsaw', () => {
  assert.equal(polishDayTypeForDate('2026-01-01'), 'sunday');
  assert.equal(polishDayTypeForDate('2026-01-06'), 'sunday');
  assert.equal(polishDayTypeForDate('2026-12-24'), 'sunday');
  assert.equal(polishDayTypeForDate('2026-12-25'), 'sunday');
  assert.equal(polishDayTypeForDate('2026-04-05'), 'sunday'); // Wielkanoc 2026
  assert.equal(polishDayTypeForDate('2026-04-06'), 'sunday'); // Poniedzialek Wielkanocny 2026
  assert.equal(polishDayTypeForDate('2026-05-24'), 'sunday'); // Zielone Swiatki 2026
  assert.equal(polishDayTypeForDate('2026-06-04'), 'sunday'); // Boze Cialo 2026
  assert.equal(polishDayTypeForDate('2026-04-11'), 'saturday');
  assert.equal(polishDayTypeForDate('2026-04-07'), 'weekday'); // Zwykly wtorek
  // 23.12 23:30 UTC to w Warszawie juz 24.12 00:30 (Wigilia).
  assert.equal(polishDayTypeForDate(new Date('2026-12-23T23:30:00Z')), 'sunday');
});

test('Warstwa A: pelny cykl gzip -> KV -> restart -> odczyt offline bez sieci', async () => {
  const city = 'test_layer_a';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;
  const tuesday14 = new Date('2026-04-07T12:15:00Z'); // 14:15 w Warszawie (CEST)

  const cityProfiles = {
    schemaVersion: 1,
    city,
    generatedAt: '2026-04-07T04:00:00Z',
    generatedAtMs: Date.now() - 3_600_000,
    minSamples: 5,
    lines: {
      '4': {
        mode: 'tram',
        buckets: {
          weekday: {
            '14': [42, 260, 490, 48],
          },
        },
      },
    },
    hubs: {
      rondo_reagana: {
        name: 'Rondo Reagana',
        lat: 51.1112,
        lon: 17.0615,
        buckets: {
          weekday: {
            '14': [55, 195, 360],
          },
        },
      },
    },
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) {
        return makeGzipResponse(cityProfiles, '"etag-a1"');
      }
      return makeJsonResponse({
        schemaVersion: 1,
        city,
        updatedAtMs: 0,
        ttlSec: 180,
        dayType: 'weekday',
        hour: 14,
        activeVehicles: 0,
        lines: [],
        hubs: [],
        anomalies: [],
      });
    };

    const changed = await ensureDelayTelemetry(city);
    assert.equal(changed, true);

    const intelOnline = getCachedR2DelayIntel(city, tuesday14);
    assert.ok(intelOnline);
    const line4 = intelOnline.byLine.get('4');
    assert.ok(line4);
    assert.equal(line4.source, 'r2_history');
    assert.equal(line4.typicalDelaySec, 260);
    assert.equal(line4.p90DelaySec, 490);
    assert.equal(line4.recommendedTransferBufferSec, 300);

    // Symulacja restartu aplikacji: czyszczenie RAM (bez kasowania KV) i brak sieci.
    resetDelayTelemetryForTests();
    globalThis.fetch = async () => {
      throw new Error('NETWORK_OFFLINE');
    };

    const hydrated = await ensureDelayTelemetry(city);
    assert.equal(hydrated, true);

    const intelOffline = getCachedR2DelayIntel(city, tuesday14);
    assert.ok(intelOffline);
    assert.equal(intelOffline.byLine.get('4')?.source, 'r2_history');
    assert.equal(intelOffline.byLine.get('4')?.typicalDelaySec, 260);

    const hubsOffline = await getR2DelayHubs(city, tuesday14);
    assert.ok(hubsOffline);
    assert.equal(hubsOffline.length, 1);
    assert.equal(hubsOffline[0].name, 'Rondo Reagana');
    assert.equal(hubsOffline[0].typicalDelaySec, 195);
    assert.equal(hubsOffline[0].avgDelaySec, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('Warstwa B: swieza migawka dziala jako r2_live, a przeterminowana >12 min spada do Warstwy A', async () => {
  const city = 'test_layer_b';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const currentDayType = polishDayTypeForDate(nowDate);
  const currentHour = String(
    Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Warsaw',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(nowDate),
    ) % 24,
  );

  const histPayload = {
    schemaVersion: 1,
    city,
    generatedAt: nowDate.toISOString(),
    generatedAtMs: nowMs - 3_600_000,
    minSamples: 5,
    lines: {
      '10': {
        mode: 'tram',
        buckets: {
          [currentDayType]: {
            [currentHour]: [30, 210, 420, 40],
          },
        },
      },
    },
    hubs: {},
  };

  let liveUpdatedAt = nowMs - 60_000; // 1 min temu (swieza)
  const makeLivePayload = () => ({
    schemaVersion: 1,
    city,
    updatedAtMs: liveUpdatedAt,
    ttlSec: 180,
    dayType: currentDayType,
    hour: Number(currentHour),
    activeVehicles: 12,
    lines: [
      {
        line: '10',
        mode: 'tram',
        activeVehicles: 4,
        avgDelaySec: 340,
        medianDelaySec: 320,
        p90DelaySec: 540,
        delayedRatio: 0.75,
        trend: 'rising',
        estimatedUntrackedDelaySec: 300,
        estimateConfidence: 0.75,
        recommendedTransferBufferSec: 300,
      },
    ],
    hubs: [],
    anomalies: [
      {
        id: 'anom-1',
        city,
        kind: 'tram_stall',
        severity: 'blocking',
        mode: 'tram',
        locationName: 'Rondo Reagana',
        lat: 51.1112,
        lon: 17.0615,
        lines: ['10'],
        stalledVehicles: 3,
        affectedVehicles: 5,
        avgDelaySec: 480,
        maxDelaySec: 660,
        detectedAtMs: nowMs - 300_000,
        updatedAtMs: liveUpdatedAt,
        durationSec: 300,
      },
    ],
  });

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) return makeGzipResponse(histPayload);
      if (url.endsWith(`/${city}/live-delays.json`)) return makeJsonResponse(makeLivePayload());
      return new Response('', { status: 404 });
    };

    await ensureDelayTelemetry(city);
    const freshIntel = getCachedR2DelayIntel(city, nowDate);
    assert.ok(freshIntel);
    assert.equal(freshIntel.byLine.get('10')?.source, 'r2_live');
    assert.equal(freshIntel.byLine.get('10')?.estimatedUntrackedDelaySec, 300);
    assert.equal(freshIntel.byLine.get('10')?.typicalDelaySec, 210);

    const anomalies = await getR2Anomalies(city);
    assert.ok(anomalies);
    assert.equal(anomalies.length, 1);
    assert.equal(anomalies[0].id, 'anom-1');

    // Przeterminowana migawka (>12 min temu): cichy spadek do Warstwy A, brak anomalii.
    await clearTelemetryAndKv([city]);
    liveUpdatedAt = nowMs - 13 * 60_000;
    await ensureDelayTelemetry(city);

    const staleIntel = getCachedR2DelayIntel(city, nowDate);
    assert.ok(staleIntel);
    assert.equal(staleIntel.byLine.get('10')?.source, 'r2_history');
    assert.equal(staleIntel.byLine.get('10')?.typicalDelaySec, 210);
    assert.equal(await getR2Anomalies(city), null);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('fail-safe: 404, 500, uszkodzony gzip, zly JSON i odrzucony fetch nigdy nie rzucaja wyjatku', async () => {
  const originalFetch = globalThis.fetch;
  const scenarios: Array<{ city: string; handler: () => Promise<Response> }> = [
    { city: 'fail_404', handler: async () => new Response('not found', { status: 404 }) },
    { city: 'fail_500', handler: async () => new Response('boom', { status: 500 }) },
    {
      city: 'fail_bad_gzip',
      handler: async () => new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0xff, 0xaa, 0xbb]), { status: 200 }),
    },
    { city: 'fail_bad_json', handler: async () => new Response('{broken json', { status: 200 }) },
    {
      city: 'fail_reject',
      handler: async () => {
        throw new Error('ECONNRESET');
      },
    },
  ];

  const dummyConn: Connection = {
    id: 'c-fail',
    fromTitle: 'A',
    toTitle: 'B',
    departInMin: 5,
    departureSec: 12 * 3600,
    departAt: '12:00',
    arriveAt: '12:20',
    durationMin: 20,
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'l1',
        mode: 'bus',
        line: '145',
        fromStop: 'A',
        toStop: 'B',
        departAt: '12:00',
        arriveAt: '12:20',
        stopsCount: 4,
        live: false,
      },
    ],
  };

  try {
    for (const sc of scenarios) {
      await clearTelemetryAndKv([sc.city]);
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return sc.handler();
      };

      assert.equal(await ensureDelayTelemetry(sc.city), false);
      assert.equal(getCachedR2DelayIntel(sc.city), null);
      assert.equal(await getR2DelayHubs(sc.city), null);
      assert.equal(await getR2Anomalies(sc.city), null);
      assert.equal(await getR2RouteInsights(sc.city, dummyConn), null);
      assert.equal(getCachedRailTypicalDelay('IC', '8308'), null);
      assert.equal(getCachedRailLiveDelay('IC', '8308'), null);

      const callsAfterFirstPass = calls;
      // Cooldown / circuit breaker blokuje natychmiastowe ponowienia.
      assert.equal(await ensureDelayTelemetry(sc.city), false);
      assert.equal(calls, callsAfterFirstPass);
      await clearTelemetryAndKv([sc.city]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('hierarchia buildRoutingSnapshot: live > peers > r2_live > r2_history (bez przesuwania delays)', () => {
  const store = new LocalGtfsStore();
  const now = new Date(2026, 3, 7, 12, 0, 0);
  const ms = now.getTime();
  const sec = 12 * 3600;

  const mkRoute = (id: string, type: number) => {
    store.routes.set(id, { route_id: id, route_short_name: id, route_long_name: '', route_type: type });
  };
  mkRoute('L_LIVE', 3);
  mkRoute('L_PEERS', 3);
  mkRoute('L_R2LIVE', 0);
  mkRoute('L_HIST', 0);

  const patterns = new Map<string, DayIndex['patterns'] extends Map<string, infer V> ? V : never>();
  const addPattern = (routeId: string, tripDefs: Array<[string, number, number]>) => {
    const trips = tripDefs.map(([tripId, dep, arr]) => {
      store.stopTimes.set(tripId, [
        { trip_id: tripId, stop_id: 'S1', stop_sequence: 1, arrival_sec: dep, departure_sec: dep },
        { trip_id: tripId, stop_id: 'S2', stop_sequence: 2, arrival_sec: arr, departure_sec: arr },
      ]);
      return {
        trip_id: tripId,
        route_id: routeId,
        service_id: 'svc',
        trip_headsign: 'S2',
        direction_id: 0,
        shape_id: '',
      };
    });
    patterns.set(routeId, {
      patternId: routeId,
      routeId,
      stopSequence: ['S1', 'S2'],
      trips,
      departures: [],
      tripIndices: [],
    });
  };

  addPattern('L_LIVE', [['t_live', sec, sec + 900]]);
  addPattern('L_PEERS', [
    ['t_p1', sec - 900, sec + 300],
    ['t_p2', sec - 600, sec + 600],
    ['t_peer_target', sec, sec + 900],
  ]);
  addPattern('L_R2LIVE', [['t_r2live', sec, sec + 900]]);
  addPattern('L_HIST', [['t_hist', sec, sec + 900]]);

  const index: DayIndex = {
    stopRoutes: new Map(),
    routeStops: new Map(),
    routeTrips: new Map(),
    patterns,
  };

  const vehicles: TrackedVehicle[] = [
    { vehicleId: 'v1', line: 'L_LIVE', type: 'bus', lat: 51.1, lon: 17.0, matchedTripId: 't_live', delaySec: 180, updatedAt: ms },
    { vehicleId: 'v2', line: 'L_PEERS', type: 'bus', lat: 51.1, lon: 17.0, matchedTripId: 't_p1', delaySec: 600, updatedAt: ms },
    { vehicleId: 'v3', line: 'L_PEERS', type: 'bus', lat: 51.1, lon: 17.0, matchedTripId: 't_p2', delaySec: 500, updatedAt: ms },
  ];

  const intel: BackendDelayIntel = {
    city: 'wroclaw',
    updatedAt: ms,
    byLine: new Map([
      [
        'L_LIVE',
        {
          line: 'L_LIVE',
          mode: 'bus',
          activeVehicles: 2,
          avgDelaySec: 400,
          medianDelaySec: 400,
          p90DelaySec: 540,
          delayedRatio: 0.7,
          trend: 'stable',
          typicalDelaySec: 200,
          estimatedUntrackedDelaySec: 360,
          estimateConfidence: 0.8,
          recommendedTransferBufferSec: 300,
          source: 'r2_live',
        },
      ],
      [
        'L_PEERS',
        {
          line: 'L_PEERS',
          mode: 'bus',
          activeVehicles: 2,
          avgDelaySec: 200,
          medianDelaySec: 200,
          p90DelaySec: 320,
          delayedRatio: 0.5,
          trend: 'stable',
          typicalDelaySec: 180,
          estimatedUntrackedDelaySec: 180,
          estimateConfidence: 0.6,
          recommendedTransferBufferSec: 240,
          source: 'r2_live',
        },
      ],
      [
        'L_R2LIVE',
        {
          line: 'L_R2LIVE',
          mode: 'tram',
          activeVehicles: 3,
          avgDelaySec: 320,
          medianDelaySec: 300,
          p90DelaySec: 500,
          delayedRatio: 0.8,
          trend: 'rising',
          typicalDelaySec: 220,
          estimatedUntrackedDelaySec: 280,
          estimateConfidence: 0.72,
          recommendedTransferBufferSec: 300,
          source: 'r2_live',
        },
      ],
      [
        'L_HIST',
        {
          line: 'L_HIST',
          mode: 'tram',
          activeVehicles: 0,
          avgDelaySec: 240,
          medianDelaySec: 240,
          p90DelaySec: 480,
          delayedRatio: 0.55,
          trend: 'stable',
          typicalDelaySec: 240,
          estimatedUntrackedDelaySec: 0,
          estimateConfidence: 0,
          recommendedTransferBufferSec: 300,
          source: 'r2_history',
          sampleCount: 40,
        },
      ],
    ]),
  };

  const snap = buildRoutingSnapshot(index, store, vehicles, true, ms, new Map(), intel);

  // 1. Live wygrywa i zachowuje statystyki linii + bufor.
  assert.equal(snap.confidence.get('t_live'), 'live');
  assert.equal(snap.delays.get('t_live'), 180);
  assert.equal(snap.typicalDelays.get('t_live'), 200);
  assert.equal(snap.p90Delays.get('t_live'), 540);
  assert.equal(snap.transferBuffers.get('t_live'), 300);

  // 2. 2+ lokalne pojazdy wygrywaja z r2_live (mediana 550 * 0.8 = 440).
  assert.equal(snap.confidence.get('t_peer_target'), 'estimated');
  assert.equal(snap.delays.get('t_peer_target'), 440);

  // 3. r2_live estymuje opozniony kurs i wpisuje do delays.
  assert.equal(snap.confidence.get('t_r2live'), 'estimated');
  assert.equal(snap.delays.get('t_r2live'), 280);
  assert.equal(snap.transferBuffers.get('t_r2live'), 300);

  // 4. r2_history NIE wpisuje do delays, ustawia historical + typical + p90 + buffer.
  assert.equal(snap.delays.has('t_hist'), false);
  assert.equal(snap.confidence.get('t_hist'), 'historical');
  assert.equal(snap.typicalDelays.get('t_hist'), 240);
  assert.equal(snap.p90Delays.get('t_hist'), 480);
  assert.equal(snap.transferBuffers.get('t_hist'), 300);

  // refreshConnectionTimes nie przesuwa godzin przy delayConfidence === 'historical'.
  const conn: Connection = {
    id: 'c-hist',
    fromTitle: 'S1',
    toTitle: 'S2',
    departInMin: 0,
    departureSec: sec,
    arrivalSec: sec + 900,
    departAt: '12:00',
    arriveAt: '12:15',
    durationMin: 15,
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'l-hist',
        mode: 'tram',
        tripId: 't_hist',
        line: 'L_HIST',
        fromStop: 'S1',
        toStop: 'S2',
        departAt: '12:00',
        arriveAt: '12:15',
        scheduledDepartureSec: sec,
        scheduledArrivalSec: sec + 900,
        stopsCount: 2,
        live: false,
      },
    ],
  };

  const refreshed = refreshConnectionTimes(conn, snap.delays, now, snap.confidence, new Map(), {
    typicalDelays: snap.typicalDelays,
    p90Delays: snap.p90Delays,
    transferBuffers: snap.transferBuffers,
  });
  assert.equal(refreshed.live, false);
  assert.equal(refreshed.departAt, '12:00');
  assert.equal(refreshed.arriveAt, '12:15');
  assert.equal(refreshed.legs[0].departAt, '12:00');
  assert.equal(refreshed.legs[0].arriveAt, '12:15');
  assert.equal(refreshed.legs[0].delayConfidence, 'historical');
  assert.equal(refreshed.legs[0].typicalDelaySec, 240);
  assert.equal(refreshed.legs[0].p90DelaySec, 480);
  assert.equal(refreshed.legs[0].recommendedTransferBufferSec, 300);
});

test('offline getR2RouteInsights: wykres 5h, transferRisks z p90 oraz brak gotowosci przy malej probce', async () => {
  const city = 'test_insights_city';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;

  const profiles = {
    schemaVersion: 1,
    city,
    generatedAt: '2026-04-07T04:00:00Z',
    generatedAtMs: Date.now() - 1_000_000,
    minSamples: 5,
    lines: {
      '4': {
        mode: 'tram',
        buckets: {
          weekday: {
            '12': [25, 110, 220, 20],
            '13': [30, 180, 360, 35],
            '14': [40, 260, 510, 55],
            '15': [45, 340, 600, 68],
            '16': [35, 220, 420, 42],
          },
        },
      },
      '145': {
        mode: 'bus',
        buckets: {
          weekday: {
            '14': [3, 90, 150, 10], // za mala probka
          },
        },
      },
    },
    hubs: {},
  };

  const transferConn: Connection = {
    id: 'c-ins',
    serviceDate: '2026-04-07',
    fromTitle: 'Rynek',
    toTitle: 'Biskupin',
    departInMin: 5,
    departureSec: 14 * 3600,
    arrivalSec: 14 * 3600 + 2400,
    departAt: '14:00',
    arriveAt: '14:40',
    durationMin: 40,
    transfers: 1,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'l1',
        mode: 'tram',
        line: '4',
        fromStop: 'Rynek',
        toStop: 'Rondo Reagana',
        departAt: '14:00',
        arriveAt: '14:15',
        scheduledDepartureSec: 14 * 3600,
        scheduledArrivalSec: 14 * 3600 + 900,
        stopsCount: 5,
        live: false,
      },
      {
        id: 'l2',
        mode: 'bus',
        line: '145',
        fromStop: 'Rondo Reagana',
        toStop: 'Biskupin',
        departAt: '14:20',
        arriveAt: '14:40',
        scheduledDepartureSec: 14 * 3600 + 1200, // 5 min (300 s) zapasu przy p90=510 s -> risky
        scheduledArrivalSec: 14 * 3600 + 2400,
        stopsCount: 6,
        live: false,
      },
    ],
  };

  const sparseConn: Connection = {
    ...transferConn,
    id: 'c-sparse',
    transfers: 0,
    legs: [transferConn.legs[1]],
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) return makeGzipResponse(profiles);
      return new Response('', { status: 404 });
    };

    const insights = await fetchBackendRouteInsights(city, transferConn);
    assert.ok(insights);
    assert.equal(insights.ready, true);
    assert.equal(insights.focusLine, '4');
    assert.equal(insights.focusHour, 14);
    assert.equal(insights.dayType, 'weekday');
    assert.equal(insights.hourlyProfile.length, 5);
    assert.deepEqual(
      insights.hourlyProfile.map((p) => p.hour),
      [12, 13, 14, 15, 16],
    );
    assert.equal(insights.hourlyProfile.filter((p) => p.isDepartureHour).length, 1);
    assert.equal(insights.hourlyProfile[2].isDepartureHour, true);
    assert.equal(insights.transferRisks.length, 1);
    assert.equal(insights.transferRisks[0].risk, 'risky');
    assert.equal(insights.transferRisks[0].marginSec, 300);
    assert.equal(insights.transferRisks[0].feederP90DelaySec, 510);
    assert.equal(insights.riskLevel, 'high');

    // Zbyt mala probka (3) bez anomalii: zwraca null.
    assert.equal(await getR2RouteInsights(city, sparseConn), null);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('kolej R2: rail-delay-profiles (fallback na carriers), rail-live-delays (swiezy vs wygasly) oraz utrudnienie PDP w RouteInsights', async () => {
  const city = 'test_rail_city';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;
  const nowDate = new Date('2026-04-07T08:00:00+02:00');
  const nowMs = Date.now();

  const railProfiles = {
    schemaVersion: 1,
    generatedAt: '2026-04-07T04:00:00Z',
    generatedAtMs: nowMs - 3_600_000,
    minSamples: 5,
    trains: {
      'IC:8308': {
        agency: 'IC',
        trainKey: '8308',
        buckets: {
          weekday: {
            '7': [18, 240, 540, 35, 1.5],
            '8': [24, 420, 900, 52, 2.5],
            '9': [20, 300, 660, 40, 1.0],
          },
        },
      },
      'KD:69558': {
        agency: 'KD',
        trainKey: '69558',
        buckets: {
          weekday: {
            '8': [3, 180, 360, 20, 0], // za mala probka dla pojedynczego pociagu
          },
        },
      },
    },
    carriers: {
      KD: {
        buckets: {
          weekday: {
            '6': [40, 140, 300, 18, 0.5],
            '7': [55, 190, 420, 25, 0.8],
            '8': [60, 210, 450, 28, 1.1],
            '9': [50, 170, 360, 22, 0.6],
            '10': [45, 130, 280, 15, 0.4],
          },
        },
      },
    },
  };

  let railLiveUpdatedAt = nowMs - 90_000;
  const makeRailLive = () => ({
    schemaVersion: 1,
    updatedAtMs: railLiveUpdatedAt,
    ttlSec: 180,
    dayType: 'weekday',
    hour: 8,
    source: 'pkp_pdp',
    activeTrains: 120,
    carriers: [
      {
        agency: 'IC',
        activeTrains: 45,
        avgDelaySec: 480,
        p90DelaySec: 1020,
        delayedRatio: 0.44,
        cancelledCount: 1,
        typicalDelaySec: 360,
      },
    ],
    trains: {
      'IC:8308': {
        agency: 'IC',
        number: '8308',
        delaySec: 600,
        cancelled: false,
        detour: false,
        platform: '3',
        track: '2',
        typicalDelaySec: 420,
      },
    },
    disruptions: [
      {
        id: 'pdp-dis-1',
        title: 'Awaria sieci trakcyjnej na odcinku Wroclaw Glowny / Opole',
        severity: 'blocking',
        carriers: ['IC', 'KD'],
        stations: ['Wrocław Główny'],
        startedAtMs: nowMs - 600_000,
      },
    ],
  });

  const icConn: Connection = {
    id: 'c-ic',
    serviceDate: '2026-04-07',
    fromTitle: 'Wrocław Główny',
    toTitle: 'Kraków Główny',
    departInMin: 15,
    departureSec: 8 * 3600 + 15 * 60,
    arrivalSec: 11 * 3600 + 15 * 60,
    departAt: '08:15',
    arriveAt: '11:15',
    durationMin: 180,
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'train-ic',
        mode: 'train',
        tripId: 'pl:PLK_IC_2026_8308',
        railAgency: 'IC',
        trainNumber: '8308/9',
        line: 'IC 8308/9',
        fromStop: 'Wrocław Główny',
        toStop: 'Kraków Główny',
        departAt: '08:15',
        arriveAt: '11:15',
        scheduledDepartureSec: 8 * 3600 + 15 * 60,
        scheduledArrivalSec: 11 * 3600 + 15 * 60,
        stopsCount: 5,
        live: false,
      },
    ],
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/polska/rail-delay-profiles.json.gz')) return makeGzipResponse(railProfiles);
      if (url.endsWith('/polska/rail-live-delays.json')) return makeJsonResponse(makeRailLive());
      return new Response('', { status: 404 });
    };

    await ensureDelayTelemetry(city);

    // 1. Dokladny profil pociagu IC:8308.
    const icTypical = getCachedRailTypicalDelay('IC', '8308/9', '2026-04-07', 8 * 3600 + 900);
    assert.ok(icTypical);
    assert.equal(icTypical.typicalDelaySec, 420);
    assert.equal(icTypical.p90DelaySec, 900);
    assert.equal(icTypical.cancelRatePct, 2.5);

    // 2. Fallback na profil przewoznika carriers['KD'], bo KD:69558 ma tylko 3 probki.
    const kdFallback = getCachedRailTypicalDelay('KD', '69558', '2026-04-07', 8 * 3600 + 600);
    assert.ok(kdFallback);
    assert.equal(kdFallback.typicalDelaySec, 210);
    assert.equal(kdFallback.p90DelaySec, 450);
    assert.equal(kdFallback.sampleCount, 60);

    // 3. Swiezy rail-live-delays.json dziala w getCachedRailLiveDelay oraz connectionTimes.ts.
    const liveTrain = getCachedRailLiveDelay('IC', '8308/9', nowMs);
    assert.ok(liveTrain);
    assert.equal(liveTrain.delaySec, 600);

    // Zbieramy backup z R2 w refreshConnectionTimes dla biezacego dnia (ustawiamy serviceDate na dzis).
    const todayIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw' }).format(new Date(nowMs));
    const todayIcConn: Connection = {
      ...icConn,
      serviceDate: todayIso,
      departureSec: Math.floor((nowMs % 86_400_000) / 1000) + 900,
    };
    const sameDayNow = new Date(nowMs);
    const sameDayDep =
      Number(
        new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Warsaw', hour: '2-digit', hourCycle: 'h23' }).format(
          sameDayNow,
        ),
      ) *
        3600 +
      1800;
    const sameDayConn: Connection = {
      ...todayIcConn,
      departureSec: sameDayDep,
      arrivalSec: sameDayDep + 7200,
      departAt: `${String(Math.floor(sameDayDep / 3600) % 24).padStart(2, '0')}:30`,
      arriveAt: `${String(Math.floor((sameDayDep + 7200) / 3600) % 24).padStart(2, '0')}:30`,
      legs: [
        {
          ...icConn.legs[0],
          departAt: `${String(Math.floor(sameDayDep / 3600) % 24).padStart(2, '0')}:30`,
          arriveAt: `${String(Math.floor((sameDayDep + 7200) / 3600) % 24).padStart(2, '0')}:30`,
          scheduledDepartureSec: sameDayDep,
          scheduledArrivalSec: sameDayDep + 7200,
        },
      ],
    };

    const withLiveBackup = refreshConnectionTimes(sameDayConn, new Map(), sameDayNow);
    assert.equal(withLiveBackup.legs[0].delayConfidence, 'estimated');
    assert.equal(withLiveBackup.legs[0].delaySec, 600);
    assert.equal(withLiveBackup.legs[0].typicalDelaySec, 420);

    // 4. RouteInsights dla kolei: wykres 5h + utrudnienie PDP jako activeAnomaly.
    const railInsights = await getR2RouteInsights(city, icConn);
    assert.ok(railInsights);
    assert.equal(railInsights.ready, true);
    assert.equal(railInsights.focusMode, 'train');
    assert.equal(railInsights.hourlyProfile.length, 5);
    assert.ok(railInsights.activeAnomaly);
    assert.equal(railInsights.activeAnomaly.id, 'pdp-dis-1');
    assert.equal(railInsights.riskLevel, 'high');

    // 5. Przeterminowany rail-live-delays.json (>12 min): brak live backupu, tylko profil historyczny bez przesuwania rozkladu.
    await clearTelemetryAndKv([city]);
    railLiveUpdatedAt = nowMs - 15 * 60_000;
    await ensureDelayTelemetry(city);

    assert.equal(getCachedRailLiveDelay('IC', '8308', nowMs), null);
    const historicalOnly = refreshConnectionTimes(icConn, new Map(), nowDate);
    assert.equal(historicalOnly.legs[0].delayConfidence, 'historical');
    assert.equal(historicalOnly.legs[0].delaySec, 0);
    assert.equal(historicalOnly.legs[0].departAt, '08:15');
    assert.equal(historicalOnly.legs[0].arriveAt, '11:15');
    assert.equal(historicalOnly.legs[0].typicalDelaySec, 420);
    assert.equal(historicalOnly.legs[0].p90DelaySec, 900);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('getStopDepartureBoard oraz fetchBackendDelayHubs korzystaja z fallbacku R2 bez zmiany expectedSec', async () => {
  const city = 'test_board_city';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;
  const nowDate = new Date();
  const dayType = polishDayTypeForDate(nowDate);
  const hour = String(
    Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Warsaw',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(nowDate),
    ) % 24,
  );

  const profiles = {
    schemaVersion: 1,
    city,
    generatedAt: nowDate.toISOString(),
    generatedAtMs: Date.now() - 1_000_000,
    minSamples: 5,
    lines: {
      '4': {
        mode: 'tram',
        buckets: {
          [dayType]: {
            [hour]: [35, 240, 480, 50],
          },
        },
      },
    },
    hubs: {
      dworzec: {
        name: 'Dworzec',
        lat: 51.099,
        lon: 17.036,
        buckets: {
          [dayType]: {
            [hour]: [40, 185, 360],
          },
        },
      },
    },
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) return makeGzipResponse(profiles);
      return new Response('', { status: 404 });
    };

    const hubs = await fetchBackendDelayHubs(city, [17.0, 51.05, 17.1, 51.15]);
    assert.ok(hubs);
    assert.equal(hubs.length, 1);
    assert.equal(hubs[0].typicalDelaySec, 185);

    const store = new LocalGtfsStore();
    store.stops.set('S1', {
      stop_id: 'S1',
      stop_name: 'Dworzec',
      stop_code: '1',
      normalized_name: 'dworzec',
      stop_lat: 51.099,
      stop_lon: 17.036,
    });
    store.stops.set('S2', {
      stop_id: 'S2',
      stop_name: 'Rynek',
      stop_code: '2',
      normalized_name: 'rynek',
      stop_lat: 51.11,
      stop_lon: 17.03,
    });
    store.routes.set('R4', { route_id: 'R4', route_short_name: '4', route_long_name: '', route_type: 0 });
    const trip = {
      trip_id: 'T4',
      route_id: 'R4',
      service_id: 'W',
      trip_headsign: 'Rynek',
      direction_id: 0,
      shape_id: '',
    };
    const dayIndex: DayIndex = {
      stopRoutes: new Map([['S1', new Set(['P4'])]]),
      routeStops: new Map([['R4', ['S1', 'S2']]]),
      routeTrips: new Map([['R4', [trip]]]),
      patterns: new Map([
        [
          'P4',
          {
            patternId: 'P4',
            routeId: 'R4',
            stopSequence: ['S1', 'S2'],
            trips: [trip],
            departures: [[36600], [36900]],
            tripIndices: [[0], [0]],
          },
        ],
      ]),
    };

    const board = getStopDepartureBoard('S1', store, dayIndex, undefined, [], undefined, 36000, city);
    assert.equal(board.length, 1);
    assert.equal(board[0].live, false);
    assert.equal(board[0].expectedSec, 36600);
    assert.equal(board[0].typicalDelayMin, 4);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('getCachedHistoricalLineBucket wybiera profil directions (>=3) i spada na zbiorczy buckets linii', async () => {
  const city = 'test_directions_city';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;

  const profiles = {
    schemaVersion: 1,
    city,
    generatedAt: '2026-04-07T04:00:00Z',
    generatedAtMs: Date.now() - 3_600_000,
    minSamples: 5,
    lines: {
      '145': {
        mode: 'bus',
        buckets: {
          weekday: {
            '14': [40, 200, 390, 42],
          },
        },
        directions: {
          biskupin: {
            name: 'Biskupin',
            buckets: {
              weekday: {
                '14': [4, 320, 540, 62],
              },
            },
          },
          sempolno: {
            name: 'Sępolno',
            buckets: {
              weekday: {
                '14': [2, 90, 140, 10],
              },
            },
          },
        },
      },
    },
    hubs: {},
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) return makeGzipResponse(profiles);
      return new Response('', { status: 404 });
    };

    await ensureDelayTelemetry(city);

    // 1. Kierunek z >=3 probkami (mimo ze <5) wygrywa ze zbiorczym profilem linii.
    const dirHit = getCachedHistoricalLineBucket(city, '145', 'weekday', 14, 'BISKUPIN');
    assert.ok(dirHit);
    assert.equal(dirHit.sampleCount, 4);
    assert.equal(dirHit.typicalDelaySec, 320);
    assert.equal(dirHit.p90DelaySec, 540);

    // 2. Kierunek z <3 probkami spada na zbiorczy bucket linii (40 probek).
    const sparseDirFallback = getCachedHistoricalLineBucket(city, '145', 'weekday', 14, 'Sepolno');
    assert.ok(sparseDirFallback);
    assert.equal(sparseDirFallback.sampleCount, 40);
    assert.equal(sparseDirFallback.typicalDelaySec, 200);

    // 3. Nieznany kierunek lub brak kierunku spada na zbiorczy bucket linii.
    const unknownFallback = getCachedHistoricalLineBucket(city, '145', 'weekday', 14, 'Gaj');
    assert.ok(unknownFallback);
    assert.equal(unknownFallback.sampleCount, 40);
    assert.equal(unknownFallback.typicalDelaySec, 200);

    const agg = getCachedHistoricalLineBucket(city, '145', 'weekday', 14);
    assert.ok(agg);
    assert.equal(agg.sampleCount, 40);
    assert.equal(agg.typicalDelaySec, 200);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('getCachedR2DelayIntel mnozy recommendedTransferBufferSec przez weather.bufferMultiplier z limitem 600 s', async () => {
  const city = 'test_weather_city';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const currentDayType = polishDayTypeForDate(nowDate);
  const currentHour = String(
    Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Warsaw',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(nowDate),
    ) % 24,
  );

  const histPayload = {
    schemaVersion: 1,
    city,
    generatedAt: nowDate.toISOString(),
    generatedAtMs: nowMs - 3_600_000,
    minSamples: 5,
    lines: {
      '4': {
        mode: 'tram',
        buckets: {
          [currentDayType]: {
            [currentHour]: [30, 260, 490, 50], // bazowy bufor 300 s
          },
        },
      },
      '10': {
        mode: 'tram',
        buckets: {
          [currentDayType]: {
            [currentHour]: [25, 180, 300, 35], // bazowy bufor 240 s
          },
        },
      },
    },
    hubs: {},
  };

  let multiplier = 1.25;
  let updatedAtMs = nowMs - 60_000;
  const makeLivePayload = () => ({
    schemaVersion: 1,
    city,
    updatedAtMs,
    ttlSec: 180,
    dayType: currentDayType,
    hour: Number(currentHour),
    activeVehicles: 8,
    weather: {
      tempC: -2,
      condition: 'snow',
      snowfallCm: 3.2,
      bufferMultiplier: multiplier,
      updatedAtMs,
    },
    lines: [
      {
        line: '10',
        mode: 'tram',
        activeVehicles: 3,
        avgDelaySec: 250,
        medianDelaySec: 240,
        p90DelaySec: 360,
        delayedRatio: 0.6,
        trend: 'rising',
        estimatedUntrackedDelaySec: 210,
        estimateConfidence: 0.7,
        recommendedTransferBufferSec: 240,
      },
    ],
    hubs: [],
    anomalies: [],
  });

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) return makeGzipResponse(histPayload);
      if (url.endsWith(`/${city}/live-delays.json`)) return makeJsonResponse(makeLivePayload());
      return new Response('', { status: 404 });
    };

    // 1. Snieg (1.25): linia historyczna 4 -> 375 s, linia live 10 -> 300 s.
    await ensureDelayTelemetry(city);
    const snowIntel = getCachedR2DelayIntel(city, nowDate);
    assert.ok(snowIntel);
    assert.equal(snowIntel.byLine.get('4')?.source, 'r2_history');
    assert.equal(snowIntel.byLine.get('4')?.recommendedTransferBufferSec, 375);
    assert.equal(snowIntel.byLine.get('10')?.source, 'r2_live');
    assert.equal(snowIntel.byLine.get('10')?.recommendedTransferBufferSec, 300);

    // 2. Limit 600 s przy bardzo duzym mnozniku.
    await clearTelemetryAndKv([city]);
    multiplier = 2.5;
    await ensureDelayTelemetry(city);
    const cappedIntel = getCachedR2DelayIntel(city, nowDate);
    assert.ok(cappedIntel);
    assert.equal(cappedIntel.byLine.get('4')?.recommendedTransferBufferSec, 600);
    assert.equal(cappedIntel.byLine.get('10')?.recommendedTransferBufferSec, 600);

    // 3. Przeterminowana Warstwa B: mnoznik nie jest stosowany.
    await clearTelemetryAndKv([city]);
    multiplier = 1.25;
    updatedAtMs = nowMs - 15 * 60_000;
    await ensureDelayTelemetry(city);
    const staleIntel = getCachedR2DelayIntel(city, nowDate);
    assert.ok(staleIntel);
    assert.equal(staleIntel.byLine.get('4')?.recommendedTransferBufferSec, 300);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('getCachedLinePulse: kierunek, prog probek, live i pogoda', async () => {
  const city = 'test_line_pulse';
  await clearTelemetryAndKv([city]);
  const originalFetch = globalThis.fetch;
  const nowMs = Date.now();
  const histPayload = {
    schemaVersion: 1,
    city,
    generatedAt: '2026-04-07T04:00:00Z',
    generatedAtMs: nowMs - 60_000,
    minSamples: 5,
    lines: {
      '10': {
        mode: 'tram',
        buckets: {
          weekday: {
            '8': [10, 120, 240, 20],
            '17': [20, 360, 540, 55],
          },
        },
        directions: {
          biskupin: {
            name: 'Biskupin',
            buckets: {
              weekday: {
                '8': [8, 60, 120, 10],
                '17': [12, 300, 480, 40],
              },
            },
          },
        },
      },
      '99': {
        mode: 'bus',
        buckets: {
          weekday: {
            '8': [10, 60, 120, 10], // tylko 10 probek i 1 godzina -> null
          },
        },
      },
    },
    hubs: {},
  };
  const livePayload = {
    schemaVersion: 1,
    city,
    updatedAtMs: nowMs - 30_000,
    ttlSec: 180,
    dayType: 'weekday',
    hour: 17,
    activeVehicles: 12,
    weather: {
      tempC: 4.2,
      condition: 'rain',
      precipMm: 1.5,
      bufferMultiplier: 1.12,
      updatedAtMs: nowMs - 30_000,
    },
    lines: [
      {
        line: '10',
        mode: 'tram',
        activeVehicles: 4,
        avgDelaySec: 420,
        medianDelaySec: 390,
        p90DelaySec: 600,
        delayedRatio: 0.75,
        trend: 'rising',
        estimatedUntrackedDelaySec: 360,
        estimateConfidence: 0.8,
        recommendedTransferBufferSec: 420,
      },
    ],
    hubs: [],
    anomalies: [],
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) return makeGzipResponse(histPayload);
      if (url.endsWith(`/${city}/live-delays.json`)) return makeJsonResponse(livePayload);
      return new Response('', { status: 404 });
    };
    await ensureDelayTelemetry(city);

    const pulseDir = getCachedLinePulse(city, '10', 'weekday', 'Biskupin', nowMs);
    assert.ok(pulseDir);
    assert.equal(pulseDir.totalSamples, 20);
    assert.equal(pulseDir.populatedHours, 2);
    assert.equal(pulseDir.hours[8 - 5]?.typicalDelaySec, 60);
    assert.equal(pulseDir.hours[17 - 5]?.typicalDelaySec, 300);
    // Wazone onTimePct: 100 - (10*8 + 40*12) / 20 = 100 - 28 = 72
    assert.equal(pulseDir.onTimePct, 72);
    assert.equal(pulseDir.live?.avgDelaySec, 420);
    assert.equal(pulseDir.weather?.condition, 'rain');
    assert.equal(pulseDir.weather?.tempC, 4);

    assert.equal(getCachedLinePulse(city, '99', 'weekday', undefined, nowMs), null);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('getCachedHistoricalDelayHeatmap buduje punkty heatmapy z Warstwy A dla biezacej i sasiedniej godziny', async () => {
  const city = 'test-city-heatmap-layer-a';
  const originalFetch = globalThis.fetch;
  await clearTelemetryAndKv([city]);

  const refDate = new Date('2026-11-18T08:15:00+01:00');
  const dayType = polishDayTypeForDate(refDate);

  const histPayload = {
    schemaVersion: 1,
    city,
    generatedAt: refDate.toISOString(),
    generatedAtMs: refDate.getTime() - 3_600_000,
    minSamples: 5,
    lines: {},
    hubs: {
      'hub-heavy': {
        name: 'Plac Grunwaldzki',
        lat: 51.1114,
        lon: 17.0604,
        buckets: {
          [dayType]: {
            '8': [24, 310, 520],
          },
        },
      },
      'hub-neighbor': {
        name: 'Galeria Dominikanska',
        lat: 51.1082,
        lon: 17.0394,
        buckets: {
          [dayType]: {
            '7': [18, 200, 360],
          },
        },
      },
      'hub-calm': {
        name: 'Spokojna Petla',
        lat: 51.12,
        lon: 17.01,
        buckets: {
          [dayType]: {
            '8': [20, 20, 60],
          },
        },
      },
    },
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) return makeGzipResponse(histPayload);
      return new Response('', { status: 404 });
    };
    await ensureDelayTelemetry(city);

    assert.equal(computeHistoricalDelayHeatWeight(20, 60), 0);
    assert.ok(computeHistoricalDelayHeatWeight(310, 520) > 0.6);

    const points = getCachedHistoricalDelayHeatmap(city, refDate);
    assert.equal(points.length, 2);
    assert.equal(points[0].name, 'Plac Grunwaldzki');
    assert.equal(points[1].name, 'Galeria Dominikanska');
    assert.ok(points[0].weight > points[1].weight);
    assert.ok(points[1].weight >= 0.12);
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([city]);
  }
});

test('getCachedCityDelaySummary preferuje bottlenecks i odrzuca pojedynczą pętlę w fallbacku', async () => {
  const originalFetch = globalThis.fetch;
  const cityA = 'test-bottlenecks-a';
  const cityB = 'test-bottlenecks-b';
  const nowMs = Date.now();
  const refDate = new Date(nowMs);
  await clearTelemetryAndKv([cityA, cityB]);

  const liveWithBottlenecks = {
    schemaVersion: 1,
    city: cityA,
    updatedAtMs: nowMs,
    ttlSec: 180,
    dayType: polishDayTypeForDate(refDate),
    hour: refDate.getHours(),
    activeVehicles: 42,
    lines: [
      {
        line: '4',
        mode: 'tram',
        activeVehicles: 8,
        avgDelaySec: 210,
        medianDelaySec: 180,
        p90DelaySec: 360,
        delayedRatio: 0.4,
        trend: 'rising',
        estimatedUntrackedDelaySec: 180,
        estimateConfidence: 0.8,
        recommendedTransferBufferSec: 240,
      },
      {
        line: '149',
        mode: 'bus',
        activeVehicles: 6,
        avgDelaySec: 150,
        medianDelaySec: 120,
        p90DelaySec: 270,
        delayedRatio: 0.25,
        trend: 'stable',
        estimatedUntrackedDelaySec: 120,
        estimateConfidence: 0.7,
        recommendedTransferBufferSec: 180,
      },
    ],
    hubs: [
      {
        id: 'tyrmanda',
        name: 'Tyrmanda',
        lat: 51.09,
        lon: 16.96,
        avgDelaySec: 1260,
        p90DelaySec: 1260,
        maxDelaySec: 1260,
        vehicleCount: 1,
        delayedCount: 1,
        severity: 'severe',
        topLines: ['149'],
      },
    ],
    anomalies: [],
    bottlenecks: [
      {
        id: 'seg:rondo reagana->pl grunwaldzki',
        label: 'Rondo Reagana \u2192 pl. Grunwaldzki',
        fromStop: 'Rondo Reagana',
        toStop: 'pl. Grunwaldzki',
        lat: 51.111,
        lon: 17.058,
        avgGainSec: 150,
        avgDelaySec: 240,
        affectedVehicles: 3,
        stalledVehicles: 2,
        mode: 'tram',
        cause: 'tram_stall',
        topLines: [{ line: '4', mode: 'tram', avgGainSec: 150 }],
        typicalDelaySec: 60,
        deltaVsTypicalSec: 180,
      },
    ],
  };

  const legacyLiveWithoutBottlenecks = {
    schemaVersion: 1,
    city: cityB,
    updatedAtMs: nowMs,
    ttlSec: 180,
    dayType: polishDayTypeForDate(refDate),
    hour: refDate.getHours(),
    activeVehicles: 20,
    lines: liveWithBottlenecks.lines,
    hubs: [
      {
        id: 'tyrmanda',
        name: 'Tyrmanda',
        lat: 51.09,
        lon: 16.96,
        avgDelaySec: 1260,
        p90DelaySec: 1260,
        maxDelaySec: 1260,
        vehicleCount: 1,
        delayedCount: 1,
        severity: 'severe',
        topLines: ['149'],
      },
      {
        id: 'pl grunwaldzki',
        name: 'pl. Grunwaldzki',
        lat: 51.111,
        lon: 17.06,
        avgDelaySec: 320,
        p90DelaySec: 450,
        maxDelaySec: 540,
        vehicleCount: 4,
        delayedCount: 3,
        severity: 'heavy',
        topLines: ['4', '149'],
        typicalDelaySec: 90,
        deltaVsTypicalSec: 230,
      },
    ],
    anomalies: [],
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${cityA}/live-delays.json`)) {
        return new Response(JSON.stringify(liveWithBottlenecks), { status: 200 });
      }
      if (url.endsWith(`/${cityB}/live-delays.json`)) {
        return new Response(JSON.stringify(legacyLiveWithoutBottlenecks), { status: 200 });
      }
      return new Response('', { status: 404 });
    };

    await ensureDelayTelemetry(cityA);
    const summaryA = getCachedCityDelaySummary(cityA, refDate);
    assert.ok(summaryA);
    assert.equal(summaryA.bottlenecks.length, 1);
    assert.equal(summaryA.bottlenecks[0].isGain, true);
    assert.equal(summaryA.bottlenecks[0].cause, 'tram_stall');
    assert.equal(summaryA.bottlenecks[0].delaySec, 150);
    assert.equal(summaryA.bottlenecks[0].lines[0].mode, 'tram');
    assert.equal(summaryA.lineModes['4'], 'tram');

    await ensureDelayTelemetry(cityB);
    const summaryB = getCachedCityDelaySummary(cityB, refDate);
    assert.ok(summaryB);
    assert.equal(summaryB.bottlenecks.length, 1);
    assert.equal(summaryB.bottlenecks[0].label, 'pl. Grunwaldzki');
    assert.equal(summaryB.bottlenecks[0].isGain, false);
    assert.equal(summaryB.bottlenecks[0].cause, 'above_normal');
    assert.ok(summaryB.bottlenecks.every((item) => item.label !== 'Tyrmanda'));
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetryAndKv([cityA, cityB]);
  }
});
