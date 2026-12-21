import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const require = createRequire(import.meta.url);

function makeSqliteDbHandle(db: DatabaseSync) {
  return {
    execAsync: async (sql: string) => {
      db.exec(sql);
    },
    getAllAsync: async <T>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...(params as never[])) as T[],
    getFirstAsync: async <T>(sql: string, ...params: unknown[]) =>
      (db.prepare(sql).get(...(params as never[])) ?? null) as T | null,
    runAsync: async (sql: string, ...params: unknown[]) => {
      const r = db.prepare(sql).run(...(params as never[]));
      return { lastInsertRowId: Number(r.lastInsertRowid ?? 0), changes: Number(r.changes ?? 0) };
    },
    withTransactionAsync: async (task: () => Promise<void>) => {
      db.exec('BEGIN');
      try {
        await task();
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    closeAsync: async () => {
      // Nie zamykamy bazy :memory: przy closeGtfsDb(), bo kolejny openDatabaseAsync czyta z tej samej instancji testowej.
    },
  };
}

test('getActiveServices cofa się do ostatniego kalendarza tygodnia po wygaśnięciu i nie rusza date-scoped', async () => {
  const loader = Module as unknown as {
    _load: (request: string, parent: { filename?: string }, ...rest: unknown[]) => unknown;
  };
  const previousLoad = loader._load;
  const gtfsDbPath = require.resolve('../src/services/gtfsDatabase');
  delete require.cache[gtfsDbPath];

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE calendar (
      service_id TEXT PRIMARY KEY NOT NULL,
      mon INTEGER NOT NULL DEFAULT 0,
      tue INTEGER NOT NULL DEFAULT 0,
      wed INTEGER NOT NULL DEFAULT 0,
      thu INTEGER NOT NULL DEFAULT 0,
      fri INTEGER NOT NULL DEFAULT 0,
      sat INTEGER NOT NULL DEFAULT 0,
      sun INTEGER NOT NULL DEFAULT 0,
      start_date TEXT NOT NULL DEFAULT '',
      end_date TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE calendar_dates (service_id TEXT NOT NULL, date TEXT NOT NULL, exc INTEGER NOT NULL);
    CREATE TABLE trips (trip_id TEXT PRIMARY KEY NOT NULL, route_id TEXT NOT NULL, service_id TEXT NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  `);

  const handles = [makeSqliteDbHandle(db), makeSqliteDbHandle(db)];
  let openCount = 0;
  loader._load = function (request, parent, ...rest) {
    if (parent?.filename === gtfsDbPath && request === 'expo-sqlite') {
      return { openDatabaseAsync: async () => handles[Math.min(openCount++, handles.length - 1)] };
    }
    return previousLoad.call(this, request, parent, ...rest);
  };

  try {
    const { closeGtfsDb, getActiveServices } = require(gtfsDbPath) as typeof import('../src/services/gtfsDatabase');

    // 1. Kalendarz tygodniowy wygasł 2026-12-13, pytanie o poniedziałek 2026-12-14.
    db.exec(`
      INSERT INTO calendar VALUES ('mpk_mon', 1, 1, 1, 1, 0, 0, 0, '20261207', '20261213');
      INSERT INTO calendar VALUES ('mpk_sun', 0, 0, 0, 0, 0, 0, 1, '20261207', '20261213');
    `);
    const expiredMon = await getActiveServices(1, '20261214');
    assert.deepEqual([...expiredMon], ['mpk_mon']);

    // 2. Feed date-scoped (wszystkie flagi dni = 0, jak ZDiT/GZM/WTP): brak fallbacku do wygasłych flag.
    await closeGtfsDb();
    db.exec('DELETE FROM calendar; DELETE FROM calendar_dates;');
    db.exec(`
      INSERT INTO calendar VALUES ('zdit_1', 0, 0, 0, 0, 0, 0, 0, '20261201', '20261213');
      INSERT INTO calendar_dates VALUES ('zdit_2', '20261214', 1);
    `);
    const dateScopedMon = await getActiveServices(1, '20261214');
    assert.deepEqual([...dateScopedMon], ['zdit_2']);
  } finally {
    loader._load = previousLoad;
    delete require.cache[gtfsDbPath];
    db.close();
  }
});

test('checkTimetableForUpdates omija limit 24h i cooldown 12h, gdy lokalny rozkład już wygasł', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-14T12:00:00+01:00') });
  const loader = Module as unknown as {
    _load: (request: string, parent: { filename?: string }, ...rest: unknown[]) => unknown;
  };
  const previousLoad = loader._load;
  const dmPath = require.resolve('../src/services/dataManager');
  delete require.cache[dmPath];

  const meta = new Map<string, string>([
    ['timetable_version', '20261213-mpk20261212'],
    ['gtfs_last_check', new Date().toISOString()],
    ['gtfs_import_complete', '1'],
    ['gtfs_imported_at', new Date().toISOString()],
  ]);
  let downloadedVersion = '';

  loader._load = function (request, parent, ...rest) {
    if (parent?.filename === dmPath) {
      if (request === './gtfsConfig') {
        return { TIMETABLE: { baseUrl: 'https://data.kilometr.app', refreshHours: 24 } };
      }
      if (request === './cityStore') {
        return { getActiveCityIdSync: () => 'wroclaw' };
      }
      if (request === './downloadLimits') {
        return {
          getTimetableDownloadGate: async () => ({ allowed: false, retryAfterMs: 11 * 3600 * 1000 }),
          markTimetableDownloaded: async () => {},
        };
      }
      if (request === './timetableSync') {
        return {
          TimetableSyncAbortedError: class extends Error {},
          fetchManifest: async () => ({
            version: '20261214-mpk20261214',
            db: { path: 'wroclaw/db/kilometr-gtfs.db.gz', sizeBytes: 100, sha256: 'abc' },
          }),
          downloadPrebuiltDb: async (m: { version: string }) => {
            downloadedVersion = m.version;
            meta.set('timetable_version', m.version);
          },
        };
      }
      if (request === './gtfsDatabase') {
        return {
          GTFS_IMPORT_COMPLETE_META: 'gtfs_import_complete',
          getGtfsPresence: async () => ({ stops: 2343, trips: 22885, hasStopTimes: true }),
          getGtfsStats: async () => ({ stops: 2343, routes: 866, trips: 22885, stopTimes: 499812, source: 'network', importedAt: '' }),
          getMeta: async (k: string) => meta.get(k) ?? null,
          getMetaBatch: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, meta.get(k) ?? ''])),
          getTimetableEndDate: async () => '20261213',
          importCalendar: async () => {},
          importCalendarDates: async () => {},
          importRoutes: async () => {},
          importStopTimesBatch: async () => {},
          importStops: async () => {},
          importTrips: async () => {},
          clearGtfsTables: async () => {},
          computeStopWeights: async () => {},
          prepareForBulkImport: async () => {},
          finishBulkImport: async () => {},
          needsStopWeights: async () => false,
          setMeta: async (k: string, v: string) => {
            meta.set(k, v);
          },
        };
      }
      if (request === './offlineCache') return { invalidateLocalTimetableCache: () => {} };
      if (request === './storage') return { kvGet: async () => null, kvRemove: async () => {}, kvSet: async () => {} };
    }
    return previousLoad.call(this, request, parent, ...rest);
  };

  try {
    const { checkTimetableForUpdates } = require(dmPath) as typeof import('../src/services/dataManager');
    await checkTimetableForUpdates();
    assert.equal(downloadedVersion, '20261214-mpk20261214');
    assert.equal(meta.get('timetable_version'), '20261214-mpk20261214');
  } finally {
    loader._load = previousLoad;
    delete require.cache[dmPath];
  }
});

test('gdy R2 ma nadal wygasłą wersję Wrocławia, natywny klient sięga po ZIP Open Data i chroni go przed cofnięciem', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-14T12:00:00+01:00') });
  const loader = Module as unknown as {
    _load: (request: string, parent: { filename?: string }, ...rest: unknown[]) => unknown;
  };
  const previousLoad = loader._load;
  const dmPath = require.resolve('../src/services/dataManager');
  delete require.cache[dmPath];

  let endDate = '20261213';
  const meta = new Map<string, string>([
    ['timetable_version', '20261213-mpk20261212'],
    ['gtfs_import_complete', '1'],
    ['gtfs_imported_at', new Date().toISOString()],
  ]);
  let legacyDownloads = 0;
  let prebuiltDownloads = 0;

  loader._load = function (request, parent, ...rest) {
    if (parent?.filename === dmPath) {
      if (request === './gtfsConfig') {
        return { TIMETABLE: { baseUrl: 'https://data.kilometr.app', refreshHours: 24 } };
      }
      if (request === './cityStore') {
        return { getActiveCityIdSync: () => 'wroclaw' };
      }
      if (request === './downloadLimits') {
        return {
          getTimetableDownloadGate: async () => ({ allowed: false, retryAfterMs: 11 * 3600 * 1000 }),
          markTimetableDownloaded: async () => {},
        };
      }
      if (request === './timetableSync') {
        return {
          TimetableSyncAbortedError: class extends Error {},
          fetchManifest: async () => ({
            version: '20261213-mpk20261212',
            db: { path: 'wroclaw/db/kilometr-gtfs.db.gz', sizeBytes: 100, sha256: 'abc' },
          }),
          downloadPrebuiltDb: async () => {
            prebuiltDownloads++;
          },
        };
      }
      if (request === './gtfsDownloader') {
        return {
          GtfsDownloadError: class extends Error { hint = ''; },
          gtfsDir: () => '/tmp/gtfs/',
          downloadArchiveWithFallback: async () => {
            legacyDownloads++;
            return { uri: '/tmp/gtfs.zip' };
          },
          unzipGtfs: async () => {},
          readGtfsText: async () => '',
          cleanupRawGtfs: async () => {},
        };
      }
      if (request === '../gtfs/csv') {
        return {
          parseRequiredGtfsFiles: async () => ({ stops: [{}], trips: [{}], stopTimesRows: 1 }),
          parseRoutesContent: () => [],
          parseCalendarContent: () => [],
          parseCalendarDatesContent: () => [],
          parseStopTimesBatched: async (_txt: string, cb: (b: unknown[]) => Promise<void>) => {
            await cb([{}]);
          },
        };
      }
      if (request === './gtfsDatabase') {
        return {
          GTFS_IMPORT_COMPLETE_META: 'gtfs_import_complete',
          getGtfsPresence: async () => ({ stops: 2499, trips: 42786, hasStopTimes: true }),
          getGtfsStats: async () => ({ stops: 2499, routes: 139, trips: 42786, stopTimes: 100, source: 'network', importedAt: '' }),
          getMeta: async (k: string) => meta.get(k) ?? null,
          getMetaBatch: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, meta.get(k) ?? ''])),
          getTimetableEndDate: async () => endDate,
          importCalendar: async () => {},
          importCalendarDates: async () => {},
          importRoutes: async () => {},
          importStopTimesBatch: async () => {},
          importStops: async () => {},
          importTrips: async () => {},
          clearGtfsTables: async () => {
            meta.delete('timetable_version');
            meta.delete('gtfs_legacy_for_remote');
          },
          computeStopWeights: async () => {},
          prepareForBulkImport: async () => {},
          finishBulkImport: async () => {
            endDate = '20261220';
          },
          needsStopWeights: async () => false,
          setMeta: async (k: string, v: string) => {
            meta.set(k, v);
          },
        };
      }
      if (request === './offlineCache') return { invalidateLocalTimetableCache: () => {} };
      if (request === './storage') return { kvGet: async () => null, kvRemove: async () => {}, kvSet: async () => {} };
      if (request === './routing/store') return { gtfsStore: { reset: () => {} } };
      if (request === './liveTracker') return { liveTracker: { reset: () => {} } };
    }
    return previousLoad.call(this, request, parent, ...rest);
  };

  try {
    const { importGtfsFromNetwork } = require(dmPath) as typeof import('../src/services/dataManager');
    const first = await importGtfsFromNetwork('wroclaw');
    assert.equal(first, 'updated');
    assert.equal(legacyDownloads, 1);
    assert.equal(prebuiltDownloads, 0);
    assert.equal(meta.get('gtfs_legacy_for_remote'), '20261213-mpk20261212');

    // Kolejne wywołanie przy tym samym starym manifeście R2 nie nadpisuje działającego ZIP-a.
    const second = await importGtfsFromNetwork('wroclaw');
    assert.equal(second, 'upToDate');
    assert.equal(prebuiltDownloads, 0);
  } finally {
    loader._load = previousLoad;
    delete require.cache[dmPath];
  }
});
