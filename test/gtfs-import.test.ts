import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRequiredGtfsFiles } from '../src/gtfs/csv';

const STOPS = 'stop_id,stop_name,stop_lat,stop_lon\nS1,Przystanek,51.1,17.0\n';
const TRIPS = 'route_id,service_id,trip_id\nR1,WK,T1\n';
const STOP_TIMES =
  'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n' +
  'T1,10:00:00,10:00:00,S1,1\n' +
  'T1,10:01:00,10:01:00,S2,2\n';

test('stops.txt z samym nagłówkiem nie daje przystanków', async () => {
  const parsed = await parseRequiredGtfsFiles({
    stops: 'stop_id,stop_name,stop_lat,stop_lon\n',
    trips: TRIPS,
    stopTimes: STOP_TIMES,
  });
  assert.equal(parsed.stops.length, 0);
  assert.equal(parsed.trips.length, 1);
  assert.equal(parsed.stopTimesRows, 2);
});

test('przerwany stop_times pomija ucięty wiersz bez stop_id i stop_sequence', async () => {
  const parsed = await parseRequiredGtfsFiles({
    stops: STOPS,
    trips: TRIPS,
    stopTimes: `${STOP_TIMES}T1,10:02:00,10:02:00,S3`,
  });
  assert.equal(parsed.stops.length, 1);
  assert.equal(parsed.trips.length, 1);
  assert.equal(parsed.stopTimesRows, 2);
});

test('pusty plik wymaganego rodzaju daje zero rekordów', async () => {
  const parsed = await parseRequiredGtfsFiles({
    stops: STOPS,
    trips: TRIPS,
    stopTimes: null,
  });
  assert.equal(parsed.stopTimesRows, 0);
});

test('import odróżnia nieznaną dostępność od zakazu i dziedziczy dostępność stacji', async () => {
  const parsed = await parseRequiredGtfsFiles({
    stops: 'stop_id,stop_name,stop_lat,stop_lon,parent_station,wheelchair_boarding\n' +
      'S1,Stacja,51.1,17.0,,1\n' +
      'P1,Peron 1,51.1,17.0,S1,0\n' +
      'P2,Peron 2,51.1,17.0,S1,2\n' +
      'S2,Przystanek,51.2,17.0,,\n',
    trips: 'route_id,service_id,trip_id,wheelchair_accessible\nR1,WK,T1,2\nR1,WK,T2,1\nR1,WK,T3,\n',
    stopTimes: STOP_TIMES,
  });
  assert.deepEqual(parsed.stops.map((stop) => stop.wheelchair_boarding), [1, 1, 2, 0]);
  assert.deepEqual(parsed.trips.map((trip) => trip.wheelchair_accessible), [2, 1, 0]);
});
