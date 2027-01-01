/**
 * Pobiera historyczna pogode godzinowa z Open-Meteo Archive dla najwiekszych
 * miast w Polsce i zapisuje ja jako gzipowany CSV per miasto (+ manifest.json).
 *
 * Zrodlo: https://archive-api.open-meteo.com/v1/archive (ERA5, bez klucza API).
 * Punkt miasta liczony tak samo jak w backend/src/collectors/weather.rs
 * (srodek zbiorkom_bbox, fallback do center), zeby cechy treningowe i
 * produkcyjne byly w tym samym miejscu.
 *
 * Uruchomienie:
 *   nix develop .#ci -c 'node scripts/datasets/fetch-weather.mjs \
 *     --from=2024-01-01 --to=2026-12-31 --out=datasets/raw/weather'
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CITIES_JSON = join(REPO, 'backend/config/cities.json');
const API_URL = 'https://archive-api.open-meteo.com/v1/archive';

/** 15 miast tier 1 z apki + Bydgoszcz, Czestochowa, Torun z top 15 ludnosciowo. */
const DEFAULT_CITIES = [
  'warszawa',
  'krakow',
  'lodz',
  'wroclaw',
  'poznan',
  'trojmiasto',
  'szczecin',
  'bydgoszcz',
  'lublin',
  'bialystok',
  'gzm',
  'czestochowa',
  'radom',
  'rzeszow',
  'torun',
  'kielce',
  'olsztyn',
  'opole',
];

const HOURLY_VARS = [
  'temperature_2m',
  'relative_humidity_2m',
  'dew_point_2m',
  'apparent_temperature',
  'precipitation',
  'rain',
  'snowfall',
  'snow_depth',
  'weather_code',
  'pressure_msl',
  'cloud_cover',
  'wind_speed_10m',
  'wind_gusts_10m',
];

const COLUMNS = [
  'city_id',
  'time_utc',
  'epoch_sec',
  'temp_c',
  'humidity_pct',
  'dew_point_c',
  'apparent_temp_c',
  'precip_mm',
  'rain_mm',
  'snowfall_cm',
  'snow_depth_m',
  'weather_code',
  'pressure_hpa',
  'cloud_cover_pct',
  'wind_kmh',
  'gust_kmh',
];

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

function cityWeatherCenter(city) {
  const raw = city.zbiorkom_bbox;
  if (typeof raw === 'string') {
    const parts = raw.split(',').map((p) => Number(p.trim()));
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      const [minLon, minLat, maxLon, maxLat] = parts;
      if (minLon <= maxLon && minLat <= maxLat) {
        return {
          lat: Math.round(((minLat + maxLat) / 2) * 10_000) / 10_000,
          lon: Math.round(((minLon + maxLon) / 2) * 10_000) / 10_000,
        };
      }
    }
  }
  return { lat: city.center.lat, lon: city.center.lon };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

async function fetchCity(city, from, to) {
  const { lat, lon } = cityWeatherCenter(city);
  const url = new URL(API_URL);
  url.searchParams.set('latitude', String(lat));
  url.searchParams.set('longitude', String(lon));
  url.searchParams.set('start_date', from);
  url.searchParams.set('end_date', to);
  url.searchParams.set('hourly', HOURLY_VARS.join(','));
  url.searchParams.set('timezone', 'GMT');
  url.searchParams.set('precipitation_unit', 'mm');
  url.searchParams.set('wind_speed_unit', 'kmh');

  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'KilometrDatasetBot/1.0 (https://kilometr.app)' },
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const json = await res.json();
      const h = json.hourly;
      if (!h?.time?.length) throw new Error('brak hourly.time w odpowiedzi');
      for (const v of HOURLY_VARS) {
        if (!Array.isArray(h[v])) throw new Error(`brak pola hourly.${v}`);
      }
      const rows = h.time.length;
      const lines = [COLUMNS.join(',')];
      for (let i = 0; i < rows; i++) {
        const epochMs = Date.parse(`${h.time[i]}Z`);
        lines.push(
          [
            city.id,
            h.time[i],
            Math.floor(epochMs / 1000),
            h.temperature_2m[i],
            h.relative_humidity_2m[i],
            h.dew_point_2m[i],
            h.apparent_temperature[i],
            h.precipitation[i],
            h.rain[i],
            h.snowfall[i],
            h.snow_depth[i],
            h.weather_code[i],
            h.pressure_msl[i],
            h.cloud_cover[i],
            h.wind_speed_10m[i],
            h.wind_gusts_10m[i],
          ]
            .map(csvCell)
            .join(','),
        );
      }
      const gz = gzipSync(`${lines.join('\n')}\n`, { level: 9 });
      return {
        gz,
        rows,
        firstTime: h.time[0],
        lastTime: h.time[rows - 1],
        lat,
        lon,
        url: url.toString(),
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 5) await new Promise((r) => setTimeout(r, attempt * 4000));
    }
  }
  throw lastErr;
}

async function main() {
  const from = arg('from', '2024-01-01');
  const to = arg('to', isoDate(new Date(Date.now() - 6 * 86_400_000)));
  const outDir = resolve(REPO, arg('out', 'datasets/raw/weather'));
  const force = process.argv.includes('--force');
  const only = arg('cities', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const cities = JSON.parse(readFileSync(CITIES_JSON, 'utf8'));
  const byId = new Map(cities.map((c) => [c.id, c]));
  const ids = only.length ? only : DEFAULT_CITIES;

  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, 'manifest.json');
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : { source: API_URL, timezone: 'GMT', hourly_variables: HOURLY_VARS, cities: {} };

  for (const id of ids) {
    const city = byId.get(id);
    if (!city) throw new Error(`Nieznane miasto: ${id}`);
    const file = join(outDir, `${id}.csv.gz`);
    if (!force && existsSync(file)) {
      console.log(`[skip] ${id}: ${file} juz istnieje (--force wymusza ponowne pobranie)`);
      continue;
    }
    process.stdout.write(`[fetch] ${id} ${from}..${to} ... `);
    const res = await fetchCity(city, from, to);
    writeFileSync(file, res.gz);
    manifest.cities[id] = {
      name: city.name,
      aggregate: 'Open-Meteo ERA5 (best_match)',
      lat: res.lat,
      lon: res.lon,
      start_date: from,
      end_date: to,
      rows: res.rows,
      first_time_utc: res.firstTime,
      last_time_utc: res.lastTime,
      file: `${id}.csv.gz`,
      bytes_gz: res.gz.length,
      sha256_gz: createHash('sha256').update(res.gz).digest('hex'),
      fetched_at: new Date().toISOString(),
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`ok (${res.rows} wierszy, ${(res.gz.length / 1024).toFixed(0)} kB)`);
  }
}

await main();
