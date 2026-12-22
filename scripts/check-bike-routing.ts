import assert from 'node:assert/strict';
import {
  formatBikeStationName,
  formatMevoStationName,
  MEVO_BRAND,
  parseNextbikePayload,
  resolveNextbikeBrand,
  type BikeStation,
} from '../src/services/bikeShare';
import {
  attachFirstMileBikeLegs,
  attachLastMileBikeLegs,
  BIKE_DROPOFF_OVERHEAD_SEC,
  BIKE_PICKUP_OVERHEAD_SEC,
  buildDirectBikeConnection,
  buildFirstMileBikeOrigins,
  buildLastMileBikeDestinations,
  DEFAULT_MAX_BIKE_M,
  estimateBikeRideMetrics,
  findAccessPlanForConnection,
  findEgressPlanForConnection,
  isMultimodalWorthShowing,
  selectDiverseHubCandidates,
} from '../src/services/routing/bikeRouting';
import { analyzeConnection } from '../src/components/connectionInsights';
import { resolveLineBadgeIdentity } from '../src/services/lineIdentity';
import { formatBikeDistance, SETTINGS_LIMITS } from '../src/services/settings';
import { createSharedConnection, decodeSharedConnection, encodeSharedConnection } from '../src/sharing/connection';
import type { Connection } from '../src/types/models';
import type { DayIndex, LocalGtfsStore } from '../src/services/routing/store';

// 1. Autentyczne polskie marki Nextbike i kolory
{
  const wrm = resolveNextbikeBrand('pl', 'WRM nextbike Poland');
  assert.equal(wrm.shortName, 'WRM');
  assert.equal(wrm.fullName, 'Wrocławski Rower Miejski');

  const metro = resolveNextbikeBrand('zz', 'METROROWER');
  assert.equal(metro.shortName, 'Metrorower');
  assert.equal(metro.fullName, 'Metrorower');

  const vet = resolveNextbikeBrand('vw', 'VETURILO 3.0');
  assert.equal(vet.shortName, 'Veturilo');
  assert.equal(vet.fullName, 'Veturilo');

  const lrp = resolveNextbikeBrand('lp', 'Łódzki Rower Publiczny');
  assert.equal(lrp.shortName, 'ŁRP');
  assert.equal(lrp.fullName, 'Łódzki Rower Publiczny');

  assert.equal(formatBikeStationName('27202', metro, 27202), 'Metrorower #27202');
  assert.equal(formatBikeStationName('Rynek', wrm, 15003), 'Rynek');
  assert.equal(formatMevoStationName('SOP033', 'Polna 66/68, 81-740 Sopot'), 'Polna 66/68');
}

// 2. Parsowanie payloadu Nextbike: 3G rack_locks vs 4G O-lock, wolne rowery, ignorowanie floating bike i maintenance
{
  const stations = parseNextbikePayload({
    countries: [
      {
        country: 'PL',
        domain: 'zz',
        name: 'METROROWER',
        cities: [
          {
            places: [
              {
                uid: 101,
                number: 27202,
                name: '27202',
                lat: 50.2608,
                lng: 19.0216,
                spot: true,
                bike: false,
                maintenance: false,
                active_place: 1,
                bikes: 8,
                bikes_available_to_rent: 6,
                bike_racks: 5,
                free_racks: 0,
                rack_locks: false,
              },
              {
                uid: 102,
                number: 27203,
                name: 'BIKE 584002',
                lat: 50.261,
                lng: 19.022,
                spot: false,
                bike: true,
                bikes: 1,
                bikes_available_to_rent: 1,
              },
              {
                uid: 103,
                number: 27204,
                name: '27204',
                lat: 50.262,
                lng: 19.023,
                spot: true,
                bike: false,
                maintenance: true,
                bikes: 5,
                bikes_available_to_rent: 5,
              },
            ],
          },
        ],
      },
      {
        country: 'PL',
        domain: 'pl',
        name: 'WRM nextbike Poland',
        cities: [
          {
            places: [
              {
                uid: 201,
                number: 15001,
                name: 'Plac Dominikański',
                lat: 51.108,
                lng: 17.0395,
                spot: true,
                bike: false,
                bikes: 5,
                bikes_available_to_rent: 4,
                bike_racks: 16,
                free_racks: 0,
                rack_locks: true,
              },
            ],
          },
        ],
      },
    ],
  });

  assert.equal(stations.length, 2);
  const metroSt = stations.find((s) => s.systemId === 'nextbike:zz')!;
  assert.equal(metroSt.name, 'Metrorower #27202');
  assert.equal(metroSt.bikesAvailable, 6);
  assert.equal(metroSt.rackLocks, false);
  assert.equal(metroSt.canReturn, true, '4G stacja O-lock przyjmuje zwrot mimo free_racks=0');

  const wrmDocked = stations.find((s) => s.systemId === 'nextbike:pl')!;
  assert.equal(wrmDocked.name, 'Plac Dominikański');
  assert.equal(wrmDocked.rackLocks, true);
  assert.equal(wrmDocked.canReturn, false, '3G stacja z elektrozamkiem nie przyjmie zwrotu przy free_racks=0');
}

// 3. Bezpośredni przejazd rowerem: rozsądne czasy, ta sama sieć, limit maxBikeM
{
  const wrm = resolveNextbikeBrand('pl');
  const stations: BikeStation[] = [
    {
      id: 'nextbike:pl:1',
      systemId: wrm.systemId,
      brand: wrm,
      name: 'Rynek',
      lat: 51.1098,
      lon: 17.0302,
      bikesAvailable: 5,
      freeRacks: 9,
      totalRacks: 16,
      rackLocks: false,
      isRenting: true,
      canReturn: true,
    },
    {
      id: 'nextbike:pl:2',
      systemId: wrm.systemId,
      brand: wrm,
      name: 'Plac Grunwaldzki (Rondo)',
      lat: 51.1114,
      lon: 17.0604,
      bikesAvailable: 3,
      freeRacks: 7,
      totalRacks: 12,
      rackLocks: false,
      isRenting: true,
      canReturn: true,
    },
    {
      // Stacja ok. 6.0 km w linii prostej (~7.5 km drogą).
      id: 'nextbike:pl:far',
      systemId: wrm.systemId,
      brand: wrm,
      name: 'Psie Pole',
      lat: 51.1638,
      lon: 17.0302,
      bikesAvailable: 4,
      freeRacks: 8,
      totalRacks: 12,
      rackLocks: false,
      isRenting: true,
      canReturn: true,
    },
    {
      // Stacja innej sieci w tym samym punkcie docelowym: nie wolno mieszać sieci.
      id: 'mevo:99',
      systemId: MEVO_BRAND.systemId,
      brand: MEVO_BRAND,
      name: 'Obca stacja',
      lat: 51.1114,
      lon: 17.0604,
      bikesAvailable: 4,
      freeRacks: 10,
      totalRacks: 10,
      rackLocks: false,
      isRenting: true,
      canReturn: true,
    },
  ];

  const baseOptions = {
    fromTitle: 'Rynek',
    fromLat: 51.1097,
    fromLon: 17.0315,
    toTitle: 'Politechnika',
    toLat: 51.1112,
    toLon: 17.0612,
  };

  assert.equal(DEFAULT_MAX_BIKE_M, 5000);
  assert.equal(SETTINGS_LIMITS.maxBikeM.min, 1000);
  assert.equal(SETTINGS_LIMITS.maxBikeM.max, 12000);
  assert.equal(formatBikeDistance(5000), '5 km (~23 min)');

  const conn = buildDirectBikeConnection(baseOptions, stations, 10 * 3600, false, 10 * 3600, 1.34, 800, '2026-06-01');
  assert.ok(conn, 'Powinna powstać bezpośrednia trasa WRM na dystansie ~2.1 km');
  assert.equal(conn.transfers, 0);
  const bikeLeg = conn.legs.find((l) => l.mode === 'bike');
  assert.ok(bikeLeg);
  assert.equal(bikeLeg.line, 'WRM');
  assert.equal(bikeLeg.bikeSystemName, 'Wrocławski Rower Miejski');
  assert.equal(bikeLeg.bikeSystemColor, wrm.color);
  assert.equal(bikeLeg.bikeAvailable, 5);
  assert.equal(bikeLeg.bikeFreeRacks, 7);

  // Realistyczny czas: ~2.1 km w linii prostej -> ~2.6 km drogą @ 13.3 km/h ≈ 12 min + 2.5 min wypożyczenie/zwrot + spacer
  assert.ok(conn.durationMin >= 13 && conn.durationMin <= 22, `Oczekiwano spokojnego czasu 13-22 min, jest ${conn.durationMin}`);

  // Limit maxBikeM odcina trasę ~2.6 km drogą przy limicie 2 km.
  const clippedDirect = buildDirectBikeConnection(baseOptions, stations, 10 * 3600, false, 10 * 3600, 1.34, 800, '2026-06-01', 2000);
  assert.equal(clippedDirect, null, 'Trasa ~2.6 km drogą musi odpaść przy limicie 2 km');

  // Trasa ~6 km w linii prostej (~7.5 km drogą) odpada przy domyślnym limicie 5 km, a przechodzi przy 10 km.
  const farOptions = {
    fromTitle: 'Rynek',
    fromLat: 51.1097,
    fromLon: 17.0302,
    toTitle: 'Psie Pole',
    toLat: 51.1638,
    toLon: 17.0302,
  };
  assert.equal(buildDirectBikeConnection(farOptions, stations, 10 * 3600, false, 10 * 3600, 1.34, 800, '2026-06-01', 5000), null);
  assert.ok(buildDirectBikeConnection(farOptions, stations, 10 * 3600, false, 10 * 3600, 1.34, 800, '2026-06-01', 10000));

  // Sprawdzenie trybu arriveBy
  const arrConn = buildDirectBikeConnection(baseOptions, stations, 10 * 3600 + 30 * 60, true, 10 * 3600, 1.34, 800, '2026-06-01');
  assert.ok(arrConn);
  assert.equal(arrConn.arrivalSec, 10 * 3600 + 30 * 60);

  // Zbyt krótki dystans (< 550 m) nie proponuje roweru
  const tooShort = buildDirectBikeConnection(
    { ...baseOptions, toLat: 51.1105, toLon: 17.033 },
    stations,
    10 * 3600,
    false,
    10 * 3600,
    1.34,
    800,
  );
  assert.equal(tooShort, null);

  // Metryki jazdy zawierają realistyczny narzut i rozsądne tempo
  const { roadM, rideSec } = estimateBikeRideMetrics(2000);
  assert.equal(roadM, 2500);
  assert.ok(rideSec + BIKE_PICKUP_OVERHEAD_SEC + BIKE_DROPOFF_OVERHEAD_SEC >= 800);

  // Identyfikacja koloru pigułki zachowuje autentyczny kolor marki
  const badge = resolveLineBadgeIdentity({
    mode: 'bike',
    line: bikeLeg.line,
    bikeColorOverride: bikeLeg.bikeSystemColor,
  });
  assert.equal(badge.bg, wrm.color);
  assert.equal(badge.normalizedLine, 'WRM');

  // Udostępnianie binarne obsługuje tryb 'bike' (slot 7 w 3-bitowym nagłówku)
  const shared = createSharedConnection(conn, 'wroclaw', new Date('2026-06-01T10:00:00Z'));
  const encoded = encodeSharedConnection(shared);
  const decoded = decodeSharedConnection(encoded);
  assert.ok(decoded);
  assert.ok(decoded.legs.some((l) => l.mode === 'bike' && l.line === 'WRM'));
}

// 4. Przesiadki rower + komunikacja: pasma odległości, limit maxBikeM, fallback walk_out / arriveBy i filtracja
{
  const wrm = resolveNextbikeBrand('pl');
  const originLat = 51.1;
  const originLon = 17.0;
  const degPerKmLon = 1 / 69.8; // przy ~51.1° N
  const makeStation = (id: string, name: string, kmEast: number, kmNorth = 0): BikeStation => ({
    id,
    systemId: wrm.systemId,
    brand: wrm,
    name,
    lat: originLat + kmNorth / 111.32,
    lon: originLon + kmEast * degPerKmLon,
    bikesAvailable: 5,
    freeRacks: 6,
    totalRacks: 12,
    rackLocks: false,
    isRenting: true,
    canReturn: true,
  });

  // Start na 0 km, cel na 7 km. Węzły na 0.9 km (bliski), 2.1 km (środkowy) i cały klaster na 3.5-3.9 km.
  const stations: BikeStation[] = [
    makeStation('st-start', 'Start', 0.1),
    makeStation('st-near', 'Bliski węzeł', 1.0),
    makeStation('st-mid', 'Środkowy węzeł', 2.2),
    ...Array.from({ length: 12 }, (_, i) =>
      makeStation(`st-far-${i}`, `Daleki ${i}`, 3.5 + i * 0.03, (i % 3) * 0.05),
    ),
    makeStation('st-too-far', 'Za limitem', 4.6),
    makeStation('st-dest', 'Cel', 6.9),
  ];

  const stops = stations.map((st, idx) => ({
    stop_id: `STOP_${idx}`,
    stop_name: `Przystanek ${st.name}`,
    stop_lat: st.lat,
    stop_lon: st.lon + 0.0005, // ~35 m od stacji
  }));

  const fakeStore = {
    findNearestStops(lat: number, lon: number, maxDistM: number, limit: number) {
      const cosLat = Math.cos((lat * Math.PI) / 180);
      return stops
        .map((stop) => ({
          stop,
          distanceM: Math.hypot((stop.stop_lat - lat) * 111320, (stop.stop_lon - lon) * 111320 * cosLat),
        }))
        .filter((e) => e.distanceM <= maxDistM)
        .sort((a, b) => a.distanceM - b.distanceM)
        .slice(0, limit);
    },
  } as unknown as LocalGtfsStore;

  const stopRoutes = new Map<string, Set<string>>();
  // Bliski węzeł (STOP_1) obsługuje wiele linii.
  stopRoutes.set('STOP_1', new Set(['L1', 'L2', 'L3', 'L4', 'L5', 'L6']));
  const fakeDayIndex = { stopRoutes } as unknown as DayIndex;

  const hubs = selectDiverseHubCandidates(
    [{ station: stations[0], walkM: 100, walkSec: 90 }],
    originLat,
    originLon + 7 * degPerKmLon,
    stations,
    7000,
    5000,
    'dropoff',
    fakeStore,
    fakeDayIndex,
    6,
  );
  assert.ok(hubs.some((h) => h.station.id === 'st-near'), 'Wybór hubów musi obejmować bliski węzeł przesiadkowy');
  assert.ok(hubs.some((h) => h.station.id === 'st-mid'), 'Wybór hubów musi obejmować środkowe pasmo odległości');
  assert.ok(hubs.some((h) => h.station.id.startsWith('st-far-')), 'Wybór hubów musi obejmować dalsze pasmo odległości');
  assert.ok(!hubs.some((h) => h.station.id === 'st-too-far'), 'Stacja ponad limitem roadM <= 5 km musi zostać odrzucona');
  assert.ok(hubs.every((h) => h.roadM <= 5000), 'Żaden wybrany hub nie może przekroczyć limitu maxBikeM');

  // Test first-mile + arriveBy folded origin stop + brak fałszywego ostrzeżenia o ciasnej przesiadce.
  const routeOpts = {
    fromTitle: 'Dom',
    fromLat: originLat,
    fromLon: originLon,
    toTitle: 'Uczelnia',
    toLat: originLat,
    toLon: originLon + 7 * degPerKmLon,
  };
  const firstMile = buildFirstMileBikeOrigins(routeOpts, stations, 1.34, 800, 5000, fakeStore, fakeDayIndex);
  assert.ok(firstMile.raptorOrigins.length > 0);
  const foldedConn: Connection = {
    id: 'fm-base',
    fromTitle: 'Dom',
    toTitle: 'Uczelnia',
    departInMin: 20,
    departureSec: 10 * 3600 + 600,
    arrivalSec: 10 * 3600 + 2100,
    departAt: '10:10',
    arriveAt: '10:35',
    durationMin: 25,
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'w0',
        mode: 'walk',
        fromStop: 'Dom',
        toStop: 'Przystanek Bliski węzeł',
        fromStopId: 'origin',
        toStopId: 'STOP_1',
        fromLat: originLat,
        fromLon: originLon,
        toLat: stops[1].stop_lat,
        toLon: stops[1].stop_lon,
        departAt: '10:10',
        arriveAt: '10:20',
        stopsCount: 0,
        walkM: 1000,
        live: false,
      },
      {
        id: 't1',
        mode: 'tram',
        line: '4',
        fromStop: 'Przystanek Bliski węzeł (peron 2)',
        toStop: 'Uczelnia',
        fromStopId: 'STOP_1_P2', // inny słupek niż STOP_1: jak w arriveBy po złożeniu walk_from
        toStopId: 'STOP_DEST',
        fromLat: stops[1].stop_lat + 0.0002,
        fromLon: stops[1].stop_lon,
        toLat: originLat,
        toLon: originLon + 7 * degPerKmLon,
        departAt: '10:20',
        arriveAt: '10:35',
        scheduledDepartureSec: 10 * 3600 + 1200,
        scheduledArrivalSec: 10 * 3600 + 2100,
        stopsCount: 8,
        live: false,
      },
    ],
  };
  const accessPlan = findAccessPlanForConnection(
    foldedConn,
    foldedConn.legs[1],
    firstMile.plans,
    firstMile.hubs,
    1.34,
    800,
  );
  assert.ok(accessPlan, 'Powinien dopasować plan first-mile nawet dla złożonego przystanku arriveBy');
  const fmConn = attachFirstMileBikeLegs(foldedConn, routeOpts, accessPlan, 10 * 3600, 10 * 3600, false);
  assert.ok(fmConn);
  assert.equal(fmConn.transfers, 1);
  assert.ok(fmConn.legs.some((l) => l.mode === 'bike'));
  assert.ok(fmConn.interchange?.startsWith('Przesiadka:'));
  const fmInsights = analyzeConnection(fmConn, 1.34, { minTransferSec: 120, trainMinTransferSec: 300 });
  assert.equal(fmInsights.worstTransferRisk, undefined, 'Domyślny 3-min bufor po rowerze nie powinien pokazywać ostrzeżenia');

  // Test last-mile z walk_out (toStopId zniknął po mergeConsecutiveWalks).
  // st-mid (2.2 km) -> st-dest (6.9 km) to 4.7 km w linii prostej (~5.9 km drogą > limit 5 km),
  // więc musi odpaść; st-far-0 (3.5 km -> 3.4 km w linii prostej, ~4.25 km drogą) mieści się w limicie.
  const lastMile = buildLastMileBikeDestinations(routeOpts, stations, 1.34, 800, 5000, fakeStore, fakeDayIndex);
  assert.ok(lastMile.raptorDestinations.length > 0);
  assert.ok(!lastMile.hubs.some((h) => h.station.id === 'st-mid'), 'Last-mile nie może przekraczać limitu maxBikeM');
  assert.ok(lastMile.hubs.every((h) => h.roadM <= 5000), 'Żaden hub last-mile nie może przekroczyć limitu maxBikeM');
  const hubNearLastStop = lastMile.hubs[0];
  const hubStop = stops.find((s) => s.stop_id === hubNearLastStop.nearStops[0].stopId)!;
  const walkOutConn: Connection = {
    id: 'lm-base',
    fromTitle: 'Dom',
    toTitle: 'Uczelnia',
    departInMin: 2,
    departureSec: 10 * 3600 + 120,
    arrivalSec: 10 * 3600 + 1900,
    departAt: '10:02',
    arriveAt: '10:31',
    durationMin: 29,
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 't1',
        mode: 'tram',
        line: '10',
        fromStop: 'Dom',
        toStop: `${hubNearLastStop.station.name} (zewn.)`,
        fromStopId: 'OTHER_PLATFORM_NOT_IN_PLANS',
        toStopId: 'OTHER_PLATFORM_NOT_IN_PLANS',
        fromLat: originLat,
        fromLon: originLon,
        toLat: hubStop.stop_lat + 0.0005, // ~55 m od stacji
        toLon: hubStop.stop_lon,
        departAt: '10:02',
        arriveAt: '10:18',
        scheduledDepartureSec: 10 * 3600 + 120,
        scheduledArrivalSec: 10 * 3600 + 1080,
        stopsCount: 6,
        live: false,
      },
      {
        id: 'w-out',
        mode: 'walk',
        fromStop: `${hubNearLastStop.station.name} (zewn.)`,
        toStop: 'Uczelnia',
        fromStopId: 'OTHER_PLATFORM_NOT_IN_PLANS',
        toStopId: 'destination',
        fromLat: hubStop.stop_lat + 0.0005,
        fromLon: hubStop.stop_lon,
        toLat: routeOpts.toLat,
        toLon: routeOpts.toLon,
        departAt: '10:18',
        arriveAt: '10:31',
        stopsCount: 0,
        walkM: 3400,
        live: false,
      },
    ],
  };
  const egressPlan = findEgressPlanForConnection(
    walkOutConn.legs[0],
    lastMile.plans,
    lastMile.hubs,
    1.34,
    800,
  );
  assert.ok(egressPlan, 'Powinien dopasować plan last-mile mimo walk_out zmieniającego toStopId');
  const lmConn = attachLastMileBikeLegs(walkOutConn, routeOpts, egressPlan, 10 * 3600, false);
  assert.ok(lmConn);
  assert.equal(lmConn.transfers, 1);
  assert.ok(lmConn.legs.some((l) => l.mode === 'bike'));

  // isMultimodalWorthShowing: nie ucina przesiadki wolniejszej o 2 min, ucina +20 min objazd.
  const baseline: Connection[] = [
    {
      ...foldedConn,
      id: 'pure-tram',
      departureSec: 10 * 3600,
      arrivalSec: 10 * 3600 + 1800,
      durationMin: 30,
      legs: [foldedConn.legs[1]],
    },
  ];
  const nearTie: Connection = {
    ...fmConn,
    departureSec: 10 * 3600,
    arrivalSec: 10 * 3600 + 1920, // +2 min vs najszybszy tramwaj
    durationMin: 32,
  };
  const tooSlow: Connection = {
    ...fmConn,
    departureSec: 10 * 3600,
    arrivalSec: 10 * 3600 + 3000, // +20 min vs najszybszy tramwaj
    durationMin: 50,
  };
  assert.equal(isMultimodalWorthShowing(nearTie, baseline, false, null), true);
  assert.equal(isMultimodalWorthShowing(tooSlow, baseline, false, null), false);
}

console.log('check-bike-routing: OK');
