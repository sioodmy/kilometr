/**
 * Pobiera historyczne dane opoznien z GISBoost/easy-GTFS-RT (realized GTFS)
 * dla polskich miast z manifestu https://gisboost.github.io/gtfs-dashboard/manifest.json.
 *
 * Dwa rodzaje plikow:
 *  - diff_summary (CSV per trasa/dzien, male): wszystkie dni dla wybranych miast,
 *  - tidy_table (CSV.gz, jeden wiersz na planowane miniecie przystanku): domyslnie
 *    probka rownomiernie rozlozona po zakresie dat, limit MB na miasto.
 *
 * Uruchomienie:
 *   nix develop .#ci -c 'node scripts/datasets/fetch-easy-gtfsrt.mjs --out=datasets/raw/easy-gtfs-rt'
 *   nix develop .#ci -c 'node scripts/datasets/fetch-easy-gtfsrt.mjs --tidy=all --cities=poznan'
 */

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFEST_URL = 'https://gisboost.github.io/gtfs-dashboard/manifest.json';
const PL_CITIES = [
  'warszawa',
  'krakow',
  'lodz',
  'poznan',
  'gdansk',
  'szczecin',
  'gzm',
  'lublin',
  'kielce',
  'radom',
  'rzeszow',
];

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function formatBytes(n) {
  return n > 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} kB`;
}

async function fetchWithRetry(url, init = {}, attempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { 'User-Agent': 'KilometrDatasetBot/1.0 (https://kilometr.app)', ...(init.headers || {}) },
        signal: AbortSignal.timeout(init.timeoutMs || 180_000),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${url}`);
        err.status = res.status;
        throw err;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (err.status === 404) throw err;
      if (attempt < attempts) await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
  throw lastErr;
}

async function downloadTo(url, dest, { skipExisting = true, timeoutMs = 180_000 } = {}) {
  if (skipExisting && existsSync(dest) && statSync(dest).size > 0) {
    return { skipped: true, bytes: statSync(dest).size };
  }
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  const res = await fetchWithRetry(url, { timeoutMs });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  renameSync(tmp, dest);
  return { skipped: false, bytes: statSync(dest).size };
}

async function headSize(url) {
  try {
    const res = await fetchWithRetry(url, { method: 'HEAD', timeoutMs: 30_000 }, 2);
    const len = Number(res.headers.get('content-length') || 0);
    return Number.isFinite(len) ? len : 0;
  } catch {
    return 0;
  }
}

async function pool(items, concurrency, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function main() {
  const outDir = resolve(REPO, arg('out', 'datasets/raw/easy-gtfs-rt'));
  const citiesArg = arg('cities', '');
  const cities = citiesArg
    ? citiesArg.split(',').map((s) => s.trim()).filter(Boolean)
    : PL_CITIES;
  const tidyMode = arg('tidy', 'sampled'); // sampled | all | none
  const targetMb = Number(arg('target-mb', '70'));
  const minDays = Number(arg('min-days', '4'));
  const concurrency = Number(arg('concurrency', '4'));
  const summaries = arg('summaries', 'true') !== 'false';

  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, 'manifest.json');
  process.stdout.write('[manifest] pobieram ... ');
  const manifestRes = await fetchWithRetry(MANIFEST_URL, { timeoutMs: 120_000 });
  const manifestText = await manifestRes.text();
  writeFileSync(manifestPath, manifestText);
  const manifest = JSON.parse(manifestText);
  console.log(`ok (${formatBytes(manifestText.length)}, generated_at=${manifest.generated_at})`);

  const plManifest = {
    generated_at: manifest.generated_at,
    source_repo: manifest.source_repo,
    cities: {},
  };
  for (const city of cities) {
    if (!manifest.cities[city]) {
      console.warn(`[warn] brak miasta w manifescie: ${city}`);
      continue;
    }
    plManifest.cities[city] = manifest.cities[city];
  }
  writeFileSync(join(outDir, 'manifest-pl.json'), `${JSON.stringify(plManifest, null, 2)}\n`);

  const statsHeader = [
    'city',
    'date',
    'release_tag',
    'status',
    'coverage_ranges',
    'observations_matched',
    'segments_corrected',
    'tidy_available',
    'n_rows',
    'n_changed',
    'pct_changed',
    'mean_delay_sec',
    'mean_abs_delay_sec',
    'stdev_delay_sec',
    'min_delay_sec',
    'max_delay_sec',
  ];
  const statsRows = [statsHeader.join(',')];
  for (const [city, data] of Object.entries(plManifest.cities)) {
    for (const day of data.days || []) {
      const ds = day.delay_stats || {};
      statsRows.push(
        [
          city,
          day.date,
          day.release_tag || '',
          day.status || '',
          (day.coverage_ranges || []).join(';'),
          day.observations_matched ?? '',
          day.segments_corrected ?? '',
          day.assets?.tidy_table ? 'true' : 'false',
          ds.n_rows ?? '',
          ds.n_changed ?? '',
          ds.pct_changed ?? '',
          ds.mean_delay_sec ?? '',
          ds.mean_abs_delay_sec ?? '',
          ds.stdev_delay_sec ?? '',
          ds.min_delay_sec ?? '',
          ds.max_delay_sec ?? '',
        ]
          .map((v) => {
            const s = String(v);
            return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
          })
          .join(','),
      );
    }
  }
  writeFileSync(join(outDir, 'daily_stats.csv'), `${statsRows.join('\n')}\n`);

  const downloaded = {
    generated_at: new Date().toISOString(),
    source_manifest_generated_at: manifest.generated_at,
    files: {},
  };
  const record = (key, info) => {
    downloaded.files[key] = info;
  };

  if (summaries) {
    const jobs = [];
    for (const [city, data] of Object.entries(plManifest.cities)) {
      for (const day of data.days || []) {
        const url = day.assets?.diff_summary;
        if (!url) continue;
        jobs.push({ city, date: day.date, url });
      }
    }
    console.log(`[diff_summary] ${jobs.length} plikow (rownolegle ${concurrency})`);
    let done = 0;
    let bytes = 0;
    await pool(jobs, concurrency, async (job) => {
      const dest = join(outDir, 'summaries', job.city, `${job.date}_p50_summary.csv`);
      const res = await downloadTo(job.url, dest);
      bytes += res.bytes;
      done++;
      record(`summary:${job.city}:${job.date}`, {
        kind: 'diff_summary',
        city: job.city,
        date: job.date,
        url: job.url,
        file: `summaries/${job.city}/${job.date}_p50_summary.csv`,
        bytes: res.bytes,
      });
      if (done % 200 === 0 || done === jobs.length) {
        console.log(`  ${done}/${jobs.length} (${formatBytes(bytes)})`);
      }
    });
  }

  for (const city of Object.keys(plManifest.cities)) {
    const data = plManifest.cities[city];
    const tidyDays = (data.days || []).filter((d) => d.assets?.tidy_table);
    if (!tidyDays.length || tidyMode === 'none') continue;

    let selected;
    if (tidyMode === 'all') {
      selected = tidyDays;
    } else {
      const last = tidyDays[tidyDays.length - 1];
      const estSize = (await headSize(last.assets.tidy_table)) || 5_000_000;
      const count = Math.min(
        tidyDays.length,
        Math.max(minDays, Math.round((targetMb * 1_048_576) / estSize)),
      );
      selected = [];
      for (let i = 0; i < count; i++) {
        const idx = Math.round((i * (tidyDays.length - 1)) / Math.max(1, count - 1));
        if (!selected.includes(tidyDays[idx])) selected.push(tidyDays[idx]);
      }
    }

    console.log(
      `[tidy] ${city}: ${selected.length}/${tidyDays.length} dni (szac. ${formatBytes(
        selected.length * ((await headSize(tidyDays.at(-1).assets.tidy_table)) || 0),
      )})`,
    );
    await pool(selected, Math.min(concurrency, 3), async (day) => {
      const dest = join(outDir, 'tidy', city, `${city}_tidy_${day.date}.csv.gz`);
      const res = await downloadTo(day.assets.tidy_table, dest, { timeoutMs: 300_000 });
      record(`tidy:${city}:${day.date}`, {
        kind: 'tidy',
        city,
        date: day.date,
        url: day.assets.tidy_table,
        file: `tidy/${city}/${city}_tidy_${day.date}.csv.gz`,
        bytes: res.bytes,
        sha256: res.skipped ? undefined : sha256File(dest),
      });
      console.log(`  ${city} ${day.date} ${res.skipped ? 'skip' : 'ok'} (${formatBytes(res.bytes)})`);
    });
  }

  // Indeks aktualizowany po kazdym uruchomieniu: scal z poprzednim, zeby nie gubic wpisow.
  const indexPath = join(outDir, 'index.json');
  if (existsSync(indexPath)) {
    try {
      const old = JSON.parse(readFileSync(indexPath, 'utf8'));
      downloaded.files = { ...old.files, ...downloaded.files };
    } catch {}
  }
  writeFileSync(indexPath, `${JSON.stringify(downloaded, null, 2)}\n`);
  const files = Object.values(downloaded.files);
  const totalBytes = files.reduce((a, f) => a + (f.bytes || 0), 0);
  console.log(`[done] ${files.length} plikow, ${formatBytes(totalBytes)} w ${outDir}`);
}

await main();
