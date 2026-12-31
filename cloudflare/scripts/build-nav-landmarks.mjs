/**
 * Walidator i budowniczy plików `cloudflare/data/nav-landmarks-<city>.json`
 * z werdyktów JSONL wygenerowanych przez subagentów DeepSeek.
 *
 * Odrzuca:
 * - wpisy spoza kontekstu (`id` nieistniejący w inputach),
 * - myślniki zdaniowe (em dash, en dash, ` - `),
 * - `facingStreet` spoza listy `nearbyStreets` w kontekście,
 * - puste lub za długie frazy (> 56 znaków),
 * - obiekty bez `voice: true/false` lub `salience` poza 1..100.
 *
 * Użycie:
 *   node cloudflare/scripts/build-nav-landmarks.mjs --city=wroclaw
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(import.meta.dirname, '../..');
const CACHE_BASE = path.join(ROOT_DIR, 'cloudflare/.cache/nav-landmarks');
const DATA_DIR = path.join(ROOT_DIR, 'cloudflare/data');

const SLOP_DASH_RE = /[\u2014\u2013]|\s-\s|--/;
const SLOP_PHRASE_RE = /\b(?:ten obiekt|znajduje się|komunikacja miejska|dogodn|nowoczesn|wyjątkow)\b/i;

function getArg(prefix, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function normStreet(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\b(?:ul|al|pl|os|wyb|gen|ks|św|im)\.?\s+/g, '')
    .replace(/\b(?:ulica|ulicy|aleja|alei|plac|placu)\s+/g, '')
    .replace(/[ąćęłńóśźż]/g, (c) => ({ ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' })[c] || c)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function readJsonl(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const items = [];
  let buf = '';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (depth === 0) {
      if (ch === '{') {
        buf = '{';
        depth = 1;
        inStr = false;
        esc = false;
      }
      continue;
    }
    buf += ch;
    if (esc) {
      esc = false;
    } else if (inStr) {
      if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          items.push(JSON.parse(buf));
        } catch {
          // ignore malformed object
        }
        buf = '';
      }
    }
  }
  return items;
}

function validPhrase(phrase) {
  if (typeof phrase !== 'string') return null;
  const trimmed = phrase.trim().replace(/\s+/g, ' ');
  if (!trimmed || trimmed.length < 4 || trimmed.length > 56) return null;
  if (SLOP_DASH_RE.test(trimmed) || SLOP_PHRASE_RE.test(trimmed)) return null;
  return trimmed;
}

function main() {
  const city = getArg('--city=').toLowerCase();
  if (!city) {
    console.error('Użycie: node build-nav-landmarks.mjs --city=<id>');
    process.exit(1);
  }

  const cityDir = path.join(CACHE_BASE, city);
  if (!fs.existsSync(cityDir)) {
    console.error(`Brak katalogu ${cityDir}`);
    process.exit(1);
  }

  const files = fs.readdirSync(cityDir);
  const inputFiles = files.filter((f) => f.startsWith('input-') && f.endsWith('.jsonl'));
  const outputFiles = files.filter((f) => f.startsWith('output-') && f.endsWith('.jsonl'));
  if (!inputFiles.length || !outputFiles.length) {
    console.error(`Brak input-*.jsonl lub output-*.jsonl w ${cityDir}`);
    process.exit(1);
  }

  const contextById = new Map();
  for (const f of inputFiles) {
    for (const row of readJsonl(path.join(cityDir, f))) {
      if (row && row.id) contextById.set(row.id, row);
    }
  }

  const landmarks = {};
  let accepted = 0;
  let rejectedVoice = 0;
  let droppedInvalid = 0;

  for (const f of outputFiles) {
    for (const v of readJsonl(path.join(cityDir, f))) {
      if (!v || typeof v.id !== 'string' || !contextById.has(v.id)) {
        droppedInvalid++;
        continue;
      }
      if (v.voice !== true && v.voice !== false) {
        droppedInvalid++;
        continue;
      }
      const ctx = contextById.get(v.id);
      if (v.voice === false) {
        landmarks[v.id] = { voice: false };
        rejectedVoice++;
        continue;
      }

      const salience = Number(v.salience);
      if (!Number.isFinite(salience) || salience < 40 || salience > 100) {
        droppedInvalid++;
        continue;
      }

      const at = validPhrase(v.at);
      const before = validPhrase(v.before);
      const ahead = validPhrase(v.ahead);
      if (!at || !before || !ahead) {
        droppedInvalid++;
        continue;
      }

      let facingStreet = null;
      if (typeof v.facingStreet === 'string' && v.facingStreet.trim()) {
        const wanted = normStreet(v.facingStreet);
        const allowed = (ctx.nearbyStreets || []).map((st) => ({ raw: st, norm: normStreet(st) }));
        const hit = allowed.find((a) => a.norm && (a.norm === wanted || a.norm.includes(wanted) || wanted.includes(a.norm)));
        if (!hit && allowed.length > 0) {
          droppedInvalid++;
          continue;
        }
        facingStreet = hit ? hit.raw : null;
      } else if (ctx.street) {
        facingStreet = ctx.street;
      }

      landmarks[v.id] = {
        voice: true,
        salience: Math.round(salience),
        street: facingStreet,
        at,
        before,
        ahead,
      };
      accepted++;
    }
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const outFile = path.join(DATA_DIR, `nav-landmarks-${city}.json`);
  const payload = {
    schemaVersion: 1,
    city,
    generatedAt: new Date().toISOString(),
    landmarks,
  };
  fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n');
  console.log(
    `[build-nav-landmarks] ${city}: voice=true ${accepted}, voice=false ${rejectedVoice}, odrzucone ${droppedInvalid}, kontekst ${contextById.size} -> ${outFile}`,
  );
}

main();
