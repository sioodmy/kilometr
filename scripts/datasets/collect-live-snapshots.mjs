/**
 * Zapisuje snapshoty pozycji/opoznien pojazdow z publicznego API zbiorkom.live
 * dla 18 najwiekszych miast. Sluzy do budowy historii live dla miast, ktorych
 * nie ma w easy-GTFS-RT (Wroclaw, Bialystok, Gdynia, Bydgoszcz, Czestochowa,
 * Torun, Olsztyn, Opole), ale dziala tez dla pozostalych.
 *
 * Kazdy przebieg dopisuje gzipowany members do pliku dziennego (gzip sklada
 * kolejne czlonki, wiec `zcat` czyta calosc). Uruchamiac z cronu/systemd
 * timer co 60-120 s, np. co 2 minuty: `node scripts/datasets/collect-live-snapshots.mjs`.
 *
 * Uwaga licencyjna: API zbiorkom.live ma wlasny regulamin (atrybucja,
 * zakaz masowego pobierania calej bazy). Do wlasnych danych treningowych
 * uzywac rozsadnego interwalu, a do publikacji sprawdzic warunki.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CITIES_JSON = join(REPO, 'backend/config/cities.json');
const API = 'https://api.zbiorkom.live/api6-open';
const TARGET_CITIES = [
  'warszawa',
  'krakow',
  'lodz',
  'wroclaw',
  'poznan',
  'trojmiasto',
  'gzm',
  'szczecin',
  'bydgoszcz',
  'lublin',
  'bialystok',
  'czestochowa',
  'radom',
  'rzeszow',
  'torun',
  'kielce',
  'olsztyn',
  'opole',
];

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function dayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

async function fetchCity(city) {
  const slug = city.zbiorkom_slug;
  const bbox = city.zbiorkom_bbox;
  if (!slug || !bbox) return { rows: [], error: 'brak zbiorkom_slug/bbox' };
  const url = new URL(`${API}/${slug}/positions/${bbox}`);
  if (city.zbiorkom_agencies) url.searchParams.set('agencies', city.zbiorkom_agencies);
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'KilometrDatasetBot/1.0 (https://kilometr.app)' },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 404) return { rows: [], error: 'HTTP 404 (brak feedu)' };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return { rows: json.positions || [], error: null };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }
  return { rows: [], error: String(lastErr) };
}

async function snapshot({ outDir, cities, citiesArg }) {
  const fetchedAt = new Date();
  const fetchedMs = fetchedAt.getTime();
  const day = dayKey(fetchedAt);
  const dir = join(outDir, day);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'zbiorkom-positions.ndjson.gz');
  const lines = [];
  const stats = [];
  for (const city of cities) {
    const { rows, error } = await fetchCity(city);
    for (const p of rows) {
      const next = p.upcomingStops?.[0];
      lines.push(
        JSON.stringify({
          fetched_at: fetchedAt.toISOString(),
          city: city.id,
          agency: p.vehicle?.agency ?? null,
          vehicle_id: p.vehicle?.id ?? null,
          vehicle_type: p.vehicle?.type ?? null,
          vehicle_model: p.vehicle?.model ?? null,
          route: p.routeName ?? null,
          brigade: p.brigade ?? null,
          headsign: p.headsign ?? null,
          lat: Array.isArray(p.location) ? p.location[1] : null,
          lon: Array.isArray(p.location) ? p.location[0] : null,
          bearing: p.bearing ?? null,
          delay_s: Number.isFinite(p.delay) ? Math.round(p.delay) / 1000 : null,
          timestamp_ms: p.timestamp ?? null,
          next_stop: next?.name ?? null,
          next_stop_sched_ms: next?.scheduledArrival ?? next?.scheduledDeparture ?? null,
          next_stop_eta_ms: next?.estimatedArrival ?? next?.estimatedDeparture ?? null,
          upcoming_count: Array.isArray(p.upcomingStops) ? p.upcomingStops.length : 0,
        }),
      );
    }
    stats.push(`${city.id}:${rows.length}${error ? `(${error})` : ''}`);
  }
  if (lines.length) {
    const buf = gzipSync(`${lines.join('\n')}\n`, { level: 6 });
    appendFileSync(file, buf);
  }
  console.log(
    `[${fetchedAt.toISOString()}] ${lines.length} pojazdow, ${existsSync(file) ? 'zapisano' : 'brak pliku'} -> ${file}`,
  );
  if (citiesArg) console.log(`  ${stats.join(' ')}`);
}

async function main() {
  const outDir = resolve(REPO, arg('out', 'datasets/raw/live-snapshots'));
  const only = arg('cities', '').split(',').map((s) => s.trim()).filter(Boolean);
  const loops = Number(arg('loops', '1'));
  const intervalSec = Number(arg('interval-sec', '60'));
  const all = JSON.parse(readFileSync(CITIES_JSON, 'utf8'));
  const byId = new Map(all.map((c) => [c.id, c]));
  const ids = only.length ? only : TARGET_CITIES;
  const cities = ids.map((id) => {
    const c = byId.get(id);
    if (!c) throw new Error(`Nieznane miasto: ${id}`);
    return c;
  });
  for (let i = 0; i < loops; i++) {
    await snapshot({ outDir, cities, citiesArg: Boolean(only.length) });
    if (i + 1 < loops) await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

await main();
