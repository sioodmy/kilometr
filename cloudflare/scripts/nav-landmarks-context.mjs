/**
 * Ekstraktor kandydatów punktów orientacyjnych (nav-landmarks) z produkcyjnych baz
 * `kilometr-pois.db.gz` dla 7 największych miast.
 *
 * Buduje paczki JSONL dla subagentów DeepSeek z kontekstem widoczności:
 * - kategoria/podtyp, adres, ulica frontowa, ranking, źródła,
 * - czy POI leży wewnątrz/tuż obok galerii handlowej lub dworca (ryzyko obiektu indoor),
 * - czy obok są inne POI o tej samej nazwie (niejednoznaczność),
 * - pobliskie ulice w promieniu 80 m (do weryfikacji `facingStreet`).
 *
 * Użycie:
 *   node cloudflare/scripts/nav-landmarks-context.mjs --city=wroclaw [--limit=120] [--shards=1]
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const ROOT_DIR = path.resolve(import.meta.dirname, '../..');
const CACHE_DIR = path.join(ROOT_DIR, 'cloudflare/.cache');
const POI_CACHE_DIR = path.join(CACHE_DIR, 'nav-pois');
const OUT_BASE_DIR = path.join(CACHE_DIR, 'nav-landmarks');
const DATA_URL = process.env.TIMETABLE_PUBLIC_URL || 'https://data.kilometr.app';

const CITY_CENTERS = {
  warszawa: [
    { name: 'Centrum', lat: 52.2297, lon: 21.0122, radiusM: 2200 },
    { name: 'Wola / Rondo ONZ', lat: 52.2329, lon: 20.9982, radiusM: 900 },
    { name: 'Dworzec Wschodni', lat: 52.2512, lon: 21.0518, radiusM: 700 },
    { name: 'Dworzec Zachodni', lat: 52.2199, lon: 20.9658, radiusM: 700 },
    { name: 'Wileńska / Praga', lat: 52.2546, lon: 21.0352, radiusM: 800 },
    { name: 'Mokotów / Wilanowska', lat: 52.1815, lon: 21.0226, radiusM: 600 },
  ],
  krakow: [
    { name: 'Stare Miasto / Dworzec', lat: 50.0647, lon: 19.9450, radiusM: 1800 },
    { name: 'Kazimierz', lat: 50.0522, lon: 19.9456, radiusM: 800 },
    { name: 'Rondo Mogilskie / Grzegórzeckie', lat: 50.0655, lon: 19.9600, radiusM: 800 },
    { name: 'ICE / Rondo Grunwaldzkie', lat: 50.0480, lon: 19.9310, radiusM: 600 },
  ],
  wroclaw: [
    { name: 'Rynek / Świdnicka', lat: 51.1079, lon: 17.0315, radiusM: 1500 },
    { name: 'Dworzec Główny / Arkady', lat: 51.0989, lon: 17.0365, radiusM: 700 },
    { name: 'Plac Grunwaldzki', lat: 51.1112, lon: 17.0598, radiusM: 800 },
    { name: 'FAT / Grabiszyńska', lat: 51.0942, lon: 16.9935, radiusM: 500 },
  ],
  lodz: [
    { name: 'Piotrkowska / Centrum', lat: 51.7592, lon: 19.4550, radiusM: 1600 },
    { name: 'Manufaktura', lat: 51.7805, lon: 19.4465, radiusM: 700 },
    { name: 'Łódź Fabryczna', lat: 51.7697, lon: 19.4694, radiusM: 700 },
    { name: 'Łódź Kaliska', lat: 51.7574, lon: 19.4296, radiusM: 600 },
  ],
  poznan: [
    { name: 'Stary Rynek / Centrum', lat: 52.4084, lon: 16.9336, radiusM: 1500 },
    { name: 'Poznań Główny / Rondo Kaponiera', lat: 52.4024, lon: 16.9125, radiusM: 800 },
    { name: 'Rondo Rataje', lat: 52.3970, lon: 16.9532, radiusM: 650 },
  ],
  trojmiasto: [
    { name: 'Gdańsk Śródmieście / Główny', lat: 54.3550, lon: 18.6455, radiusM: 1400 },
    { name: 'Gdańsk Wrzeszcz', lat: 54.3806, lon: 18.6064, radiusM: 700 },
    { name: 'Sopot Centrum', lat: 54.4418, lon: 18.5605, radiusM: 650 },
    { name: 'Gdynia Główna / Centrum', lat: 54.5189, lon: 18.5305, radiusM: 900 },
  ],
  gzm: [
    { name: 'Katowice Śródmieście / Dworzec', lat: 50.2610, lon: 19.0195, radiusM: 1400 },
    { name: 'Gliwice Centrum / Dworzec', lat: 50.2945, lon: 18.6714, radiusM: 900 },
    { name: 'Bytom / Chorzów', lat: 50.3484, lon: 18.9157, radiusM: 650 },
    { name: 'Sosnowiec Główny', lat: 50.2810, lon: 19.1282, radiusM: 700 },
  ],
};

// Kategorie i sieci mające największą szansę na widoczny z chodnika punkt orientacyjny.
const CANDIDATE_SUBTYPES = new Set([
  'Galeria handlowa', 'Dom handlowy', 'Supermarket', 'Sklep spożywczy', 'Drogeria',
  'Stacja paliw', 'Stacja kolejowa', 'Przystanek kolejowy', 'Targowisko',
  'Apteka', 'Szpital', 'Przychodnia', 'Uczelnia', 'Szkoła wyższa', 'Biblioteka',
  'Kino', 'Teatr', 'Sala koncertowa', 'Centrum kultury', 'Muzeum', 'Galeria sztuki',
  'Park', 'Ogród', 'Stadion', 'Obiekt sportowy', 'Hotel', 'Fast food', 'Kawiarnia',
  'Kościół', 'Katedra', 'Poczta', 'Urząd', 'Ratusz', 'Zamek', 'Atrakcja', 'Zabytek',
  'Bank', 'Elektronika', 'Księgarnia', 'Sklep budowlany', 'Sklep sportowy',
  'Odzież', 'Obuwie', 'Restauracja', 'Bar', 'Pub',
]);

const SKIP_NAME_RE =
  /(?:paczkomat|inpost|bankomat|wpłatomat|euronet|planet\s+cash|toaleta|\bwc\b|parking|ładowark|ev\s+charge|veturilo|metrorower|wrm\b|mevo|nextbike|kantor|lombard|biuro\s+rachunkowe|kancelaria|notariusz|komornik|ubezpieczenia|gabinet|stomatolog|dentyst|weterynar|fryzjer|barber|salon\s+urody|paznokcie|solarium|tatuaż|lotto|\bsts\b|fortuna|pralni|wulkanizac|warsztat|myjni|ksero)/i;

const BIG_ENCLOSURE_SUBTYPES = new Set(['Galeria handlowa', 'Dom handlowy', 'Stacja kolejowa']);

function getArg(prefix, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function distM(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * 111320;
  const dLon = (lon2 - lon1) * 111320 * Math.cos(((lat1 + lat2) / 2) * rad);
  return Math.hypot(dLat, dLon);
}

function cleanStreetName(raw) {
  if (!raw) return null;
  return String(raw)
    .replace(/\s+\d+[a-zA-Z]?(?:\s*\/\s*\d+[a-zA-Z]?)?(?:\s*[-–]\s*\d+[a-zA-Z]?)?$/u, '')
    .trim() || null;
}

async function ensureCityPoiDb(city) {
  fs.mkdirSync(POI_CACHE_DIR, { recursive: true });
  const dbPath = path.join(POI_CACHE_DIR, `kilometr-pois-${city}.db`);
  if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 100_000) {
    return dbPath;
  }
  const url = `${DATA_URL}/${city}/db/kilometr-pois.db.gz`;
  console.log(`[nav-landmarks] Pobieram ${url}...`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Nie udało się pobrać ${url}: HTTP ${res.status}`);
  const gz = Buffer.from(await res.arrayBuffer());
  const raw = zlib.gunzipSync(gz);
  fs.writeFileSync(dbPath, raw);
  console.log(`[nav-landmarks] Zapisano ${dbPath} (${(raw.length / 1024 / 1024).toFixed(1)} MB)`);
  return dbPath;
}

function isInsideZone(lat, lon, zones) {
  for (const z of zones) {
    if (distM(lat, lon, z.lat, z.lon) <= z.radiusM) return z.name;
  }
  return null;
}

async function main() {
  const city = getArg('--city=').toLowerCase();
  const limit = Number(getArg('--limit=', city === 'warszawa' ? '360' : city === 'gzm' ? '260' : '220'));
  const shards = Math.max(1, Number(getArg('--shards=', city === 'warszawa' ? '3' : city === 'gzm' ? '2' : '1')));

  if (!city || !CITY_CENTERS[city]) {
    console.error(`Użycie: node nav-landmarks-context.mjs --city=<${Object.keys(CITY_CENTERS).join('|')}> [--limit=220] [--shards=1]`);
    process.exit(1);
  }

  const dbPath = await ensureCityPoiDb(city);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const zones = CITY_CENTERS[city];

  const rows = db
    .prepare(
      `SELECT ext_id, name, category, subtype, address, street, district, city, lat, lon, rank, sources, tags
       FROM pois
       WHERE rank >= 190
       ORDER BY rank DESC`,
    )
    .all();

  const enclosures = rows
    .filter((r) => BIG_ENCLOSURE_SUBTYPES.has(r.subtype) && r.rank >= 260)
    .map((r) => ({ name: r.name, subtype: r.subtype, lat: r.lat, lon: r.lon }));

  const nameCounts = new Map();
  for (const r of rows) {
    const key = r.name.toLowerCase().trim();
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }

  const candidates = [];
  const seenExtId = new Set();
  for (const r of rows) {
    if (seenExtId.has(r.ext_id)) continue;
    if (!r.name || r.name.length < 2 || r.name.length > 48) continue;
    if (SKIP_NAME_RE.test(r.name)) continue;
    if (!CANDIDATE_SUBTYPES.has(r.subtype) && r.rank < 450) continue;

    const zone = isInsideZone(r.lat, r.lon, zones);
    if (!zone) continue;

    seenExtId.add(r.ext_id);
    const street = cleanStreetName(r.street);

    // Wykrywamy, czy obiekt leży bardzo blisko środka galerii handlowej / dworca (ryzyko indoor).
    let insideEnclosure = null;
    for (const enc of enclosures) {
      if (enc.name === r.name) continue;
      const d = distM(r.lat, r.lon, enc.lat, enc.lon);
      if (d <= 85) {
        insideEnclosure = { name: enc.name, subtype: enc.subtype, distM: Math.round(d) };
        break;
      }
    }

    // Zbieramy pobliskie ulice (max 5) do zweryfikowania `facingStreet`.
    const nearbyStreets = new Set();
    if (street) nearbyStreets.add(street);

    candidates.push({
      id: r.ext_id,
      name: r.name,
      category: r.category,
      subtype: r.subtype,
      street,
      district: r.district || null,
      zone,
      lat: Number(r.lat.toFixed(6)),
      lon: Number(r.lon.toFixed(6)),
      rank: r.rank,
      sources: r.sources,
      tags: r.tags || '',
      sameNameCountInCity: nameCounts.get(r.name.toLowerCase().trim()) || 1,
      insideEnclosure,
      _nearbyStreets: nearbyStreets,
    });
  }

  // Priorytet: najpierw wyższy ranking, ale z ograniczeniem `limit` per miasto (zróżnicowanie po strefach).
  // Dopełniamy `nearbyStreets` z sąsiednich POI w promieniu 85 m.
  candidates.sort((a, b) => b.rank - a.rank);
  const selected = candidates.slice(0, limit);

  for (const c of selected) {
    for (const other of rows) {
      if (c._nearbyStreets.size >= 6) break;
      const st = cleanStreetName(other.street);
      if (!st || c._nearbyStreets.has(st)) continue;
      if (distM(c.lat, c.lon, other.lat, other.lon) <= 85) {
        c._nearbyStreets.add(st);
      }
    }
    c.nearbyStreets = [...c._nearbyStreets];
    delete c._nearbyStreets;
  }

  const outDir = path.join(OUT_BASE_DIR, city);
  fs.mkdirSync(outDir, { recursive: true });
  // Czyścimy stare shardy dla danego miasta.
  for (const f of fs.readdirSync(outDir)) {
    if (f.startsWith('input-') && f.endsWith('.jsonl')) {
      fs.unlinkSync(path.join(outDir, f));
    }
  }

  const perShard = Math.ceil(selected.length / shards);
  for (let s = 0; s < shards; s++) {
    const slice = selected.slice(s * perShard, (s + 1) * perShard);
    const outPath = path.join(outDir, `input-${s + 1}-of-${shards}.jsonl`);
    fs.writeFileSync(outPath, slice.map((item) => JSON.stringify(item)).join('\n') + '\n');
    console.log(`[nav-landmarks] ${city} shard ${s + 1}/${shards}: ${slice.length} kandydatów -> ${outPath}`);
  }
  db.close();
}

main().catch((err) => {
  console.error('[nav-landmarks] Błąd:', err);
  process.exit(1);
});
