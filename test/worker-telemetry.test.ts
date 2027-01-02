import '../scripts/stub-expo.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import worker from '../cloudflare/src/index';

interface MockStoredObject {
  bytes: Uint8Array;
  etag: string;
  httpEtag?: string;
}

function toStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createMockBucket(initial: Record<string, MockStoredObject> = {}) {
  const store = new Map<string, MockStoredObject>(Object.entries(initial));
  const getCalls: string[] = [];

  const bucket = {
    async get(key: string) {
      getCalls.push(key);
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        etag: entry.etag,
        httpEtag: entry.httpEtag ?? `"${entry.etag}"`,
        body: toStream(entry.bytes),
        async arrayBuffer() {
          return entry.bytes.buffer.slice(
            entry.bytes.byteOffset,
            entry.bytes.byteOffset + entry.bytes.byteLength,
          );
        },
        async text() {
          return new TextDecoder().decode(entry.bytes);
        },
      };
    },
    async head(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        etag: entry.etag,
        httpEtag: entry.httpEtag ?? `"${entry.etag}"`,
      };
    },
  };

  return {
    bucket,
    store,
    getCalls,
  };
}

function createMockCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
  };
  return {
    ctx,
    async flush() {
      await Promise.all(pending);
    },
  };
}

function jsonBytes(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

test('GET /wroclaw/live-delays.json zwraca 200 i pustą strukturę gdy brak obiektu w R2', async () => {
  const { bucket } = createMockBucket();
  const { ctx } = createMockCtx();
  const req = new Request('https://timetable.kilometr.app/wroclaw/live-delays.json');

  const res = await worker.fetch(req, { TIMETABLE_BUCKET: bucket } as any, ctx as any);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=120, s-maxage=120');
  assert.equal(res.headers.get('Content-Type'), 'application/json; charset=utf-8');

  const body = await res.json();
  assert.deepEqual(body, {
    schemaVersion: 1,
    city: 'wroclaw',
    updatedAtMs: 0,
    ttlSec: 240,
    dayType: 'weekday',
    hour: 0,
    activeVehicles: 0,
    lines: [],
    hubs: [],
    anomalies: [],
  });
});

test('GET /wroclaw/live-delays.json zwraca 200 z CORS/ETag/Cache-Control oraz 304 dla pasującego If-None-Match', async () => {
  const payload = {
    schemaVersion: 1,
    city: 'wroclaw',
    updatedAtMs: 1735488000000,
    ttlSec: 240,
    dayType: 'weekday',
    hour: 14,
    activeVehicles: 128,
    lines: [{ line: '4', medianDelaySec: 120 }],
    hubs: [],
    anomalies: [],
  };
  const { bucket } = createMockBucket({
    'wroclaw/live-delays.json': {
      bytes: jsonBytes(payload),
      etag: 'etag-wroclaw-v1',
    },
  });
  const { ctx, flush } = createMockCtx();

  const res = await worker.fetch(
    new Request('https://timetable.kilometr.app/wroclaw/live-delays.json'),
    { TIMETABLE_BUCKET: bucket } as any,
    ctx as any,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(res.headers.get('ETag'), '"etag-wroclaw-v1"');
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=90, s-maxage=90');
  assert.equal(res.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.deepEqual(await res.json(), payload);

  const res304 = await worker.fetch(
    new Request('https://timetable.kilometr.app/wroclaw/live-delays.json', {
      headers: { 'If-None-Match': '"etag-wroclaw-v1"' },
    }),
    { TIMETABLE_BUCKET: bucket } as any,
    ctx as any,
  );
  assert.equal(res304.status, 304);
  assert.equal(res304.headers.get('ETag'), '"etag-wroclaw-v1"');
  assert.equal(res304.headers.get('Cache-Control'), 'public, max-age=90, s-maxage=90');
  assert.equal(res304.headers.get('Access-Control-Allow-Origin'), '*');
  await flush();
});

test('GET /wroclaw/delay-profiles.json.gz zwraca application/gzip bez Content-Encoding: gzip', async () => {
  const gz = new Uint8Array(gzipSync(Buffer.from(JSON.stringify({ schemaVersion: 1, lines: [] }))));
  const { bucket } = createMockBucket({
    'wroclaw/delay-profiles.json.gz': {
      bytes: gz,
      etag: 'etag-prof-1',
    },
  });
  const { ctx } = createMockCtx();

  const res = await worker.fetch(
    new Request('https://timetable.kilometr.app/wroclaw/delay-profiles.json.gz'),
    { TIMETABLE_BUCKET: bucket } as any,
    ctx as any,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/gzip');
  assert.equal(res.headers.get('Content-Encoding'), null);
  assert.equal(res.headers.get('Content-Length'), String(gz.byteLength));
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=3600, s-maxage=3600');
  assert.equal(res.headers.get('ETag'), '"etag-prof-1"');
  const received = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(received, gz);
});

test('GET /polska/rail-delay-profiles.json.gz zwraca 200 gdy w R2 i 404 gdy brak', async () => {
  const { ctx } = createMockCtx();

  const emptyMock = createMockBucket();
  const res404 = await worker.fetch(
    new Request('https://timetable.kilometr.app/polska/rail-delay-profiles.json.gz'),
    { TIMETABLE_BUCKET: emptyMock.bucket } as any,
    ctx as any,
  );
  assert.equal(res404.status, 404);
  assert.deepEqual(await res404.json(), { error: 'not-built-yet' });
  assert.equal(res404.headers.get('Cache-Control'), 'public, max-age=60');

  const gz = new Uint8Array(gzipSync(Buffer.from(JSON.stringify({ schemaVersion: 1, trains: {} }))));
  const fullMock = createMockBucket({
    'polska/rail-delay-profiles.json.gz': {
      bytes: gz,
      etag: 'etag-rail-prof-1',
    },
  });
  const res200 = await worker.fetch(
    new Request('https://timetable.kilometr.app/polska/rail-delay-profiles.json.gz'),
    { TIMETABLE_BUCKET: fullMock.bucket } as any,
    ctx as any,
  );
  assert.equal(res200.status, 200);
  assert.equal(res200.headers.get('Content-Type'), 'application/gzip');
  assert.equal(res200.headers.get('Content-Encoding'), null);
  assert.equal(res200.headers.get('Cache-Control'), 'public, max-age=3600, s-maxage=3600');
});

test('GET /polska/rail-live-delays.json zwraca 200 z pustą strukturą gdy brak w R2 oraz 200 z danymi z R2', async () => {
  const { ctx } = createMockCtx();

  const emptyMock = createMockBucket();
  const resFallback = await worker.fetch(
    new Request('https://timetable.kilometr.app/polska/rail-live-delays.json'),
    { TIMETABLE_BUCKET: emptyMock.bucket } as any,
    ctx as any,
  );
  assert.equal(resFallback.status, 200);
  assert.equal(resFallback.headers.get('Cache-Control'), 'public, max-age=120, s-maxage=120');
  assert.deepEqual(await resFallback.json(), {
    schemaVersion: 1,
    updatedAtMs: 0,
    ttlSec: 240,
    dayType: 'weekday',
    hour: 0,
    source: 'none',
    activeTrains: 0,
    carriers: [],
    trains: {},
    disruptions: [],
  });

  const payload = {
    schemaVersion: 1,
    updatedAtMs: 1735488100000,
    ttlSec: 240,
    dayType: 'weekday',
    hour: 15,
    source: 'pdp',
    activeTrains: 412,
    carriers: [{ code: 'IC', medianDelaySec: 180 }],
    trains: { '1234': { delaySec: 240 } },
    disruptions: [],
  };
  const fullMock = createMockBucket({
    'polska/rail-live-delays.json': {
      bytes: jsonBytes(payload),
      etag: 'etag-rail-live-1',
    },
  });
  const resHit = await worker.fetch(
    new Request('https://timetable.kilometr.app/polska/rail-live-delays.json'),
    { TIMETABLE_BUCKET: fullMock.bucket } as any,
    ctx as any,
  );
  assert.equal(resHit.status, 200);
  assert.equal(resHit.headers.get('ETag'), '"etag-rail-live-1"');
  assert.equal(resHit.headers.get('Cache-Control'), 'public, max-age=90, s-maxage=90');
  assert.deepEqual(await resHit.json(), payload);
});

test('GET /telemetry/health.json zwraca 200 z danymi z R2', async () => {
  const payload = {
    ok: true,
    updatedAtMs: 1735488200000,
    r2_consecutive_errors: 0,
    activeCities: 15,
  };
  const { bucket } = createMockBucket({
    'telemetry/health.json': {
      bytes: jsonBytes(payload),
      etag: 'etag-health-1',
    },
  });
  const { ctx } = createMockCtx();

  const res = await worker.fetch(
    new Request('https://timetable.kilometr.app/telemetry/health.json'),
    { TIMETABLE_BUCKET: bucket } as any,
    ctx as any,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=60, s-maxage=60');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(await res.json(), payload);
});

test('GET /telemetry/network-summary.json zwraca 200 gdy w R2 i 404 gdy brak', async () => {
  const { ctx } = createMockCtx();

  const emptyMock = createMockBucket();
  const res404 = await worker.fetch(
    new Request('https://timetable.kilometr.app/telemetry/network-summary.json'),
    { TIMETABLE_BUCKET: emptyMock.bucket } as any,
    ctx as any,
  );
  assert.equal(res404.status, 404);
  assert.deepEqual(await res404.json(), { error: 'not-built-yet' });
  assert.equal(res404.headers.get('Cache-Control'), 'public, max-age=60');

  const payload = {
    schemaVersion: 1,
    updatedAtMs: 1735488300000,
    uptimeSecs: 3600,
    totalVehicles: 420,
    totalTrains: 185,
    activeCities: 2,
    totalAnomalies: 3,
    railSource: 'pdp',
    railCarriers: [
      { agency: 'IC', activeTrains: 90, avgDelaySec: 240, p90DelaySec: 480, delayedRatio: 0.35 },
    ],
    cities: [
      {
        city: 'wroclaw',
        activeVehicles: 210,
        withDelayRatio: 0.92,
        avgDelaySec: 95,
        p90DelaySec: 240,
        delayedRatio: 0.25,
        anomaliesCount: 2,
        weather: { tempC: 8.5, condition: 'rain', bufferMultiplier: 1.15 },
        topHubs: [{ name: 'Plac Dominikański', avgDelaySec: 180, severity: 'medium' }],
      },
    ],
  };
  const fullMock = createMockBucket({
    'telemetry/network-summary.json': {
      bytes: jsonBytes(payload),
      etag: 'etag-net-summary-1',
    },
  });
  const res200 = await worker.fetch(
    new Request('https://timetable.kilometr.app/telemetry/network-summary.json'),
    { TIMETABLE_BUCKET: fullMock.bucket } as any,
    ctx as any,
  );
  assert.equal(res200.status, 200);
  assert.equal(res200.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(res200.headers.get('Cache-Control'), 'public, max-age=60, s-maxage=60');
  assert.equal(res200.headers.get('ETag'), '"etag-net-summary-1"');
  assert.equal(res200.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(await res200.json(), payload);
});

test('GET /telemetry/coverage.json zwraca 200 gdy w R2 i 404 gdy brak', async () => {
  const { ctx } = createMockCtx();

  const emptyMock = createMockBucket();
  const res404 = await worker.fetch(
    new Request('https://timetable.kilometr.app/telemetry/coverage.json'),
    { TIMETABLE_BUCKET: emptyMock.bucket } as any,
    ctx as any,
  );
  assert.equal(res404.status, 404);
  assert.deepEqual(await res404.json(), { error: 'not-built-yet' });
  assert.equal(res404.headers.get('Cache-Control'), 'public, max-age=60');

  const payload = {
    schemaVersion: 1,
    updatedAtMs: 1735488400000,
    cities: [
      { city: 'wroclaw', totalVehicles: 210, withDelayCount: 193, withDelayRatio: 0.92 },
    ],
    calibration: {
      tram: { sampleCount: 1200, avgRatioPer10Min: 0.72, estimatedHalfLifeMin: 21.1 },
    },
  };
  const fullMock = createMockBucket({
    'telemetry/coverage.json': {
      bytes: jsonBytes(payload),
      etag: 'etag-coverage-1',
    },
  });
  const res200 = await worker.fetch(
    new Request('https://timetable.kilometr.app/telemetry/coverage.json'),
    { TIMETABLE_BUCKET: fullMock.bucket } as any,
    ctx as any,
  );
  assert.equal(res200.status, 200);
  assert.equal(res200.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(res200.headers.get('Cache-Control'), 'public, max-age=300, s-maxage=300');
  assert.equal(res200.headers.get('ETag'), '"etag-coverage-1"');
  assert.equal(res200.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(await res200.json(), payload);
});

test('GET /_private/backups/kilometr-delays-latest.db.gz zawsze zwraca 404 nawet gdy obiekt istnieje w R2', async () => {
  const { bucket, getCalls } = createMockBucket({
    '_private/backups/kilometr-delays-latest.db.gz': {
      bytes: new Uint8Array([1, 2, 3, 4]),
      etag: 'secret-backup',
    },
  });
  const { ctx } = createMockCtx();

  const res = await worker.fetch(
    new Request('https://timetable.kilometr.app/_private/backups/kilometr-delays-latest.db.gz'),
    { TIMETABLE_BUCKET: bucket } as any,
    ctx as any,
  );
  assert.equal(res.status, 404);
  assert.equal(getCalls.length, 0);
});

test('serveCachedObject zapisuje GET 200 w caches.default i zwraca trafienie z cache oraz 304 z If-None-Match', async () => {
  const payload = { ok: true, activeCities: 15 };
  const { bucket, getCalls } = createMockBucket({
    'telemetry/health.json': {
      bytes: jsonBytes(payload),
      etag: 'etag-cache-1',
    },
  });
  const { ctx, flush } = createMockCtx();

  const cachedMap = new Map<string, Response>();
  const mockDefaultCache = {
    async match(req: Request) {
      const hit = cachedMap.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req: Request, res: Response) {
      cachedMap.set(req.url, res.clone());
    },
  };

  const originalCaches = (globalThis as any).caches;
  (globalThis as any).caches = { default: mockDefaultCache };
  try {
    // HEAD nie zapisuje w caches.default
    const resHead = await worker.fetch(
      new Request('https://timetable.kilometr.app/telemetry/health.json', { method: 'HEAD' }),
      { TIMETABLE_BUCKET: bucket } as any,
      ctx as any,
    );
    assert.equal(resHead.status, 200);
    assert.equal(cachedMap.size, 0);
    assert.equal(getCalls.length, 1);

    // GET 200 trafia do R2 i zapisuje kopię w cache
    const res1 = await worker.fetch(
      new Request('https://timetable.kilometr.app/telemetry/health.json'),
      { TIMETABLE_BUCKET: bucket } as any,
      ctx as any,
    );
    assert.equal(res1.status, 200);
    assert.deepEqual(await res1.json(), payload);
    await flush();
    assert.equal(getCalls.length, 2);
    assert.equal(cachedMap.size, 1);

    // Kolejny GET zwraca trafienie z cache bez ponownego odczytu R2
    const res2 = await worker.fetch(
      new Request('https://timetable.kilometr.app/telemetry/health.json'),
      { TIMETABLE_BUCKET: bucket } as any,
      ctx as any,
    );
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('Access-Control-Allow-Origin'), '*');
    assert.deepEqual(await res2.json(), payload);
    assert.equal(getCalls.length, 2);

    // If-None-Match przy trafieniu z cache zwraca 304
    const res304 = await worker.fetch(
      new Request('https://timetable.kilometr.app/telemetry/health.json', {
        headers: { 'If-None-Match': '"etag-cache-1"' },
      }),
      { TIMETABLE_BUCKET: bucket } as any,
      ctx as any,
    );
    assert.equal(res304.status, 304);
    assert.equal(res304.headers.get('ETag'), '"etag-cache-1"');
    assert.equal(getCalls.length, 2);
  } finally {
    if (originalCaches === undefined) {
      delete (globalThis as any).caches;
    } else {
      (globalThis as any).caches = originalCaches;
    }
  }
});
