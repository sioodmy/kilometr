/**
 * Pobiera dzienne listy kursow PKP Intercity z API spoznienia.me
 * (opoznienia na stacjach i na mecie) od 2025-10-23 do dzis.
 *
 * Uwaga: API nie ma opublikowanego ToS ani licencji danych (kod na MIT).
 * Zapytania ida sekwencyjnie z opoznieniem, zeby nie obciazac publicznego API.
 *
 * Uruchomienie:
 *   nix develop .#ci -c 'node scripts/datasets/fetch-spoznienia.mjs \
 *     --from=2025-10-23 --to=2026-12-31 --out=datasets/raw/rail/spoznienia'
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const API = 'https://api.spoznienia.me/train-runs';

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function datesBetween(from, to) {
  const out = [];
  const cur = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

async function fetchDay(date) {
  const url = `${API}?date=${date}&limit=5000`;
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'KilometrDatasetBot/1.0 (https://kilometr.app)' },
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json)) throw new Error('odpowiedz nie jest tablica');
      return json;
    } catch (err) {
      lastErr = err;
      if (attempt < 4) await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
  throw lastErr;
}

async function main() {
  const from = arg('from', '2025-10-23');
  const to = arg('to', new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));
  const outDir = resolve(REPO, arg('out', 'datasets/raw/rail/spoznienia'));
  const delayMs = Number(arg('delay-ms', '400'));
  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, 'manifest.json');
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : { source: API, fetched_at: null, days: {} };
  const dates = datesBetween(from, to);
  let done = 0;
  let fetched = 0;
  for (const date of dates) {
    done++;
    const file = join(outDir, `${date}.json`);
    if (existsSync(file) && statSync(file).size > 2) {
      const cached = manifest.days[date]?.runs ?? null;
      if (cached === null) {
        try {
          manifest.days[date] = { runs: JSON.parse(readFileSync(file, 'utf8')).length };
        } catch {}
      }
      continue;
    }
    try {
      const runs = await fetchDay(date);
      writeFileSync(file, JSON.stringify(runs));
      manifest.days[date] = {
        runs: runs.length,
        with_destination_delay: runs.filter((r) => r.delay_at_destination !== null).length,
      };
      fetched++;
      if (fetched % 10 === 0 || done === dates.length) {
        manifest.fetched_at = new Date().toISOString();
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        console.log(`[${done}/${dates.length}] ${date}: ${runs.length} kursow`);
      }
    } catch (err) {
      manifest.days[date] = { error: String(err) };
      console.error(`[blad] ${date}: ${err.message}`);
    }
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (done % 50 === 0) {
      manifest.fetched_at = new Date().toISOString();
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }
  manifest.fetched_at = new Date().toISOString();
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[done] ${Object.keys(manifest.days).length} dni, pobrano ${fetched}`);
}

await main();
