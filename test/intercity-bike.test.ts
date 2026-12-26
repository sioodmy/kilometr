import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendCityEgressToIntercity,
  planIntercityBikeConnections,
  prependCityAccessToIntercity,
} from '../src/services/routing/intercityBike';
import type { Connection } from '../src/types/models';

function makeIntercityConnection(): Connection {
  return {
    id: 'ic-base',
    serviceDate: '2026-12-27',
    fromTitle: 'Sosnowiec',
    toTitle: 'Wrocław Politechnika',
    departInMin: 60,
    departureSec: 13 * 3600 + 0 * 60,
    arrivalSec: 16 * 3600 + 25 * 60,
    departAt: '13:00',
    arriveAt: '16:25',
    durationMin: 205,
    transfers: 2,
    delayMin: 0,
    live: false,
    legs: [
      {
        id: 'pre-bus',
        mode: 'bus',
        line: '808',
        fromStop: 'Sosnowiec',
        toStop: 'Katowice',
        fromLat: 50.2863,
        fromLon: 19.1041,
        toLat: 50.2577,
        toLon: 19.0173,
        departAt: '13:00',
        arriveAt: '13:32',
        stopsCount: 5,
        live: false,
      },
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
        fromLat: 50.2577,
        fromLon: 19.0173,
        toLat: 51.0989,
        toLon: 17.0366,
        departAt: '13:47',
        arriveAt: '15:55',
        stopsCount: 4,
        live: false,
      },
      {
        id: 'post-tram',
        mode: 'tram',
        line: '10',
        fromStop: 'Wrocław Główny',
        toStop: 'Wrocław Politechnika',
        fromLat: 51.0989,
        fromLon: 17.0366,
        toLat: 51.1079,
        toLon: 17.0622,
        departAt: '16:05',
        arriveAt: '16:25',
        stopsCount: 6,
        live: false,
      },
    ],
  };
}

describe('Tryb rowerowy dla połączeń dalekobieżnych (intercityBike)', () => {
  it('dokleja autobus + rower przed pociągiem bez usuwania pociągu i końcowego tramwaju', () => {
    const base = makeIntercityConnection();
    const bikeBusAccess: Connection = {
      id: 'pre-bike-bus',
      serviceDate: '2026-12-27',
      fromTitle: 'Sosnowiec Zagórze',
      toTitle: 'Katowice',
      departInMin: 45,
      departureSec: 12 * 3600 + 55 * 60,
      arrivalSec: 13 * 3600 + 35 * 60,
      departAt: '12:55',
      arriveAt: '13:35',
      durationMin: 40,
      transfers: 1,
      delayMin: 0,
      live: false,
      legs: [
        {
          id: 'b1',
          mode: 'bike',
          line: 'Metrorower',
          bikeSystemName: 'Metrorower',
          fromStop: 'Stacja Zagórze',
          toStop: 'Stacja Centrum',
          departAt: '12:55',
          arriveAt: '13:05',
          stopsCount: 0,
          walkM: 1800,
          live: false,
        },
        {
          id: 'bus1',
          mode: 'bus',
          line: '808',
          fromStop: 'Sosnowiec Centrum',
          toStop: 'Katowice',
          departAt: '13:10',
          arriveAt: '13:35',
          stopsCount: 4,
          live: false,
        },
      ],
    };

    const merged = prependCityAccessToIntercity(base, bikeBusAccess, 1);
    assert.equal(merged.departAt, '12:55');
    assert.equal(merged.arriveAt, '16:25');
    assert.equal(merged.legs.length, 4);
    assert.equal(merged.legs[0].mode, 'bike');
    assert.equal(merged.legs[1].mode, 'bus');
    assert.equal(merged.legs[2].mode, 'train');
    assert.equal(merged.legs[2].trainNumber, 'IC 3812');
    assert.equal(merged.legs[3].mode, 'tram');
    assert.equal(merged.transfers, 3);
  });

  it('dokleja autobus + rower po pociągu bez usuwania pociągu i początkowego autobusu', () => {
    const base = makeIntercityConnection();
    const busBikeEgress: Connection = {
      id: 'post-bus-bike',
      serviceDate: '2026-12-27',
      fromTitle: 'Wrocław Główny',
      toTitle: 'Wrocław Biskupin',
      departInMin: 200,
      departureSec: 16 * 3600 + 2 * 60,
      arrivalSec: 16 * 3600 + 22 * 60,
      departAt: '16:02',
      arriveAt: '16:22',
      durationMin: 20,
      transfers: 1,
      delayMin: 0,
      live: false,
      legs: [
        {
          id: 't1',
          mode: 'bus',
          line: '145',
          fromStop: 'Wrocław Główny',
          toStop: 'pl. Grunwaldzki',
          departAt: '16:02',
          arriveAt: '16:12',
          stopsCount: 3,
          live: false,
        },
        {
          id: 'b2',
          mode: 'bike',
          line: 'WRM',
          bikeSystemName: 'Wrocławski Rower Miejski',
          fromStop: 'pl. Grunwaldzki',
          toStop: 'Biskupin',
          departAt: '16:14',
          arriveAt: '16:22',
          stopsCount: 0,
          walkM: 1600,
          live: false,
        },
      ],
    };

    const merged = appendCityEgressToIntercity(base, busBikeEgress, 1);
    assert.equal(merged.departAt, '13:00');
    assert.equal(merged.arriveAt, '16:22');
    assert.equal(merged.legs.length, 4);
    assert.equal(merged.legs[0].mode, 'bus');
    assert.equal(merged.legs[1].mode, 'train');
    assert.equal(merged.legs[1].trainNumber, 'IC 3812');
    assert.equal(merged.legs[2].mode, 'bus');
    assert.equal(merged.legs[3].mode, 'bike');
    assert.equal(merged.transfers, 3);
  });

  it('nie zwraca tras rowerowych bez odcinka kolejowego', async () => {
    const res = await planIntercityBikeConnections(
      {
        fromTitle: 'Katowice',
        fromLat: 50.2577,
        fromLon: 19.0173,
        toTitle: 'Wrocław',
        toLat: 51.0989,
        toLon: 17.0366,
      },
      [],
    );
    assert.equal(res.connections.length, 0);
    assert.equal(res.status, 'none');
  });
});
