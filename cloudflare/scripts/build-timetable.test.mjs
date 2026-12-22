import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eachStopTime, parseEffectiveDate, parseStopTimesByTrip, selectMpkFeeds } from './build-timetable.mjs';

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

  // Gdy żaden feed jeszcze nie obowiązuje, wygrywa najwcześniejsza przyszła data.
  const onlyFuture = selectMpkFeeds(cands.filter((c) => c.id !== 175), Date.UTC(2026, 11, 21, 21, 50));
  assert.equal(onlyFuture.id, 181);
  assert.equal(onlyFuture.effectiveDate, '2026-12-22');
});
