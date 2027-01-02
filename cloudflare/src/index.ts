/**
 * kilometr-timetable - Worker serwujący gotowe rozkłady (Cloudflare free tier).
 *
 * Per-miasto:
 * - GET /{miasto}/manifest.json           → manifest buildu z R2
 * - GET /{miasto}/disruptions.json        → ustrukturyzowane alerty i utrudnienia z R2 (cache 120s)
 * - GET /{miasto}/stop-hints.json         → mikrowskazówki lokalizacyjne przystanków z R2
 * - GET /{miasto}/hubs3d/manifest.json    → indeks modeli 3D węzłów przesiadkowych z R2
 * - GET /{miasto}/hubs3d/{hub}.glb.gz     → skompresowany model 3D GLB węzła z R2
 * - GET /{miasto}/pois.json.gz            → snapshot POI OSM z R2 (cache buildu i fallback)
 * - GET /{miasto}/pois-manifest.json      → manifest osobnej bazy POI z R2
 * - GET /{miasto}/delay-profiles.json.gz  → profile opóźnień (Warstwa A) z R2
 * - GET /{miasto}/live-delays.json        → live opóźnienia (Warstwa B) z R2
 * - GET /{miasto}/db/kilometr-pois.db.gz    → skompresowana baza POI SQLite z R2 (Range, ETag)
 * - GET /{miasto}/db/kilometr-gtfs.db.gz  → skompresowany prebuilt SQLite z R2 (Range, ETag)
 * - GET /maps/{miasto}-tiles.ktp          → pakiet kafli offline z R2
 * Miasta: wroclaw, krakow, gzm, warszawa, poznan, trojmiasto, lodz,
 * szczecin, kielce, olsztyn, bialystok, opole, rzeszow, lublin, radom (allowlista CITIES niżej).
 * Poza miastami: dataset `polska` (ogólnopolska baza kolejowa):
 * - GET /polska/manifest.json
 * - GET /polska/rail-delay-profiles.json.gz
 * - GET /polska/rail-live-delays.json
 * - GET /polska/db/kilometr-gtfs-polska.db.gz
 * - GET /telemetry/health.json            → status kolektora telemetrii z R2
 * - GET /telemetry/network-summary.json   → publiczne podsumowanie stanu sieci z R2
 * - GET /telemetry/coverage.json          → pokrycie telemetrii z R2
 *
 * - GET /api/kd/departures     → PDP /operations (sekret po stronie serwera,
 *                                 wymaga nagłówka X-Proxy-Token, cache 120 s -
 *                                 aplikacja tego NA RAZIE nie woła)
 * - GET /api/kd/schedule       → PDP /schedules (cache 1 h, jw.)
 * - GET /api/rail/delays       → live opóźnienia i perony PKP PLK z mkuran.pl (Edge cache 30s)
 * - GET /voices/wilga-pl/{wersja}/... → model, fonemizer i licencja Wilgi z R2
 * - GET /health
 *
 * UWAGA: klucz PDP_API_KEY jest sekretem Workera (`wrangler secret put`),
 * nigdy nie trafia do repo ani do aplikacji mobilnej.
 */

import { handleRailDelays } from './railDelays';

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

interface R2ObjectLike {
  readonly size: number;
  readonly etag?: string;
  readonly httpEtag?: string;
}

interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream;
}

interface R2BucketLike {
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
}

export interface Env {
  TIMETABLE_BUCKET: R2BucketLike;
  /** Sekret Workera. Lokalnie: `wrangler dev --var PDP_API_KEY:...` albo .dev.vars (gitignore). */
  PDP_API_KEY?: string;
  /** Token wymagany przez /api/kd/*. Bez niego proxy PDP jest wyłączone. */
  PDP_PROXY_TOKEN?: string;
}

/** Miasta z buildami w R2. Nowe miasto = dopisz slug + workflow z --city. */
const CITIES = [
  'wroclaw',
  'krakow',
  'gzm',
  'warszawa',
  'poznan',
  'trojmiasto',
  'lodz',
  'szczecin',
  'kielce',
  'olsztyn',
  'bialystok',
  'opole',
  'rzeszow',
  'lublin',
  'radom',
  'bydgoszcz',
  'torun',
  'elblag',
  'gorzow',
  'czestochowa',
  'zielonagora',
  'rybnik',
  'slupsk',
  'walbrzych',
  'kalisz',
  'siedlce',
  'lomza',
  'krosno',
  'jaslo',
  'olkusz',
  'chrzanow',
  'bochnia',
  'ilawa',
  'bielskobiala',
  'koszalin',
  'piotrkow',
  'tomaszow',
  'skarzysko',
  'oswiecim',
  'swinoujscie',
  'zakopane',
  'plock',
  'tarnow',
  'legnica',
  'jastrzebie',
  'pila',
  'konin',
  'suwalki',
  'ostrowiec',
  'stalowawola',
  'przemysl',
  'elk',
  'leszno',
  'chelm',
  'mielec',
  'tczew',
  'ostroleka',
  'starachowice',
  'kutno',
  'kolobrzeg',
  'radomsko',
  'boleslawiec',
  'cieszyn',
  'zywiec',
  'krasnik',
  'grodzisk',
  'pruszkow',
  'sochaczew',
  'minskmazowiecki',
  'otwock',
  'nowydwormaz',
  'zabki',
  'pabianice',
  'zgierz',
  'grudziadz',
  'stargard',
  'gniezno',
  'jaworzno',
  'kedzierzynkozle',
  'zamosc',
  'raciborz',
  'belchatow',
  'tarnobrzeg',
  'skierniewice',
  'zawiercie',
  'starogard',
  'zdunskawola',
  'nysa',
  'malbork',
  'sieradz',
  'szczecinek',
  'nowasol',
  'olesnica',
  'czechowicedziedzice',
  'ostroda',
  'nowytarg',
  'augustow',
  'ketrzyn',
  'zgorzelec',
  'polkowice',
  'gorlice',
  'jarocin',
  'wrzesnia',
  'walcz',
  'gizycko',
  'zagan',
  'koscierzyna',
  'krotoszyn',
  'sandomierz',
  'bartoszyce',
  'wielun',
  'mragowo',
  'swiecie',
  'wagrowiec',
  'bielskpodlaski',
  'dzialdowo',
  'brzesko',
  'gostyn',
  'chodziez',
  'lidzbarkwarminski',
  'pszczyna',
  'wodzislaw',
  'zabkowice',
  'strzelin',
  'srodaslaska',
  'jedrzejow',
  'kozienice',
  'oborniki',
  'wieliczka',
  'myszkow',
  'slubice',
  'kartuzy',
] as const;

/** Dataset ogólnopolski (baza kolejowa), nie miasto: brak map i disruptów. */
const POLSKA = 'polska' as const;

/** Regex ścieżek per-zbiór (miasta + polska), żeby nowy slug nie wymagał edycji routingu. */
const CITY_PATH_RE = new RegExp(`^/(${[...CITIES, POLSKA].join('|')})(/.*)$`);

const PDP_BASE = 'https://pdp-api.plk-sa.pl';

const dbKeyFor = (city: string): string =>
  city === POLSKA ? 'polska/db/kilometr-gtfs-polska.db.gz' : `${city}/db/kilometr-gtfs.db.gz`;
const dbPathFor = (city: string): string =>
  city === POLSKA ? '/db/kilometr-gtfs-polska.db.gz' : '/db/kilometr-gtfs.db.gz';
const manifestKeyFor = (city: string): string => `${city}/manifest.json`;
const disruptionsKeyFor = (city: string): string => `${city}/disruptions.json`;
const stopHintsKeyFor = (city: string): string => `${city}/stop-hints.json`;
const hub3dManifestKeyFor = (city: string): string => `${city}/hubs3d/manifest.json`;
const hub3dModelKeyFor = (city: string, hub: string): string => `${city}/hubs3d/${hub}.glb.gz`;
/**
 * Snapshot adresów OSM (cache buildu timetable.yml): świeży zasila build bez
 * Overpassa, stary jest awaryjnym zapasem. Nigdy nie trafia do telefonu.
 */
const addressesKeyFor = (city: string): string => `${city}/addresses.json.gz`;
/**
 * Snapshot POI OSM (cache buildu timetable.yml): świeży zasila build bez
 * Overpassa, stary jest awaryjnym zapasem, gdy Overpass padnie. Nigdy nie
 * trafia do telefonu, POI siedzą w bazie.
 */
const poisKeyFor = (city: string): string => `${city}/pois.json.gz`;
const poiManifestKeyFor = (city: string): string => `${city}/pois-manifest.json`;
const poiDbKeyFor = (city: string): string => `${city}/db/kilometr-pois.db.gz`;
/**
 * Pakiet kafelków mapy offline. Buduje go workflow map-tiles.yml (--city),
 * a telefon pobiera raz i trzyma lokalnie (osobny plik na miasto).
 */
const mapPackKeyFor = (city: string): string => `maps/${city}-tiles.ktp`;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match, Accept',
  'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Range, Accept-Ranges',
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function json(data: unknown, status = 200, cacheSeconds = 0): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...CORS_HEADERS,
  };
  if (cacheSeconds > 0) headers['Cache-Control'] = `public, max-age=${cacheSeconds}`;
  return new Response(JSON.stringify(data), { status, headers });
}

function emptyLiveDelaysJson(city: string) {
  return {
    schemaVersion: 1,
    city,
    updatedAtMs: 0,
    ttlSec: 240,
    dayType: 'weekday',
    hour: 0,
    activeVehicles: 0,
    lines: [],
    hubs: [],
    anomalies: [],
  };
}

function emptyRailLiveDelaysJson() {
  return {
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
  };
}

function getDefaultCache(): Cache | null {
  try {
    if (typeof caches === 'undefined') return null;
    const maybeDefault = (caches as unknown as { default?: Cache }).default;
    return maybeDefault ?? null;
  } catch {
    return null;
  }
}

function normalizeEtag(raw: string): string {
  const trimmed = raw.trim();
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  if (withoutWeak.length >= 2 && withoutWeak.startsWith('"') && withoutWeak.endsWith('"')) {
    return withoutWeak.slice(1, -1);
  }
  return withoutWeak;
}

function etagMatches(ifNoneMatch: string | null, etag: string | null | undefined): boolean {
  if (!ifNoneMatch || !etag) return false;
  const target = normalizeEtag(etag);
  for (const part of ifNoneMatch.split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === '*' || normalizeEtag(candidate) === target) {
      return true;
    }
  }
  return false;
}

function cancelStreamQuietly(
  body: ReadableStream | null | undefined,
  ctx?: WorkerExecutionContext,
): void {
  if (!body || typeof body.cancel !== 'function') return;
  const promise = body.cancel().catch(() => {});
  if (ctx?.waitUntil) {
    ctx.waitUntil(promise);
  }
}

/**
 * Serwuje plik telemetrii z R2 z warstwą Cloudflare Cache API, obsługą ETag (304)
 * i opcjonalnym JSON-em zastępczym zamiast 404. Dla .json.gz celowo nie ustawia
 * Content-Encoding: gzip, bo klient sam dekompresuje dane przez fflate.
 */
async function serveCachedObject(
  req: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  key: string,
  contentType: string,
  cacheSeconds: number,
  fallbackJson?: unknown,
): Promise<Response> {
  const cacheControl = `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`;
  const cache = getDefaultCache();
  const cacheKey = new Request(req.url, { method: 'GET' });
  const ifNoneMatch = req.headers.get('If-None-Match');

  if (cache && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedEtag = cached.headers.get('ETag');
        if (etagMatches(ifNoneMatch, cachedEtag)) {
          const headers = new Headers(CORS_HEADERS);
          if (cachedEtag) headers.set('ETag', cachedEtag);
          headers.set('Cache-Control', cached.headers.get('Cache-Control') ?? cacheControl);
          return new Response(null, { status: 304, headers });
        }
        if (req.method === 'HEAD') {
          const headers = new Headers(cached.headers);
          for (const [k, v] of Object.entries(CORS_HEADERS)) {
            if (!headers.has(k)) headers.set(k, v);
          }
          return new Response(null, { status: cached.status, headers });
        }
        return withCors(cached);
      }
    } catch {
      // Lokalny runtime testowy może nie udostępniać działającego caches.default.
    }
  }

  const obj = await env.TIMETABLE_BUCKET.get(key);
  if (!obj) {
    if (fallbackJson !== undefined) {
      return new Response(JSON.stringify(fallbackJson), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=120, s-maxage=120',
          ...CORS_HEADERS,
        },
      });
    }
    return json({ error: 'not-built-yet' }, 404, 60);
  }

  const etag = obj.httpEtag || obj.etag;
  if (etagMatches(ifNoneMatch, etag)) {
    cancelStreamQuietly(obj.body, ctx);
    const headers = new Headers(CORS_HEADERS);
    if (etag) headers.set('ETag', etag);
    headers.set('Cache-Control', cacheControl);
    return new Response(null, { status: 304, headers });
  }

  const headers = new Headers();
  headers.set('Content-Type', contentType);
  if (etag) headers.set('ETag', etag);
  if (typeof obj.size === 'number') headers.set('Content-Length', String(obj.size));
  headers.set('Cache-Control', cacheControl);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }

  if (req.method === 'HEAD') {
    cancelStreamQuietly(obj.body, ctx);
    return new Response(null, { status: 200, headers });
  }

  const response = new Response(obj.body, { status: 200, headers });
  if (cache && req.method === 'GET') {
    try {
      const putPromise = cache.put(cacheKey, response.clone());
      if (ctx?.waitUntil) {
        ctx.waitUntil(putPromise);
      } else {
        void putPromise.catch(() => {});
      }
    } catch {
      // Błąd zapisu do Cache API nie przerywa zwrócenia poprawnej odpowiedzi.
    }
  }
  return response;
}

/**
 * Strumieniuje obiekt z R2 z ETag i cache. Wspólne dla pakietu mapy i innych
 * dużych plików: telefon pobiera całość, ale ETag pozwala sprawdzić, czy nie
 * ma już tej samej wersji.
 */
async function serveObject(
  env: Env,
  key: string,
  contentType: string,
  workflowName: string | null,
  cacheControl = 'public, max-age=300',
): Promise<Response> {
  const obj = await env.TIMETABLE_BUCKET.get(key);
  if (!obj) {
    return json(
      {
        error: 'not-built-yet',
        hint: workflowName ? `Build jeszcze nie wystartował. Odpal workflow ${workflowName} (workflow_dispatch).` : undefined,
      },
      404,
    );
  }
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Length', String(obj.size));
  if (obj.etag) headers.set('ETag', obj.etag);
  headers.set('Cache-Control', cacheControl);
  return new Response(obj.body, { headers });
}

export default {
  async fetch(req: Request, env: Env, ctx: WorkerExecutionContext): Promise<Response> {
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS_HEADERS,
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    const res = await handleRequest(req, env, ctx);
    return withCors(res);
  },
};

async function handleRequest(req: Request, env: Env, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    // HEAD działa jak GET (Runtime sam ucina body) - klient sprawdza rozmiar/ETag.
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return json({ error: 'method-not-allowed' }, 405);

    // Prefiks _private w R2 jest zastrzeżony na kopie zapasowe i nigdy nie jest publiczny.
    if (url.pathname === '/_private' || url.pathname.startsWith('/_private/')) {
      return json({ error: 'not-found' }, 404);
    }

    if (url.pathname === '/health') {
      return json({
        ok: true,
        service: 'kilometr-timetable',
        ts: new Date().toISOString(),
        cities: [...CITIES],
      });
    }

    if (url.pathname === '/telemetry/health.json') {
      return serveCachedObject(
        req,
        env,
        ctx,
        'telemetry/health.json',
        'application/json; charset=utf-8',
        60,
      );
    }

    if (url.pathname === '/telemetry/network-summary.json') {
      return serveCachedObject(
        req,
        env,
        ctx,
        'telemetry/network-summary.json',
        'application/json; charset=utf-8',
        60,
      );
    }

    if (url.pathname === '/telemetry/coverage.json') {
      return serveCachedObject(
        req,
        env,
        ctx,
        'telemetry/coverage.json',
        'application/json; charset=utf-8',
        300,
      );
    }

    const voice = /^\/voices\/wilga-pl\/\d+\.\d+\.\d+\/(model\.onnx|wilga_pl\.wasm|LICENSE|NOTICE)$/.exec(url.pathname);
    if (voice) {
      const file = voice[1];
      const contentType = file === 'model.onnx' ? 'application/octet-stream'
        : file === 'wilga_pl.wasm' ? 'application/wasm'
        : 'text/plain; charset=utf-8';
      return serveObject(env, url.pathname.slice(1), contentType, null, 'public, max-age=31536000, immutable');
    }

    if (url.pathname === '/api/rail/delays') {
      return handleRailDelays(req, ctx);
    }

    // Ścieżki per-miasto: /{miasto}/manifest.json, /{miasto}/disruptions.json, /{miasto}/stop-hints.json, /{miasto}/pois.json.gz, /{miasto}/db/..., /maps/{miasto}-tiles.ktp
    const cityMatch = CITY_PATH_RE.exec(url.pathname);
    if (cityMatch) {
      const [, city, rest] = cityMatch;
      if (rest === '/manifest.json') {
        return serveManifest(env, manifestKeyFor(city));
      }
      if (rest === '/disruptions.json') {
        return serveDisruptions(env, disruptionsKeyFor(city));
      }
      if (city !== POLSKA && rest === '/delay-profiles.json.gz') {
        return serveCachedObject(
          req,
          env,
          ctx,
          `${city}/delay-profiles.json.gz`,
          'application/gzip',
          3600,
        );
      }
      if (city !== POLSKA && rest === '/live-delays.json') {
        return serveCachedObject(
          req,
          env,
          ctx,
          `${city}/live-delays.json`,
          'application/json; charset=utf-8',
          90,
          emptyLiveDelaysJson(city),
        );
      }
      if (city === POLSKA && rest === '/rail-delay-profiles.json.gz') {
        return serveCachedObject(
          req,
          env,
          ctx,
          'polska/rail-delay-profiles.json.gz',
          'application/gzip',
          3600,
        );
      }
      if (city === POLSKA && rest === '/rail-live-delays.json') {
        return serveCachedObject(
          req,
          env,
          ctx,
          'polska/rail-live-delays.json',
          'application/json; charset=utf-8',
          90,
          emptyRailLiveDelaysJson(),
        );
      }
      if (rest === '/stop-hints.json') {
        return serveObject(
          env,
          stopHintsKeyFor(city),
          'application/json; charset=utf-8',
          'stop-hints',
        );
      }
      if (rest === '/hubs3d/manifest.json') {
        return serveObject(
          env,
          hub3dManifestKeyFor(city),
          'application/json; charset=utf-8',
          'hubs3d',
          'public, max-age=3600',
        );
      }
      const hub3dMatch = /^\/hubs3d\/([a-z0-9_]+)\.glb\.gz$/.exec(rest);
      if (hub3dMatch) {
        return serveObject(
          env,
          hub3dModelKeyFor(city, hub3dMatch[1]),
          'application/gzip',
          'hubs3d',
          'public, max-age=86400',
        );
      }
      if (rest === dbPathFor(city)) {
        return serveDb(req, env, dbKeyFor(city));
      }
      if (rest === '/addresses.json.gz') {
        return serveObject(env, addressesKeyFor(city), 'application/gzip', 'timetable.yml');
      }
      if (rest === '/pois.json.gz') {
        return serveObject(env, poisKeyFor(city), 'application/gzip', 'timetable.yml');
      }
      if (rest === '/pois-manifest.json') {
        return serveObject(env, poiManifestKeyFor(city), 'application/json; charset=utf-8', 'poi-db.yml');
      }
      if (rest === '/db/kilometr-pois.db.gz') {
        return serveDb(req, env, poiDbKeyFor(city), 'poi-db.yml');
      }
    }
    const mapMatch = /^\/maps\/([a-z]+)-tiles\.ktp$/.exec(url.pathname);
    if (mapMatch && (CITIES as readonly string[]).includes(mapMatch[1] as (typeof CITIES)[number])) {
      return serveObject(
        env,
        mapPackKeyFor(mapMatch[1]),
        'application/octet-stream',
        'map-tiles.yml',
      );
    }

    if (url.pathname === '/api/kd/departures' || url.pathname === '/api/kd/schedule') {
      return proxyPdp(
        req,
        env,
        ctx,
        url.pathname === '/api/kd/departures' ? 'operations' : 'schedules',
      );
    }

    return json({ error: 'not-found' }, 404);
}

async function serveManifest(env: Env, key: string): Promise<Response> {
  const obj = await env.TIMETABLE_BUCKET.get(key);
  if (!obj) {
    return json(
      {
        error: 'not-built-yet',
        hint: 'Build jeszcze nie wystartował. Odpal workflow timetable.yml (workflow_dispatch).',
      },
      404,
    );
  }
  const headers = new Headers();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (obj.etag) headers.set('ETag', obj.etag);
  // 60 s cache w przeglądarce / CDN, żeby nie dusić R2 przy wielu sprawdzeniach.
  headers.set('Cache-Control', 'public, max-age=60');
  return new Response(obj.body, { headers });
}

async function serveDisruptions(env: Env, key: string): Promise<Response> {
  const obj = await env.TIMETABLE_BUCKET.get(key);
  if (!obj) {
    // Brak alertów = pusta lista w formacie feedu, a nie 404.
    // Telefon traktuje to jako brak utrudnień w mieście i nie loguje błędu.
    return json({ alerts: [], generatedAt: new Date().toISOString() }, 200, 120);
  }
  const headers = new Headers();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (obj.etag) headers.set('ETag', obj.etag);
  // 120 s cache w przeglądarce / CDN - alerty odświeżamy co 20 minut,
  // więc krótszy cache jest świeży, ale nie obciąża R2.
  headers.set('Cache-Control', 'public, max-age=120');
  return new Response(obj.body, { headers });
}

async function serveDb(req: Request, env: Env, key: string, workflowName = 'timetable.yml'): Promise<Response> {
  // HEAD daje pełny rozmiar obiektu, zanim poprosimy R2 o fragment.
  const head = await env.TIMETABLE_BUCKET.head(key);
  if (!head) {
    return json(
      {
        error: 'not-built-yet',
        hint: `Baza SQLite jeszcze nie istnieje w R2. Odpal ${workflowName}.`,
      },
      404,
    );
  }

  const size = head.size;
  const range = parseRange(req.headers.get('Range'), size);

  if (range === 'unsatisfiable') {
    const headers = new Headers();
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Content-Range', `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }

  const obj = range
    ? await env.TIMETABLE_BUCKET.get(key, { range: { offset: range.offset, length: range.length } })
    : await env.TIMETABLE_BUCKET.get(key);
  if (!obj) {
    return json(
      {
        error: 'not-built-yet',
        hint: `Baza SQLite jeszcze nie istnieje w R2. Odpal ${workflowName}.`,
      },
      404,
    );
  }

  const headers = new Headers();
  // Celowo octet-stream + brak Content-Encoding: gzip - plik NA DYSKU to .db.gz,
  // telefon sam go dekompresuje po pobraniu. Gdyby Worker dał Content-Encoding:
  // gzip, przeglądarka/fetch rozpakowałaby go po cichu w locie, niszcząc logikę
  // dekompresji po stronie klienta.
  headers.set('Content-Type', 'application/octet-stream');
  headers.set('Accept-Ranges', 'bytes');
  if (obj.etag) headers.set('ETag', obj.etag);
  headers.set('Cache-Control', 'public, max-age=3600');

  if (range) {
    const end = range.offset + range.length - 1;
    headers.set('Content-Range', `bytes ${range.offset}-${end}/${size}`);
    headers.set('Content-Length', String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }

  headers.set('Content-Length', String(size));
  return new Response(obj.body, { status: 200, headers });
}

/**
 * Parsuje pojedynczy zakres bajtów i przycina go do rozmiaru obiektu.
 * Zwraca null (całość), "unsatisfiable" (416) albo offset i długość.
 */
function parseRange(
  h: string | null,
  size: number,
): { offset: number; length: number } | 'unsatisfiable' | null {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return null;
  if (size <= 0) return 'unsatisfiable';

  // Suffix range: bytes=-500 to ostatnie 500 bajtów.
  if (rawStart === '') {
    const suffix = parseInt(rawEnd, 10);
    if (Number.isNaN(suffix) || suffix <= 0) return 'unsatisfiable';
    const offset = Math.max(size - suffix, 0);
    return { offset, length: size - offset };
  }

  const offset = parseInt(rawStart, 10);
  if (Number.isNaN(offset) || offset >= size) return 'unsatisfiable';
  const end = rawEnd === '' ? size - 1 : Math.min(parseInt(rawEnd, 10), size - 1);
  if (Number.isNaN(end) || end < offset) return 'unsatisfiable';
  return { offset, length: end - offset + 1 };
}

async function proxyPdp(
  req: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  endpoint: 'operations' | 'schedules',
): Promise<Response> {
  // Publiczne proxy bez tokenu zużywałoby limit PDP i sekret Workera.
  const proxyToken = env.PDP_PROXY_TOKEN;
  if (!proxyToken) {
    return json(
      {
        error: 'pdp-proxy-disabled',
        hint: 'Ustaw PDP_PROXY_TOKEN w Workerze, żeby włączyć proxy.',
      },
      503,
    );
  }
  if (!tokensEqual(req.headers.get('X-Proxy-Token') ?? '', proxyToken)) {
    return json({ error: 'unauthorized' }, 401);
  }

  const key = env.PDP_API_KEY;
  if (!key) {
    return json(
      { error: 'pdp-not-configured', hint: 'Klucz PDP_API_KEY nie jest ustawiony w Workerze.' },
      503,
    );
  }

  const inUrl = new URL(req.url);
  const outUrl = new URL(`${PDP_BASE}/${endpoint}${inUrl.search}`);

  // Cache API Cloudflare: redukuje ruch do PDP (limit rate'u).
  const cacheKey = new Request(outUrl.toString(), { headers: req.headers });
  const cache = getDefaultCache();
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const res = await fetch(outUrl.toString(), {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
      'User-Agent': 'kilometr-timetable-worker/1.0',
    },
  });

  const body = await res.arrayBuffer();
  const ttl = endpoint === 'operations' ? 120 : 3600;
  const headers = new Headers();
  headers.set('Content-Type', res.headers.get('Content-Type') ?? 'application/json; charset=utf-8');
  headers.set('Cache-Control', `public, max-age=${ttl}`);

  const out = new Response(body, { status: res.status, headers });
  if (res.ok && cache) ctx.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}

/** Porównuje tokeny bez zwracania uwagi na pozycję pierwszej różnicy. */
function tokensEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
