import * as FileSystem from 'expo-file-system/legacy';
import { gunzipSync } from 'fflate';
import { HUB3D_INDEX, type Hub3DIndexEntry } from '../data/hub3dIndex';
import { distanceMeters } from '../gtfs/geo';
import { TIMETABLE } from './gtfsConfig';
import { writeBinaryFile } from './writeBinaryFile';

interface Hub3DLandmark {
  name: string;
  x: number;
  z: number;
  y?: number;
  kind?: string;
}

export interface Hub3DStop {
  key: string;
  pole: string;
  name: string;
  lat: number;
  lon: number;
  x: number;
  z: number;
  aliases?: string[];
  modes: string[];
  hasTrolley?: boolean;
  lines: string[];
  dir?: [number, number] | null;
  hint: string;
}

interface Hub3DCamera {
  target: [number, number, number];
  yaw: number;
  pitch: number;
  dist: number;
}

export interface Hub3DEntry {
  key: string;
  title: string;
  shortTitle?: string;
  center: [number, number];
  bbox: [number, number, number, number];
  camera: Hub3DCamera;
  showAllArrows?: boolean;
  glbBytes: number;
  glbGzipBytes: number;
  landmarks: Hub3DLandmark[];
  stops: Hub3DStop[];
}

export interface Hub3DCityManifest {
  schemaVersion: number;
  city: string;
  generatedAt: string;
  hubs: Record<string, Hub3DEntry>;
}

export interface Hub3DStopQuery {
  stopCode?: string | null;
  stopId?: string | null;
  stopName?: string | null;
  lat?: number | null;
  lon?: number | null;
  mode?: string | null;
}

const MANIFEST_REFRESH_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 18_000;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const manifestMemCache = new Map<string, Hub3DCityManifest>();
const manifestInflight = new Map<string, Promise<Hub3DCityManifest | null>>();
const modelMemCache = new Map<string, string>();
const modelInflight = new Map<string, Promise<string>>();

function normalizePolish(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(
      /[ąćęłńóśźż]/g,
      (c) =>
        ({
          ą: 'a',
          ć: 'c',
          ę: 'e',
          ł: 'l',
          ń: 'n',
          ó: 'o',
          ś: 's',
          ź: 'z',
          ż: 'z',
        })[c] || c,
    );
}

function normalizeStopNameSnake(value: string | null | undefined): string {
  return normalizePolish(value)
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+\d{2}[a-z]?$/i, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeStopSlug(value: string | null | undefined): string {
  return normalizePolish(value)
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizeHub3DCity(cityId: string | null | undefined): string {
  const c = normalizePolish(cityId).trim();
  if (c === 'gdansk' || c === 'gdynia' || c === 'sopot' || c === 'trojmiasto') return 'trojmiasto';
  if (c === 'katowice' || c === 'metropolia' || c === 'gzm') return 'gzm';
  if (c === 'warsaw' || c === 'warszawa') return 'warszawa';
  return c;
}

/** Rzutowanie (lat, lon) na lokalny układ metryczny modelu GLB (X = wschód, Z = południe). */
export function projectLatLonToHubLocal(
  lat: number,
  lon: number,
  centerLat: number,
  centerLon: number,
): [number, number] {
  const cosLat = Math.cos((centerLat * Math.PI) / 180);
  const x = (lon - centerLon) * 111_320 * cosLat;
  const z = -(lat - centerLat) * 111_320;
  return [x, z];
}

/** Wyznacza jednostkowy wektor [dx, dz] (X = wschód, Z = południe) kierunku wyjazdu z przystanku na podstawie polilinii [lat, lon][]. */
export function resolveStopDepartureDir(
  coords: ReadonlyArray<readonly [number, number]> | null | undefined,
  fromLat: number | null | undefined,
  fromLon: number | null | undefined,
  lookAheadMeters = 30,
  maxOffsetMeters = 80,
): [number, number] | null {
  if (!coords || coords.length < 2) return null;
  if (fromLat == null || fromLon == null || !Number.isFinite(fromLat) || !Number.isFinite(fromLon)) {
    return null;
  }

  let bestIdx = 0;
  let bestT = 0;
  let bestDist = Infinity;
  let startX = 0;
  let startZ = 0;

  for (let i = 0; i < coords.length - 1; i++) {
    const [aLat, aLon] = coords[i];
    const [bLat, bLon] = coords[i + 1];
    const [ax, az] = projectLatLonToHubLocal(aLat, aLon, fromLat, fromLon);
    const [bx, bz] = projectLatLonToHubLocal(bLat, bLon, fromLat, fromLon);
    const vx = bx - ax;
    const vz = bz - az;
    const len2 = vx * vx + vz * vz;
    const t = len2 > 1e-6 ? Math.max(0, Math.min(1, (-ax * vx - az * vz) / len2)) : 0;
    const px = ax + t * vx;
    const pz = az + t * vz;
    const d = Math.hypot(px, pz);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
      bestT = t;
      startX = px;
      startZ = pz;
    }
  }

  if (bestDist > maxOffsetMeters) return null;

  let curX = startX;
  let curZ = startZ;
  let remaining = lookAheadMeters;
  let endX = startX;
  let endZ = startZ;

  for (let i = bestIdx; i < coords.length - 1; i++) {
    const [bLat, bLon] = coords[i + 1];
    const [bx, bz] = projectLatLonToHubLocal(bLat, bLon, fromLat, fromLon);
    const segDx = bx - curX;
    const segDz = bz - curZ;
    const segLen = Math.hypot(segDx, segDz);
    if (segLen >= remaining && segLen > 1e-6) {
      const f = remaining / segLen;
      endX = curX + segDx * f;
      endZ = curZ + segDz * f;
      break;
    }
    remaining -= segLen;
    curX = bx;
    curZ = bz;
    endX = bx;
    endZ = bz;
    // Jeśli ostatni odcinek startował z t > 0, kolejna iteracja rusza już od pełnego wierzchołka.
    if (i === bestIdx && bestT > 0) bestT = 0;
  }

  const dx = endX - startX;
  const dz = endZ - startZ;
  const len = Math.hypot(dx, dz);
  if (len < 6) return null;
  return [+(dx / len).toFixed(4), +(dz / len).toFixed(4)];
}

export function isPointInHub3DBounds(
  lat: number,
  lon: number,
  bbox: readonly [number, number, number, number],
  marginMeters = 25,
): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  const [south, west, north, east] = bbox;
  const midLat = (south + north) * 0.5;
  const dLat = marginMeters / 111_320;
  const dLon = marginMeters / (111_320 * Math.max(0.2, Math.cos((midLat * Math.PI) / 180)));
  return lat >= south - dLat && lat <= north + dLat && lon >= west - dLon && lon <= east + dLon;
}

function expandStopIdCandidates(raw: string | null | undefined): string[] {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return [];
  const out = new Set<string>([trimmed]);
  let cur = trimmed;
  if (cur.startsWith('stop-')) {
    cur = cur.slice(5);
    out.add(cur);
  }
  const prefixed = cur.match(/^(?:KRK:[ATM]|GDA|GDY):(.+)$/i);
  if (prefixed) {
    out.add(prefixed[1]);
    cur = prefixed[1];
  }
  const geohash = cur.match(/^([a-z0-9-]+\d{2,4}[a-z]?)-[a-z0-9]{4,6}$/i);
  if (geohash) out.add(geohash[1]);

  if (/^\d{4,5}$/.test(cur)) {
    const pad5 = cur.padStart(5, '0');
    out.add(pad5);
    out.add(`1${pad5}`);
  } else if (/^1\d{5}$/.test(cur)) {
    out.add(cur.slice(1));
  }
  return [...out];
}

function buildCompositeKeys(stopName?: string | null, stopCode?: string | null): string[] {
  if (!stopName) return [];
  const clean = stopName.replace(/\s*\([^)]*\)/g, '').trim();
  const trailing = clean.match(/^(.*?)\s+(\d{2,4}[a-z]?)$/i);
  const baseName = trailing ? trailing[1] : clean;
  const code = (
    stopCode ||
    stopName.match(/(?:peron|słupek|stanowisko)\s*(\d+)/i)?.[1] ||
    trailing?.[2] ||
    ''
  ).trim();
  if (!code) return [];
  const baseSlug = normalizeStopSlug(baseName);
  const pad2 = code.padStart(2, '0');
  const noZero = code.replace(/^0+/, '');
  return [
    `${baseSlug}${code}`,
    `${baseSlug}${pad2}`,
    `${baseSlug}${noZero}`,
    `${baseSlug}-${code}`,
    `${baseSlug}-${pad2}`,
  ];
}

function shouldSkipMode(query: Hub3DStopQuery): boolean {
  if (query.mode === 'train' || query.mode === 'subway' || query.mode === 'bike' || query.mode === 'walk') {
    return true;
  }
  const id = (query.stopId ?? '').trim();
  return id.startsWith('pl:') || id.startsWith('stop-pl:');
}

/**
 * Synchroniczne i 100% offline wykrywanie, czy przystanek należy do jednego z 73 węzłów 3D.
 */
export function findHub3DForStop(
  cityId: string | null | undefined,
  query: Hub3DStopQuery,
): Hub3DIndexEntry | null {
  if (shouldSkipMode(query)) return null;
  const city = normalizeHub3DCity(cityId);
  const entries = HUB3D_INDEX[city];
  if (!entries || !entries.length) return null;

  const idCandidates = new Set<string>([
    ...expandStopIdCandidates(query.stopId),
    ...expandStopIdCandidates(query.stopCode).filter((c) => !/^\d{1,3}$/.test(c)),
    ...buildCompositeKeys(query.stopName, query.stopCode),
  ]);

  if (idCandidates.size > 0) {
    for (const entry of entries) {
      for (const sk of entry.s) {
        if (idCandidates.has(sk)) return entry;
      }
    }
  }

  const snakeName = normalizeStopNameSnake(query.stopName);
  const hasCoords =
    query.lat != null &&
    query.lon != null &&
    Number.isFinite(query.lat) &&
    Number.isFinite(query.lon);

  if (hasCoords) {
    for (const entry of entries) {
      if (isPointInHub3DBounds(query.lat!, query.lon!, entry.b, 35)) {
        if (!snakeName || entry.n.includes(snakeName)) return entry;
      }
    }
    // Nawet gdy nazwa w rozkładzie lekko odbiega (np. podprzystanek), sprawdź ścisły bbox bez marginesu.
    for (const entry of entries) {
      if (isPointInHub3DBounds(query.lat!, query.lon!, entry.b, -15)) {
        return entry;
      }
    }
  }

  if (snakeName) {
    for (const entry of entries) {
      if (entry.n.includes(snakeName)) return entry;
    }
  }

  return null;
}

/** Dopasowuje dokładny słupek 3D w załadowanym węźle (najpierw po ID/kodzie/aliasach, potem po polu i GPS). */
export function resolveTargetStopInHub(hub: Hub3DEntry, query: Hub3DStopQuery): Hub3DStop | null {
  if (!hub.stops.length) return null;

  const idCandidates = new Set<string>([
    ...expandStopIdCandidates(query.stopId),
    ...expandStopIdCandidates(query.stopCode),
    ...buildCompositeKeys(query.stopName, query.stopCode),
  ]);

  // 1. Dokładne trafienie w key lub aliases (ignorujemy 1-2 cyfrowe kody jeśli nie zgadza się nazwa/pole)
  for (const stop of hub.stops) {
    if (idCandidates.has(stop.key)) return stop;
    if (stop.aliases) {
      for (const a of stop.aliases) {
        if (!/^\d{1,3}$/.test(a) && idCandidates.has(a)) return stop;
      }
    }
  }

  // 2. Dopasowanie po numerze słupka/peronu (np. Warszawa "01", Galeria Dominikańska "02", "Peron 1")
  const rawCode = (query.stopCode ?? '').trim();
  const trailingMatch = (query.stopName ?? '').trim().match(/(\d{2}[a-z]?)$/i);
  const poleCandidate = rawCode || trailingMatch?.[1] || '';
  const snakeName = normalizeStopNameSnake(query.stopName);

  if (poleCandidate) {
    const pad2 = /^\d+$/.test(poleCandidate) ? poleCandidate.padStart(2, '0') : poleCandidate;
    const noZero = /^\d+$/.test(poleCandidate) ? poleCandidate.replace(/^0+/, '') : poleCandidate;
    const poleMatches = hub.stops.filter((stop) => {
      const p = stop.pole.trim();
      const digits = p.match(/(\d+[a-z]?)$/i)?.[1] ?? p;
      const samePole =
        p === poleCandidate ||
        p === pad2 ||
        digits === poleCandidate ||
        digits === pad2 ||
        digits === noZero;
      if (!samePole) return false;
      if (!snakeName) return true;
      return normalizeStopNameSnake(stop.name) === snakeName;
    });
    if (poleMatches.length === 1) return poleMatches[0];
  }

  // 3. Najbliższy fizyczny słupek po współrzędnych GPS przystanku (<= 40 m)
  if (
    query.lat != null &&
    query.lon != null &&
    Number.isFinite(query.lat) &&
    Number.isFinite(query.lon)
  ) {
    const wantedMode =
      query.mode === 'tram' ? 'tram' : query.mode === 'bus' || query.mode === 'trolleybus' ? 'bus' : null;
    let best: Hub3DStop | null = null;
    let bestScore = Infinity;
    for (const stop of hub.stops) {
      const dist = distanceMeters(query.lat, query.lon, stop.lat, stop.lon);
      if (dist > 45) continue;
      const modePenalty = wantedMode && !stop.modes.includes(wantedMode) ? 18 : 0;
      const score = dist + modePenalty;
      if (score < bestScore) {
        bestScore = score;
        best = stop;
      }
    }
    if (best) return best;
  }

  return hub.stops[0];
}

function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let block = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const v = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    block += B64[(v >> 18) & 63];
    block += B64[(v >> 12) & 63];
    block += i + 1 < bytes.length ? B64[(v >> 6) & 63] : '=';
    block += i + 2 < bytes.length ? B64[v & 63] : '=';
    if (block.length >= 16_384) {
      chunks.push(block);
      block = '';
    }
  }
  if (block) chunks.push(block);
  return chunks.join('');
}

function decodeBase64(text: string): Uint8Array {
  const cleaned = text.replace(/\s+/g, '');
  const len = cleaned.length;
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((len * 3) / 4 - pad);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const a = B64.indexOf(cleaned[i]);
    const b = B64.indexOf(cleaned[i + 1]);
    const c = Math.max(0, B64.indexOf(cleaned[i + 2]));
    const d = Math.max(0, B64.indexOf(cleaned[i + 3]));
    out[p++] = (a << 2) | (b >> 4);
    if (p < out.length) out[p++] = ((b & 15) << 4) | (c >> 2);
    if (p < out.length) out[p++] = ((c & 3) << 6) | d;
  }
  return out;
}

function cacheDir(): string | null {
  const base = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  if (!base) return null;
  return `${base.replace(/\/$/, '')}/hubs3d`;
}

async function ensureCacheDir(): Promise<string | null> {
  const dir = cacheDir();
  if (!dir) return null;
  try {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  } catch {
    // katalog już istnieje
  }
  return dir;
}

async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemoteManifest(city: string): Promise<Hub3DCityManifest | null> {
  try {
    const res = await fetchWithTimeout(
      `${TIMETABLE.baseUrl}/${encodeURIComponent(city)}/hubs3d/manifest.json`,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as Hub3DCityManifest;
    if (!data || typeof data.hubs !== 'object') return null;
    manifestMemCache.set(city, data);
    const dir = await ensureCacheDir();
    if (dir) {
      await FileSystem.writeAsStringAsync(`${dir}/${city}-manifest.json`, JSON.stringify(data)).catch(
        () => undefined,
      );
    }
    return data;
  } catch {
    return null;
  }
}

/** Ładuje manifest 3D miasta (offline-first z cache dyskowego + ciche odświeżenie w tle). */
export async function loadHub3DManifest(cityId: string): Promise<Hub3DCityManifest | null> {
  const city = normalizeHub3DCity(cityId);
  if (!city) return null;
  const mem = manifestMemCache.get(city);
  if (mem) return mem;

  const inflight = manifestInflight.get(city);
  if (inflight) return inflight;

  const task = (async (): Promise<Hub3DCityManifest | null> => {
    const dir = cacheDir();
    let diskCached: Hub3DCityManifest | null = null;
    let isFresh = false;
    if (dir) {
      const path = `${dir}/${city}-manifest.json`;
      try {
        const info = await FileSystem.getInfoAsync(path);
        if (info.exists && !info.isDirectory) {
          const raw = await FileSystem.readAsStringAsync(path);
          const parsed = JSON.parse(raw) as Hub3DCityManifest;
          if (parsed && typeof parsed.hubs === 'object') {
            diskCached = parsed;
            manifestMemCache.set(city, parsed);
            const mtime = 'modificationTime' in info ? Number(info.modificationTime) : 0;
            const mtimeMs = mtime > 1e11 ? mtime : mtime * 1000;
            isFresh = mtimeMs > 0 && Date.now() - mtimeMs < MANIFEST_REFRESH_MS;
          }
        }
      } catch {
        // uszkodzony cache zostanie nadpisany z sieci
      }
    }

    if (diskCached) {
      if (!isFresh) {
        void fetchRemoteManifest(city);
      }
      return diskCached;
    }

    return fetchRemoteManifest(city);
  })().finally(() => {
    manifestInflight.delete(city);
  });

  manifestInflight.set(city, task);
  return task;
}

/**
 * Pobiera skompresowany model `.glb.gz` z cache lokalnego lub R2,
 * zapisuje go offline na dysku i zwraca rozpakowany `.glb` w Base64 dla silnika WebView.
 */
export async function loadHub3DModelBase64(cityId: string, hubKey: string): Promise<string> {
  const city = normalizeHub3DCity(cityId);
  const cacheKey = `${city}:${hubKey}`;
  const mem = modelMemCache.get(cacheKey);
  if (mem) return mem;

  const inflight = modelInflight.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<string> => {
    const dir = await ensureCacheDir();
    const diskPath = dir ? `${dir}/${city}-${hubKey}.glb.gz` : null;
    let gzBytes: Uint8Array | null = null;

    if (diskPath) {
      try {
        const info = await FileSystem.getInfoAsync(diskPath);
        if (info.exists && !info.isDirectory && ('size' in info ? info.size > 512 : true)) {
          const b64 = await FileSystem.readAsStringAsync(diskPath, {
            encoding: FileSystem.EncodingType.Base64,
          });
          gzBytes = decodeBase64(b64);
        }
      } catch {
        gzBytes = null;
      }
    }

    if (!gzBytes) {
      const url = `${TIMETABLE.baseUrl}/${encodeURIComponent(city)}/hubs3d/${encodeURIComponent(hubKey)}.glb.gz`;
      const res = await fetchWithTimeout(url);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const buf = await res.arrayBuffer();
      gzBytes = new Uint8Array(buf);
      if (diskPath && gzBytes.byteLength > 512) {
        await writeBinaryFile(diskPath, gzBytes).catch(() => undefined);
      }
    }

    // Jeśli serwer/proxy już rozpakował gzip (nagłówek binarny "glTF" = 0x676C5446), nie rozpakowujemy drugi raz.
    const isRawGlb =
      gzBytes.length >= 4 &&
      gzBytes[0] === 0x67 &&
      gzBytes[1] === 0x6c &&
      gzBytes[2] === 0x54 &&
      gzBytes[3] === 0x46;
    const rawGlb = isRawGlb ? gzBytes : gunzipSync(gzBytes);
    const glbBase64 = encodeBase64(rawGlb);
    modelMemCache.set(cacheKey, glbBase64);
    return glbBase64;
  })().finally(() => {
    modelInflight.delete(cacheKey);
  });

  modelInflight.set(cacheKey, task);
  return task;
}
