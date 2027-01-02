import {
  ensureFootTileFromPackAsync,
  hasFootTileSync,
  loadFootTileAsync,
  routeBikeDetailedRawAsync,
  routeWalkDetailedRawAsync,
  routeFootWaypointsAsync,
  type LocalRouteMode,
  type FootCrossing,
} from '../../modules/kilometr-raptor';
import {
  getCachedOnlineTileTemplate,
  prefetchOnlineVectorSource,
} from '../map/mapTileSource';

import { openGtfsDbHandle, type GtfsDbHandle } from './gtfsDatabase';

export type FootCoord = [number, number];
export type TransitLocalMode = Exclude<LocalRouteMode, 'foot'>;

const MAP_SOURCE_URL =
  process.env.EXPO_PUBLIC_MAP_SOURCE_URL ?? 'https://tiles.openfreemap.org/planet';
const TILE_ZOOM = 14;
const TILE_COUNT = 2 ** TILE_ZOOM;
const DEFAULT_TILE_TEMPLATE =
  'https://tiles.openfreemap.org/planet/20261004_113936_pt/{z}/{x}/{y}.pbf';
const TILE_FETCH_TIMEOUT_MS = 8000;
const MAX_TRANSIT_CHUNK_TILES = 64;
const TILE_LOAD_CONCURRENCY = 6;

const inflightTiles = new Map<string, Promise<boolean>>();

function lonToTileX(lon: number, z = TILE_ZOOM): number {
  const n = 2 ** z;
  return Math.max(0, Math.min(n - 1, Math.floor(((lon + 180) / 360) * n)));
}

function latToTileY(lat: number, z = TILE_ZOOM): number {
  const n = 2 ** z;
  const rad = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return Math.max(0, Math.min(n - 1, Math.floor(y)));
}

function approxDistMeters(a: FootCoord, b: FootCoord): number {
  const cosLat = Math.cos(((a[0] + b[0]) * Math.PI) / 360);
  return Math.hypot((b[0] - a[0]) * 111320, (b[1] - a[1]) * 111320 * cosLat);
}

function tilesForWaypoints(waypoints: ReadonlyArray<FootCoord>): Array<[number, number]> {
  if (waypoints.length === 0) return [];
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const [lat, lon] of waypoints) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }
  if (!Number.isFinite(minLat)) return [];

  // Pad by ~250m so routes near a tile border have the adjacent tile loaded.
  const padLat = 0.0023;
  const padLon = 0.0036;
  const x0 = lonToTileX(minLon - padLon);
  const x1 = lonToTileX(maxLon + padLon);
  const y0 = latToTileY(maxLat + padLat);
  const y1 = latToTileY(minLat - padLat);

  const out: Array<[number, number]> = [];
  const maxSpan = 3;
  for (let x = x0; x <= Math.min(x1, x0 + maxSpan); x++) {
    for (let y = y0; y <= Math.min(y1, y0 + maxSpan); y++) {
      out.push([x, y]);
    }
  }
  return out;
}

function addCorridorTilesForHop(
  from: FootCoord,
  to: FootCoord,
  mode: TransitLocalMode,
  tiles: Map<string, [number, number]>,
): boolean {
  const padLat = mode === 'rail' ? 0.009 : 0.0052;
  const padLon = mode === 'rail' ? 0.0145 : 0.0084;
  const distM = approxDistMeters(from, to);
  const steps = Math.max(1, Math.min(48, Math.ceil(distM / 600)));

  for (let s = 0; s <= steps; s++) {
    const f = s / steps;
    const lat = from[0] + (to[0] - from[0]) * f;
    const lon = from[1] + (to[1] - from[1]) * f;
    const x0 = lonToTileX(lon - padLon);
    const x1 = lonToTileX(lon + padLon);
    const y0 = latToTileY(lat + padLat);
    const y1 = latToTileY(lat - padLat);
    for (let x = x0; x <= x1; x++) {
      if (x < 0 || x >= TILE_COUNT) continue;
      for (let y = y0; y <= y1; y++) {
        if (y < 0 || y >= TILE_COUNT) continue;
        tiles.set(`${x}/${y}`, [x, y]);
      }
    }
    if (tiles.size > MAX_TRANSIT_CHUNK_TILES) return false;
  }
  return true;
}

async function resolveTileUrlTemplate(signal?: AbortSignal): Promise<string> {
  const cached = getCachedOnlineTileTemplate(MAP_SOURCE_URL);
  if (cached) return cached;
  if (signal?.aborted) return DEFAULT_TILE_TEMPLATE;
  const resolved = await prefetchOnlineVectorSource(MAP_SOURCE_URL);
  return resolved?.tiles[0] ?? DEFAULT_TILE_TEMPLATE;
}

async function fetchTileBytes(
  tx: number,
  ty: number,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const template = await resolveTileUrlTemplate(signal);
  const url = template
    .replace('{z}', String(TILE_ZOOM))
    .replace('{x}', String(tx))
    .replace('{y}', String(ty));

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), TILE_FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    return buf.byteLength > 0 ? new Uint8Array(buf) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function ensureSingleFootTile(
  tx: number,
  ty: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (hasFootTileSync(tx, ty)) return true;

  const key = `${tx}/${ty}`;
  const existing = inflightTiles.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      if (await ensureFootTileFromPackAsync(tx, ty)) {
        return true;
      }
      if (signal?.aborted) return false;
      const bytes = await fetchTileBytes(tx, ty, signal);
      if (!bytes || bytes.byteLength === 0) return false;
      return await loadFootTileAsync(tx, ty, bytes);
    } finally {
      inflightTiles.delete(key);
    }
  })();

  inflightTiles.set(key, task);
  return task;
}

async function ensureTilesLoaded(
  tiles: ReadonlyArray<[number, number]>,
  signal?: AbortSignal,
): Promise<boolean> {
  let anyLoaded = false;
  for (let offset = 0; offset < tiles.length; offset += TILE_LOAD_CONCURRENCY) {
    if (signal?.aborted) return false;
    const batch = tiles.slice(offset, offset + TILE_LOAD_CONCURRENCY);
    const res = await Promise.all(batch.map(([x, y]) => ensureSingleFootTile(x, y, signal)));
    if (res.some(Boolean)) anyLoaded = true;
  }
  return anyLoaded && !signal?.aborted;
}

function canRouteFootSync(waypoints: ReadonlyArray<FootCoord>): boolean {
  const tiles = tilesForWaypoints(waypoints);
  if (tiles.length === 0) return false;
  return tiles.every(([tx, ty]) => hasFootTileSync(tx, ty));
}

export async function routeFootLocal(
  waypoints: ReadonlyArray<FootCoord>,
  signal?: AbortSignal,
): Promise<FootCoord[] | null> {
  if (waypoints.length < 2) return null;

  if (canRouteFootSync(waypoints)) {
    const fast = await routeFootWaypointsAsync(waypoints, 'foot');
    if (fast && fast.length >= 2) return fast;
  }

  const tiles = tilesForWaypoints(waypoints);
  if (tiles.length === 0) return null;

  const results = await Promise.all(
    tiles.map(([tx, ty]) => ensureSingleFootTile(tx, ty, signal)),
  );
  if (signal?.aborted || !results.some(Boolean)) {
    return null;
  }

  return routeFootWaypointsAsync(waypoints, 'foot');
}

/** Wyznacza trasę rowerową po kafelkach MVT z14 (preferuje DDR i spokojne ulice). */
const crossingSchema = new WeakMap<GtfsDbHandle, Promise<boolean>>();

async function readCrossings(waypoints: readonly FootCoord[], cityId?: string): Promise<FootCrossing[]> {
  const db = await openGtfsDbHandle(cityId);
  let hasTable = crossingSchema.get(db);
  if (!hasTable) {
    hasTable = db.getFirstAsync("SELECT 1 FROM sqlite_master WHERE name = 'pedestrian_crossings'").then(Boolean);
    crossingSchema.set(db, hasTable);
    hasTable.catch(() => crossingSchema.delete(db));
  }
  if (!(await hasTable)) return [];
  const lat = waypoints.map(([value]) => value);
  const lon = waypoints.map(([, value]) => value);
  const rows = await db.getAllAsync<{ lat1: number; lon1: number; lat2: number; lon2: number; kerb: number }>(
    'SELECT lat1, lon1, lat2, lon2, kerb FROM pedestrian_crossings WHERE lat1 BETWEEN ? AND ? AND lon1 BETWEEN ? AND ?',
    Math.min(...lat) - 0.012, Math.max(...lat) + 0.012,
    Math.min(...lon) - 0.022, Math.max(...lon) + 0.022,
  );
  return rows.map(({ lat1, lon1, lat2, lon2, kerb }) => [lat1, lon1, lat2, lon2, kerb]);
}

export async function routeWheelchairLocal(
  waypoints: readonly FootCoord[],
  cityId?: string,
  signal?: AbortSignal,
  offline = false,
): Promise<{ coords: FootCoord[] | null; blocked: boolean }> {
  const unavailable = { coords: null, blocked: false };
  if (waypoints.length !== 2 || signal?.aborted || approxDistMeters(waypoints[0], waypoints[1]) > 2200) return unavailable;
  const tiles = tilesForWaypoints(waypoints);
  if (!tiles.length) return unavailable;
  const loaded = await Promise.all(tiles.map(([x, y]) => offline
    ? hasFootTileSync(x, y) || ensureFootTileFromPackAsync(x, y)
    : ensureSingleFootTile(x, y, signal)));
  if (!loaded.some(Boolean) || signal?.aborted) return unavailable;
  const crossings = await readCrossings(waypoints, cityId).catch(() => []);
  const coords = await routeFootWaypointsAsync(waypoints, 'foot', crossings);
  if (coords || !offline || !loaded.every(Boolean)) return { coords, blocked: false };

  const regular = await routeFootWaypointsAsync(waypoints, 'foot');
  const blocked = Boolean(regular &&
    approxDistMeters(regular[0], waypoints[0]) <= 15 &&
    approxDistMeters(regular[regular.length - 1], waypoints[1]) <= 15);
  return { coords, blocked };
}

export async function routeBikeLocal(
  waypoints: ReadonlyArray<FootCoord>,
  signal?: AbortSignal,
): Promise<FootCoord[] | null> {
  if (waypoints.length < 2 || signal?.aborted) return null;
  const tiles = new Map<string, [number, number]>();
  for (let i = 0; i < waypoints.length - 1; i++) {
    if (!addCorridorTilesForHop(waypoints[i], waypoints[i + 1], 'bus', tiles)) {
      return null;
    }
  }
  const needed = Array.from(tiles.values());
  if (needed.length === 0) return null;
  const ok = await ensureTilesLoaded(needed, signal);
  if (!ok || signal?.aborted) return null;
  const bike = await routeFootWaypointsAsync(waypoints, 'bike');
  if (bike && bike.length >= 2) return bike;
  return routeFootWaypointsAsync(waypoints, 'foot');
}

async function ensureDetailedCorridorTiles(
  waypoints: ReadonlyArray<FootCoord>,
  signal?: AbortSignal,
): Promise<boolean> {
  const tiles = new Map<string, [number, number]>();
  for (let i = 0; i < waypoints.length - 1; i++) {
    if (!addCorridorTilesForHop(waypoints[i], waypoints[i + 1], 'bus', tiles)) {
      return false;
    }
  }
  const needed = Array.from(tiles.values());
  if (needed.length === 0) return false;
  let loaded = false;
  for (let offset = 0; offset < needed.length; offset += TILE_LOAD_CONCURRENCY) {
    if (signal?.aborted) return false;
    const batch = await Promise.all(needed.slice(offset, offset + TILE_LOAD_CONCURRENCY).map(
      ([x, y]) => hasFootTileSync(x, y) || ensureFootTileFromPackAsync(x, y),
    ));
    loaded ||= batch.some(Boolean);
  }
  return loaded && !signal?.aborted;
}

/** Zwraca surowy JSON trasy rowerowej z metadanymi ulic, skrzyżowań i POI z silnika Rust. */
export async function routeBikeDetailedJsonLocal(
  waypoints: ReadonlyArray<FootCoord>,
  signal?: AbortSignal,
): Promise<string | null> {
  if (waypoints.length < 2 || signal?.aborted) return null;
  if (!(await ensureDetailedCorridorTiles(waypoints, signal))) return null;
  return routeBikeDetailedRawAsync(waypoints);
}

/** Zwraca surowy JSON trasy pieszej z metadanymi ulic, przejść, schodów i POI z silnika Rust. */
export async function routeWalkDetailedJsonLocal(
  waypoints: ReadonlyArray<FootCoord>,
  signal?: AbortSignal,
): Promise<string | null> {
  if (waypoints.length < 2 || signal?.aborted) return null;
  if (!(await ensureDetailedCorridorTiles(waypoints, signal))) return null;
  return routeWalkDetailedRawAsync(waypoints);
}

interface TransitChunkResult {
  coords: FootCoord[];
  routedHops: number;
}

function polylineDistMeters(coords: ReadonlyArray<FootCoord>): number {
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += approxDistMeters(coords[i - 1], coords[i]);
  }
  return total;
}

function appendCoords(target: FootCoord[], part: ReadonlyArray<FootCoord>): void {
  if (part.length === 0) return;
  if (target.length === 0) {
    target.push(...part);
    return;
  }
  const prevEnd = target[target.length - 1];
  const skipFirst = approxDistMeters(prevEnd, part[0]) < 2;
  target.push(...(skipFirst ? part.slice(1) : part));
}

function isValidTramBusFallback(
  routed: ReadonlyArray<FootCoord>,
  from: FootCoord,
  to: FootCoord,
  straightM: number,
): boolean {
  if (routed.length < 2) return false;
  if (approxDistMeters(routed[0], from) > 160) return false;
  if (approxDistMeters(routed[routed.length - 1], to) > 160) return false;
  const routedM = polylineDistMeters(routed);
  if (routedM < straightM * 0.65) return false;
  if (routedM > Math.max(straightM * 1.55, straightM + 180)) return false;
  return true;
}

/**
 * Odporny routing fragmentu trasy: najpierw próbuje pełny Viterbi dla wszystkich
 * przystanków naraz, a przy luce w kafelkach (np. pętla lub wspólny pas TAT) dzieli
 * rekurencyjnie, izolując wyłącznie brakujący odcinek zamiast zrywać całą linię.
 */
async function routeTransitChunkResilient(
  waypoints: ReadonlyArray<FootCoord>,
  mode: TransitLocalMode,
  signal: AbortSignal | undefined,
  routeFn: (pts: ReadonlyArray<FootCoord>, m: TransitLocalMode) => Promise<FootCoord[] | null>,
): Promise<TransitChunkResult | null> {
  if (waypoints.length < 2 || signal?.aborted) return null;
  const hops = waypoints.length - 1;

  const whole = await routeFn(waypoints, mode);
  if (signal?.aborted) return null;
  if (whole && whole.length >= 2) {
    return { coords: whole, routedHops: hops };
  }

  if (waypoints.length === 2) {
    const [from, to] = waypoints;
    const straightM = approxDistMeters(from, to);
    // Na wspólnych pasach tramwajowo-autobusowych OSM/MVT często ma tylko geometrię jezdni.
    if (mode === 'tram' && straightM >= 20 && straightM <= 1600) {
      const busFallback = await routeFn(waypoints, 'bus');
      if (signal?.aborted) return null;
      if (busFallback && isValidTramBusFallback(busFallback, from, to, straightM)) {
        return { coords: busFallback, routedHops: 1 };
      }
    }
    return { coords: [from, to], routedHops: 0 };
  }

  const mid = Math.floor((waypoints.length - 1) / 2);
  const left = await routeTransitChunkResilient(waypoints.slice(0, mid + 1), mode, signal, routeFn);
  if (!left || signal?.aborted) return null;
  const right = await routeTransitChunkResilient(waypoints.slice(mid), mode, signal, routeFn);
  if (!right || signal?.aborted) return null;

  const merged: FootCoord[] = [];
  appendCoords(merged, left.coords);
  appendCoords(merged, right.coords);
  return { coords: merged, routedHops: left.routedHops + right.routedHops };
}

/** Wyznacza przebieg linii (tramwaj, metro, kolej, autobus) po kafelkach wektorowych z14. */
export async function routeTransitLocal(
  waypoints: ReadonlyArray<FootCoord>,
  mode: TransitLocalMode,
  signal?: AbortSignal,
): Promise<FootCoord[] | null> {
  if (waypoints.length < 2 || signal?.aborted) return null;
  for (const pt of waypoints) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return null;
  }

  const path: FootCoord[] = [];
  let routedHops = 0;
  const totalHops = waypoints.length - 1;
  let startIdx = 0;

  while (startIdx < waypoints.length - 1) {
    if (signal?.aborted) return null;

    const chunkTiles = new Map<string, [number, number]>();
    let endIdx = startIdx;
    const anchorStart = path.at(-1) ?? waypoints[startIdx];

    for (let i = startIdx + 1; i < waypoints.length; i++) {
      const hopFrom = i === startIdx + 1 ? anchorStart : waypoints[i - 1];
      const hopTo = waypoints[i];
      const trial = new Map(chunkTiles);
      const fits = addCorridorTilesForHop(hopFrom, hopTo, mode, trial);
      if (!fits) {
        if (endIdx === startIdx) {
          // Pojedynczy odcinek między dwoma przystankami przekracza budżet kafelków.
          return null;
        }
        break;
      }
      chunkTiles.clear();
      for (const [k, v] of trial) chunkTiles.set(k, v);
      endIdx = i;
    }

    const needed = Array.from(chunkTiles.values());
    if (needed.length === 0) return null;

    const ok = await ensureTilesLoaded(needed, signal);
    if (!ok || signal?.aborted) return null;

    const chunkWaypoints: FootCoord[] = [anchorStart, ...waypoints.slice(startIdx + 1, endIdx + 1)];
    const chunkRes = await routeTransitChunkResilient(
      chunkWaypoints,
      mode,
      signal,
      (pts, m) => routeFootWaypointsAsync(pts, m),
    );
    if (!chunkRes || chunkRes.coords.length < 2 || signal?.aborted) return null;

    routedHops += chunkRes.routedHops;
    appendCoords(path, chunkRes.coords);
    startIdx = endIdx;
  }

  // Zwracamy wynik tylko wtedy, gdy przynajmniej połowa odcinków poszła po realnej sieci.
  if (signal?.aborted || path.length < 2 || routedHops === 0 || routedHops * 2 < totalHops) {
    return null;
  }
  return path;
}
