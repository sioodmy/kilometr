import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { eachStopTime, parseEffectiveDate, parseStopTimesByTrip, repairMissingModesFromPrevious, selectMpkFeeds } from './build-timetable.mjs';

// Szczecin cytuje pola i wrzuca przecinek do trip_id, więc split(',')
// rozjeżdżał kolumny i wywalał UNIQUE constraint failed.
const SZCZECIN_STOP_TIMES = [
  'trip_id,arrival_time,departure_time,stop_id,stop_sequence',
  '"12,345",08:00:00,08:00:00,101,1',
  '"12,345",08:05:00,08:06:00,102,2',
  '"12,345",08:05:00,08:06:00,102,2',
].join('\n');

test('Cytowany trip_id z przecinkiem nie rozjeżdża kolumn stop_times', () => {
  const byTrip = parseStopTimesByTrip(SZCZECIN_STOP_TIMES);
  assert.deepEqual([...byTrip.keys()], ['12,345']);
  assert.deepEqual(byTrip.get('12,345'), [
    ['101', 28800, 28800, 1],
    ['102', 29100, 29160, 2],
  ]);
});

test('stop_times deduplikuje (trip_id, stop_sequence) i waliduje kolumny', () => {
  const rows = [];
  eachStopTime(SZCZECIN_STOP_TIMES, 'fixture', (row) => rows.push(row));
  assert.equal(rows.length, 2);
  assert.throws(
    () => parseStopTimesByTrip('trip_id,stop_id,stop_sequence\nT1,101,1\n'),
    /wymaganej kolumny arrival_time/,
  );
});

test('import stop_times zachowuje wsiadanie i wysiadanie na żądanie', () => {
  const rows = parseStopTimesByTrip([
    'trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type',
    'T1,13:00:00,13:00:00,S1,1,3,1',
    'T1,13:04:00,13:04:00,S2,2,0,3',
    'T1,13:10:00,13:10:00,S3,3,0,0',
  ].join('\n')).get('T1');
  assert.deepEqual(rows?.map((row) => row.slice(4)), [[3, 1], [0, 3], []]);
});

test('selectMpkFeeds wybiera bieżący feed i dołącza nadchodzący rozkład MPK Wrocław', () => {
  const cands = [
    { id: 172, url: 'https://x/172/', filename: 'OtwartyWroclaw_rozklad_jazdy_GTFS_14122026.zip', eff: Date.UTC(2026, 11, 14) },
    { id: 170, url: 'https://x/170/', filename: 'OtwartyWroclaw_rozklad_jazdy_GTFS_12122026.zip', eff: Date.UTC(2026, 11, 12) },
    { id: 168, url: 'https://x/168/', filename: 'OtwartyWroclaw_rozklad_jazdy_GTFS_05122026.zip', eff: Date.UTC(2026, 11, 5) },
  ];
  // W niedzielę 2026-12-13 głównym jest 170 (2026-12-12), ale 172 (2026-12-14) wpada jako upcoming.
  const sun = selectMpkFeeds(cands, Date.UTC(2026, 11, 13, 18, 0));
  assert.equal(sun.id, 170);
  assert.equal(sun.effectiveDate, '2026-12-12');
  assert.equal(sun.previous.id, 168);
  assert.equal(sun.previous.effectiveDate, '2026-12-05');
  assert.deepEqual(
    sun.upcoming.map((u) => [u.id, u.effectiveDate]),
    [[172, '2026-12-14']],
  );

  // W poniedziałek 2026-12-14 (także o 00:05 CET = 23:05 UTC w niedzielę) głównym jest 172.
  const monEarlyCet = selectMpkFeeds(cands, Date.UTC(2026, 11, 13, 23, 5));
  assert.equal(monEarlyCet.id, 172);
  assert.equal(monEarlyCet.effectiveDate, '2026-12-14');
  assert.deepEqual(monEarlyCet.upcoming, []);
});

test('parseEffectiveDate rozpoznaje YYYYMMDD i DDMMYYYY oraz odrzuca błędne daty', () => {
  assert.equal(parseEffectiveDate('20261228_20270110.zip'), Date.UTC(2026, 11, 28));
  assert.equal(parseEffectiveDate('OtwartyWroclaw_rozklad_jazdy_GTFS_22122026.zip'), Date.UTC(2026, 11, 22));
  assert.equal(parseEffectiveDate('OtwartyWroclaw_rozklad_jazdy_GTFS_22122026'), Date.UTC(2026, 11, 22));
  assert.equal(parseEffectiveDate('OtwartyWroclaw_rozklad_jazdy_GTFS_21122026.zip'), Date.UTC(2026, 11, 21));
  assert.equal(parseEffectiveDate('20260230.zip'), null);
  assert.equal(parseEffectiveDate('GTFS_32132026.zip'), null);
  assert.equal(parseEffectiveDate('archive_123456789012.zip'), null);
  assert.equal(parseEffectiveDate('bez_daty.zip'), null);
});

test('selectMpkFeeds wybiera bieżący feed z 2026-12-21 mimo wielu zapowiedzi i formatu YYYYMMDD', () => {
  const names = [
    [181, 'OtwartyWroclaw_rozklad_jazdy_GTFS_22122026.zip'],
    [182, 'OtwartyWroclaw_rozklad_jazdy_GTFS_28122026.zip'],
    [180, 'OtwartyWroclaw_rozklad_jazdy_GTFS_26122026.zip'],
    [179, 'OtwartyWroclaw_rozklad_jazdy_GTFS_22122026'],
    [178, '20261228_20270110.zip'],
    [176, 'OtwartyWroclaw_rozklad_jazdy_GTFS_23122026.zip'],
    [175, 'OtwartyWroclaw_rozklad_jazdy_GTFS_21122026.zip'],
  ];
  const cands = names.map(([id, filename]) => ({
    id,
    url: `https://x/${id}/`,
    filename,
    eff: parseEffectiveDate(filename) || 0,
  }));
  const picked = selectMpkFeeds(cands, Date.UTC(2026, 11, 21, 21, 50));
  assert.equal(picked.id, 175);
  assert.equal(picked.effectiveDate, '2026-12-21');
  assert.deepEqual(
    picked.upcoming.map((u) => [u.id, u.effectiveDate]),
    [
      [181, '2026-12-22'],
      [176, '2026-12-23'],
      [180, '2026-12-26'],
      [182, '2026-12-28'],
    ],
  );

  // 24.12: bieżący feed to 176 (23.12), a 181 (22.12) zostaje jako źródło łatki braków.
  const wigilia = selectMpkFeeds(cands, Date.UTC(2026, 11, 24, 14, 0));
  assert.equal(wigilia.id, 176);
  assert.equal(wigilia.previous.id, 181);
  assert.equal(wigilia.previous.effectiveDate, '2026-12-22');

  // Gdy żaden feed jeszcze nie obowiązuje, wygrywa najwcześniejsza przyszła data.
  const onlyFuture = selectMpkFeeds(cands.filter((c) => c.id !== 175), Date.UTC(2026, 11, 21, 21, 50));
  assert.equal(onlyFuture.id, 181);
  assert.equal(onlyFuture.effectiveDate, '2026-12-22');
});

test('repairMissingModesFromPrevious dokłada zgubiony tryb z poprzedniego feedu', () => {
  const root = mkdtempSync(join(tmpdir(), 'kilometr-repair-'));
  const primary = join(root, 'primary');
  const previous = join(root, 'previous');
  for (const d of [primary, previous]) mkdirSync(d, { recursive: true });
  const routes = [
    'route_id,route_short_name,route_type',
    'B1,100,3',
    'T1,1,0',
  ].join('\n') + '\n';
  const stops = [
    'stop_id,stop_name,stop_lat,stop_lon',
    'SB1,Przystanek B,51.1,17.0',
  ].join('\n') + '\n';
  const prevStops = stops + 'ST1,Pętla,51.11,17.01\nST2,Koniec,51.12,17.02\n';
  const primaryTrips = [
    'trip_id,route_id,service_id,trip_headsign',
    'BUS1,B1,S1,Do centrum',
  ].join('\n') + '\n';
  const prevTrips = primaryTrips + 'TRAM1,T1,S1,Na pętlę\n';
  const primaryStopTimes = [
    'trip_id,arrival_time,departure_time,stop_id,stop_sequence',
    'BUS1,08:00:00,08:00:00,SB1,1',
  ].join('\n') + '\n';
  const prevStopTimes = primaryStopTimes
    + 'TRAM1,08:05:00,08:05:00,ST1,1\n'
    + 'TRAM1,08:10:00,08:10:00,ST2,2\n';

  writeFileSync(join(primary, 'routes.txt'), routes, 'utf8');
  writeFileSync(join(primary, 'stops.txt'), stops, 'utf8');
  writeFileSync(join(primary, 'trips.txt'), primaryTrips, 'utf8');
  writeFileSync(join(primary, 'stop_times.txt'), primaryStopTimes, 'utf8');
  writeFileSync(join(previous, 'routes.txt'), routes, 'utf8');
  writeFileSync(join(previous, 'stops.txt'), prevStops, 'utf8');
  writeFileSync(join(previous, 'trips.txt'), prevTrips, 'utf8');
  writeFileSync(join(previous, 'stop_times.txt'), prevStopTimes, 'utf8');

  const summary = repairMissingModesFromPrevious(primary, previous);
  assert.deepEqual(summary, { services: ['S1:0'], trips: 1, stopTimes: 2, routes: 0, stops: 2 });
  const trips = readFileSync(join(primary, 'trips.txt'), 'utf8');
  assert.match(trips, /PREVFIX:TRAM1,T1,S1/);
  assert.equal((trips.match(/BUS1/g) || []).length, 1);
  const stopTimes = readFileSync(join(primary, 'stop_times.txt'), 'utf8');
  assert.match(stopTimes, /PREVFIX:TRAM1,08:05:00,08:05:00,ST1,1/);
  assert.match(stopTimes, /PREVFIX:TRAM1,08:10:00,08:10:00,ST2,2/);
  assert.doesNotMatch(stopTimes, /\nTRAM1,/);
  const stopsOut = readFileSync(join(primary, 'stops.txt'), 'utf8');
  assert.match(stopsOut, /ST1,Pętla/);
  assert.match(stopsOut, /ST2,Koniec/);

  // Powtórne uruchomienie nie duplikuje kursów.
  assert.equal(repairMissingModesFromPrevious(primary, previous).trips, 0);
  rmSync(root, { recursive: true, force: true });
});
