import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSyntheticTicketConnection,
  classifyAccessSafety,
  isTicketDeparted,
  prependStationAccessToConnection,
  selectStationAccessOptions,
  shouldOfferStationAccess,
} from '../src/services/stationAccess';
import type { AttachedRailTicket } from '../src/services/ticketStorage';
import type { Connection } from '../src/types/models';

const KATOWICE = { lat: 50.2577, lon: 19.0173 };
const WROCLAW = { lat: 51.0989, lon: 17.0366 };
const SOSNOWIEC = { lat: 50.2863, lon: 19.1041 };
const WARSZAWA = { lat: 52.2288, lon: 21.0033 };

function makeTrainConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'rail-ktw-wro',
    serviceDate: '2026-12-27',
    fromTitle: 'Katowice',
    toTitle: 'Wrocław Główny',
    departInMin: 120,
    departureSec: 13 * 3600 + 47 * 60,
    arrivalSec: 15 * 3600 + 55 * 60,
    departAt: '13:47',
    arriveAt: '15:55',
    durationMin: 128,
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'rail-1',
        mode: 'train',
        line: 'IC 3812',
        trainNumber: 'IC 3812',
        railAgency: 'PKP Intercity',
        fromStop: 'Katowice',
        toStop: 'Wrocław Główny',
        fromStopId: 'pl:5100020',
        toStopId: 'pl:5100069',
        fromLat: KATOWICE.lat,
        fromLon: KATOWICE.lon,
        toLat: WROCLAW.lat,
        toLon: WROCLAW.lon,
        departAt: '13:47',
        arriveAt: '15:55',
        scheduledDepartureSec: 13 * 3600 + 47 * 60,
        scheduledArrivalSec: 15 * 3600 + 55 * 60,
        stopsCount: 4,
        live: false,
      },
    ],
    ...overrides,
  };
}

function makeAccessConnection(departSec: number, arriveSec: number, line = '808'): Connection {
  const fmt = (sec: number) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };
  return {
    id: `access-${line}-${departSec}`,
    serviceDate: '2026-12-27',
    fromTitle: 'Sosnowiec Dworzec',
    toTitle: 'Katowice',
    departInMin: 40,
    departureSec: departSec,
    arrivalSec: arriveSec,
    departAt: fmt(departSec),
    arriveAt: fmt(arriveSec),
    durationMin: Math.round((arriveSec - departSec) / 60),
    transfers: 0,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'c1l1',
        mode: 'bus',
        line,
        direction: 'Katowice Dworzec',
        fromStop: 'Sosnowiec Dworzec',
        toStop: 'Katowice Dworzec',
        fromLat: SOSNOWIEC.lat,
        fromLon: SOSNOWIEC.lon,
        toLat: KATOWICE.lat + 0.001,
        toLon: KATOWICE.lon + 0.001,
        departAt: fmt(departSec),
        arriveAt: fmt(arriveSec - 180),
        stopsCount: 6,
        live: false,
      },
      {
        id: 'c1l2',
        mode: 'walk',
        fromStop: 'Katowice Dworzec',
        toStop: 'Katowice',
        fromLat: KATOWICE.lat + 0.001,
        fromLon: KATOWICE.lon + 0.001,
        toLat: KATOWICE.lat,
        toLon: KATOWICE.lon,
        departAt: fmt(arriveSec - 180),
        arriveAt: fmt(arriveSec),
        stopsCount: 0,
        walkM: 180,
        live: false,
      },
    ],
  };
}

describe('Dojazd na dworzec (stationAccess)', () => {
  it('proponuje dojazd z Sosnowca na dworzec Katowice dla trasy Katowice -> Wrocław Główny', () => {
    const now = new Date('2026-12-26T10:00:00+01:00');
    const conn = makeTrainConnection();

    const target = shouldOfferStationAccess(conn, SOSNOWIEC, now);
    assert.ok(target, 'powinien wykryć potrzebę dojazdu z Sosnowca do Katowic');
    assert.equal(target.station.name, 'Katowice');
    assert.ok(target.distanceM > 5000 && target.distanceM < 12000);

    // Stojąc tuż na dworcu Katowice (< 380 m) nie pokazujemy propozycji dojazdu.
    assert.equal(shouldOfferStationAccess(conn, KATOWICE, now), null);

    // Z Warszawy (> 80 km) również nie proponujemy lokalnego dojazdu.
    assert.equal(shouldOfferStationAccess(conn, WARSZAWA, now), null);
  });

  it('nie proponuje dojazdu, gdy trasa ma już wcześniejszy odcinek komunikacji miejskiej', () => {
    const now = new Date('2026-12-26T10:00:00+01:00');
    const base = makeTrainConnection();
    const access = makeAccessConnection(12 * 3600 + 55 * 60, 13 * 3600 + 30 * 60);
    const merged = prependStationAccessToConnection(base, access);

    assert.equal(shouldOfferStationAccess(merged, SOSNOWIEC, now), null);
  });

  it('klasyfikuje zapas czasu i wskazuje optymalny wariant jako polecany', () => {
    const trainDepart = 13 * 3600 + 47 * 60;
    const tight = makeAccessConnection(13 * 3600 + 10 * 60, 13 * 3600 + 40 * 60, '808'); // +7 min
    const balanced = makeAccessConnection(13 * 3600 + 2 * 60, 13 * 3600 + 32 * 60, '808'); // +15 min
    const comfy = makeAccessConnection(12 * 3600 + 50 * 60, 13 * 3600 + 20 * 60, '808'); // +27 min
    const tooLate = makeAccessConnection(13 * 3600 + 18 * 60, 13 * 3600 + 45 * 60, '808'); // +2 min (za mało)

    const options = selectStationAccessOptions([tight, balanced, comfy, tooLate], trainDepart);
    assert.equal(options.length, 3, 'kurs z zapasem 2 min powinien zostać odrzucony');
    assert.equal(options[0].bufferMin, 27);
    assert.equal(options[0].safety, 'comfortable');
    assert.equal(options[1].bufferMin, 15);
    assert.equal(options[1].safety, 'balanced');
    assert.equal(options[1].recommended, true, 'wariant z zapasem 15 min powinien być polecany');
    assert.equal(options[2].bufferMin, 7);
    assert.equal(options[2].safety, 'tight');
    assert.equal(classifyAccessSafety(18), 'comfortable');
    assert.equal(classifyAccessSafety(10), 'balanced');
    assert.equal(classifyAccessSafety(6), 'tight');
  });

  it('dokleja dojazd na początek połączenia kolejowego i aktualizuje czasy oraz przesiadki', () => {
    const base = makeTrainConnection();
    const access = makeAccessConnection(13 * 3600 + 2 * 60, 13 * 3600 + 32 * 60, '808');
    const merged = prependStationAccessToConnection(base, access);

    assert.equal(merged.fromTitle, 'Sosnowiec Dworzec');
    assert.equal(merged.toTitle, 'Wrocław Główny');
    assert.equal(merged.departAt, '13:02');
    assert.equal(merged.arriveAt, '15:55');
    assert.equal(merged.durationMin, 173);
    assert.equal(merged.transfers, 1);
    assert.equal(merged.serviceDate, '2026-12-27');
    assert.equal(merged.legs.length, 3);
    assert.equal(merged.legs[0].line, '808');
    assert.equal(merged.legs[1].mode, 'walk');
    assert.equal(merged.legs[1].toStopId, 'pl:5100020');
    assert.equal(merged.legs[2].mode, 'train');
    assert.equal(merged.legs[2].trainNumber, 'IC 3812');
    assert.equal(new Set(merged.legs.map((l) => l.id)).size, 3, 'każdy odcinek musi mieć unikalne ID');
  });

  it('buduje syntetyczne połączenie z biletu i wykrywa czy pociąg już odjechał', () => {
    const ticket: AttachedRailTicket = {
      id: 'ticket_1',
      connectionId: 'standalone:ticket_1',
      standalone: true,
      fileName: 'bilet.pdf',
      fileUri: 'file:///tickets/ticket_1.pdf',
      fileSize: 50_000,
      addedAt: Date.now(),
      tripDate: '2026-12-27',
      metadata: {
        carrier: 'PKP Intercity',
        trainNumber: 'IC 3812',
        trainName: 'Szkuner',
        fromStation: 'Katowice',
        toStation: 'Wrocław Główny',
        departDate: '2026-12-27',
        departTime: '13:47',
        arriveTime: '15:55',
      },
    };

    const conn = buildSyntheticTicketConnection(
      ticket,
      { name: 'Katowice', lat: KATOWICE.lat, lon: KATOWICE.lon, stopId: 'pl:5100020' },
      { name: 'Wrocław Główny', lat: WROCLAW.lat, lon: WROCLAW.lon, stopId: 'pl:5100069' },
    );
    assert.equal(conn.fromTitle, 'Katowice');
    assert.equal(conn.toTitle, 'Wrocław Główny');
    assert.equal(conn.departAt, '13:47');
    assert.equal(conn.arriveAt, '15:55');
    assert.equal(conn.durationMin, 128);
    assert.equal(conn.legs[0].mode, 'train');

    assert.equal(isTicketDeparted(ticket, new Date('2026-12-27T12:00:00+01:00')), false);
    assert.equal(isTicketDeparted(ticket, new Date('2026-12-27T14:30:00+01:00')), true);
  });

  it('zachowuje dojście pieszo i rower miejski poniżej 30 min obok komunikacji miejskiej', () => {
    const trainDepart = 13 * 3600 + 47 * 60;
    const transit1 = makeAccessConnection(12 * 3600 + 40 * 60, 13 * 3600 + 5 * 60, 'M2');
    const transit2 = makeAccessConnection(12 * 3600 + 50 * 60, 13 * 3600 + 15 * 60, '808');
    const transit3 = makeAccessConnection(13 * 3600 + 0 * 60, 13 * 3600 + 25 * 60, '716');
    const transit4 = makeAccessConnection(13 * 3600 + 10 * 60, 13 * 3600 + 35 * 60, 'M4');
    const walkShort: Connection = {
      id: 'walk-short',
      serviceDate: '2026-12-27',
      fromTitle: 'Start',
      toTitle: 'Katowice',
      departInMin: 20,
      departureSec: 13 * 3600 + 10 * 60,
      arrivalSec: 13 * 3600 + 35 * 60,
      departAt: '13:10',
      arriveAt: '13:35',
      durationMin: 25,
      transfers: 0,
      delayMin: 0,
      live: false,
      legs: [{
        id: 'w1',
        mode: 'walk',
        fromStop: 'Start',
        toStop: 'Katowice',
        departAt: '13:10',
        arriveAt: '13:35',
        stopsCount: 0,
        walkM: 1700,
        live: false,
      }],
    };
    const walkTooLong: Connection = {
      ...walkShort,
      id: 'walk-long',
      departureSec: 13 * 3600 + 0 * 60,
      departAt: '13:00',
      durationMin: 35,
    };
    const bikeShort: Connection = {
      id: 'bike-short',
      serviceDate: '2026-12-27',
      fromTitle: 'Start',
      toTitle: 'Katowice',
      departInMin: 25,
      departureSec: 13 * 3600 + 21 * 60,
      arrivalSec: 13 * 3600 + 35 * 60,
      departAt: '13:21',
      arriveAt: '13:35',
      durationMin: 14,
      transfers: 0,
      delayMin: 0,
      live: false,
      legs: [{
        id: 'b1',
        mode: 'bike',
        line: 'Metrorower',
        bikeSystemName: 'Metrorower',
        bikeSystemColor: '#F5C400',
        fromStop: 'Stacja A',
        toStop: 'Stacja B',
        departAt: '13:21',
        arriveAt: '13:35',
        stopsCount: 0,
        walkM: 2200,
        live: false,
      }],
    };

    const options = selectStationAccessOptions(
      [transit1, transit2, transit3, transit4, walkShort, walkTooLong, bikeShort],
      trainDepart,
    );
    assert.ok(options.some((o) => o.walkOnly && o.connection.id === 'walk-short'));
    assert.ok(!options.some((o) => o.connection.id === 'walk-long'));
    assert.ok(options.some((o) => o.bikeOnly && o.connection.id === 'bike-short'));
  });
});
