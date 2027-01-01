#!/usr/bin/env node
/**
 * Pobiera historyczne komunikaty i utrudnienia pasazerskie dla 18 miast
 * (Warszawa WTP REST, Krakow, Lublin, Szczecin, Kielce, Bydgoszcz, Torun,
 * Czestochowa, Radom, Poznan, Olsztyn, Rzeszow, Opole, Wroclaw, Bialystok,
 * Lodz, Trojmiasto i GZM) i zapisuje znormalizowane NDJSON gzip per miasto
 * oraz manifest.json.
 *
 * Uruchomienie:
 *   nix develop .#ci -c 'node scripts/datasets/fetch-announcements.mjs'
 * Opcje:
 *   --city=opole,radom       tylko wybrane miasta (po przecinku)
 *   --concurrency=6          globalny limit rownoleglych requestow HTTP
 *   --krakow-articles=80     ile najnowszych artykulow Krakowa dociagnac z pelna trescia
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_OUT_DIR = join(REPO, 'datasets/raw/announcements');
const FETCHED_AT = new Date().toISOString();

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
  'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
};

const ALL_CITIES = [
  'warszawa',
  'krakow',
  'lublin',
  'szczecin',
  'kielce',
  'bydgoszcz',
  'torun',
  'czestochowa',
  'radom',
  'poznan',
  'olsztyn',
  'rzeszow',
  'opole',
  'wroclaw',
  'bialystok',
  'lodz',
  'trojmiasto',
  'gzm',
];

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const CITY_FILTER = arg('city', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const CONCURRENCY = Math.max(1, Number(arg('concurrency', '6')) || 6);
const KRAKOW_ARTICLE_LIMIT = Math.max(0, Number(arg('krakow-articles', '80')) || 0);
const OUT_DIR = resolve(arg('out', DEFAULT_OUT_DIR));

function log(msg) {
  process.stderr.write(`[${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sha16(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

class Pool {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }
  async run(fn) {
    if (this.active >= this.limit) {
      await new Promise((resolveWait) => this.queue.push(resolveWait));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const pool = new Pool(CONCURRENCY);

async function httpGet(url, opts = {}) {
  const { as = 'text', timeout = 25000, retries = 2, headers = {} } = opts;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await pool.run(async () => {
        const res = await fetch(url, {
          redirect: 'follow',
          headers: { ...BROWSER_HEADERS, ...headers },
          signal: AbortSignal.timeout(timeout),
        });
        if (!res.ok) {
          let detail = '';
          try {
            detail = (await res.text()).slice(0, 160);
          } catch {
            // ignorujemy blad odczytu ciala
          }
          const err = new HttpError(res.status, url);
          err.detail = detail;
          throw err;
        }
        let data;
        if (as === 'json') data = await res.json();
        else if (as === 'buffer') data = Buffer.from(await res.arrayBuffer());
        else data = await res.text();
        return { data, headers: res.headers, status: res.status, finalUrl: res.url };
      });
    } catch (err) {
      lastErr = err;
      if (err instanceof HttpError) {
        if ([401, 403, 404].includes(err.status)) throw err;
        if (err.status >= 400 && err.status < 500 && err.status !== 429) throw err;
      }
      if (attempt < retries) await sleep(700 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function getText(url, opts) {
  return (await httpGet(url, { ...opts, as: 'text' })).data;
}
async function getJson(url, opts) {
  return (await httpGet(url, { ...opts, as: 'json' })).data;
}
async function getJsonWithHeaders(url, opts) {
  const r = await httpGet(url, { ...opts, as: 'json' });
  return { data: r.data, headers: r.headers };
}
async function getBuffer(url, opts) {
  return (await httpGet(url, { ...opts, as: 'buffer' })).data;
}

// --- tekst, encje, daty, linie ---

const NAMED_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  bdquo: '\u201e',
  ldquo: '\u201c',
  rdquo: '\u201d',
  lsquo: '\u2018',
  rsquo: '\u2019',
  laquo: '\u00ab',
  raquo: '\u00bb',
  bull: '\u2022',
  middot: '\u00b7',
  times: '\u00d7',
  divide: '\u00f7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  deg: '\u00b0',
  euro: '\u20ac',
  pound: '\u00a3',
  oacute: '\u00f3',
  Oacute: '\u00d3',
  aacute: '\u00e1',
  Aacute: '\u00c1',
  eacute: '\u00e9',
  Eacute: '\u00c9',
  lacute: '\u013a',
  sacute: '\u015b',
  Sacute: '\u015a',
  zacute: '\u017a',
  Zacute: '\u0179',
  zdot: '\u017c',
  Zdot: '\u017b',
  cacute: '\u0107',
  Cacute: '\u0106',
  nacute: '\u0144',
  Nacute: '\u0143',
  eogon: '\u0119',
  Eogon: '\u0118',
  aogon: '\u0105',
  Aogon: '\u0104',
  lstrok: '\u0142',
  Lstrok: '\u0141',
};

function decodeEntities(input) {
  return String(input ?? '').replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const isHex = entity[1]?.toLowerCase() === 'x';
      const code = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, entity)) {
      return NAMED_ENTITIES[entity];
    }
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
      return NAMED_ENTITIES[lower];
    }
    return match;
  });
}

function htmlToText(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre|table)>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/\u00a0/g, ' ');
  s = s.replace(/\r/g, '\n');
  const lines = s
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean);
  return lines.join('\n').trim();
}

function cleanInline(text) {
  return decodeEntities(String(text ?? ''))
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripCdata(value) {
  const s = String(value ?? '').trim();
  const m = s.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return m ? m[1] : s;
}

function xmlInner(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = String(block).match(re);
  if (!m) return '';
  const raw = m[1].trim();
  const unwrapped = stripCdata(raw);
  return unwrapped === raw ? decodeEntities(raw) : unwrapped;
}

const WARSAW_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function warsawParts(instant) {
  const parts = Object.fromEntries(
    WARSAW_FMT.formatToParts(instant)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value]),
  );
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === '24' ? '00' : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

function warsawOffsetMinutes(instant) {
  const p = warsawParts(instant);
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((wall - Math.floor(instant.getTime() / 1000) * 1000) / 60000);
}

function formatWarsawIso(instant) {
  const p = warsawParts(instant);
  const off = warsawOffsetMinutes(instant);
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const offStr = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${offStr}`;
}

function validYmd(y, mo, d) {
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function localWarsawToIso(y, mo, d, hh = 0, mm = 0, ss = 0) {
  if (!validYmd(y, mo, d) || hh > 23 || mm > 59 || ss > 59) return null;
  const guess = Date.UTC(y, mo - 1, d, hh, mm, ss);
  let inst = new Date(guess);
  let off = warsawOffsetMinutes(inst);
  inst = new Date(guess - off * 60000);
  const off2 = warsawOffsetMinutes(inst);
  if (off2 !== off) inst = new Date(guess - off2 * 60000);
  return formatWarsawIso(inst);
}

function normalizeDate(raw) {
  if (raw === null || raw === undefined) return null;
  let s = decodeEntities(String(raw)).replace(/\u00a0/g, ' ').trim();
  if (!s || /^-\d{4}/.test(s) || /^0000/.test(s)) return null;

  // DD.MM.YYYY [HH:mm[:ss]]
  let m = s.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*(?:godz\.?\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m && !/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const y = Number(m[3]);
    const mo = Number(m[2]);
    const d = Number(m[1]);
    const hh = m[4] !== undefined ? Number(m[4]) : 0;
    const mm = m[5] !== undefined ? Number(m[5]) : 0;
    const ss = m[6] !== undefined ? Number(m[6]) : 0;
    return localWarsawToIso(y, mo, d, hh, mm, ss);
  }

  // YYYY-MM-DD[ T]HH:mm[:ss][timezone]
  m = s.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/,
  );
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!validYmd(y, mo, d)) return null;
    if (m[4] === undefined) return localWarsawToIso(y, mo, d, 0, 0, 0);
    if (m[7]) {
      let tz = m[7];
      if (tz !== 'Z' && tz.length === 5) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
      const inst = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}${tz}`);
      if (!Number.isNaN(inst.getTime())) return formatWarsawIso(inst);
    }
    return localWarsawToIso(y, mo, d, Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
  }

  // RFC 2822 / dowolny format rozpoznawany przez Date
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    const y = d.getUTCFullYear();
    if (y >= 1990 && y <= 2100) return formatWarsawIso(d);
  }
  return null;
}

function normalizeLineToken(raw) {
  if (raw === null || raw === undefined) return null;
  let s = cleanInline(raw).replace(/[.,;:)]+$/g, '').trim().toUpperCase();
  if (!s) return null;
  const m = s.match(/^(?:[A-Z]{1,2}-?\d{1,3}[A-Z]?|\d{1,3}[A-Z]{0,2}|[A-Z])$/);
  if (!m) return null;
  const digits = s.match(/\d+/);
  if (digits) {
    const n = Number(digits[0]);
    if (n > 999) return null;
    if (/^\d{4}$/.test(s)) return null;
  }
  return s;
}

function dedupeList(arr) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parseExplicitLines(text) {
  const tokens = cleanInline(text).split(/[,\s]+/);
  const out = [];
  for (const tok of tokens) {
    const n = normalizeLineToken(tok);
    if (n) out.push(n);
  }
  return dedupeList(out);
}

const LINE_FILLER =
  /^(?:i|oraz|a|lub|albo|nr|numer|numery|linia|linii|linie|liniach|liniami|linią|linię|linijk\w*|tramwaj\w*|autobus\w*|pociąg\w*|kolej\w*|komunikacj\w*|miejskiej|miejskie|specjaln\w*|nocn\w*|dzienn\w*|zastępcz\w*|kursuj\w*|kursow\w*|przez|na|w|z|od|do|dla|trasie|trasą|przystank\w*)$/i;

function extractLines(text) {
  const src = String(text ?? '');
  const out = [];
  const kwRe = /\b(?:linia|linii|linie|liniach|liniami|linią|linię|linijk\w*|autobus\w*|tramwaj\w*|pociąg\w*)\b/giu;
  let match;
  while ((match = kwRe.exec(src)) !== null) {
    const rest = src.slice(match.index + match[0].length, match.index + match[0].length + 140).split(/[\r\n]/)[0];
    let pos = 0;
    let captured = 0;
    let guard = 0;
    while (pos < rest.length && captured < 30 && guard++ < 80) {
      const remaining = rest.slice(pos);
      const sep = remaining.match(/^[\s,;/]+/u);
      if (sep) {
        pos += sep[0].length;
        continue;
      }
      if (remaining[0] === ':') {
        if (captured === 0) {
          pos++;
          continue;
        }
        break;
      }
      const wordM = remaining.match(/^[^\s,;/.:()<>]+/u);
      if (!wordM) break;
      const word = wordM[0].replace(/[.!?]+$/g, '');
      if (!word) break;
      if (LINE_FILLER.test(word)) {
        pos += wordM[0].length;
        continue;
      }
      const tok = normalizeLineToken(word);
      if (!tok) break;
      out.push(tok);
      captured++;
      pos += wordM[0].length;
    }
  }
  return dedupeList(out).slice(0, 40);
}

function parseRssXml(xml) {
  const blocks = String(xml ?? '').match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || [];
  return blocks.map((block) => {
    const titleRaw = xmlInner(block, 'title');
    const linkRaw = xmlInner(block, 'link') || xmlInner(block, 'guid');
    const pubRaw = xmlInner(block, 'pubDate') || xmlInner(block, 'dc:date') || xmlInner(block, 'published');
    const descRaw = xmlInner(block, 'description');
    const contentRaw = xmlInner(block, 'content:encoded');
    const descText = htmlToText(descRaw);
    const contentText = htmlToText(contentRaw);
    const body = contentText.length >= descText.length ? contentText : descText;
    const link = cleanInline(linkRaw);
    return {
      title: cleanInline(htmlToText(titleRaw)),
      link,
      pubRaw: cleanInline(pubRaw),
      body,
    };
  });
}

function resolveUrl(href, base) {
  const raw = String(href ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw, base);
    u.hash = '';
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.replace(/\/+$/g, '');
    }
    return u.toString();
  } catch {
    return raw;
  }
}

function parseSitemapEntries(xml) {
  const blocks = String(xml ?? '').match(/<url>[\s\S]*?<\/url>/gi) || [];
  const out = [];
  for (const block of blocks) {
    const loc = xmlInner(block, 'loc');
    if (!loc) continue;
    const lastmod = xmlInner(block, 'lastmod');
    out.push({ loc: cleanInline(loc), lastmod: cleanInline(lastmod) || null });
  }
  return out;
}

function httpToHttpsLodz(url) {
  return String(url ?? '')
    .replace(/^https:\/\/mpk\.lodz\.pl:443/i, 'https://mpk.lodz.pl')
    .replace(/^http:\/\/www\.mpk\.lodz\.pl/i, 'https://mpk.lodz.pl')
    .replace(/^http:\/\/mpk\.lodz\.pl/i, 'https://mpk.lodz.pl');
}

class Collector {
  constructor(city) {
    this.city = city;
    this.map = new Map();
    this.errors = [];
    this.errorSet = new Set();
    this.sources = new Set();
    this.sourceTypes = {};
  }

  error(where, err) {
    const message = `${where}: ${err instanceof Error ? err.message : String(err)}`;
    if (this.errorSet.has(message)) return;
    this.errorSet.add(message);
    if (this.errors.length < 30) this.errors.push(message);
  }

  add(input) {
    const sourceType = input.source_type;
    if (!['rss', 'html', 'json', 'wp-rest', 'gtfs-rt'].includes(sourceType)) return;
    const source = String(input.source ?? '').trim();
    if (!source) return;
    const title = cleanInline(input.title ?? '');
    const body = htmlToText(input.body ?? '');
    if (!title && !body) return;
    const published = normalizeDate(input.published_at);
    let url = String(input.url ?? '').trim();
    const keySeed = url || `${source}|${title}|${published ?? ''}`;
    const rawId = input.raw_id ? String(input.raw_id) : sha16(keySeed);
    if (!url) url = `${source}#${rawId}`;
    const key = `u:${url}`;
    const explicit = Array.isArray(input.lines)
      ? input.lines.map((l) => normalizeLineToken(l)).filter(Boolean)
      : [];
    const autoLines = extractLines(`${title}\n${body}`);
    const lines = dedupeList([...explicit, ...autoLines]).slice(0, 40);

    const existing = this.map.get(key);
    if (!existing) {
      this.map.set(key, {
        city: this.city,
        source,
        source_type: sourceType,
        url,
        published_at: published,
        title,
        body,
        lines,
        fetched_at: FETCHED_AT,
        raw_id: rawId,
      });
      return;
    }
    if ((!existing.title || existing.title.length < title.length) && title) {
      if (
        !/^(?:Planowane|Aktualne) zmiany w rozkładach jazdy$/i.test(existing.title) ||
        !/^(?:Planowane|Aktualne) zmiany w rozkładach jazdy$/i.test(title)
      ) {
        if (!existing.title || existing.title.length < title.length) existing.title = title;
      }
    }
    if (body.length > existing.body.length) existing.body = body;
    if (!existing.published_at && published) existing.published_at = published;
    if (published && existing.published_at) {
      // Preferuj date z godzina, jesli stara byla tylko data.
      const oldShort = /T00:00:00/.test(existing.published_at);
      const newHasTime = !/T00:00:00/.test(published);
      if (oldShort && newHasTime && existing.source_type === 'html') existing.published_at = published;
    }
    existing.lines = dedupeList([...existing.lines, ...lines]).slice(0, 40);
  }

  hasUrl(url) {
    return this.map.has(`u:${url}`);
  }

  records() {
    return [...this.map.values()].sort((a, b) => {
      const ta = a.published_at ? Date.parse(a.published_at) : 0;
      const tb = b.published_at ? Date.parse(b.published_at) : 0;
      if (tb !== ta) return tb - ta;
      return a.url.localeCompare(b.url);
    });
  }

  finalize() {
    const records = this.records();
    const ndjson = records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
    const gz = gzipSync(Buffer.from(ndjson, 'utf8'), { level: 6 });
    const file = join(OUT_DIR, `${this.city}.ndjson.gz`);
    writeFileSync(file, gz);
    const dates = records
      .map((r) => r.published_at)
      .filter(Boolean)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const sources = dedupeList(records.map((r) => r.source)).sort();
    const sourceTypes = {};
    for (const r of records) {
      sourceTypes[r.source_type] = (sourceTypes[r.source_type] ?? 0) + 1;
    }
    const stats = {
      records: records.length,
      dated_records: dates.length,
      undated_records: records.length - dates.length,
      published_min: dates[0] ?? null,
      published_max: dates[dates.length - 1] ?? null,
      date_min: dates[0] ? dates[0].slice(0, 10) : null,
      date_max: dates[dates.length - 1] ? dates[dates.length - 1].slice(0, 10) : null,
      sources,
      source_types: sourceTypes,
      bytes_gzip: gz.length,
      file: `datasets/raw/announcements/${this.city}.ndjson.gz`,
      errors: this.errors,
    };
    return stats;
  }
}

// --- parsery list ---

function parseLublinList(html, lastDateRef) {
  const items = [];
  const cards = String(html).split(/<article class="news">/i).slice(1);
  for (const card of cards) {
    const dateRaw = card.match(/<div class="data[^"]*"[\s\S]*?<h4>([^<]+)<\/h4>/i)?.[1] ?? '';
    const parsedDate = normalizeDate(cleanInline(dateRaw));
    if (parsedDate) lastDateRef.value = parsedDate;
    const published = lastDateRef.value ?? null;
    const tinies = card.split(/<article class="tiny[^"]*">/i).slice(1);
    for (const tiny of tinies) {
      const hrefM = tiny.match(/<a href="(\/pl\/aktualnosci\/[^"]+\.html)"/i);
      if (!hrefM) continue;
      const title = cleanInline(htmlToText(tiny.match(/<h3 class="inline">([\s\S]*?)<\/h3>/i)?.[1] ?? ''));
      if (!title) continue;
      const pM = tiny.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const lead = htmlToText(pM?.[1] ?? '');
      items.push({
        source: 'https://www.zdtm.lublin.eu/pl/aktualnosci',
        source_type: 'html',
        url: resolveUrl(hrefM[1], 'https://www.zdtm.lublin.eu'),
        published_at: published,
        title,
        body: lead,
      });
    }
  }
  return items;
}

function parseSzczecinList(html) {
  const items = [];
  const cards = String(html).split(/<div class="card shadow img-hover/i).slice(1);
  for (const card of cards) {
    const m = card.match(
      /<a href="(https:\/\/www\.zditm\.szczecin\.pl\/pl\/pasazer\/informacje\/[^"]+)"[^>]*class="stretched-link"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!m) continue;
    const url = resolveUrl(m[1], 'https://www.zditm.szczecin.pl');
    if (/\/archiwum\/?$/i.test(url)) continue;
    const title = cleanInline(htmlToText(m[2]));
    if (!title) continue;
    const datetime = card.match(/<time datetime="([^"]+)"[^>]*>/i)?.[1] ?? '';
    const lead = htmlToText(card.match(/<p class="card-text[^"]*">([\s\S]*?)<\/p>/i)?.[1] ?? '');
    items.push({
      source: 'https://www.zditm.szczecin.pl/pl/pasazer/informacje',
      source_type: 'html',
      url,
      published_at: normalizeDate(datetime),
      title,
      body: lead,
    });
  }
  return items;
}

function parseKielceList(html) {
  const items = [];
  const cards = String(html).split(/<div class="com-content-category-blog__item(?!s)/i).slice(1);
  for (const card of cards) {
    const m = card.match(
      /<h2>\s*<a href="(\/aktualnosci\/[^"]+\.html)">([\s\S]*?)<\/a>/i,
    );
    if (!m) continue;
    const title = cleanInline(htmlToText(m[2]));
    if (!title) continue;
    const datetime = card.match(/<time datetime="([^"]+)"[^>]*>/i)?.[1] ?? '';
    let body = card.split(/<\/dl>/i)[1] ?? card;
    body = body.replace(/<p class="readmore">[\s\S]*?<\/p>/gi, ' ');
    const paragraphs = [...body.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((p) => p[1]);
    const lead = htmlToText(paragraphs.join('\n')).slice(0, 6000);
    items.push({
      source: 'https://ztm.kielce.pl/aktualnosci.html',
      source_type: 'html',
      url: resolveUrl(m[1], 'https://ztm.kielce.pl'),
      published_at: normalizeDate(datetime),
      title,
      body: lead,
    });
  }
  return items;
}

function parseBydgoszczList(html) {
  const items = [];
  const cards = String(html).split(/<div class="com-content-category-blog__item(?!s)/i).slice(1);
  for (const card of cards) {
    const m = card.match(/<h2>\s*<a href="([^"]+)">([\s\S]*?)<\/a>/i);
    if (!m) continue;
    const title = cleanInline(htmlToText(m[2]));
    if (!title) continue;
    const datetime = card.match(/<time datetime="([^"]+)"[^>]*>/i)?.[1] ?? '';
    let tail = card.split(/<\/dl>/i)[1] ?? '';
    tail = tail.replace(/<p class="readmore">[\s\S]*?<\/p>/gi, ' ');
    const body = htmlToText(tail).slice(0, 20000);
    items.push({
      source: 'https://zdmikp.bydgoszcz.pl/pl/transport/aktualnosci-komunikacyjne',
      source_type: 'html',
      url: resolveUrl(m[1], 'https://zdmikp.bydgoszcz.pl'),
      published_at: normalizeDate(datetime),
      title,
      body,
    });
  }
  return items;
}

function parseTorunList(html) {
  const items = [];
  const cards = String(html).split(/<a class="el-item uk-card/i).slice(1);
  for (const card of cards) {
    const hrefM = card.match(/^[^>]*href="([^"]+)"/i) || card.match(/href="([^"]+\/aktualnosci\/[^"]+)"/i);
    const titleM = card.match(/<h2 class="el-title[^"]*">([\s\S]*?)<\/h2>/i);
    if (!hrefM || !titleM) continue;
    const title = cleanInline(htmlToText(titleM[1]));
    if (!title) continue;
    const dateRaw = cleanInline(htmlToText(card.match(/<div class="el-meta[^"]*">([\s\S]*?)<\/div>/i)?.[1] ?? ''));
    items.push({
      source: 'https://mzk-torun.pl/aktualnosci',
      source_type: 'html',
      url: resolveUrl(hrefM[1], 'https://mzk-torun.pl'),
      published_at: normalizeDate(dateRaw),
      title,
      body: '',
    });
  }
  return items;
}

const PL_MONTHS = {
  stycznia: 1,
  lutego: 2,
  marca: 3,
  kwietnia: 4,
  maja: 5,
  czerwca: 6,
  lipca: 7,
  sierpnia: 8,
  wrzesnia: 9,
  września: 9,
  pazdziernika: 10,
  października: 10,
  listopada: 11,
  grudnia: 12,
};

function parsePolishMonthDate(day, monthName, year) {
  const mo = PL_MONTHS[String(monthName).toLowerCase()];
  if (!mo || !day || !year) return null;
  return normalizeDate(`${Number(day)}.${mo}.${Number(year)}`);
}

function parseCzestochowaCity(html) {
  const items = [];
  const cards = String(html).split(/<li class="item col-12 mb-3"/i).slice(1);
  for (const card of cards) {
    const title = cleanInline(htmlToText(card.match(/<h4>([\s\S]*?)<\/h4>/i)?.[1] ?? ''));
    if (!title) continue;
    const dateRaw = cleanInline(card.match(/<div class="news-date">([\s\S]*?)<\/div>/i)?.[1] ?? '');
    const hrefM = card.match(/<a href="([^"]+)"[^>]*class="float-right"/i) || card.match(/href="([^"]+)"/i);
    if (!hrefM) continue;
    const leadM = card.match(/<div class="media-body">[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i);
    items.push({
      source: 'https://www.czestochowa.pl/aktualnosci-komunikacja',
      source_type: 'html',
      url: resolveUrl(hrefM[1], 'https://www.czestochowa.pl/'),
      published_at: normalizeDate(dateRaw),
      title,
      body: htmlToText(leadM?.[1] ?? ''),
    });
  }
  return items;
}

function parseCzestochowaMpk(html) {
  const items = [];
  const cards = String(html).split(/<div class="news-item">/i).slice(1);
  for (const card of cards) {
    const m = card.match(/<h6 class="news-title">\s*<a href="([^"]+)">([\s\S]*?)<\/a>/i);
    if (!m) continue;
    const title = cleanInline(htmlToText(m[2]));
    if (!title) continue;
    const day = cleanInline(card.match(/<span class="news-day">([^<]+)<\/span>/i)?.[1] ?? '');
    const monthYear = cleanInline(htmlToText(card.match(/<div class="news-date">[\s\S]*?<\/span>\s*<span>([\s\S]*?)<\/span>/i)?.[1] ?? ''));
    const my = monthYear.match(/([^\d\s]+)\s+(\d{4})/);
    const published = my ? parsePolishMonthDate(day, my[1], my[2]) : null;
    const body = htmlToText(card.match(/<\/h6>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? '');
    items.push({
      source: 'https://mpk.czest.pl/aktualnosci',
      source_type: 'html',
      url: resolveUrl(m[1], 'https://mpk.czest.pl'),
      published_at: published,
      title,
      body,
    });
  }
  return items;
}

function parseRadomList(html) {
  const items = [];
  const cards = String(html).split(/<article class="section__article"/i).slice(1);
  for (const card of cards) {
    const m = card.match(
      /<h3[^>]*class="article__header"[^>]*>[\s\S]*?<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!m) continue;
    const title = cleanInline(htmlToText(m[2]));
    if (!title) continue;
    const bodyRaw = card.match(/<div class="article__info">([\s\S]*?)<\/div>/i)?.[1] ?? '';
    const body = htmlToText(bodyRaw);
    const dateRaw = title.match(/\d{1,2}\.\d{1,2}\.\d{4}/)?.[0] ?? body.match(/\d{1,2}\.\d{1,2}\.\d{4}/)?.[0] ?? null;
    items.push({
      source: 'https://mzdik.pl/komunikaty',
      source_type: 'html',
      url: resolveUrl(m[1], 'https://mzdik.pl/'),
      published_at: dateRaw ? normalizeDate(dateRaw) : null,
      title,
      body,
    });
  }
  return items;
}

function parsePoznanList(html) {
  const items = [];
  const boxes = String(html).split(/<div class="box-news">/i).slice(1);
  for (const box of boxes) {
    const linkM = box.match(
      /<a href="(https:\/\/www\.ztm\.poznan\.pl\/aktualnosci\/komunikaty\/[^"]+)"[^>]*>[\s\S]*?<h2[^>]*class="box-news__title"[^>]*>([\s\S]*?)<\/h2>/i,
    );
    if (!linkM) continue;
    const url = resolveUrl(linkM[1], 'https://www.ztm.poznan.pl');
    if (/archiwum/i.test(url)) continue;
    const title = cleanInline(htmlToText(linkM[2]));
    if (!title) continue;
    const period = cleanInline(htmlToText(box.match(/<div class="box-news__period">([\s\S]*?)<\/div>/i)?.[1] ?? ''));
    const dateRaw = period.match(/\d{1,2}\.\d{1,2}\.\d{4}/)?.[0] ?? null;
    items.push({
      source: 'https://www.ztm.poznan.pl/komunikaty/',
      source_type: 'html',
      url,
      published_at: dateRaw ? normalizeDate(dateRaw) : null,
      title,
      body: period,
    });
  }
  return items;
}

function parseKrakowArchive(html, source) {
  const items = [];
  const cards = String(html).split(/<div class="card">/i).slice(1);
  for (const card of cards) {
    const linkM = card.match(
      /<div class="message-title">[\s\S]*?<a[^>]+href="(https:\/\/ztp\.krakow\.pl\/kmk\/komunikaty\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!linkM) continue;
    let title = cleanInline(htmlToText(linkM[2]));
    title = title.replace(/^\[Archiwum\]\s*/i, '').trim();
    if (!title) continue;
    const linesBlock = card.match(/<div class="lines">([\s\S]*?)<\/div>/i)?.[1] ?? '';
    const lines = parseExplicitLines(linesBlock);
    const dateBlock = cleanInline(htmlToText(card.match(/<div class="date">([\s\S]*?)<\/div>/i)?.[1] ?? ''));
    const dateM = dateBlock.match(/(\d{1,2}\.\d{1,2}\.\d{4}(?:\s+\d{1,2}:\d{2})?)/);
    const published = dateM ? normalizeDate(dateM[1]) : null;
    items.push({
      source,
      source_type: 'html',
      url: resolveUrl(linkM[1], 'https://ztp.krakow.pl'),
      published_at: published,
      title,
      body: '',
      lines,
    });
  }
  return items;
}

function extractKrakowArticleBody(html) {
  const headerIdx = html.indexOf('card-header-title-message');
  let start = html.indexOf('<div class="mt-3">', headerIdx >= 0 ? headerIdx : 0);
  if (start < 0) start = html.indexOf('<div class="mt-3">');
  if (start < 0) return '';
  let segment = html.slice(start + '<div class="mt-3">'.length);
  const endMarkers = [
    '<div class="a2a_kit',
    '<div class="a2a_kit',
    '<footer',
    '<div class="row mt-',
    '<div class="newsletter',
    '<section class="',
  ];
  let end = segment.length;
  for (const marker of endMarkers) {
    const i = segment.indexOf(marker);
    if (i >= 0 && i < end) end = i;
  }
  segment = segment.slice(0, end).replace(/<\/div>\s*$/, '');
  return htmlToText(segment);
}

function extractPoznanArticleBody(html) {
  const idx = html.indexOf('<div class="row content">');
  if (idx < 0) return '';
  let segment = html.slice(idx);
  const end = segment.indexOf('<footer');
  if (end >= 0) segment = segment.slice(0, end);
  return htmlToText(segment);
}

function extractBialystokArticleBody(html) {
  const start = html.indexOf('<div class="component-main-content');
  if (start < 0) return '';
  let segment = html.slice(start);
  const endRe = /<div class="component component-accepted"|<footer/i;
  const m = segment.slice(100).match(endRe);
  if (m && m.index !== undefined) segment = segment.slice(0, 100 + m.index);
  return htmlToText(segment);
}

function extractWroclawMpkArticleBody(html) {
  const marker = 'id="tresc-strony"';
  const idx = html.indexOf(marker);
  if (idx < 0) return '';
  let segment = html.slice(idx);
  const sectionEnd = segment.search(/<\/section>/i);
  if (sectionEnd > 0) segment = segment.slice(0, sectionEnd);
  else {
    const footer = segment.indexOf('<footer');
    if (footer > 0) segment = segment.slice(0, footer);
  }
  return htmlToText(segment);
}

function extractGzmArticleBody(html) {
  const bodies = [...String(html).matchAll(/<div class="panel-body">([\s\S]*?)<\/div>/gi)].map((m) => m[1]);
  if (!bodies.length) return '';
  return htmlToText(bodies.join('\n'));
}

// --- zbiory zadan ---

async function firstThenAll(firstUrl, urls, parse, coll, sourceLabel, opts = {}) {
  const firstHtml = await getText(firstUrl, opts);
  parse(firstHtml, firstUrl);
  const rest = urls.filter((u) => u !== firstUrl);
  await Promise.all(
    rest.map(async (url) => {
      try {
        const html = await getText(url, opts);
        parse(html, url);
      } catch (err) {
        coll.error(`${sourceLabel} ${url}`, err);
      }
    }),
  );
}

async function collectWarszawa(coll) {
  const alertsPromise = (async () => {
    const source = 'https://mkuran.pl/gtfs/warsaw/alerts.json';
    try {
      const data = await getJson(source, { timeout: 30000 });
      const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
      for (const a of alerts) {
        const title = cleanInline(a.title ?? '');
        const body = htmlToText(a.body || a.htmlbody || '');
        const url = resolveUrl(a.link, source) || `${source}#${encodeURIComponent(a.id ?? title)}`;
        coll.add({
          city: 'warszawa',
          source,
          source_type: 'gtfs-rt',
          url,
          published_at: null,
          title,
          body,
          lines: Array.isArray(a.routes) ? a.routes.map(String) : [],
          raw_id: a.id ? `waw-alert-${a.id}` : undefined,
        });
      }
    } catch (err) {
      coll.error(source, err);
    }
  })();

  const wpCollections = [
    ['https://www.wtp.waw.pl/wp-json/wp/v2/impediment', 'impediment', {}],
    ['https://www.wtp.waw.pl/wp-json/wp/v2/change', 'change', {}],
    ['https://www.wtp.waw.pl/wp-json/wp/v2/posts', 'posts', {}],
  ];

  const wpPromise = Promise.all(
    wpCollections.map(async ([endpoint, name, params]) => {
      const source = `${endpoint}?per_page=100`;
      const mkUrl = (page) => {
        const sp = new URLSearchParams({
          ...params,
          per_page: '100',
          page: String(page),
          _fields: 'id,date,link,title,content',
        });
        return `${endpoint}?${sp.toString()}`;
      };
      let first;
      try {
        first = await getJsonWithHeaders(mkUrl(1), { timeout: 40000, retries: 2 });
      } catch (err) {
        coll.error(`${source} (${name})`, err);
        return;
      }
      const addItems = (items) => {
        if (!Array.isArray(items)) return;
        for (const item of items) {
          const dateRaw = item?.date ? String(item.date) : '';
          if (/^-\d{4}/.test(dateRaw)) continue;
          const title = cleanInline(htmlToText(item?.title?.rendered ?? item?.title ?? ''));
          const body = htmlToText(item?.content?.rendered ?? item?.content ?? '');
          if (!title && !body) continue;
          coll.add({
            city: 'warszawa',
            source,
            source_type: 'wp-rest',
            url: resolveUrl(item?.link ?? '', 'https://www.wtp.waw.pl/'),
            published_at: dateRaw || null,
            title,
            body,
            raw_id: item?.id !== undefined ? `wtp-${name}-${item.id}` : undefined,
          });
        }
      };
      addItems(first.data);
      const totalPages = Math.max(1, Number(first.headers?.get('x-wp-totalpages')) || 1);
      let blocked = false;
      const pages = [];
      for (let p = 2; p <= totalPages; p++) pages.push(p);
      await Promise.all(
        pages.map(async (p) => {
          if (blocked) return;
          try {
            const data = await getJson(mkUrl(p), { timeout: 40000, retries: 2 });
            addItems(data);
          } catch (err) {
            if (err instanceof HttpError && [401, 403, 404].includes(err.status)) blocked = true;
            coll.error(`${source} (${name}) page ${p}`, err);
          }
        }),
      );
      log(`warszawa ${name}: ${totalPages} stron`);
    }),
  );

  await Promise.all([alertsPromise, wpPromise]);
}

async function collectKrakow(coll) {
  const feedSource = 'https://ztp.krakow.pl/feed?post_type=komunikat';
  const feedUrls = new Set();
  try {
    const xml = await getText(feedSource, { timeout: 30000 });
    for (const item of parseRssXml(xml)) {
      const url = resolveUrl(item.link, 'https://ztp.krakow.pl');
      if (!url) continue;
      feedUrls.add(url);
      coll.add({
        city: 'krakow',
        source: feedSource,
        source_type: 'rss',
        url,
        published_at: item.pubRaw,
        title: item.title,
        body: item.body,
      });
    }
  } catch (err) {
    coll.error(feedSource, err);
  }

  const years = [
    ['2021', '2021'],
    ['2022', '2022'],
    ['2023-pl', '2023-pl'],
    ['2024-pl', '2024-pl'],
    ['2025-pl', '2025-pl'],
    ['2026-pl', '2026-pl'],
  ];
  const archiveEntries = [];
  await Promise.all(
    years.map(async ([slug]) => {
      const source = `https://ztp.krakow.pl/kmk/komunikaty-archiwalne/${slug}`;
      try {
        const html = await getText(source, { timeout: 60000 });
        const items = parseKrakowArchive(html, source);
        for (const item of items) {
          archiveEntries.push(item);
          coll.add({ city: 'krakow', ...item });
        }
        log(`krakow archiwum ${slug}: ${items.length}`);
      } catch (err) {
        coll.error(source, err);
      }
    }),
  );

  if (KRAKOW_ARTICLE_LIMIT > 0) {
    const candidates = archiveEntries
      .filter((item) => !feedUrls.has(item.url))
      .sort((a, b) => {
        const ta = a.published_at ? Date.parse(a.published_at) : 0;
        const tb = b.published_at ? Date.parse(b.published_at) : 0;
        return tb - ta;
      })
      .slice(0, KRAKOW_ARTICLE_LIMIT);
    await Promise.all(
      candidates.map(async (item) => {
        try {
          const html = await getText(item.url, { timeout: 30000, retries: 1 });
          const body = extractKrakowArticleBody(html);
          if (body) {
            coll.add({
              city: 'krakow',
              source: item.source,
              source_type: 'html',
              url: item.url,
              published_at: item.published_at,
              title: item.title,
              body,
              lines: item.lines,
            });
          }
        } catch (err) {
          coll.error(item.url, err);
        }
      }),
    );
    log(`krakow artykuly: ${candidates.length}`);
  }
}

async function collectLublin(coll) {
  const source = 'https://www.zdtm.lublin.eu/pl/aktualnosci';
  const pageUrl = (n) => (n === 1 ? source : `${source}?page=${n}`);
  const firstHtml = await getText(pageUrl(1), { timeout: 30000 });
  const pages = new Map([[1, firstHtml]]);
  const totalPages = 230;
  await Promise.all(
    Array.from({ length: totalPages - 1 }, (_, i) => i + 2).map(async (n) => {
      try {
        pages.set(n, await getText(pageUrl(n), { timeout: 30000 }));
      } catch (err) {
        coll.error(`${source} page ${n}`, err);
      }
    }),
  );
  const lastDate = { value: null };
  for (let n = 1; n <= totalPages; n++) {
    const html = pages.get(n);
    if (!html) continue;
    for (const item of parseLublinList(html, lastDate)) {
      coll.add({ city: 'lublin', ...item });
    }
  }
}

async function collectSzczecin(coll) {
  const source = 'https://www.zditm.szczecin.pl/pl/pasazer/informacje';
  const pageUrl = (n) => `https://www.zditm.szczecin.pl/pl/pasazer/informacje/archiwum?page=${n}`;
  await firstThenAll(
    pageUrl(1),
    Array.from({ length: 211 }, (_, i) => pageUrl(i + 1)),
    (html) => {
      for (const item of parseSzczecinList(html)) coll.add({ city: 'szczecin', ...item });
    },
    coll,
    source,
    { timeout: 30000 },
  );
}

async function collectKielce(coll) {
  const source = 'https://ztm.kielce.pl/aktualnosci.html';
  const urls = Array.from({ length: 19 }, (_, i) => `${source}?start=${i * 7}`);
  await firstThenAll(
    urls[0],
    urls,
    (html) => {
      for (const item of parseKielceList(html)) coll.add({ city: 'kielce', ...item });
    },
    coll,
    source,
    { timeout: 30000 },
  );
}

async function collectBydgoszcz(coll) {
  const source = 'https://zdmikp.bydgoszcz.pl/pl/transport/aktualnosci-komunikacyjne';
  const urls = Array.from({ length: 290 }, (_, i) => `${source}?start=${i * 4}`);
  await firstThenAll(
    urls[0],
    urls,
    (html) => {
      for (const item of parseBydgoszczList(html)) coll.add({ city: 'bydgoszcz', ...item });
    },
    coll,
    source,
    { timeout: 30000 },
  );
}

async function collectTorun(coll) {
  const source = 'https://mzk-torun.pl/aktualnosci';
  const rssSource = 'https://mzk-torun.pl/aktualnosci?format=feed&type=rss';
  try {
    const xml = await getText(rssSource, { timeout: 30000 });
    for (const item of parseRssXml(xml)) {
      const url = resolveUrl(item.link, 'https://mzk-torun.pl');
      if (!url) continue;
      coll.add({
        city: 'torun',
        source: rssSource,
        source_type: 'rss',
        url,
        published_at: item.pubRaw,
        title: item.title,
        body: item.body,
      });
    }
  } catch (err) {
    coll.error(rssSource, err);
  }
  const urls = Array.from({ length: 325 }, (_, i) => `${source}?start=${i * 9}`);
  await firstThenAll(
    urls[0],
    urls,
    (html) => {
      for (const item of parseTorunList(html)) coll.add({ city: 'torun', ...item });
    },
    coll,
    source,
    { timeout: 30000 },
  );
}

async function collectCzestochowa(coll) {
  const citySource = 'https://www.czestochowa.pl/aktualnosci-komunikacja';
  const cityUrls = Array.from({ length: 28 }, (_, i) =>
    i === 0 ? citySource : `${citySource}?1=${i + 1}`,
  );
  const mpkSource = 'https://mpk.czest.pl/aktualnosci';
  const mpkUrls = Array.from({ length: 31 }, (_, i) => `${mpkSource}?page=${i + 1}`);

  await Promise.all([
    firstThenAll(
      cityUrls[0],
      cityUrls,
      (html) => {
        for (const item of parseCzestochowaCity(html)) coll.add({ city: 'czestochowa', ...item });
      },
      coll,
      citySource,
      { timeout: 30000 },
    ).catch((err) => coll.error(citySource, err)),
    firstThenAll(
      mpkUrls[0],
      mpkUrls,
      (html) => {
        for (const item of parseCzestochowaMpk(html)) coll.add({ city: 'czestochowa', ...item });
      },
      coll,
      mpkSource,
      { timeout: 30000 },
    ).catch((err) => coll.error(mpkSource, err)),
  ]);
}

async function collectRadom(coll) {
  const source = 'https://mzdik.pl/komunikaty';
  const urls = [source, ...Array.from({ length: 19 }, (_, i) => `${source}/archiwum/${(i + 1) * 30}`)];
  await firstThenAll(
    urls[0],
    urls,
    (html) => {
      for (const item of parseRadomList(html)) coll.add({ city: 'radom', ...item });
    },
    coll,
    source,
    { timeout: 30000 },
  );
}

async function collectPoznan(coll) {
  const source = 'https://www.ztm.poznan.pl/komunikaty/';
  const urls = [
    source,
    ...Array.from({ length: 16 }, (_, i) => `https://www.ztm.poznan.pl/komunikaty/komunikaty-archiwum/page/${i + 2}/`),
  ];
  const listItems = [];
  await firstThenAll(
    urls[0],
    urls,
    (html) => {
      for (const item of parsePoznanList(html)) listItems.push(item);
    },
    coll,
    source,
    { timeout: 40000 },
  );
  for (const item of listItems) coll.add({ city: 'poznan', ...item });
  await Promise.all(
    listItems.map(async (item) => {
      try {
        const html = await getText(item.url, { timeout: 30000, retries: 1 });
        const body = extractPoznanArticleBody(html);
        if (body) {
          coll.add({
            city: 'poznan',
            source: item.source,
            source_type: 'html',
            url: item.url,
            published_at: item.published_at,
            title: item.title,
            body,
          });
        }
      } catch (err) {
        coll.error(item.url, err);
      }
    }),
  );

  // Sitemap zawiera starsze komunikaty spoza 17 stron archiwum.
  const sitemapSource = 'https://www.ztm.poznan.pl/komunikaty-sitemap.xml';
  let sitemapEntries = [];
  try {
    const xml = await getText(sitemapSource, { timeout: 30000 });
    sitemapEntries = parseSitemapEntries(xml);
  } catch (err) {
    coll.error(sitemapSource, err);
  }
  const knownUrls = new Set(listItems.map((item) => item.url));
  const missing = sitemapEntries
    .map((entry) => ({
      url: resolveUrl(entry.loc, 'https://www.ztm.poznan.pl'),
      lastmod: entry.lastmod,
    }))
    .filter((entry) => entry.url && /\/aktualnosci\/komunikaty\//.test(entry.url) && !knownUrls.has(entry.url));
  await Promise.all(
    missing.map(async (entry) => {
      try {
        const html = await getText(entry.url, { timeout: 30000, retries: 1 });
        const title = cleanInline(htmlToText(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? ''));
        const body = extractPoznanArticleBody(html);
        if (!title && !body) return;
        const bodyDate = body.match(/(?:Obowiązuje\s+od|od\s+dnia)\s+(\d{1,2}\.\d{1,2}\.\d{4})/i)?.[1];
        const published = bodyDate ? normalizeDate(bodyDate) : normalizeDate(entry.lastmod);
        coll.add({
          city: 'poznan',
          source,
          source_type: 'html',
          url: entry.url,
          published_at: published,
          title,
          body,
        });
      } catch (err) {
        coll.error(entry.url, err);
      }
    }),
  );
}

async function collectOlsztyn(coll) {
  const source = 'https://zdzit.olsztyn.eu/feed/';
  const urls = Array.from({ length: 31 }, (_, i) => `${source}?paged=${i + 1}`);
  await firstThenAll(
    urls[0],
    urls,
    (xml) => {
      for (const item of parseRssXml(xml)) {
        const url = resolveUrl(item.link, 'https://zdzit.olsztyn.eu');
        if (!url) continue;
        coll.add({
          city: 'olsztyn',
          source,
          source_type: 'rss',
          url,
          published_at: item.pubRaw,
          title: item.title,
          body: item.body,
        });
      }
    },
    coll,
    source,
    { timeout: 30000 },
  );
}

async function collectRzeszow(coll) {
  const source = 'https://ztm.erzeszow.pl/feed/';
  const urls = Array.from({ length: 17 }, (_, i) => `${source}?paged=${i + 1}`);
  await firstThenAll(
    urls[0],
    urls,
    (xml) => {
      for (const item of parseRssXml(xml)) {
        const url = resolveUrl(item.link, 'https://ztm.erzeszow.pl');
        if (!url) continue;
        coll.add({
          city: 'rzeszow',
          source,
          source_type: 'rss',
          url,
          published_at: item.pubRaw,
          title: item.title,
          body: item.body,
        });
      }
    },
    coll,
    source,
    { timeout: 30000 },
  );
}

async function collectOpole(coll) {
  const endpoint = 'https://www.mzkopole.pl/wp-json/wp/v2/posts';
  const source = `${endpoint}?categories=2&per_page=100`;
  const mkUrl = (page) => {
    const sp = new URLSearchParams({
      categories: '2',
      per_page: '100',
      page: String(page),
      _fields: 'id,date,link,title,content',
    });
    return `${endpoint}?${sp.toString()}`;
  };
  let first;
  try {
    first = await getJsonWithHeaders(mkUrl(1), { timeout: 30000 });
  } catch (err) {
    coll.error(source, err);
    return;
  }
  const addItems = (items) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const title = cleanInline(htmlToText(item?.title?.rendered ?? item?.title ?? ''));
      const body = htmlToText(item?.content?.rendered ?? item?.content ?? '');
      if (!title && !body) continue;
      coll.add({
        city: 'opole',
        source,
        source_type: 'wp-rest',
        url: resolveUrl(item?.link ?? '', 'https://www.mzkopole.pl/'),
        published_at: item?.date ?? null,
        title,
        body,
        raw_id: item?.id !== undefined ? `opole-${item.id}` : undefined,
      });
    }
  };
  addItems(first.data);
  const totalPages = Math.max(1, Number(first.headers?.get('x-wp-totalpages')) || 1);
  await Promise.all(
    Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2).map(async (p) => {
      try {
        addItems(await getJson(mkUrl(p), { timeout: 30000 }));
      } catch (err) {
        coll.error(`${source} page ${p}`, err);
      }
    }),
  );
}

async function collectWroclaw(coll) {
  const rssSource = 'https://www.wroclaw.pl/komunikacja/rss';
  const mpkSource = 'https://mpk.wroc.pl/strefa-pasazera/zaplanuj-podroz/zmiany-w-komunikacji';
  const archiveSource = 'https://www.wroclaw.pl/komunikacja/aktualnosci-komunikacja/';

  // RSS i karty MPK najpierw, zeby mialy priorytet przy scalaniu z archiwum.
  await Promise.all([
    (async () => {
      try {
        const xml = await getText(rssSource, { timeout: 30000 });
        for (const item of parseRssXml(xml)) {
          const url = resolveUrl(item.link, 'https://www.wroclaw.pl');
          if (!url) continue;
          coll.add({
            city: 'wroclaw',
            source: rssSource,
            source_type: 'rss',
            url,
            published_at: item.pubRaw,
            title: item.title,
            body: item.body,
          });
        }
      } catch (err) {
        coll.error(rssSource, err);
      }
    })(),
    (async () => {
      const cardUrls = new Set();
      for (let page = 1; page <= 3; page++) {
        const url = page === 1 ? mpkSource : `${mpkSource}/p/${page}`;
        let html;
        try {
          html = await getText(url, { timeout: 30000 });
        } catch (err) {
          coll.error(url, err);
          break;
        }
        const cards = html.split(/<div class="message__card[^"]*">/i).slice(1);
        if (!cards.length) break;
        for (const card of cards) {
          const lines = [...card.matchAll(/<span class="message__number">([\s\S]*?)<\/span>/gi)]
            .map((m) => normalizeLineToken(cleanInline(m[1])))
            .filter(Boolean);
          const dateRaw = cleanInline(htmlToText(card.match(/<div class="message__date">([\s\S]*?)<\/div>/i)?.[1] ?? ''));
          const linkM = card.match(/<div class="message__main">[\s\S]*?<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
          if (!linkM) continue;
          const itemUrl = resolveUrl(linkM[1], 'https://mpk.wroc.pl');
          const title = cleanInline(htmlToText(linkM[2]));
          if (!title) continue;
          cardUrls.add(itemUrl);
          coll.add({
            city: 'wroclaw',
            source: mpkSource,
            source_type: 'html',
            url: itemUrl,
            published_at:
              dateRaw.match(/\d{1,2}\.\d{1,2}\.\d{4}/)?.[0] != null
                ? normalizeDate(dateRaw.match(/\d{1,2}\.\d{1,2}\.\d{4}/)[0])
                : null,
            title,
            body: '',
            lines,
          });
        }
      }
      await Promise.all(
        [...cardUrls].map(async (itemUrl) => {
          try {
            const html = await getText(itemUrl, { timeout: 30000, retries: 1 });
            const body = extractWroclawMpkArticleBody(html);
            if (body) {
              coll.add({
                city: 'wroclaw',
                source: mpkSource,
                source_type: 'html',
                url: itemUrl,
                published_at: null,
                title: '',
                body,
              });
            }
          } catch (err) {
            coll.error(itemUrl, err);
          }
        }),
      );
    })(),
  ]);

  const archiveUrl = (n) => `${archiveSource}strona-${n}/`;
  const parseArchive = (html) => {
    const cards = html.split(/<li class="boxWithImg"/i).slice(1);
    for (const card of cards) {
      const linkM = card.match(/<a href="([^"]+)"[^>]*class="photoLnk__img"/i) || card.match(/<a href="([^"]+)"[^>]*aria-label="/i);
      const titleM = card.match(/<h3 class="photoLnk__title">([\s\S]*?)<\/h3>/i);
      if (!linkM || !titleM) continue;
      const title = cleanInline(htmlToText(titleM[1]));
      if (!title) continue;
      const dateRaw = card.match(/<time datetime="([^"]+)"[^>]*>/i)?.[1] ?? '';
      coll.add({
        city: 'wroclaw',
        source: archiveSource,
        source_type: 'html',
        url: resolveUrl(linkM[1], 'https://www.wroclaw.pl'),
        published_at: normalizeDate(dateRaw),
        title,
        body: '',
      });
    }
  };
  try {
    await firstThenAll(
      archiveUrl(1),
      Array.from({ length: 489 }, (_, i) => archiveUrl(i + 1)),
      parseArchive,
      coll,
      archiveSource,
      { timeout: 40000 },
    );
  } catch (err) {
    coll.error(archiveSource, err);
  }
}

async function collectBialystok(coll) {
  const base = 'https://komunikacja.bialystok.pl/pl/informacje/wiadomosci/komunikaty/komunikaty.html';
  const source = 'https://komunikacja.bialystok.pl/pl/informacje/wiadomosci/komunikaty/';
  const items = [];
  for (let page = 1; page <= 4; page++) {
    let html;
    try {
      html = await getText(`${base}?page=${page}`, { timeout: 30000 });
    } catch (err) {
      coll.error(`${base}?page=${page}`, err);
      break;
    }
    const blocks = html.match(/<li class="news__item">[\s\S]*?<\/li>/gi) || [];
    if (!blocks.length) break;
    for (const block of blocks) {
      const linkM = block.match(/<a class="news__title" href="([^"]+)"[^>]*title="([^"]*)"/i);
      if (!linkM) continue;
      const url = resolveUrl(linkM[1], 'https://komunikacja.bialystok.pl');
      const title = cleanInline(decodeEntities(linkM[2]));
      if (!title) continue;
      const dateRaw = cleanInline(block.match(/<div class="news__date">([^<]*)/i)?.[1] ?? '');
      const lead = htmlToText(block.match(/<div class="news__lead">([\s\S]*?)<\/div>/i)?.[1] ?? '');
      items.push({
        city: 'bialystok',
        source,
        source_type: 'html',
        url,
        published_at: normalizeDate(dateRaw),
        title,
        body: lead,
      });
    }
  }
  for (const item of items) coll.add(item);
  await Promise.all(
    items.map(async (item) => {
      try {
        const html = await getText(item.url, { timeout: 30000, retries: 1 });
        const body = extractBialystokArticleBody(html);
        if (body) coll.add({ ...item, body });
      } catch (err) {
        coll.error(item.url, err);
      }
    }),
  );
}

const LATIN2_HIGH =
  '\u00a0\u0104\u02d8\u0141\u00a4\u013d\u015a\u00a7\u00a8\u0160\u015e\u0164\u0179\u00ad\u017d\u017b\u00b0\u0105\u02db\u0142\u00b4\u013e\u015b\u02c7\u00b8\u0161\u015f\u0165\u017a\u02dd\u017e\u017c\u0154\u00c1\u00c2\u0102\u00c4\u0139\u0106\u00c7\u010c\u00c9\u0118\u00cb\u011a\u00cd\u00ce\u010e\u0110\u0143\u0147\u00d3\u00d4\u0150\u00d6\u00d7\u0158\u016e\u00da\u0170\u00dc\u00dd\u0162\u00df\u0155\u00e1\u00e2\u0103\u00e4\u013a\u0107\u00e7\u010d\u00e9\u0119\u00eb\u011b\u00ed\u00ee\u010f\u0111\u0144\u0148\u00f3\u00f4\u0151\u00f6\u00f7\u0159\u016f\u00fa\u0171\u00fc\u00fd\u0163\u02d9';

function decodeLatin2(buf) {
  try {
    return new TextDecoder('iso-8859-2').decode(buf);
  } catch {
    const bytes = new Uint8Array(buf);
    let out = '';
    for (const byte of bytes) {
      out += byte < 0x80 ? String.fromCharCode(byte) : (LATIN2_HIGH[byte - 0xa0] ?? '');
    }
    return out;
  }
}

function parseLodzWholemessage(html) {
  const start = html.indexOf('<div id="dWrkspc">');
  if (start < 0) return { title: '', body: '' };
  let segment = html.slice(start);
  const endIdx = segment.indexOf('<div id="dFtr">');
  if (endIdx > 0) segment = segment.slice(0, endIdx);
  const title =
    cleanInline(htmlToText(segment.match(/<th[^>]*>([\s\S]*?)<\/th>/i)?.[1] ?? '')) ||
    cleanInline(htmlToText(segment.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? ''));
  let bodySegment = segment;
  const tdM = segment.match(/<\/th>\s*<\/tr>\s*<tr>\s*<td[^>]*>([\s\S]*?)<\/td>/i);
  if (tdM) bodySegment = tdM[1];
  const body = htmlToText(bodySegment);
  return { title, body };
}

function parseLodzUtrudnienia(html) {
  const items = [];
  const blocks = html.split(/<tr class="important/i).slice(1);
  for (const block of blocks) {
    const lines = [...block.matchAll(/<td class="lines"[^>]*>([\s\S]*?)<\/td>/gi)]
      .flatMap((m) => parseExplicitLines(htmlToText(m[1])));
    const infoCells = [...block.matchAll(/<td class="info"[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
    if (!infoCells.length) continue;
    const body = htmlToText(infoCells.join('\n'));
    if (!body) continue;
    const dateM = block.match(/Dodano dnia\s*(?:&nbsp;)?\s*(\d{4}-\d{2}-\d{2})\s*(?:&nbsp;)?\s*o godzinie\s*(?:&nbsp;)?\s*(\d{1,2}:\d{2})/i);
    const titleLine = cleanInline(htmlToText(infoCells[0])).split('\n')[0].slice(0, 180);
    const url = `https://mpk.lodz.pl/rozklady/utrudnienia.jsp#utrudnienie-${sha16(`${lines.join(',')}|${titleLine}|${dateM?.[0] ?? ''}`)}`;
    items.push({
      source: 'https://mpk.lodz.pl/rozklady/utrudnienia.jsp',
      source_type: 'html',
      url,
      published_at: dateM ? normalizeDate(`${dateM[1]} ${dateM[2]}`) : null,
      title: titleLine || 'Utrudnienia w ruchu',
      body,
      lines,
    });
  }
  return items;
}

async function collectLodz(coll) {
  const rssSources = [
    'https://mpk.lodz.pl/rozklady/rss/rozklady.jsp',
    'https://mpk.lodz.pl/showrss.action?c=1211',
  ];
  const articleIds = new Set();

  await Promise.all(
    rssSources.map(async (source) => {
      try {
        const buf = await getBuffer(source, { timeout: 30000 });
        const xml = decodeLatin2(buf);
        for (const item of parseRssXml(xml)) {
          const url = httpToHttpsLodz(item.link);
          if (!url) continue;
          const m = url.match(/articleId=(\d+)/);
          if (m) articleIds.add(m[1]);
          coll.add({
            city: 'lodz',
            source,
            source_type: 'rss',
            url,
            published_at: item.pubRaw || null,
            title: item.title,
            body: item.body,
          });
        }
      } catch (err) {
        coll.error(source, err);
      }
    }),
  );

  const htmlSources = [
    'https://mpk.lodz.pl/rozklady/zmiany.jsp',
    'https://mpk.lodz.pl/rozklady/utrudnienia.jsp',
    'https://mpk.lodz.pl/showarticleslist.action?category=1265',
    'https://mpk.lodz.pl/showarticleslist.action?category=1265&arch=true',
  ];
  await Promise.all(
    htmlSources.map(async (source) => {
      try {
        const html = decodeLatin2(await getBuffer(source, { timeout: 30000 }));
        for (const m of html.matchAll(/wholemessage\.jsp\?articleId=(\d+)/gi)) {
          articleIds.add(m[1]);
        }
        if (source.endsWith('utrudnienia.jsp')) {
          for (const item of parseLodzUtrudnienia(html)) coll.add({ city: 'lodz', ...item });
        }
      } catch (err) {
        coll.error(source, err);
      }
    }),
  );

  await Promise.all(
    [...articleIds].map(async (id) => {
      const url = `https://mpk.lodz.pl/rozklady/wholemessage.jsp?articleId=${id}`;
      try {
        const html = decodeLatin2(await getBuffer(url, { timeout: 30000 }));
        const { title, body } = parseLodzWholemessage(html);
        if (!title && !body) return;
        coll.add({
          city: 'lodz',
          source: 'https://mpk.lodz.pl/rozklady/zmiany.jsp',
          source_type: 'html',
          url,
          published_at: null,
          title: title || 'KOMUNIKAT',
          body,
        });
      } catch (err) {
        coll.error(url, err);
      }
    }),
  );
}

function parseGdyniaHtml(html) {
  const items = [];
  const rows = String(html).split(/<div class="cn-row">/i).slice(1);
  for (const row of rows) {
    const linkM = row.match(/<a[^>]*class="arrow-right-href"[^>]*href="([^"]+)"/i) || row.match(/<a[^>]*href="(https:\/\/zkmgdynia\.pl\/komunikaty\/[^"]+)"/i);
    if (!linkM) continue;
    const title = cleanInline(htmlToText(row.match(/<div class="cn-row-text">([\s\S]*?)<\/div>/i)?.[1] ?? ''));
    if (!title) continue;
    const dateRaw = cleanInline(
      htmlToText(row.match(/<div\s+class\s*=\s*"cml-box-message-top"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? ''),
    );
    const dateM = dateRaw.match(/\d{1,2}\.\d{1,2}\.\d{4}/);
    const lines = [...row.matchAll(/class\s*=\s*"cn-box-line[^"]*">([\s\S]*?)<\/div>/gi)]
      .map((m) => normalizeLineToken(cleanInline(m[1])))
      .filter(Boolean);
    items.push({
      source: 'https://zkmgdynia.pl/komunikaty/',
      source_type: 'html',
      url: resolveUrl(linkM[1], 'https://zkmgdynia.pl'),
      published_at: dateM ? normalizeDate(dateM[0]) : null,
      title,
      body: '',
      lines,
    });
  }
  return items;
}

async function collectTrojmiasto(coll) {
  const addRssSource = async (source, base) => {
    try {
      const xml = await getText(source, { timeout: 30000 });
      for (const item of parseRssXml(xml)) {
        const url = resolveUrl(item.link, base);
        if (!url) continue;
        coll.add({
          city: 'trojmiasto',
          source,
          source_type: 'rss',
          url,
          published_at: item.pubRaw,
          title: item.title,
          body: item.body,
        });
      }
    } catch (err) {
      coll.error(source, err);
    }
  };

  const addGdanskZnt = async () => {
    const source = 'https://files.cloudgdansk.pl/d/otwarte-dane/ztm/znt.json?v=1';
    try {
      const data = await getJson(source, { timeout: 30000 });
      const results = Array.isArray(data?.results) ? data.results : [];
      for (const item of results) {
        const title = cleanInline(item.title ?? '');
        const body = htmlToText(item.content ?? '') || cleanInline(item.summary ?? '');
        if (!title && !body) continue;
        const url = resolveUrl(item.url ?? '', 'https://ztm.gda.pl') || `${source}#${sha16(title)}`;
        coll.add({
          city: 'trojmiasto',
          source,
          source_type: 'json',
          url,
          published_at: normalizeDate(item.publishFrom ?? item.alarmDateFrom ?? null),
          title,
          body,
          lines: Array.isArray(item.lineNumbers) ? item.lineNumbers.map(String) : [],
        });
      }
    } catch (err) {
      coll.error(source, err);
    }
  };

  const addGdanskBsk = async () => {
    const source = 'https://files.cloudgdansk.pl/d/otwarte-dane/ztm/bsk.json?v=1';
    try {
      const data = await getJson(source, { timeout: 30000 });
      const list = Array.isArray(data?.komunikaty) ? data.komunikaty : Array.isArray(data) ? data : [];
      for (const item of list) {
        const title = cleanInline(item.title ?? item.nazwa ?? '');
        const body = htmlToText(item.content ?? item.tresc ?? '') || cleanInline(item.summary ?? item.opis ?? '');
        if (!title && !body) continue;
        const url =
          resolveUrl(item.url ?? '', 'https://ztm.gda.pl') ||
          `${source}#${sha16(`${title}|${item.publishFrom ?? item.startDate ?? ''}`)}`;
        coll.add({
          city: 'trojmiasto',
          source,
          source_type: 'json',
          url,
          published_at: normalizeDate(item.publishFrom ?? item.startDate ?? item.date ?? null),
          title,
          body,
          lines: Array.isArray(item.lineNumbers) ? item.lineNumbers.map(String) : [],
        });
      }
    } catch (err) {
      coll.error(source, err);
    }
  };

  const addDisplayMessages = async () => {
    const source = 'https://ckan2.multimediagdansk.pl/displayMessages';
    try {
      const data = await getJson(source, { timeout: 30000 });
      const list = Array.isArray(data?.displaysMsg) ? data.displaysMsg : [];
      for (const item of list) {
        const parts = [item.messagePart1, item.messagePart2].map((v) => cleanInline(v ?? '')).filter(Boolean);
        const body = parts.join(' ');
        const name = cleanInline(item.displayName ?? '');
        if (!body && !name) continue;
        const title = name && parts[0] ? `${name}: ${parts[0]}` : parts[0] || name;
        const cfg = String(item.configurationDate ?? '').replace(/[^0-9]/g, '');
        const url = `${source}#display-${item.displayCode ?? sha16(title)}-${cfg}`;
        coll.add({
          city: 'trojmiasto',
          source,
          source_type: 'json',
          url,
          published_at: normalizeDate(item.configurationDate ?? item.startDate ?? null),
          title,
          body,
          raw_id: `gd-display-${item.displayCode ?? ''}-${cfg}`,
        });
      }
    } catch (err) {
      coll.error(source, err);
    }
  };

  const addGdyniaHtml = async (urlList) => {
    await Promise.all(
      urlList.map(async (pageUrl) => {
        try {
          const html = await getText(pageUrl, { timeout: 30000 });
          for (const item of parseGdyniaHtml(html)) coll.add({ city: 'trojmiasto', ...item });
        } catch (err) {
          coll.error(pageUrl, err);
        }
      }),
    );
  };

  await Promise.all([
    addGdanskZnt(),
    addGdanskBsk(),
    addDisplayMessages(),
    addRssSource('https://www.gdansk.pl/subpages/rss/komunikaty_ztm_rss.xml', 'https://ztm.gda.pl'),
    addRssSource('https://www.gdansk.pl/subpages/rss/bsk_rss.xml', 'https://ztm.gda.pl'),
    addRssSource('https://www.gdansk.pl/subpages/rss/wiadomosci_ztm_rss.xml', 'https://ztm.gda.pl'),
    addRssSource('https://zkmgdynia.pl/kanaly-rss/planowane-zmiany', 'https://zkmgdynia.pl'),
    addRssSource('https://zkmgdynia.pl/kanaly-rss/biezaca-sytuacja', 'https://zkmgdynia.pl'),
    addGdyniaHtml(['https://zkmgdynia.pl/komunikaty/', 'https://zkmgdynia.pl/komunikaty/page2']),
  ]);
}

async function collectGzm(coll) {
  const source = 'https://rj.transportgzm.pl/v2/news/';
  let html;
  try {
    html = await getText(source, { timeout: 30000 });
  } catch (err) {
    coll.error(source, err);
    return;
  }
  const panels = html.split(/<div class="panel panel-default">/i).slice(1);
  const articles = [];
  for (const panel of panels) {
    const linkM = panel.match(/<h2[^>]*class="col-sm-8 alist"[^>]*>[\s\S]*?<a href="(\/v2\/news\/i\/\d+\/?)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkM) continue;
    const url = resolveUrl(linkM[1], 'https://rj.transportgzm.pl');
    const title = cleanInline(htmlToText(linkM[2]));
    if (!title) continue;
    const dateText = cleanInline(htmlToText(panel.match(/<h2[^>]*class="col-sm-4[^"]*alist"[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? ''));
    let dateRaw = null;
    if (/Ostatnia aktualizacja/i.test(dateText)) {
      dateRaw = dateText.match(/\d{1,2}\.\d{1,2}\.\d{4}(?:\s+\d{1,2}:\d{2})?/)?.[0] ?? null;
    } else if (/od:/i.test(dateText)) {
      dateRaw = dateText.match(/od:\s*(\d{1,2}\.\d{1,2}\.\d{4})/i)?.[1] ?? null;
    } else {
      dateRaw = dateText.match(/\d{1,2}\.\d{1,2}\.\d{4}/)?.[0] ?? null;
    }
    const lead = htmlToText(panel.match(/<p class="lead list_lead">([\s\S]*?)<\/p>/i)?.[1] ?? '');
    const item = {
      source,
      source_type: 'html',
      url,
      published_at: dateRaw ? normalizeDate(dateRaw) : null,
      title,
      body: lead,
    };
    articles.push(item);
    coll.add({ city: 'gzm', ...item });
  }
  await Promise.all(
    articles.map(async (item) => {
      try {
        const pageHtml = await getText(item.url, { timeout: 30000, retries: 1 });
        const body = extractGzmArticleBody(pageHtml);
        if (body.length > item.body.length) {
          coll.add({
            city: 'gzm',
            source: source,
            source_type: 'html',
            url: item.url,
            published_at: item.published_at,
            title: item.title,
            body,
          });
        }
      } catch (err) {
        coll.error(item.url, err);
      }
    }),
  );
}

const COLLECTORS = {
  warszawa: collectWarszawa,
  krakow: collectKrakow,
  lublin: collectLublin,
  szczecin: collectSzczecin,
  kielce: collectKielce,
  bydgoszcz: collectBydgoszcz,
  torun: collectTorun,
  czestochowa: collectCzestochowa,
  radom: collectRadom,
  poznan: collectPoznan,
  olsztyn: collectOlsztyn,
  rzeszow: collectRzeszow,
  opole: collectOpole,
  wroclaw: collectWroclaw,
  bialystok: collectBialystok,
  lodz: collectLodz,
  trojmiasto: collectTrojmiasto,
  gzm: collectGzm,
};

async function main() {
  const cities = CITY_FILTER.length ? CITY_FILTER.filter((c) => ALL_CITIES.includes(c)) : ALL_CITIES;
  if (!cities.length) {
    throw new Error(`brak znanych miast w --city (dostepne: ${ALL_CITIES.join(',')})`);
  }
  mkdirSync(OUT_DIR, { recursive: true });
  const manifestPath = join(OUT_DIR, 'manifest.json');
  let previousManifest = null;
  if (existsSync(manifestPath)) {
    try {
      previousManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      previousManifest = null;
    }
  }

  const manifestCities = {};
  if (CITY_FILTER.length && previousManifest?.cities) {
    for (const [k, v] of Object.entries(previousManifest.cities)) {
      if (!cities.includes(k)) manifestCities[k] = v;
    }
  }

  const startedAt = Date.now();
  log(`start: ${cities.length} miast, concurrency=${CONCURRENCY}, out=${OUT_DIR}`);

  await Promise.all(
    cities.map(async (city) => {
      const t0 = Date.now();
      const coll = new Collector(city);
      try {
        await COLLECTORS[city](coll);
      } catch (err) {
        coll.error(city, err);
      }
      const stats = coll.finalize();
      manifestCities[city] = stats;
      const dated = stats.date_min ? `${stats.date_min}..${stats.date_max}` : 'brak dat';
      log(
        `${city}: ${stats.records} rekordow (${dated}), ${Math.round(stats.bytes_gzip / 1024)} KB gz, ` +
          `${((Date.now() - t0) / 1000).toFixed(1)}s${stats.errors.length ? `, bledy=${stats.errors.length}` : ''}`,
      );
    }),
  );

  const orderedCities = {};
  for (const city of ALL_CITIES) {
    if (manifestCities[city]) orderedCities[city] = manifestCities[city];
  }
  for (const [city, stats] of Object.entries(manifestCities)) {
    if (!orderedCities[city]) orderedCities[city] = stats;
  }
  const totals = { records: 0, bytes_gzip: 0, errors: 0, cities: Object.keys(orderedCities).length };
  for (const stats of Object.values(orderedCities)) {
    totals.records += stats.records;
    totals.bytes_gzip += stats.bytes_gzip;
    totals.errors += stats.errors.length;
  }
  const manifest = {
    generated_at: FETCHED_AT,
    elapsed_seconds: Math.round((Date.now() - startedAt) / 1000),
    directories: 'datasets/raw/announcements',
    cities: orderedCities,
    totals,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  log(`gotowe: ${totals.records} rekordow, ${(totals.bytes_gzip / 1024 / 1024).toFixed(2)} MB gz, ${manifest.elapsed_seconds}s`);
}

export {
  extractLines,
  htmlToText,
  normalizeDate,
  parseRssXml,
  parseLublinList,
  parseSzczecinList,
  parseKielceList,
  parseBydgoszczList,
  parseTorunList,
  parseCzestochowaCity,
  parseCzestochowaMpk,
  parseRadomList,
  parsePoznanList,
  parseKrakowArchive,
  parseGdyniaHtml,
  parseLodzUtrudnienia,
  decodeLatin2,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exitCode = 1;
  });
}
