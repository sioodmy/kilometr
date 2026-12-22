// Cache szablonu kafelków wektorowych (TileJSON -> bezpośrednie `tiles: [...]`).
// Oszczędza pełny roundtrip sieciowy po `https://tiles.openfreemap.org/planet` przy każdym
// otwarciu mapy online: MapLibre zaczyna pobierać kafelki .pbf od razu przy inicjalizacji.

export const MAP_TILE_SOURCE_STORAGE_KEY = 'kilometr.cache.map_tile_source.v1';

const SOFT_TTL_MS = 12 * 60 * 60 * 1000;
const HARD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4000;

interface ResolvedVectorTiles {
  sourceUrl: string;
  tiles: string[];
  minzoom: number;
  maxzoom: number;
  fetchedAt: number;
}

type OnlineVectorSourceSpec =
  | { type: 'vector'; tiles: string[]; minzoom: number; maxzoom: number }
  | { type: 'vector'; url: string };

let cached: ResolvedVectorTiles | null = null;
let inflight: Promise<ResolvedVectorTiles | null> | null = null;

function isValidTemplate(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    url.length > 0 &&
    url.includes('{z}') &&
    url.includes('{x}') &&
    url.includes('{y}')
  );
}

function parseStored(raw: string, expectedSourceUrl: string, now: number): ResolvedVectorTiles | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ResolvedVectorTiles> | null;
    if (!parsed || parsed.sourceUrl !== expectedSourceUrl) return null;
    if (!Array.isArray(parsed.tiles) || parsed.tiles.length === 0) return null;
    const validTiles = parsed.tiles.filter(isValidTemplate);
    if (validTiles.length === 0) return null;
    const fetchedAt = typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : 0;
    if (!Number.isFinite(fetchedAt) || fetchedAt > now || now - fetchedAt > HARD_TTL_MS) {
      return null;
    }
    const minzoom =
      typeof parsed.minzoom === 'number' && Number.isFinite(parsed.minzoom) ? parsed.minzoom : 0;
    const maxzoom =
      typeof parsed.maxzoom === 'number' && Number.isFinite(parsed.maxzoom) ? parsed.maxzoom : 14;
    return {
      sourceUrl: expectedSourceUrl,
      tiles: validTiles,
      minzoom,
      maxzoom,
      fetchedAt,
    };
  } catch {
    return null;
  }
}

/** Wstrzykuje wcześniej odczytany wpis z dysku/KV synchronicznie przed pierwszym otwarciem mapy. */
export function hydrateOnlineVectorSource(raw: string | null | undefined, sourceUrl: string): boolean {
  if (!raw) return false;
  const entry = parseStored(raw, sourceUrl, Date.now());
  if (!entry) return false;
  if (!cached || cached.sourceUrl !== sourceUrl || entry.fetchedAt > cached.fetchedAt) {
    cached = entry;
  }
  return true;
}

/** Zwraca bezpośrednią konfigurację `tiles: [...]`, gdy mamy świeży szablon, lub fallback `url`. */
export function getCachedOnlineVectorSource(sourceUrl: string): OnlineVectorSourceSpec {
  if (isValidTemplate(sourceUrl)) {
    return { type: 'vector', tiles: [sourceUrl], minzoom: 0, maxzoom: 14 };
  }
  if (cached && cached.sourceUrl === sourceUrl && Date.now() - cached.fetchedAt <= HARD_TTL_MS) {
    return {
      type: 'vector',
      tiles: cached.tiles,
      minzoom: cached.minzoom,
      maxzoom: cached.maxzoom,
    };
  }
  return { type: 'vector', url: sourceUrl };
}

/** Zwraca pierwszy zcachowany szablon URL kafelków (np. dla lokalnego routera MVT). */
export function getCachedOnlineTileTemplate(sourceUrl: string): string | null {
  if (isValidTemplate(sourceUrl)) return sourceUrl;
  if (cached && cached.sourceUrl === sourceUrl && Date.now() - cached.fetchedAt <= HARD_TTL_MS) {
    return cached.tiles[0] ?? null;
  }
  return null;
}

/** Unieważnia lokalny cache (np. po HTTP 404 na starym snapshocie kafli OpenFreeMap). */
export function invalidateOnlineVectorSource(): void {
  cached = null;
  void import('../services/storage')
    .then((m) => m.kvRemove(MAP_TILE_SOURCE_STORAGE_KEY))
    .catch(() => {});
}

async function fetchTileJson(sourceUrl: string): Promise<ResolvedVectorTiles | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(sourceUrl, { signal: ctrl.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      tiles?: unknown[];
      minzoom?: unknown;
      maxzoom?: unknown;
    };
    const validTiles = Array.isArray(body?.tiles) ? body.tiles.filter(isValidTemplate) : [];
    if (validTiles.length === 0) return null;
    const minzoom =
      typeof body.minzoom === 'number' && Number.isFinite(body.minzoom) ? body.minzoom : 0;
    const maxzoom =
      typeof body.maxzoom === 'number' && Number.isFinite(body.maxzoom) ? body.maxzoom : 14;
    const entry: ResolvedVectorTiles = {
      sourceUrl,
      tiles: validTiles,
      minzoom,
      maxzoom,
      fetchedAt: Date.now(),
    };
    cached = entry;
    void import('../services/storage')
      .then((m) => m.kvSet(MAP_TILE_SOURCE_STORAGE_KEY, JSON.stringify(entry)))
      .catch(() => {});
    return entry;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Rozgrzewa cache szablonu kafelków z KV oraz sieci (idempotentnie, bez wyjątków). */
export function prefetchOnlineVectorSource(
  sourceUrl: string,
  forceRefresh = false,
): Promise<ResolvedVectorTiles | null> {
  if (isValidTemplate(sourceUrl)) {
    const direct: ResolvedVectorTiles = {
      sourceUrl,
      tiles: [sourceUrl],
      minzoom: 0,
      maxzoom: 14,
      fetchedAt: Date.now(),
    };
    cached = direct;
    return Promise.resolve(direct);
  }
  const now = Date.now();
  if (!forceRefresh && cached && cached.sourceUrl === sourceUrl && now - cached.fetchedAt < SOFT_TTL_MS) {
    return Promise.resolve(cached);
  }
  if (inflight) return inflight;

  const task = (async () => {
    if (!forceRefresh && (!cached || cached.sourceUrl !== sourceUrl)) {
      try {
        const storage = await import('../services/storage');
        const raw = await storage.kvGet(MAP_TILE_SOURCE_STORAGE_KEY);
        if (raw && hydrateOnlineVectorSource(raw, sourceUrl)) {
          if (cached && Date.now() - cached.fetchedAt < SOFT_TTL_MS) {
            return cached;
          }
        }
      } catch {
        // W środowisku Node bez Expo storage nie istnieje: przechodzimy od razu do fetcha.
      }
    }
    const fresh = await fetchTileJson(sourceUrl);
    return fresh ?? (cached && cached.sourceUrl === sourceUrl ? cached : null);
  })().finally(() => {
    if (inflight === task) inflight = null;
  });

  inflight = task;
  return task;
}
