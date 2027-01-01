/**
 * Pobiera aktualne static GTFS dla 18 najwiekszych miast (15 tier 1 z apki
 * plus Bydgoszcz, Czestochowa, Torun) i zapisuje ZIP-y z manifestem.
 *
 * Zrodla sa publiczne, bez kluczy. Dla GZM URL zasobu jest dynamiczny
 * (CKAN rotuje dzienne ZIP-y), wiec wybieramy zasob z najnowszym last_modified.
 *
 * Uruchomienie:
 *   nix develop .#ci -c 'node scripts/datasets/fetch-gtfs-static.mjs'
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const GZM_PACKAGE =
  'https://otwartedane.metropoliagzm.pl/api/3/action/package_show?id=317435cc-0075-4d10-b8ef-6e9b0010e90a';

const SOURCES = [
  {
    city: 'warszawa',
    license: 'ZTM Warszawa data usage terms + ODbL (shapes)',
    files: [{ name: 'gtfs.zip', url: 'https://mkuran.pl/gtfs/warsaw.zip' }],
  },
  {
    city: 'krakow',
    license: 'CC BY 4.0 (ZTP Krakow)',
    files: [
      { name: 'gtfs_autobusy.zip', url: 'https://gtfs.ztp.krakow.pl/GTFS_KRK_A.zip' },
      { name: 'gtfs_metro.zip', url: 'https://gtfs.ztp.krakow.pl/GTFS_KRK_M.zip' },
      { name: 'gtfs_tramwaje.zip', url: 'https://gtfs.ztp.krakow.pl/GTFS_KRK_T.zip' },
    ],
  },
  {
    city: 'lodz',
    license: 'Otwarte dane Lodz (sprawdz regulamin)',
    files: [{ name: 'gtfs.zip', url: 'https://otwarte.miasto.lodz.pl/wp-content/uploads/2025/06/GTFS.zip' }],
  },
  {
    city: 'wroclaw',
    license: 'Open Data Wroclaw (sprawdz regulamin)',
    files: [{ name: 'gtfs.zip', url: 'https://open-data.cui.wroclaw.pl/hdb/download/136/' }],
  },
  {
    city: 'poznan',
    license: 'ZTM Poznan (sprawdz regulamin)',
    files: [{ name: 'gtfs.zip', url: 'https://www.ztm.poznan.pl/pl/dla-deweloperow/getGTFSFile' }],
  },
  {
    city: 'trojmiasto',
    license: 'CC BY 4.0 (ZTM Gdansk, ZKM Gdynia)',
    files: [
      {
        name: 'gdansk_gtfs.zip',
        url: 'https://ckan.multimediagdansk.pl/dataset/c24aa637-3619-4dc2-a171-a23eec8f2172/resource/30e783e4-2bec-4a7d-bb22-ee3e3b26ca96/download/gtfsgoogle.zip',
      },
      { name: 'gdynia_gtfs.zip', url: 'https://api.zdiz.gdynia.pl/pt/gdynia-gtfs.zip' },
    ],
  },
  {
    city: 'gzm',
    license: 'CC BY 4.0 (ZTM GZM)',
    files: [{ name: 'gtfs.zip', resolve: 'gzm' }],
  },
  {
    city: 'szczecin',
    license: 'CC0 1.0 (ZDiTM Szczecin)',
    files: [{ name: 'gtfs.zip', url: 'https://www.zditm.szczecin.pl/storage/gtfs/gtfs.zip' }],
  },
  {
    city: 'kielce',
    license: 'CC BY 4.0 (Urzad Miasta Kielce / ZTM)',
    files: [{ name: 'gtfs.zip', url: 'https://ztm.kielce.pl/GTFS/GTFS.zip' }],
  },
  {
    city: 'olsztyn',
    license: 'MIT (ZDZiT Olsztyn)',
    files: [{ name: 'gtfs.zip', url: 'https://gtfs.olsztyn.eu/GTFS.zip' }],
  },
  {
    city: 'bialystok',
    license: 'BKM Bialystok (warunki BIP, brak jawnej licencji)',
    files: [{ name: 'gtfs.zip', url: 'https://komunikacja.bialystok.pl/cms/File/download/gtfs/google_transit.zip' }],
  },
  {
    city: 'opole',
    license: 'CC0 1.0 (girlc.at, mirror ODT)',
    files: [{ name: 'gtfs.zip', url: 'https://files.girlc.at/gtfs/opole.zip' }],
  },
  {
    city: 'rzeszow',
    license: 'CC BY 4.0 (kmrzeszow.live / miasto Rzeszow)',
    files: [{ name: 'gtfs.zip', url: 'https://kmrzeszow.live/gtfs/latest.zip' }],
  },
  {
    city: 'lublin',
    license: 'CC0 1.0 (mkuran.pl / otwarte dane Lublin)',
    files: [
      { name: 'gtfs.zip', url: 'https://mkuran.pl/gtfs/lublin.zip' },
      { name: 'gtfs_zbiorkom.zip', url: 'https://api.zbiorkom.live/api6-open/lublin/gtfs/default' },
    ],
  },
  {
    city: 'radom',
    license: 'MZDiK Radom regulamin (baza rozkladow)',
    files: [
      { name: 'gtfs.zip', url: 'https://www.mzdik.pl/GTFS/GTFS.zip' },
      { name: 'gtfs_zbiorkom.zip', url: 'https://api.zbiorkom.live/api6-open/radom/gtfs/default' },
    ],
  },
  {
    city: 'bydgoszcz',
    license: 'CC0 1.0 (mkuran.pl)',
    files: [{ name: 'gtfs.zip', url: 'https://mkuran.pl/gtfs/bydgoszcz.zip' }],
  },
  {
    city: 'torun',
    license: 'CC0 1.0 (miasto Torun)',
    files: [{ name: 'gtfs.zip', url: 'https://gtfs.um.torun.pl/gtfs/schedule.zip' }],
  },
  {
    city: 'czestochowa',
    license: 'Urzad Miasta Czestochowy (brak jawnej licencji, mirror ODT)',
    files: [{ name: 'gtfs.zip', url: 'https://data.odt.org.pl/gtfs/czestochowa-gtfs.zip' }],
  },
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

async function resolveGzm() {
  const res = await fetchWithRetry(GZM_PACKAGE, { timeoutMs: 60_000 });
  const json = await res.json();
  const resources = (json.result?.resources || [])
    .filter((r) => /\.zip$/i.test(r.name || r.url || ''))
    .sort((a, b) => String(b.last_modified || b.created || '').localeCompare(String(a.last_modified || a.created || '')));
  if (!resources.length) throw new Error('GZM CKAN: brak zasobow ZIP');
  return resources[0].url;
}

function isZip(path) {
  if (!existsSync(path) || statSync(path).size < 4) return false;
  const buf = readFileSync(path, { flag: 'r' }).subarray(0, 2);
  return buf[0] === 0x50 && buf[1] === 0x4b;
}

async function download(url, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  const res = await fetchWithRetry(url, { timeoutMs: 300_000 });
  // Pliki maja maks. ~90 MB, bufor w RAM unika niestabilnego streamu undici.
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(tmp, buf);
  if (!isZip(tmp)) {
    renameSync(tmp, `${dest}.bad`);
    throw new Error(`to nie ZIP (${formatBytes(buf.length)}): ${url}`);
  }
  renameSync(tmp, dest);
  return {
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
    last_modified: res.headers.get('last-modified') || null,
  };
}

async function main() {
  const outDir = resolve(REPO, arg('out', 'datasets/raw/gtfs-static'));
  const only = arg('cities', '').split(',').map((s) => s.trim()).filter(Boolean);
  const force = process.argv.includes('--force');
  const sources = only.length ? SOURCES.filter((s) => only.includes(s.city)) : SOURCES;

  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, 'manifest.json');
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : { fetched_at: null, cities: {} };

  for (const src of sources) {
    manifest.cities[src.city] = manifest.cities[src.city] || {
      license: src.license,
      files: {},
    };
    manifest.cities[src.city].license = src.license;
    for (const file of src.files) {
      const dest = join(outDir, src.city, file.name);
      try {
        const url = file.resolve === 'gzm' ? await resolveGzm() : file.url;
        if (!force && isZip(dest)) {
          const entry = manifest.cities[src.city].files[file.name];
          if (entry?.url === url) {
            console.log(`[skip] ${src.city}/${file.name} (${formatBytes(entry.bytes)})`);
            continue;
          }
        }
        process.stdout.write(`[fetch] ${src.city}/${file.name} ... `);
        const res = await download(url, dest);
        manifest.cities[src.city].files[file.name] = {
          url,
          bytes: res.bytes,
          sha256: res.sha256,
          last_modified: res.last_modified,
          fetched_at: new Date().toISOString(),
        };
        manifest.fetched_at = new Date().toISOString();
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        console.log(`ok (${formatBytes(res.bytes)})`);
      } catch (err) {
        console.error(`\n[error] ${src.city}/${file.name}: ${err.message}`);
      }
    }
  }
}

await main();
