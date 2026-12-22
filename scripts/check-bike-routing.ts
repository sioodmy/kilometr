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
  BIKE_DROPOFF_OVERHEAD_SEC,
  BIKE_PICKUP_OVERHEAD_SEC,
  buildDirectBikeConnection,
  estimateBikeRideMetrics,
} from '../src/services/routing/bikeRouting';
import { resolveLineBadgeIdentity } from '../src/services/lineIdentity';
import { createSharedConnection, decodeSharedConnection, encodeSharedConnection } from '../src/sharing/connection';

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

// 3. Bezpośredni przejazd rowerem: rozsądne czasy, ta sama sieć, sprawdzanie dostępności i zwrotu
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

console.log('check-bike-routing: OK');
