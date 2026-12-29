import '../scripts/stub-expo.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, strToU8 } from 'fflate';
import {
  ensureDelayTelemetry,
  getCachedHistoricalLineBucket,
  getCachedR2Anomalies,
  getCachedRailDisruptions,
  getCachedRailLiveEntry,
  resetDelayTelemetryForTests,
} from '../src/services/delayTelemetry';
import { resetKilometrApiCircuit } from '../src/services/kilometrApi';
import { journeyCost, runRaptor, selectJourneys } from '../src/services/routing/raptor';
import {
  applyTelemetryToSnapshot,
  buildUncertaintyPenalties,
  emptyRoutingSnapshot,
} from '../src/services/routing/reliability';
import { LocalGtfsStore, type DayIndex } from '../src/services/routing/store';
import type { RawJourney } from '../src/services/routing/types';
import { kvRemove } from '../src/services/storage';

async function clearTelemetry(cityIds: string[] = []): Promise<void> {
  resetDelayTelemetryForTests();
  resetKilometrApiCircuit();
  await kvRemove('kilometr:rail_delay_profiles:v1');
  for (const city of cityIds) {
    await kvRemove(`kilometr:delay_profiles:v1:${city}`);
  }
}

function makeGzipResponse(payload: unknown): Response {
  return new Response(gzipSync(strToU8(JSON.stringify(payload))), {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream', ETag: '"test-v1"' },
  });
}

function makeJsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface LineSpec {
  routeId: string;
  shortName: string;
  longName?: string;
  routeType: number;
  stops: string[];
  trips: Array<{ id: string; times: number[] }>;
}

function buildTestNetwork(
  stopNames: Record<string, string>,
  lines: LineSpec[],
): { store: LocalGtfsStore; index: DayIndex } {
  const store = new LocalGtfsStore();
  let coordIdx = 0;
  for (const [stopId, stopName] of Object.entries(stopNames)) {
    store.stops.set(stopId, {
      stop_id: stopId,
      stop_code: stopId,
      stop_name: stopName,
      stop_lat: 51.1 + coordIdx * 0.01,
      stop_lon: 17.0 + coordIdx * 0.01,
      normalized_name: stopName.toLowerCase(),
    });
    coordIdx += 1;
  }

  const index: DayIndex = {
    stopRoutes: new Map(),
    routeStops: new Map(),
    routeTrips: new Map(),
    patterns: new Map(),
  };

  for (const line of lines) {
    store.routes.set(line.routeId, {
      route_id: line.routeId,
      route_short_name: line.shortName,
      route_long_name: line.longName ?? '',
      route_type: line.routeType,
    });

    const gtfsTrips = line.trips.map((tr) => {
      const trip = {
        trip_id: tr.id,
        route_id: line.routeId,
        service_id: 'svc',
        trip_headsign: stopNames[line.stops[line.stops.length - 1]] ?? '',
        direction_id: 0,
        shape_id: '',
      };
      store.trips.set(tr.id, trip);
      store.stopTimes.set(
        tr.id,
        line.stops.map((stopId, idx) => ({
          trip_id: tr.id,
          stop_id: stopId,
          stop_sequence: idx + 1,
          arrival_sec: tr.times[idx],
          departure_sec: tr.times[idx],
        })),
      );
      return trip;
    });

    const pid = line.routeId;
    index.patterns.set(pid, {
      patternId: pid,
      routeId: line.routeId,
      stopSequence: line.stops,
      trips: gtfsTrips,
      departures: line.stops.map((_, sIdx) => line.trips.map((tr) => tr.times[sIdx])),
      tripIndices: line.stops.map(() => line.trips.map((_, i) => i)),
    });
    index.routeStops.set(pid, line.stops);
    index.routeTrips.set(pid, gtfsTrips);
    for (const stopId of line.stops) {
      let set = index.stopRoutes.get(stopId);
      if (!set) {
        set = new Set();
        index.stopRoutes.set(stopId, set);
      }
      set.add(pid);
    }
  }

  return { store, index };
}

test('planowanie na jutro 08:00 (dzien roboczy vs swieto 1.01) chroni przesiadki z Warstwy A bez przesuwania odjazdu', async () => {
  const city = 'test_raptor_tomorrow';
  await clearTelemetry([city]);
  const originalFetch = globalThis.fetch;

  const cityProfiles = {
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
            // [sampleCount, typicalDelaySec, p90DelaySec, lateRatePct]
            '8': [60, 260, 540, 58],
          },
          sunday: {
            '8': [40, 25, 80, 4],
          },
        },
      },
    },
    hubs: {},
  };

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/delay-profiles.json.gz`)) {
        return makeGzipResponse(cityProfiles);
      }
      if (url.endsWith(`/${city}/live-delays.json`)) {
        return makeJsonResponse({
          schemaVersion: 1,
          city,
          updatedAtMs: 0,
          ttlSec: 180,
          dayType: 'weekday',
          hour: 8,
          activeVehicles: 0,
          lines: [],
          hubs: [],
          anomalies: [],
        });
      }
      return new Response('', { status: 404 });
    };

    const changed = await ensureDelayTelemetry(city);
    assert.equal(changed, true);

    const wdBucket = getCachedHistoricalLineBucket(city, '145', 'weekday', 8);
    assert(wdBucket);
    assert.equal(wdBucket.typicalDelaySec, 260);
    assert.equal(wdBucket.p90DelaySec, 540);
    assert.equal(wdBucket.recommendedTransferBufferSec, 300);

    const t0 = 8 * 3600;
    const { store, index } = buildTestNetwork(
      { A: 'Start', X: 'Przesiadka', D: 'Cel' },
      [
        {
          routeId: 'R145',
          shortName: '145',
          routeType: 3,
          stops: ['A', 'X'],
          trips: [{ id: '145_0', times: [t0, t0 + 600] }],
        },
        {
          routeId: 'R146',
          shortName: '146',
          routeType: 3,
          stops: ['X', 'D'],
          trips: [
            // Krucha 2-minutowa przesiadka (08:12) i bezpieczna 7-minutowa (08:17).
            { id: '146_0', times: [t0 + 720, t0 + 1200] },
            { id: '146_1', times: [t0 + 1020, t0 + 1500] },
          ],
        },
      ],
    );

    const origins = [{ stopId: 'A', walkSec: 0, walkM: 0 }];
    const destinations = [{ stopId: 'D', walkSec: 0, walkM: 0 }];

    // Jutro w dzien roboczy (sroda 2026-04-08): Warstwa A dodaje bufor 300 s bez zmiany rozkladu.
    const weekdaySnap = applyTelemetryToSnapshot(emptyRoutingSnapshot(), index, store, {
      cityId: city,
      targetIsoDate: '2026-04-08',
      dayOffsetSec: 86400,
    });
    assert.equal(weekdaySnap.delays.has('145_0'), false);
    assert.equal(weekdaySnap.confidence.get('145_0'), 'historical');
    assert.equal(weekdaySnap.typicalDelays.get('145_0'), 260);
    assert.equal(weekdaySnap.p90Delays.get('145_0'), 540);
    assert.equal(weekdaySnap.transferBuffers.get('145_0'), 300);
    assert((weekdaySnap.tripPenalties.get('145_0') ?? 0) > 120);

    const weekdayJourneys = runRaptor(store, origins, destinations, t0, {
      dayIndex: index,
      minTransferSec: 120,
      maxTransfers: 1,
      windowSec: 1800,
      tripDelays: weekdaySnap.delays,
      transferBuffers: weekdaySnap.transferBuffers,
      tripPenalties: weekdaySnap.tripPenalties,
    });
    assert(weekdayJourneys.length > 0);
    // RAPTOR musi ominac kruchy kurs 146_0 i wybrac bezpieczny 146_1 bez przesuwania 145_0.
    assert(weekdayJourneys.every((j) => j.segments.some((s) => s.tripId === '146_1')));
    assert(weekdayJourneys.every((j) => !j.segments.some((s) => s.tripId === '146_0')));
    const firstLeg = weekdayJourneys[0].segments.find((s) => s.tripId === '145_0');
    assert.equal(firstLeg?.departSec, t0);
    assert.equal(firstLeg?.arriveSec, t0 + 600);

    // 1 stycznia (Nowy Rok = swieto -> 'sunday'): brak korkow, RAPTOR lapie szybki kurs 146_0.
    const holidaySnap = applyTelemetryToSnapshot(emptyRoutingSnapshot(), index, store, {
      cityId: city,
      targetIsoDate: '2026-01-01',
      dayOffsetSec: 86400,
    });
    assert.equal(holidaySnap.transferBuffers.has('145_0'), false);
    assert.equal(holidaySnap.confidence.has('145_0'), false);

    const holidayJourneys = runRaptor(store, origins, destinations, t0, {
      dayIndex: index,
      minTransferSec: 120,
      maxTransfers: 1,
      windowSec: 1800,
      tripDelays: holidaySnap.delays,
      transferBuffers: holidaySnap.transferBuffers,
      tripPenalties: holidaySnap.tripPenalties,
    });
    assert(holidayJourneys.some((j) => j.segments.some((s) => s.tripId === '146_0')));
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetry([city]);
  }
});

test('aktywna anomalia tram_stall (blocking) zachowuje niezawodna alternatywe i degraduje tramwaj do ostatecznosci', async () => {
  const city = 'test_raptor_stall';
  await clearTelemetry([city]);
  const originalFetch = globalThis.fetch;
  const nowMs = Date.now();

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/${city}/live-delays.json`)) {
        return makeJsonResponse({
          schemaVersion: 1,
          city,
          updatedAtMs: nowMs - 30_000,
          ttlSec: 180,
          dayType: 'weekday',
          hour: 8,
          activeVehicles: 4,
          lines: [],
          hubs: [],
          anomalies: [
            {
              id: 'stall-4',
              city,
              kind: 'tram_stall',
              severity: 'blocking',
              mode: 'tram',
              locationName: 'Plac Grunwaldzki',
              lat: 51.11,
              lon: 17.06,
              lines: ['4'],
              stalledVehicles: 3,
              affectedVehicles: 3,
              avgDelaySec: 600,
              maxDelaySec: 780,
              detectedAtMs: nowMs - 600_000,
              updatedAtMs: nowMs - 30_000,
              durationSec: 570,
            },
          ],
        });
      }
      return new Response('', { status: 404 });
    };

    await ensureDelayTelemetry(city);
    const anomalies = getCachedR2Anomalies(city, nowMs);
    assert.equal(anomalies.length, 1);
    assert.equal(anomalies[0].severity, 'blocking');

    const t0 = 8 * 3600;
    const { store, index } = buildTestNetwork(
      { A: 'Start', D: 'Cel' },
      [
        {
          routeId: 'R4',
          shortName: '4',
          routeType: 0,
          stops: ['A', 'D'],
          // Tramwaj 4 rozkladowo szybszy o 2 minuty.
          trips: [{ id: '4_0', times: [t0, t0 + 600] }],
        },
        {
          routeId: 'R125',
          shortName: '125',
          routeType: 3,
          stops: ['A', 'D'],
          // Stabilny autobus o 2 minuty dluzszy.
          trips: [{ id: '125_0', times: [t0, t0 + 720] }],
        },
      ],
    );

    const snap = applyTelemetryToSnapshot(emptyRoutingSnapshot(), index, store, {
      cityId: city,
      targetIsoDate: '2026-04-07',
      dayOffsetSec: 0,
      nowMs,
    });
    assert.equal(snap.tripPenalties.get('4_0'), 600);
    assert.equal(snap.transferBuffers.get('4_0'), 360);
    assert.equal(snap.tripPenalties.has('125_0'), false);

    const origins = [{ stopId: 'A', walkSec: 0, walkM: 0 }];
    const destinations = [{ stopId: 'D', walkSec: 0, walkM: 0 }];
    const journeys = runRaptor(store, origins, destinations, t0, {
      dayIndex: index,
      maxTransfers: 0,
      windowSec: 1800,
      transferBuffers: snap.transferBuffers,
      tripPenalties: snap.tripPenalties,
    });

    // Zaktualizowany WASM nie przycina autobusu 125_0 mimo 2 min pozniejszego przyjazdu.
    assert(journeys.some((j) => j.segments.some((s) => s.tripId === '125_0')));

    const ranked = selectJourneys(journeys, t0, {
      uncertaintyPenalty: snap.tripPenalties,
      p90Delays: snap.p90Delays,
    });
    assert(ranked.length > 0);
    assert(ranked[0].segments.some((s) => s.tripId === '125_0'));

    // Gdy nie ma alternatywy, zablokowany tramwaj 4 nadal pozostaje dostepny jako ostatecznosc.
    const onlyTram = buildTestNetwork(
      { A: 'Start', D: 'Cel' },
      [
        {
          routeId: 'R4_ONLY',
          shortName: '4',
          routeType: 0,
          stops: ['A', 'D'],
          trips: [{ id: '4_only', times: [t0, t0 + 600] }],
        },
      ],
    );
    const onlyTramSnap = applyTelemetryToSnapshot(
      emptyRoutingSnapshot(),
      onlyTram.index,
      onlyTram.store,
      {
        cityId: city,
        targetIsoDate: '2026-04-07',
        dayOffsetSec: 0,
        nowMs,
      },
    );
    const fallbackJourneys = runRaptor(onlyTram.store, origins, destinations, t0, {
      dayIndex: onlyTram.index,
      maxTransfers: 0,
      windowSec: 1800,
      transferBuffers: onlyTramSnap.transferBuffers,
      tripPenalties: onlyTramSnap.tripPenalties,
    });
    assert.equal(fallbackJourneys.length, 1);
    assert(fallbackJourneys[0].segments.some((s) => s.tripId === '4_only'));
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetry([city]);
  }
});

test('odwolany pociag z rail-live-delays trafia do blockedTripIds i RAPTOR wybiera nastepny kursujacy pociag', async () => {
  await clearTelemetry();
  const originalFetch = globalThis.fetch;
  const nowMs = Date.now();

  try {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/polska/rail-live-delays.json')) {
        return makeJsonResponse({
          schemaVersion: 1,
          updatedAtMs: nowMs - 20_000,
          ttlSec: 180,
          dayType: 'weekday',
          hour: 8,
          source: 'pdp',
          activeTrains: 2,
          carriers: [],
          trains: {
            'IC:1610': {
              agency: 'IC',
              number: '1610',
              delaySec: 0,
              cancelled: true,
              detour: false,
            },
            'IC:1612': {
              agency: 'IC',
              number: '1612',
              delaySec: 240,
              cancelled: false,
              detour: false,
            },
          },
          disruptions: [
            {
              id: 'pdp-1',
              title: 'Utrudnienia na odcinku',
              severity: 'major',
              carriers: ['PR'],
              stations: ['Poznan Glowny'],
            },
          ],
        });
      }
      return new Response('', { status: 404 });
    };

    await ensureDelayTelemetry('');
    assert.equal(getCachedRailLiveEntry('IC', '1610', nowMs)?.cancelled, true);
    assert.equal(getCachedRailLiveEntry('IC', '1612', nowMs)?.delaySec, 240);
    assert.equal(getCachedRailDisruptions(nowMs).length, 1);

    const t0 = 8 * 3600;
    const { store, index } = buildTestNetwork(
      { WRO: 'Wroclaw Glowny', POZ: 'Poznan Glowny' },
      [
        {
          routeId: 'pl:IC:1610',
          shortName: 'IC 1610',
          longName: 'PKP Intercity',
          routeType: 2,
          stops: ['WRO', 'POZ'],
          trips: [{ id: 'pl:IC:1610', times: [t0, t0 + 7200] }],
        },
        {
          routeId: 'pl:IC:1612',
          shortName: 'IC 1612',
          longName: 'PKP Intercity',
          routeType: 2,
          stops: ['WRO', 'POZ'],
          trips: [{ id: 'pl:IC:1612', times: [t0 + 1800, t0 + 9000] }],
        },
      ],
    );

    const snap = applyTelemetryToSnapshot(emptyRoutingSnapshot(), index, store, {
      cityId: 'polska',
      targetIsoDate: '2026-04-07',
      dayOffsetSec: 0,
      nowMs,
    });
    assert.equal(snap.blockedTripIds.has('pl:IC:1610'), true);
    assert.equal(snap.blockedTripIds.has('pl:IC:1612'), false);
    assert.equal(snap.delays.get('pl:IC:1612'), 240);
    assert.equal(snap.confidence.get('pl:IC:1612'), 'estimated');
    // Stacja Poznan Glowny jest objeta utrudnieniem major -> dokladana kara i bufor.
    assert((snap.tripPenalties.get('pl:IC:1612') ?? 0) >= 360);
    assert((snap.transferBuffers.get('pl:IC:1612') ?? 0) >= 240);

    const origins = [{ stopId: 'WRO', walkSec: 0, walkM: 0 }];
    const destinations = [{ stopId: 'POZ', walkSec: 0, walkM: 0 }];
    const journeys = runRaptor(store, origins, destinations, t0, {
      dayIndex: index,
      maxTransfers: 0,
      windowSec: 3600,
      tripDelays: snap.delays,
      transferBuffers: snap.transferBuffers,
      blockedTripIds: snap.blockedTripIds,
      tripPenalties: snap.tripPenalties,
    });
    assert.equal(journeys.length, 1);
    assert(journeys[0].segments.some((s) => s.tripId === 'pl:IC:1612'));
    assert(!journeys[0].segments.some((s) => s.tripId === 'pl:IC:1610'));
    assert.equal(journeys[0].arrivalSec, t0 + 9000 + 240);

    // Tryb arriveBy rowniez nigdy nie proponuje odwolanego pociagu.
    const arriveJourneys = runRaptor(store, origins, destinations, t0 + 9600, {
      dayIndex: index,
      maxTransfers: 0,
      windowSec: 3600,
      arriveBy: true,
      tripDelays: snap.delays,
      transferBuffers: snap.transferBuffers,
      blockedTripIds: snap.blockedTripIds,
      tripPenalties: snap.tripPenalties,
    });
    assert.equal(arriveJourneys.length, 1);
    assert(arriveJourneys[0].segments.some((s) => s.tripId === 'pl:IC:1612'));
  } finally {
    globalThis.fetch = originalFetch;
    await clearTelemetry();
  }
});

test('proporcjonalna kara w journeyCost z p90Delays faworyzuje stabilna przesiadke i skaluje arriveBy', () => {
  const t0 = 8 * 3600;
  // Wariant A: szybszy o 2 min, ale po autobusie z p90 = +10 min i zapasem tylko 3 min.
  const riskyTransfer: RawJourney = {
    departureSec: t0,
    arrivalSec: t0 + 1380,
    transfers: 1,
    segments: [
      {
        type: 'transit',
        tripId: 'bad_bus',
        routeId: 'R_BAD',
        line: '145',
        mode: 'bus',
        direction: 'X',
        fromStopId: 'A',
        fromStopName: 'A',
        toStopId: 'X',
        toStopName: 'X',
        departSec: t0,
        arriveSec: t0 + 600,
        stopsCount: 4,
      },
      {
        type: 'transit',
        tripId: 'conn_1',
        routeId: 'R_CONN1',
        line: '4',
        mode: 'tram',
        direction: 'D',
        fromStopId: 'X',
        fromStopName: 'X',
        toStopId: 'D',
        toStopName: 'D',
        departSec: t0 + 780,
        arriveSec: t0 + 1380,
        stopsCount: 5,
      },
    ],
  };

  // Wariant B: o 2 min pozniejszy przyjazd, ale po stabilnym tramwaju bez wysokiego p90.
  const stableTransfer: RawJourney = {
    departureSec: t0,
    arrivalSec: t0 + 1500,
    transfers: 1,
    segments: [
      {
        type: 'transit',
        tripId: 'good_tram',
        routeId: 'R_GOOD',
        line: '10',
        mode: 'tram',
        direction: 'X',
        fromStopId: 'A',
        fromStopName: 'A',
        toStopId: 'X',
        toStopName: 'X',
        departSec: t0,
        arriveSec: t0 + 720,
        stopsCount: 4,
      },
      {
        type: 'transit',
        tripId: 'conn_2',
        routeId: 'R_CONN2',
        line: '4',
        mode: 'tram',
        direction: 'D',
        fromStopId: 'X',
        fromStopName: 'X',
        toStopId: 'D',
        toStopName: 'D',
        departSec: t0 + 900,
        arriveSec: t0 + 1500,
        stopsCount: 5,
      },
    ],
  };

  // Bez p90Delays szybszy wariant A wygrywa.
  assert(journeyCost(riskyTransfer, t0) < journeyCost(stableTransfer, t0));

  // Z p90 = 600 s na feederze bad_bus efektywny zapas spada o 300 s i wariant B wygrywa.
  const p90Delays = new Map([['bad_bus', 600]]);
  assert(
    journeyCost(stableTransfer, t0, { p90Delays }) <
      journeyCost(riskyTransfer, t0, { p90Delays }),
  );
  const ranked = selectJourneys([riskyTransfer, stableTransfer], t0, { p90Delays });
  assert.equal(ranked[0].segments[0].tripId, 'good_tram');

  // Sprawdzenie buildUncertaintyPenalties: legacy buffer 180 -> 120, arriveBy wzmacnia 1.25x.
  const snap = emptyRoutingSnapshot();
  snap.transferBuffers.set('legacy_peer', 180);
  snap.typicalDelays.set('hist_bus', 240);
  snap.p90Delays.set('hist_bus', 480);

  const penNormal = buildUncertaintyPenalties(snap, false);
  const penArrive = buildUncertaintyPenalties(snap, true);
  assert.equal(penNormal.get('legacy_peer'), 120);
  assert.equal(penNormal.get('hist_bus'), 168);
  assert.equal(penArrive.get('hist_bus'), 210);
});
