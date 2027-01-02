import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { getCity } from '../../src/cities.ts';
import { fetchOverpassElements, overpassMirrors } from './overpass.mjs';

const MAX_AGE_MS = 14 * 86400_000;

function kerbAccess(tags = {}) {
  if (tags.wheelchair === 'no' || tags.kerb === 'raised') return 2;
  if (['flush', 'lowered', 'no'].includes(tags.kerb)) return 1;
  return 0;
}

function crossingRows(elements) {
  const kerbs = new Map(elements.filter((row) => row.type === 'node').map((row) => [row.id, kerbAccess(row.tags)]));
  const rows = [];
  for (const way of elements) {
    if (way.type !== 'way' || !Array.isArray(way.geometry) || !Array.isArray(way.nodes)) continue;
    const access = kerbAccess(way.tags);
    const blocked = access === 2 || way.nodes.some((id) => kerbs.get(id) === 2);
    const lowered = access === 1 ||
      (kerbs.get(way.nodes[0]) === 1 && kerbs.get(way.nodes.at(-1)) === 1);
    const state = blocked ? 2 : lowered ? 1 : 0;
    for (let i = 1; i < way.geometry.length; i++) {
      const a = way.geometry[i - 1];
      const b = way.geometry[i];
      if ([a?.lat, a?.lon, b?.lat, b?.lon].every(Number.isFinite)) {
        rows.push([a.lat, a.lon, b.lat, b.lon, state]);
      }
    }
  }
  return rows.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4]);
}

export async function loadCrossings(cityId, cacheDir) {
  const { bounds } = getCity(cityId);
  const file = join(cacheDir, `${cityId}.json.gz`);
  let cached;
  try {
    cached = JSON.parse(gunzipSync(readFileSync(file)));
    if (Date.now() - cached.at < MAX_AGE_MS) return cached.rows;
  } catch {
    cached = undefined;
  }
  const bbox = [bounds.minLat, bounds.minLon, bounds.maxLat, bounds.maxLon].join(',');
  const query = `[out:json][timeout:35];way["highway"~"^(footway|path|cycleway)$"]["footway"="crossing"](${bbox})->.crossings;node(w.crossings)["kerb"];out tags;.crossings out geom;`;
  try {
    const rows = crossingRows(await fetchOverpassElements({
      query, mirrors: overpassMirrors(process.env.OVERPASS_URL),
      userAgent: 'kilometr-timetable/1.0', timeoutMs: 42_000, deadline: Date.now() + 55_000,
    }));
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(`${file}.tmp`, gzipSync(JSON.stringify({ at: Date.now(), rows })));
    renameSync(`${file}.tmp`, file);
    return rows;
  } catch (error) {
    console.warn(`Przejścia OSM: ${error.message}`);
    return cached?.rows ?? [];
  }
}

export function importCrossings(db, rows) {
  db.exec(`CREATE TABLE pedestrian_crossings (
    lat1 REAL NOT NULL, lon1 REAL NOT NULL, lat2 REAL NOT NULL, lon2 REAL NOT NULL, kerb INTEGER NOT NULL
  );
  CREATE INDEX idx_crossings_lat ON pedestrian_crossings (lat1);`);
  const insert = db.prepare('INSERT INTO pedestrian_crossings VALUES (?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const row of rows) insert.run(...row);
  db.exec('COMMIT');
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 8);
}
