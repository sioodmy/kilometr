#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { findUnknownNames, normalizeName, sanitizeAnalysisText } from './news-validate.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '../..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const DATA_DIR = path.join(ROOT_DIR, 'cloudflare/data');
const DIST_DIR = path.join(ROOT_DIR, 'cloudflare/dist');
const CACHE_FILE = path.join(DATA_DIR, 'news-cache.json');

// Warszawa: gotowy GTFS-RT alerts z tego samego źródła co GTFS WTP
// (mkuran.pl, CC0). Kanał RSS WTP blokuje CloudFront z runnerów GitHuba,
// a ten plik ma już ustrukturyzowane linie, tytuł i pełną treść.
export const WARSAW_ALERTS_URL = 'https://mkuran.pl/gtfs/warsaw/alerts.json';

const SUPPORTED_CITIES = [
  'wroclaw',
  'gzm',
  'warszawa',
  'poznan',
  'trojmiasto',
  'krakow',
  'lodz',
  'olsztyn',
  'opole',
  'rzeszow',
  'szczecin',
  'kielce',
  'bialystok',
  'lublin',
  'radom',
];

const CITY_NAMES = {
  wroclaw: 'Wrocław',
  gzm: 'Górnośląsko-Zagłębiowska Metropolia',
  warszawa: 'Warszawa',
  poznan: 'Poznań',
  trojmiasto: 'Trójmiasto',
  krakow: 'Kraków',
  lodz: 'Łódź',
  olsztyn: 'Olsztyn',
  opole: 'Opole',
  rzeszow: 'Rzeszów',
  szczecin: 'Szczecin',
  kielce: 'Kielce',
  bialystok: 'Białystok',
  lublin: 'Lublin',
  radom: 'Radom',
};

// Podbij przy każdej zmianie promptu: hash cache zależy od tej wersji.
const PROMPT_VERSION = '2026-12-26.1';

function loadLocalEnv() {
  if (!fs.existsSync(ENV_PATH)) return;
  try {
    const content = fs.readFileSync(ENV_PATH, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  } catch {
    // błąd odczytu .env nie blokuje wykonania
  }
}

loadLocalEnv();

const ARGS = process.argv.slice(2);
function getArg(prefix, fallback = null) {
  const match = ARGS.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : fallback;
}

// OpenCode Console jest głównym dostawcą (deepseek-v4.1-flash), a natywne
// DeepSeek API zostaje jako fallback: brak kredytów albo odrzucony klucz
// OpenCode nie zatrzymuje wtedy synchronizacji.
const LLM_PROVIDERS = {
  opencode: {
    endpoint: 'https://opencode.ai/inference/openai/v1/chat/completions',
    keyEnv: 'OPENCODE_API_KEY',
    models: { flash: 'deepseek-v4.1-flash', pro: 'deepseek-v4-pro' },
  },
  deepseek: {
    endpoint: 'https://api.deepseek.com/chat/completions',
    keyEnv: 'DEEPSEEK_API_KEY',
    models: { flash: 'deepseek-flash', pro: 'deepseek-v4-pro' },
  },
};

/**
 * Wybiera dostawcę LLM (opencode -> deepseek) i model (flash/pro), ustawia
 * adaptacyjne effort: low dla prostych komunikatów, high dla wieloetapowych
 * objazdów i korekty nazw GTFS.
 */
export function resolveLlmPlan(modelRaw, env = process.env, explicitKey = null, providerRaw = null) {
  const spec = String(modelRaw || env.LLM_MODEL || 'flash').trim().toLowerCase();
  const tier = spec === 'deepseek-chat' || spec === 'deepseek-v4-pro' || spec === 'pro' ? 'pro' : 'flash';

  const requested = String(providerRaw || env.LLM_PROVIDER || 'auto').trim().toLowerCase();
  const primary =
    requested === 'opencode' || requested === 'deepseek'
      ? requested
      : env.OPENCODE_API_KEY
        ? 'opencode'
        : 'deepseek';

  const target = (provider) => ({
    provider,
    endpoint: LLM_PROVIDERS[provider].endpoint,
    model: LLM_PROVIDERS[provider].models[tier],
    apiKey: (provider === primary && explicitKey) || env[LLM_PROVIDERS[provider].keyEnv] || '',
  });

  let first = target(primary);
  let alternate = target(primary === 'opencode' ? 'deepseek' : 'opencode');
  // Wymuszony dostawca bez klucza nie może blokować uruchomienia, gdy drugi
  // dostawca ma klucz.
  if (!first.apiKey && alternate.apiKey) {
    [first, alternate] = [alternate, first];
  }

  return {
    provider: first.provider,
    endpoint: first.endpoint,
    model: first.model,
    apiKey: first.apiKey,
    fallback: alternate.apiKey ? alternate : null,
    fastEffort: 'low',
    deepEffort: 'high',
  };
}

const CITY_ARG = getArg('--city=', 'wroclaw').toLowerCase();
const LIMIT = parseInt(getArg('--limit=', '8'), 10) || 8;
const LLM_PLAN = resolveLlmPlan(
  getArg('--model=', null),
  process.env,
  getArg('--key=', null),
  getArg('--provider=', null),
);
// Kolejność prób: główny dostawca, potem fallback (jeśli ma klucz).
const LLM_TARGETS = [
  { provider: LLM_PLAN.provider, endpoint: LLM_PLAN.endpoint, model: LLM_PLAN.model, apiKey: LLM_PLAN.apiKey },
  ...(LLM_PLAN.fallback ? [LLM_PLAN.fallback] : []),
].filter((target) => target.apiKey);
let llmTargetIndex = 0;
const PUBLIC_TIMETABLE_URL = (
  getArg('--timetable-url=', process.env.TIMETABLE_PUBLIC_URL || 'https://data.kilometr.app') || ''
).replace(/\/$/, '');
const NO_GTFS = ARGS.includes('--no-gtfs');
const DRY_RUN = ARGS.includes('--dry-run');
const FORCE_REFRESH = ARGS.includes('--force');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeHtmlEntities(text) {
  return String(text ?? '')
    .replace(/&oacute;/gi, 'ó')
    .replace(/&Oacute;/gi, 'Ó')
    .replace(/&bdquo;/gi, '„')
    .replace(/&rdquo;/gi, '”')
    .replace(/&ldquo;/gi, '“')
    .replace(/&ndash;|&mdash;/gi, '–')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&middot;|&bull;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function cleanHtml(html) {
  if (!html) return '';
  return decodeHtmlEntities(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
      .replace(/<header[\s\S]*?<\/header>/gi, ' ')
      .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
      .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(?:p|div|li|tr|h[1-6]|br)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\r\n/g, '\n')
    .replace(/\n\s*\n\s*\n/g, '\n\n')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim();
}

function compactText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text || !max || text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 40 ? lastSpace : max).trim()}…`;
}

const EXPIRY_GRACE_MS = 12 * 3600 * 1000;

function isExpiredTimestamp(isoDate, nowMs = Date.now()) {
  if (!isoDate) return false;
  const endMs = new Date(isoDate).getTime();
  return !Number.isNaN(endMs) && nowMs - endMs > EXPIRY_GRACE_MS;
}

const POLISH_MONTHS = {
  stycznia: 1, styczen: 1, 'styczeń': 1,
  lutego: 2, luty: 2,
  marca: 3, marzec: 3,
  kwietnia: 4, kwiecien: 4, 'kwiecień': 4,
  maja: 5, maj: 5,
  czerwca: 6, czerwiec: 6,
  lipca: 7, lipiec: 7,
  sierpnia: 8, sierpien: 8, 'sierpień': 8,
  wrzesnia: 9, 'września': 9, wrzesien: 9, 'wrzesień': 9,
  pazdziernika: 10, 'października': 10, pazdziernik: 10, 'październik': 10,
  listopada: 11, listopad: 11,
  grudnia: 12, grudzien: 12, 'grudzień': 12,
};

function makeLocalIso(year, month, day, hour = 0, minute = 0) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const h = Number(hour);
  const min = Number(minute);
  if (y < 2000 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d, h, min));
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

function parseSinglePolishDate(raw, { endOfDay = false, defaultYear = new Date().getUTCFullYear() } = {}) {
  const text = String(raw ?? '').replace(/\u00a0/g, ' ');
  const numM = text.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*(?:r\.?\s*)?(?:od\s+(?:ok\.?\s*)?)?(?:godz\.?\s*)?(\d{1,2}):(\d{2}))?/i);
  if (numM) {
    const h = numM[4] !== undefined ? Number(numM[4]) : endOfDay ? 23 : 0;
    const min = numM[5] !== undefined ? Number(numM[5]) : endOfDay ? 59 : 0;
    return makeLocalIso(numM[3], numM[2], numM[1], h, min);
  }
  const wordM = text.match(
    /(\d{1,2})\s+(stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|wrzesnia|października|pazdziernika|listopada|grudnia)(?:\s+(\d{4}))?(?:\s*r\.?)?(?:\s*(?:od\s+(?:ok\.?\s*)?)?(?:godz\.?\s*)?(\d{1,2}):(\d{2}))?/i,
  );
  if (wordM) {
    const month = POLISH_MONTHS[wordM[2].toLowerCase()];
    const year = wordM[3] ? Number(wordM[3]) : defaultYear;
    const h = wordM[4] !== undefined ? Number(wordM[4]) : endOfDay ? 23 : 0;
    const min = wordM[5] !== undefined ? Number(wordM[5]) : endOfDay ? 59 : 0;
    return makeLocalIso(year, month, wordM[1], h, min);
  }
  return null;
}

export function parsePolishDateRange(raw, defaultYear = new Date().getUTCFullYear()) {
  const text = String(raw ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return { validFrom: null, validTo: null };

  // Obsługa zakresu "DD.MM.YYYY - DD.MM.YYYY" lub "od DD.MM.YYYY do DD.MM.YYYY"
  const rangeM = text.match(
    /(?:od\s+)?(?:(?:poniedziałku|wtorku|środy|czwartku|piątku|soboty|niedzieli)\s*)?(\d{1,2}\.\d{1,2}\.\d{4}(?:\s*(?:godz\.?\s*)?\d{1,2}:\d{2})?)\s*(?:do(?:\s+dnia)?|[-–])\s*(\d{1,2}\.\d{1,2}\.\d{4})(?:\s*(?:godz\.?\s*)?(\d{1,2}):(\d{2}))?/i,
  );
  if (rangeM) {
    const validFrom = parseSinglePolishDate(rangeM[1], { endOfDay: false, defaultYear });
    const toRaw = rangeM[3] ? `${rangeM[2]} ${rangeM[3]}:${rangeM[4]}` : rangeM[2];
    const validTo = parseSinglePolishDate(toRaw, { endOfDay: !rangeM[3], defaultYear });
    return { validFrom, validTo };
  }

  let validFrom = null;
  let validTo = null;

  // Obsługa "od nocy 22/23.12.2026 r." (sklejone daty jak "środy23.12.2026" w WTP)
  const nightM = text.match(/od\s+nocy\s+\d{1,2}\/(\d{1,2})\.(\d{1,2})\.(\d{4})/i);
  if (nightM) {
    validFrom = makeLocalIso(nightM[3], nightM[2], nightM[1], 0, 0);
  } else {
    const fromM = text.match(
      /od\s+(?:dnia\s+)?(?:(?:poniedziałku|wtorku|środy|czwartku|piątku|soboty|niedzieli)\s*)?(\d{1,2}(?:\.\d{1,2}\.\d{4}|\s+(?:stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|wrzesnia|października|pazdziernika|listopada|grudnia)(?:\s+\d{4})?)(?:\s*r\.?)?(?:\s*(?:od\s+(?:ok\.?\s*)?)?(?:godz\.?\s*)?(?:godziny\s*)?\d{1,2}:\d{2})?)/i,
    );
    if (fromM) {
      validFrom = parseSinglePolishDate(fromM[1], { endOfDay: false, defaultYear });
    } else if (/^\s*\d{1,2}\.\d{1,2}\.\d{4}/.test(text)) {
      validFrom = parseSinglePolishDate(text, { endOfDay: false, defaultYear });
    }
  }

  if (!/do\s+odwołania/i.test(text)) {
    const toM = text.match(
      /\bdo\s+(?:dnia\s+)?(?:(?:poniedziałku|wtorku|środy|czwartku|piątku|soboty|niedzieli)\s*)?(\d{1,2}(?:\.\d{1,2}\.\d{4}|\s+(?:stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|wrzesnia|października|pazdziernika|listopada|grudnia)(?:\s+\d{4})?)(?:\s*r\.?)?(?:\s*(?:godz\.?\s*)?\d{1,2}:\d{2})?)/i,
    );
    if (toM) {
      const hasTime = /\d{1,2}:\d{2}/.test(toM[1]);
      validTo = parseSinglePolishDate(toM[1], { endOfDay: !hasTime, defaultYear });
    }
  }

  return { validFrom, validTo };
}

export function splitStopPlatformCode(rawName) {
  const cleaned = String(rawName ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return { name: '', platform_code: null };
  // Numer stanowiska na końcu nazwy: "01", "02", "31", "01t", "53"
  const m = cleaned.match(/^(.+?)\s+(\d{2}[a-zA-Z]?)$/);
  if (m && m[1].trim().length >= 3 && !/\b(?:19|20)\d{2}$/.test(cleaned) && !/\b(?:ul|al|pl|os|nr|dk)\.?\s*$/i.test(m[1])) {
    return { name: m[1].trim(), platform_code: m[2] };
  }
  return { name: cleaned, platform_code: null };
}

function splitStopWithPlatforms(rawName) {
  const cleaned = String(rawName ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  // Wiele słupków przy jednej nazwie: "WĘDKARSKA 01 i 02", "Nazwa 01, 02 i 03"
  const multiM = cleaned.match(/^(.+?)\s+((?:\d{2}[a-zA-Z]?\s*(?:,|i|oraz)\s*)+\d{2}[a-zA-Z]?)$/i);
  if (multiM) {
    const baseName = multiM[1].trim();
    const codes = multiM[2].match(/\d{2}[a-zA-Z]?/g) || [];
    if (baseName.length >= 3 && codes.length > 0) {
      return codes.map((code) => ({ name: baseName, platform_code: code }));
    }
  }
  return [splitStopPlatformCode(cleaned)];
}

const CAPS_LOWER_WORDS = new Set(['i', 'w', 'z', 'na', 'do', 'od', 'pod', 'nad', 'przy', 'dla', 'o', 'u', 'za', 'r.']);
const CAPS_KEEP_UPPER = new Set(['PKP', 'SKM', 'WKD', 'CH', 'P+R', 'PL.', 'UL.', 'AL.', 'OS.', 'GEN.', 'KS.', 'ŚW.']);

function titleCasePolishStop(raw) {
  const s = String(raw ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return s;
  // Przekształcamy wyłącznie nazwy zapisane wielkimi literami (styl WTP).
  const letters = s.replace(/[^A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]/g, '');
  if (!letters || letters !== letters.toUpperCase()) return s;
  const words = s.split(' ');
  return words
    .map((word, idx) => {
      const upper = word.toUpperCase();
      if (idx > 0 && CAPS_LOWER_WORDS.has(word.toLowerCase())) return word.toLowerCase();
      if (CAPS_KEEP_UPPER.has(upper)) {
        return upper === 'PL.' || upper === 'UL.' || upper === 'AL.' || upper === 'OS.' || upper === 'GEN.' || upper === 'KS.' || upper === 'ŚW.'
          ? upper.charAt(0) + upper.slice(1).toLowerCase()
          : upper;
      }
      if (/^\d+[A-Z]?\.?$/i.test(word)) return word;
      if (word.includes('-')) {
        return word
          .split('-')
          .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : part))
          .join('-');
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

function inferFreeTransit(text, validFrom = null, validTo = null) {
  const clean = String(text ?? '').replace(/\s+/g, ' ');
  const m = clean.match(
    /([^.!?\n]*(?:bezpłatn[eyao]\s+(?:przejazd|komunikacj)|darmow[eyao]\s+(?:przejazd|komunikacj)|promocj[aią]\s+biletow[ąa]\s*[„"']?1\+1[”"']?)[^.!?\n]*)/i,
  );
  if (!m) return null;
  return {
    active: true,
    summary: compactText(m[1], 180),
    valid_from: validFrom,
    valid_to: validTo,
  };
}

function warsawLineIds(routes) {
  const seen = new Set();
  const lines = [];
  for (const raw of Array.isArray(routes) ? routes : []) {
    const line = String(raw ?? '').trim().toUpperCase();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

function inferWarsawAlertType(title, body) {
  const text = `${title} ${body}`.toLowerCase();
  if (/wypadek|kolizj|zderzeni|potrącen|wykolejen|awari[ae]?\s+(?:tramwaju|autobusu|sygnalizacji|torowiska|trakcji)/.test(text)) return 'accident';
  if (/zgromadzeni|demonstracj|\bmecz\b|maraton|koncert|festyn|jarmark|parad[ay]|procesj|imprez|wydarzeni|sylwest/.test(text)) return 'event';
  if (/\bpogod|\bwiatr(?:u|em|y|ów)?\b|śnieg|ulew|mgła|gołoledź|oblodzeni|upał/.test(text)) return 'weather';
  if (/bilet|taryf|kasownik|honorowani|bezpłatn/.test(text)) return 'fare';
  if (/remont|przebudow|budow|modernizac|frezer|wymian[ay]\s+(?:nawierzchni|torowisk|sieci|trakcji)|prac[ay]\s+(?:drogow|torow|budowlan)/.test(text)) return 'planned_works';
  if (/wstrzymani[ae]? ruchu|nieprzejezdn|uszkodzon|awari/.test(text)) return 'infrastructure_failure';
  return 'other';
}

function isWarsawResolvedAlert(title, body) {
  const first = title.trim().toLowerCase();
  const full = `${title} ${body}`.toLowerCase();
  // Jeśli w treści jednocześnie zawieszany jest inny przystanek (np. ul. Ryżowa), alert pozostaje aktywny.
  const alsoSuspendsStop = /zostaje zawieszon|zawieszenie funkcjonowania przystank|zawiesza się funkcjonowanie/.test(full);
  if (alsoSuspendsStop) return false;
  if (/^(?:przywrócen|przywrócono|wraca|wróci|zakończon|zakończył|zniesion|wznowieni|wznowiono|zakończeni)/.test(first)) {
    return true;
  }
  if (/zakończono:/.test(first)) return true;
  return /utrudnienia (?:zostały )?odwołane|odwołan[eo] (?:utrudnien|objazd|zamknięc)/.test(full);
}

function isWarsawEmergencyAlert(id, title, body, resolved, type) {
  if (resolved || type === 'event' || type === 'planned_works' || type === 'fare') return false;
  if (String(id ?? '').startsWith('A/UTRU')) return true;
  return /wstrzyman|wstrzymuje|zablokowan(?:y|a|e)?\s+(?:przejazd|ruch|torowisk|jezdni)|wypadek|kolizj|zderzeni|awari|wykolejen|nieprzejezdn/.test(
    `${title} ${body}`.toLowerCase(),
  );
}

function inferWarsawSeverity(title, body, type, resolved, emergency) {
  if (resolved) return 'info';
  if (emergency) return 'major';
  const text = `${title} ${body}`.toLowerCase();
  if (type === 'planned_works' && /objazd|zmian[ay] tras|skierowan|zawieszon|wstrzyman/.test(text)) return 'major';
  return 'minor';
}

const WARSAW_STOP_CAPS_RE =
  /(?:przystank(?:u|ów|i|a)?(?:\s+(?:autobusowego|tramwajowego|krańcowego))?\s+)([A-ZĄĆĘŁŃÓŚŹŻ0-9][A-ZĄĆĘŁŃÓŚŹŻ0-9.\- ]{2,}?\s+(?:\d{2}[a-zA-Z]?(?:\s*(?:,|i|oraz)\s*\d{2}[a-zA-Z]?)*))/g;

function extractWarsawStops(title, rawBody, lines) {
  const stops = [];
  const seen = new Set();
  const addStop = (rawName, action, details) => {
    for (const part of splitStopWithPlatforms(rawName)) {
      const name = titleCasePolishStop(part.name);
      if (!name || name.length < 3) continue;
      const key = `${normalizeName(name)}|${part.platform_code || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      stops.push({
        name,
        platform_code: part.platform_code,
        action,
        lines,
        replaced_by: null,
        details,
      });
    }
  };

  const sentences = `${title}.\n${rawBody}`.split(/[\n.!]+/);
  for (const rawSentence of sentences) {
    const sentence = rawSentence.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!sentence || !/przystan/i.test(sentence)) continue;
    const lower = sentence.toLowerCase();
    let action = null;
    let details = 'Zmiana obsługi przystanku.';
    if (/zawieszon|zawieszeni|zawiesza się|wyłączon/.test(lower)) {
      action = 'omitted';
      details = 'Przystanek zawieszony.';
    } else if (/przywróc|przywraca|wznowi|wznawia/.test(lower)) {
      action = 'restored';
      details = 'Wznowiona obsługa przystanku.';
    } else if (/uruchomi|uruchamia|nowy przystanek/.test(lower)) {
      action = 'temporary';
      details = 'Uruchomiony przystanek.';
    } else if (/zmiana lokalizacj|przesunięt|przeniesion/.test(lower)) {
      action = 'relocated';
      details = 'Zmiana lokalizacji przystanku.';
    }
    if (!action) continue;

    for (const m of sentence.matchAll(WARSAW_STOP_CAPS_RE)) {
      addStop(m[1].trim(), action, details);
    }
  }

  return stops;
}

function parseWarsawCorridor(title, rawBody) {
  const source = `${title}\n${rawBody}`;
  const m = source.match(/\b((?:ul\.|ulicy|al\.|alei|pl\.|placu)[ \t]+[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż]+(?:[ \t]+[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż]+|[ \t]+\d{4}[ \t]*r\.?){0,3})/);
  if (!m) return null;
  const label = m[1]
    .replace(/^ulicy\s+/i, 'ul. ')
    .replace(/^alei\s+/i, 'al. ')
    .replace(/^placu\s+/i, 'pl. ')
    .replace(/[.,;:]+$/, '')
    .trim();
  return { label, from_stop: null, to_stop: null };
}

function extractWarsawLineChanges(rawBody) {
  const text = String(rawBody ?? '').replace(/\u00a0/g, ' ');
  const sectionM = text.match(/###\s*Zmian[ay]\s+trasow[ae]([\s\S]*?)(?:\n###\s+|$)/i);
  if (!sectionM) return [];
  const section = sectionM[1];
  const results = [];

  // Najpierw przywrócenia tras w formie ogólnego zdania pod sekcją
  const restoredM = section.match(/przywrócone(?:\s+zostają)?\s+trasy\s+podstawowe\s+linii\s+([A-Z0-9,\s\-]+?)(?:\s+w\s+(obu\s+kierunkach|kierunku\s+[^.,;\n]+))?[.,;\n]/i);
  const restoredLines = new Set();
  if (restoredM) {
    const dir = restoredM[2] ? (/obu/i.test(restoredM[2]) ? 'both' : restoredM[2].replace(/^kierunku\s+/i, '').trim()) : null;
    for (const token of restoredM[1].match(/\b[A-Z]{0,2}-?\d+[A-Z]?\b/g) || []) {
      restoredLines.add(token.toUpperCase());
      results.push({
        line: token.toUpperCase(),
        direction: dir,
        change: 'route_restored',
        from_stop: null,
        to_stop: null,
        via: null,
        omitted_stops: [],
        temporary_stops: [],
        transfer_stops: [],
        replacement_line: null,
        hours: [],
        details: 'Przywrócona trasa podstawowa.',
      });
    }
  }

  // Sekcje per-linia: #### 172 / #### L26
  const parts = section.split(/\n####\s+/);
  for (const part of parts.slice(1)) {
    const lines = part.split('\n');
    const headerLine = lines[0].trim();
    const lineM = headerLine.match(/^([A-Z0-9\-]+)$/i);
    if (!lineM) continue;
    const line = lineM[1].toUpperCase();
    const block = lines.slice(1).join('\n').trim();
    const lower = block.toLowerCase();

    let change = 'detour';
    if (restoredLines.has(line) || /przywrócon|trasa podstawowa/.test(lower)) change = 'route_restored';
    else if (/zawieszon/.test(lower)) change = 'cancelled';
    else if (/skrócon/.test(lower)) change = 'shortened';

    let direction = null;
    const dirM = block.match(/w\s+(obu\s+kierunkach|kierunku\s+([^:\n.,]+))/i);
    if (dirM) {
      direction = /obu/i.test(dirM[1]) ? 'both' : dirM[2].trim();
    }

    // Wyciągamy sekwencję punktów z linii rozdzielonej myślnikiem/półpauzą
    let via = null;
    const routeLine = lines
      .slice(1)
      .map((l) => l.trim())
      .find((l) => l && (l.includes('\u2013') || l.includes('\u2014') || l.includes(' - ')) && !/^[-\*]/.test(l));
    if (routeLine) {
      const cleanedParts = routeLine
        .replace(/;\s*$/, '')
        .split(/\s*[\u2013\u2014]\s*|\s+-\s+/)
        .map((p) => p.replace(/\(…\)|…|\(\.\.\.\)|\.\.\./g, '').replace(/[.;]+$/, '').trim())
        .filter((p) => p.length >= 2)
        .map(titleCasePolishStop);
      if (cleanedParts.length >= 2) {
        via = cleanedParts.slice(0, 14);
      }
    }

    if (restoredLines.has(line)) {
      const existing = results.find((r) => r.line === line && r.change === 'route_restored');
      if (existing) {
        if (!existing.direction && direction) existing.direction = direction;
        if (via) existing.via = via;
        continue;
      }
    }

    results.push({
      line,
      direction,
      change,
      from_stop: null,
      to_stop: null,
      via,
      omitted_stops: [],
      temporary_stops: [],
      transfer_stops: [],
      replacement_line: null,
      hours: [],
      details: change === 'route_restored' ? 'Przywrócona trasa podstawowa.' : 'Zmiana trasy według komunikatu WTP.',
    });
  }

  return results;
}

/**
 * GTFS-RT alerts WTP (mkuran.pl) na format disruptions.json.
 * Parsuje markdown WTP deterministycznie bez wywołań LLM.
 */
export function warsawAlertsToDisruptions(payload, generatedAt = new Date().toISOString()) {
  const rawAlerts = Array.isArray(payload?.alerts) ? payload.alerts : [];
  const feedTime = typeof payload?.time === 'string' && payload.time ? payload.time : generatedAt;
  const defaultYear = new Date(feedTime).getUTCFullYear() || new Date().getUTCFullYear();
  const alerts = [];

  for (const raw of rawAlerts) {
    if (!raw || typeof raw !== 'object') continue;
    const title = compactText(raw.title, 220);
    const rawBody = decodeHtmlEntities(String(raw.body || raw.htmlbody || ''))
      .replace(/<[^>]+>/g, ' ')
      .replace(/\r\n/g, '\n')
      .trim();
    const cleanBody = compactText(
      rawBody
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/\*\*(.*?)\*\*/g, '$1'),
      1200,
    );
    if (!title && !cleanBody) continue;

    const lines = warsawLineIds(raw.routes);
    const type = inferWarsawAlertType(title, cleanBody);
    const resolved = isWarsawResolvedAlert(title, rawBody);
    const emergency = isWarsawEmergencyAlert(raw.id, title, rawBody, resolved, type);
    const severity = inferWarsawSeverity(title, rawBody, type, resolved, emergency);
    const { validFrom: parsedFrom, validTo: parsedTo } = parsePolishDateRange(`${title}\n${rawBody}`, defaultYear);
    const validFrom = parsedFrom || feedTime;
    const validTo = parsedTo;
    const stops = extractWarsawStops(title, rawBody, lines);
    const lineChanges = extractWarsawLineChanges(rawBody);
    const corridor = parseWarsawCorridor(title, rawBody);
    const isCitywide =
      lines.length > 20 || /okres(?:ie)?\s+świąteczno|ferie|sylwest|noworoczn/i.test(title);
    const scope = isCitywide
      ? 'citywide'
      : stops.length > 0 && lineChanges.length === 0
        ? 'stop'
        : corridor
          ? 'corridor'
          : 'line';
    const alreadyInGtfs = !emergency && !String(raw.id ?? '').startsWith('A/UTRU');
    const freeTransit = inferFreeTransit(`${title}. ${cleanBody}`, validFrom, validTo);
    const problemText = isCitywide
      ? compactText(`${title} (${lines.length} linii z okresowymi zmianami rozkładu i tras).`, 240)
      : cleanBody
        ? compactText(cleanBody, 600)
        : title;
    const fallbackId = crypto.createHash('sha256').update(`${title}|${raw.link || ''}`).digest('hex').slice(0, 16);

    alerts.push({
      id: String(raw.id || fallbackId),
      source_title: title || 'Komunikat WTP',
      link: typeof raw.link === 'string' ? raw.link : '',
      published_at: feedTime,
      is_transit_alert: true,
      headline: title || 'Komunikat WTP',
      disruption_type: type,
      scope,
      already_in_gtfs: alreadyInGtfs,
      is_emergency: emergency,
      is_resolved: resolved,
      severity,
      map_label: null,
      glance: {
        problem: problemText,
        solution: null,
        timeframe: '',
      },
      corridor,
      ticket_honoring: null,
      free_transit: freeTransit,
      phases: [],
      valid_from: validFrom,
      valid_to: validTo,
      all_lines: lines,
      line_changes: lineChanges,
      temporary_lines: [],
      impacted_lines: [],
      stops,
    });
  }

  return alerts;
}

export function extractGzmLineLinks(html) {
  const seen = new Set();
  const lines = [];
  for (const m of String(html ?? '').matchAll(/href="\/v2\/rozklady\/(0-t|3-)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = cleanHtml(m[2]).replace(/\s+/g, '').toUpperCase();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    lines.push(label);
  }
  return lines;
}

export function extractZtpKrakowMeta(html) {
  const headerM = String(html ?? '').match(/<div class="card-header-message[^>]*>([\s\S]*?)<div class="mt-3">/i);
  const header = headerM ? headerM[1] : String(html ?? '').slice(0, 4000);
  const dateRaw = cleanHtml((header.match(/<div class="date-message">([\s\S]*?)<\/div>/i) ?? [])[1] ?? '').trim();
  const { validFrom, validTo } = parsePolishDateRange(dateRaw);
  const linesRaw = cleanHtml((header.match(/<div class="lines">([\s\S]*?)<\/div>/i) ?? [])[1] ?? '').trim();
  const sourceLines = [];
  if (linesRaw && !/linie\s+tramwajowe|linie\s+autobusowe|wszystkie\s+linie|komunikacja/i.test(linesRaw)) {
    for (const token of linesRaw.match(/\b[A-Z]{0,2}\d{1,3}[A-Z]?\b/gi) || []) {
      const norm = token.toUpperCase();
      if (!sourceLines.includes(norm)) sourceLines.push(norm);
    }
  }
  const contentSplit = String(html ?? '').split(/<div class="post-content messages">/i)[1] ?? '';
  const afterHeader = contentSplit.split(/<div class="mt-3">/i)[1] ?? contentSplit;
  const bodyHtml = afterHeader
    .split(/<!--\s*AddToAny|addtoany_share|<div class="share|<footer|<\/article>/i)[0] ?? '';
  const bodyText = cleanHtml(bodyHtml).slice(0, 4500);
  return { dateRaw, validFromHint: validFrom, validToHint: validTo, sourceLines, bodyText };
}

function cleanWroclawPlHtml(html) {
  const startIdx = html.search(/id="article-content"/i);
  let fragment = '';
  if (startIdx !== -1) {
    const afterStart = html.slice(startIdx);
    const gtIdx = afterStart.indexOf('>');
    fragment = gtIdx !== -1 ? afterStart.slice(gtIdx + 1) : afterStart;
  } else {
    fragment = html.match(/<article[\s\S]*?>([\s\S]*?)<\/article>/i)?.[1] ?? '';
  }
  // Ucinamy cały ogon portalu: newsletter, polecane artykuły i stopkę.
  fragment = fragment
    .split(/Bądź na bieżąco z Wrocławiem|Zobacz także|Najciekawsze wiadomości|<\/article>|<footer/i)[0] ?? '';
  fragment = fragment
    .replace(/<div class="dynamicList[\s\S]*?<\/div>/gi, ' ')
    .replace(/<div[^>]*class="[^"]*(?:share|social|ad-box|reklama|gallery-info)[^"]*"[\s\S]*?<\/div>/gi, ' ');

  const lines = cleanHtml(fragment)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^(?:Data publikacji|Autor|Aktualizacja|Udostępnij artykuł|Kopiuj link|Reklama)\b/i.test(line)) return false;
      if (/^(?:Facebook|Twitter|X|Linkedin|WhatsApp|Wyślij mailem)$/i.test(line)) return false;
      if (/^(?:Kliknij,\s*aby powiększyć|Fot\.|galeria\s+\d+\s+zdjęć)/i.test(line)) return false;
      return true;
    });
  return lines.join('\n').trim().slice(0, 4500);
}

function extractMpkWroclawMeta(html) {
  const sourceLines = [];
  const numbersBlock = html.match(/<div class="message__numbers">([\s\S]*?)<\/div>/i)?.[1] ?? '';
  for (const m of numbersBlock.matchAll(/<span class="message__number">([\s\S]*?)<\/span>/gi)) {
    const line = cleanHtml(m[1]).replace(/\s+/g, '').toUpperCase();
    if (line && /[A-Z0-9]/.test(line) && !sourceLines.includes(line)) sourceLines.push(line);
  }
  const dateRaw = cleanHtml((html.match(/<span class="date__value">([\s\S]*?)<\/span>/i) ?? [])[1] ?? '').trim();
  const { validFrom, validTo } = parsePolishDateRange(dateRaw);
  const mainStart = html.split(/<div class="main__inner">/i)[1] ?? '';
  const bodyHtml = mainStart.split(/<footer|Wiadomości z Wrocławia|class="footer|Kontakt\s*<\/h/i)[0] ?? '';
  const bodyText = cleanHtml(bodyHtml)
    .replace(/Ta strona używa plików cookies[\s\S]*$/i, '')
    .trim()
    .slice(0, 4500);
  return { sourceLines, validFromHint: validFrom, validToHint: validTo, bodyText };
}

async function fetchFullArticle(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pl,en-US;q=0.7,en;q=0.3',
      },
      signal: AbortSignal.timeout(7000),
    });

    if (!res.ok) return null;
    const html = await res.text();

    if (/rj\.transportgzm\.pl/i.test(url)) {
      // Właściwa treść GZM kończy się przed modalem RODO i stopką.
      const startIdx = html.search(/<div class="panel-body">/i);
      const afterStart = startIdx !== -1 ? html.slice(startIdx) : html;
      const bodyHtml = afterStart.split(/<div class="modal\b|<nav class="container lower-nav"|<footer/i)[0] ?? '';
      const sourceLines = extractGzmLineLinks(bodyHtml);
      const text = cleanHtml(bodyHtml).slice(0, 4500);
      return text.length > 20 ? { text, html: bodyHtml, sourceLines, validFromHint: null, validToHint: null } : null;
    }

    if (/mpk\.wroc\.pl/i.test(url)) {
      const meta = extractMpkWroclawMeta(html);
      return meta.bodyText.length > 40
        ? {
            text: meta.bodyText,
            html,
            sourceLines: meta.sourceLines,
            validFromHint: meta.validFromHint,
            validToHint: meta.validToHint,
          }
        : null;
    }

    if (/wroclaw\.pl/i.test(url)) {
      const text = cleanWroclawPlHtml(html);
      return text.length > 80 ? { text, html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }

    if (/ztp\.krakow\.pl/i.test(url)) {
      const meta = extractZtpKrakowMeta(html);
      return meta.bodyText.length > 60
        ? {
            text: meta.bodyText,
            html: '',
            sourceLines: meta.sourceLines,
            validFromHint: meta.validFromHint,
            validToHint: meta.validToHint,
          }
        : null;
    }

    if (/ztm\.poznan\.pl/i.test(url)) {
      // Wycinamy sidebar kategorii i stopkę, zostawiając wyłącznie treść komunikatu.
      const start =
        html.split(/<div class="row content">/i)[1] ??
        html.split(/<div class="col-lg-8 col-xxl-9 col-print[^>]*>/i)[1] ??
        '';
      const bodyHtml = start.split(/Według kategorii|<aside\b|<footer/i)[0] ?? '';
      const text = cleanHtml(bodyHtml).slice(0, 4500);
      return text.length > 60 ? { text, html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }

    let rawFragment =
      (html.split(/<span id="mtc"><\/span>/i)[1]?.split(/<\/div>\s*<\/div>\s*<\/div>/i)[0]) ||
      (html.match(/id="article-content"[\s\S]*?>([\s\S]*?)<div class="box-container/i)?.[1]) ||
      (html.match(/class="page-main"[\s\S]*?>([\s\S]*?)<\/main>/i)?.[1]) ||
      (html.split(/class="row content mt-4"/i)[1]?.split(/<\/section>/i)[0]) ||
      (html.match(/<article[\s\S]*?>([\s\S]*?)<\/article>/i)?.[1]) ||
      (html.match(/class="entry-content"[\s\S]*?>([\s\S]*?)<\/div>/i)?.[1]) ||
      (html.match(/class="article-content"[\s\S]*?>([\s\S]*?)<\/div>/i)?.[1]) ||
      (html.match(/<main[\s\S]*?>([\s\S]*?)<\/main>/i)?.[1]) ||
      '';

    // Strony nowych miast mają własne kontenery treści; ogólny chain
    // wyciągałby nawigację albo panel boczny z innymi komunikatami.
    if (/mpk\.lodz\.pl/i.test(url)) {
      const m = html.split(/id="dWrkspc"/i)[1]?.split(/<\/div>\s*<\/div>\s*<\/div>/i)[0] ?? '';
      const cleaned = cleanHtml(m);
      return cleaned.length > 100 ? { text: cleaned.slice(0, 4500), html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }
    if (/ztm\.kielce\.pl/i.test(url)) {
      const m = (html.split(/com-content-article__body/i)[1] ?? '')
        .split(/rp-sidebarright/i)[0]
        .replace(/<div class="rozklad_jazdy_aticle"[\s\S]*$/i, ' ');
      const cleaned = cleanHtml(m);
      return cleaned.length > 100 ? { text: cleaned.slice(0, 4500), html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }
    if (/zditm\.szczecin\.pl/i.test(url)) {
      const m = (html.split(/id="pageContent"/i)[1]?.split(/<\/main>/i)[0] ?? '')
        .split(/Więcej wiadomości/i)[0]
        .split(/wiadomosci\.szczecin\.eu/i)[0]
        .split(/<div class="offcanvas/i)[0];
      const cleaned = cleanHtml(m);
      return cleaned.length > 100 ? { text: cleaned.slice(0, 4500), html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }
    if (/mzdik\.pl/i.test(url)) {
      const section = (html.split(/<section aria-labelledby="section-heading">/i)[1]?.split(/<\/section>/i)[0] ?? '').replace(
        /<header\b[\s\S]*?<\/header>/i,
        ' ',
      );
      const cleaned = cleanHtml(section);
      return cleaned.length > 100 ? { text: cleaned.slice(0, 4500), html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }
    if (/zdtm\.lublin\.eu/i.test(url)) {
      const m = (html.split(/class="main-center-panel[^>]*>/i)[1]?.split(/main-right-panel/i)[0] ?? '')
        .replace(/<ol class="breadcrumb"[\s\S]*?<\/ol>/gi, ' ')
        .replace(/<h2 class="text-header"[\s\S]*?<\/h2>/i, ' ');
      const cleaned = cleanHtml(m);
      return cleaned.length > 100 ? { text: cleaned.slice(0, 4500), html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }
    if (/komunikacja\.bialystok\.pl/i.test(url)) {
      const m =
        html
          .split(/component-content-wysiwyg/i)[1]
          ?.split(/Cms_Attachment|Cms_Gallery|<footer/i)[0] ?? '';
      const cleaned = cleanHtml(m);
      return cleaned.length > 100 ? { text: cleaned.slice(0, 4500), html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
    }

    const cleaned = cleanHtml(rawFragment);
    return cleaned.length > 100 ? { text: cleaned.slice(0, 4500), html: '', sourceLines: [], validFromHint: null, validToHint: null } : null;
  } catch {
    return null;
  }
}

const JUNK_TITLE_RE =
  /\b(przetarg|zamówieni[ae]|rekrutacj|oferta pracy|zatrudnimy|aukcj[ae]|składnik[oó]w majątkowych|rzeczy znalezionych|konkurs plastyczn|życzenia|wesołych świąt|facebook|instagram|tiktok|polub nas)\b/i;

function isObviousJunk(title, content) {
  if (JUNK_TITLE_RE.test(title)) return true;
  if (/facebook\.com|instagram\.com/i.test(content) && content.length < 250 && !/\blini[iaę]\b/i.test(content)) {
    return true;
  }
  return false;
}

// Lista komunikatów ZTM GZM to serwerowy HTML bez JSON-a i paginacji.
export function parseGzmList(html, limit, nowMs = Date.now()) {
  const cards = html.split(/<div class="panel panel-default">/i).slice(1);
  const items = [];
  for (const card of cards) {
    if (items.length >= limit) break;
    const linkMatch = card.match(/href="(\/v2\/news\/i\/\d+\/?)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const link = `https://rj.transportgzm.pl${linkMatch[1].trim()}`;
    const title = cleanHtml(linkMatch[2]).replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const updatedMatch = card.match(
      /Ostatnia aktualizacja:\s*(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}:\d{2}))?/i,
    );
    const validRangeMatch = card.match(
      /Data obowiązywania od:\s*(\d{1,2}\.\d{1,2}\.\d{4})(?:\s+do:\s*(\d{1,2}\.\d{1,2}\.\d{4}))?/i,
    );
    const validFromHint = validRangeMatch ? parseSinglePolishDate(validRangeMatch[1], { endOfDay: false }) : null;
    const validToHint = validRangeMatch?.[2] ? parseSinglePolishDate(validRangeMatch[2], { endOfDay: true }) : null;
    if (isExpiredTimestamp(validToHint, nowMs)) continue;

    const pubDate = updatedMatch
      ? `${updatedMatch[3]}-${updatedMatch[2].padStart(2, '0')}-${updatedMatch[1].padStart(2, '0')}T${updatedMatch[4] || '00:00'}:00`
      : validFromHint;
    const lead = cleanHtml((card.match(/<p class="lead list_lead">([\s\S]*?)<\/p>/i) ?? [])[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    items.push({
      id: crypto.createHash('sha256').update(link).digest('hex').slice(0, 16),
      title,
      link,
      pubDate,
      validFromHint,
      validToHint,
      content: lead.slice(0, 3000),
    });
  }
  return items;
}

function classifyGzmStopAction(desc) {
  const lower = String(desc ?? '').toLowerCase();
  if (/zawieszeni|zawieszon|wyłączeni|wyłączon|likwidacj|likwidowan/.test(lower)) return 'omitted';
  if (/zmiana lokalizacj|przesunięci|przesunięt|przeniesieni|przeniesion/.test(lower)) return 'relocated';
  if (/przywróceni|przywrócon|wznowieni|wznowion/.test(lower)) return 'restored';
  if (/uruchomieni|uruchomion|tymczasow|nowy przystanek/.test(lower)) return 'temporary';
  return 'omitted';
}

/**
 * Deterministyczny parser zbiorczej tabeli zmian przystankowych ZTM GZM (/v2/news/i/3229/).
 * Zwraca osobny lekki alert per wiersz tabeli bez wywołania LLM.
 */
export function parseGzmStopTable(html, item = {}, generatedAt = new Date().toISOString(), nowMs = Date.now()) {
  const tbodyM = String(html ?? '').match(/<tbody>([\s\S]*?)<\/tbody>/i);
  if (!tbodyM) return [];
  const rows = tbodyM[1].match(/<tr[\s\S]*?<\/tr>/gi) || [];
  const alerts = [];

  for (const row of rows) {
    const cells = row.match(/<td[\s\S]*?<\/td>/gi) || [];
    if (cells.length < 5) continue;

    const municipality = cleanHtml(cells[0]).replace(/\s+/g, ' ').trim();
    const rawStop = cleanHtml(cells[1]).replace(/\s+/g, ' ').trim();
    const rawTerm = cleanHtml(cells[2]).replace(/\s+/g, ' ').trim();
    const rawDesc = cleanHtml(cells[3]).replace(/\s+/g, ' ').trim();
    const rawLines = cleanHtml(cells[4]).replace(/\s+/g, ' ').trim();
    if (!rawStop) continue;

    const { validFrom, validTo } = parsePolishDateRange(rawTerm);
    if (isExpiredTimestamp(validTo, nowMs)) continue;

    const linkLines = extractGzmLineLinks(cells[4]);
    const textLines = (rawLines.match(/\b[A-Z]{0,2}\d{1,3}[A-Z]?\b/gi) || []).map((l) => l.toUpperCase());
    const allLines = [...new Set([...linkLines, ...textLines])];

    const action = classifyGzmStopAction(rawDesc);
    const stopEntries = splitStopWithPlatforms(rawStop).map((part) => ({
      name: part.name,
      platform_code: part.platform_code,
      action,
      lines: allLines,
      replaced_by: null,
      details: compactText(rawDesc, 200) || 'Zmiana obsługi przystanku.',
    }));
    const baseStopName = stopEntries[0]?.name || rawStop;
    const actionLabel =
      action === 'omitted'
        ? 'zawieszenie'
        : action === 'relocated'
          ? 'zmiana lokalizacji'
          : action === 'restored'
            ? 'przywrócenie'
            : 'uruchomienie';
    const hash = crypto
      .createHash('sha256')
      .update(`${municipality}|${rawStop}|${rawTerm}|${rawDesc}`)
      .digest('hex')
      .slice(0, 12);

    alerts.push({
      id: `gzm-stop-${hash}`,
      source_title: item.title || 'Zmiany w zakresie obsługi przystanków',
      link: item.link || 'https://rj.transportgzm.pl/v2/news/i/3229/',
      published_at: item.pubDate || generatedAt,
      is_transit_alert: true,
      headline: compactText(`${baseStopName}: ${actionLabel}`, 90),
      disruption_type: 'planned_works',
      scope: 'stop',
      already_in_gtfs: false,
      is_emergency: false,
      is_resolved: action === 'restored',
      severity: 'minor',
      map_label: actionLabel === 'zmiana lokalizacji' ? 'przeniesiony przystanek' : actionLabel,
      glance: {
        problem: compactText(`${municipality ? `${municipality}, ` : ''}${rawStop}: ${rawDesc}`, 240),
        solution: null,
        timeframe: compactText(rawTerm, 100),
      },
      corridor: null,
      ticket_honoring: null,
      free_transit: null,
      phases: [],
      valid_from: validFrom || item.validFromHint || item.pubDate || generatedAt,
      valid_to: validTo,
      all_lines: allLines,
      line_changes: [],
      temporary_lines: [],
      impacted_lines: [],
      stops: stopEntries,
    });
  }

  return alerts;
}

/**
 * Wykrywa na początku komunikatu GZM świeżą notkę o przywróceniu stałych tras.
 */
export function detectGzmRestoredNote(text, nowMs = Date.now()) {
  const head = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const m = head.match(
    /(?:(?:Od\s+(?:dnia\s+)?)?(\d{1,2}\s+(?:stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|wrzesnia|października|pazdziernika|listopada|grudnia)(?:\s+\d{4})?(?:\s*r\.?)?(?:\s*(?:godz\.?\s*)?\d{1,2}:\d{2})?|\d{1,2}\.\d{1,2}\.\d{4}(?:\s*(?:godz\.?\s*)?\d{1,2}:\d{2})?)\s+)?(przywrócon[eao]\s+(?:zostaną\s+)?stał[eay]\s+tras[yie]|przywraca\s+się\s+stał[eay]\s+tras[yie])/i,
  );
  if (!m) return { hasRestoredNote: false, expired: false, note: null, restoredAt: null };
  const restoredAt = m[1] ? parseSinglePolishDate(m[1], { endOfDay: false }) : null;
  const expired = Boolean(restoredAt && isExpiredTimestamp(restoredAt, nowMs));
  return {
    hasRestoredNote: true,
    expired,
    restoredAt,
    note: compactText(m[0], 180),
  };
}

const WROCLAW_TRANSIT_KEYWORD_RE =
  /\b(mpk|tramwaj\w*|autobus\w*|torowisk\w*|zwrotnic\w*|objazd\w*|zastępcz\w*|lini[aeięio]|przystan\w*|komunikacji miejskiej|komunikacji zbiorowej)\b/i;
const WROCLAW_JUNK_RE = /\b(ZDJĘCIA|galeria|Światełkowy Tramwaj)\b/i;
const WROCLAW_NON_TRANSIT_ROAD_RE = /\b(DK\d+|drodze krajowej|autostrad\w*|A4|S8|trasie do Czech)\b/i;
const WROCLAW_TRAIN_PR_RE = /\b(milion kilometrów|nowe pociągi|pociągi wodorowe|na finiszu)\b/i;
const WROCLAW_RESOLVED_TITLE_RE =
  /\b(usunięta|wracają na stałe trasy|wracają na zwykłe trasy|ruch wznowiony)\b/i;

/**
 * Prefiltr domenowy dla RSS wroclaw.pl: odrzuca artykuły PR, galerie,
 * ostrzeżenia IMGW, wypadki pozamiejskie i stare zakończone awarie za 0 tokenów.
 */
export function isWroclawRelevantTransit(title, content, pubDate = null, nowMs = Date.now()) {
  const t = String(title ?? '');
  const c = String(content ?? '');
  const full = `${t}\n${c}`;

  if (WROCLAW_JUNK_RE.test(t)) return false;
  if (WROCLAW_TRAIN_PR_RE.test(full) && !/\b(objazd|zmian[ay] tras|zawieszon|skrócon)\b/i.test(full)) {
    return false;
  }
  if (/\b(IMGW|dla kierowców)\b/i.test(full) && !/\b(mpk|tramwaj\w*|autobus\w*|objazd\w*)\b/i.test(full)) {
    return false;
  }
  if (WROCLAW_NON_TRANSIT_ROAD_RE.test(full) && !/\b(mpk|tramwaj\w*|autobus\w*)\b/i.test(full)) {
    return false;
  }
  if (!WROCLAW_TRANSIT_KEYWORD_RE.test(full)) return false;
  if (WROCLAW_RESOLVED_TITLE_RE.test(t) && pubDate && isExpiredTimestamp(pubDate, nowMs)) {
    return false;
  }
  return true;
}

/**
 * Parser listy komunikatów MPK Wrocław (/strefa-pasazera/zaplanuj-podroz/zmiany-w-komunikacji).
 * Data w URL (/komunikat/{id}/{YYYY-MM-DD}-slug) jest datą wygaśnięcia komunikatu.
 */
export function parseMpkWroclawList(html, limit, nowMs = Date.now()) {
  const cards = String(html ?? '').split(/<div class="message__card">/i).slice(1);
  const items = [];
  const seen = new Set();

  for (const card of cards) {
    if (items.length >= limit) break;
    const linkM = card.match(/href="(https?:\/\/mpk\.wroc\.pl(\/komunikat\/\d+\/(\d{4}-\d{2}-\d{2})[^"]*)|(\/komunikat\/\d+\/(\d{4}-\d{2}-\d{2})[^"]*))"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkM) continue;
    const rawHref = linkM[1];
    const link = rawHref.startsWith('http') ? rawHref : `https://mpk.wroc.pl${rawHref}`;
    if (seen.has(link)) continue;
    seen.add(link);

    const urlDateStr = linkM[3] || linkM[5];
    const urlEndIso = urlDateStr ? `${urlDateStr}T23:59:59.000Z` : null;
    const dateRaw = cleanHtml((card.match(/<span class="date__value">([\s\S]*?)<\/span>/i) ?? [])[1] ?? '').trim();
    const { validFrom, validTo } = parsePolishDateRange(dateRaw);
    const effectiveEnd = validTo || urlEndIso;
    if (isExpiredTimestamp(effectiveEnd, nowMs)) continue;

    const title = cleanHtml(linkM[6]).replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const sourceLines = [];
    const numbersBlock = card.match(/<div class="message__numbers">([\s\S]*?)<\/div>/i)?.[1] ?? '';
    for (const m of numbersBlock.matchAll(/<span class="message__number">([\s\S]*?)<\/span>/gi)) {
      const line = cleanHtml(m[1]).replace(/\s+/g, '').toUpperCase();
      if (line && /[A-Z0-9]/.test(line) && !sourceLines.includes(line)) sourceLines.push(line);
    }

    items.push({
      id: crypto.createHash('sha256').update(link).digest('hex').slice(0, 16),
      title,
      link,
      pubDate: validFrom,
      validFromHint: validFrom,
      validToHint: effectiveEnd,
      sourceLines,
      content: dateRaw ? `Obowiązuje: ${dateRaw}. Linie: ${sourceLines.join(', ')}.` : '',
    });
  }

  return items;
}

/**
 * Parser listy komunikatów pasażerskich ZTM Poznań (https://www.ztm.poznan.pl/komunikaty/).
 * Kanał /komunikaty/feed/ to pusty RSS komentarzy WordPressa.
 */
export function parsePoznanList(html, limit, nowMs = Date.now()) {
  const cards = String(html ?? '').split(/<div class="box-news">/i).slice(1);
  const items = [];
  const seen = new Set();

  for (const card of cards) {
    if (items.length >= limit) break;
    const linkM = card.match(
      /<a href="(https:\/\/www\.ztm\.poznan\.pl\/aktualnosci\/komunikaty\/[^"]+)"[^>]*>[\s\S]*?<h2[^>]*class="box-news__title"[^>]*>([\s\S]*?)<\/h2>/i,
    );
    if (!linkM) continue;
    const link = linkM[1].trim();
    if (seen.has(link) || /archiwum/i.test(link)) continue;
    seen.add(link);

    const title = cleanHtml(linkM[2]).replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const periodRaw = cleanHtml((card.match(/<div class="box-news__period">([\s\S]*?)<\/div>/i) ?? [])[1] ?? '').trim();
    const { validFrom, validTo } = parsePolishDateRange(periodRaw);
    if (isExpiredTimestamp(validTo, nowMs)) continue;

    items.push({
      id: crypto.createHash('sha256').update(link).digest('hex').slice(0, 16),
      title,
      link,
      pubDate: validFrom,
      validFromHint: validFrom,
      validToHint: validTo,
      content: periodRaw,
    });
  }

  return items;
}

function parseRssItems(xml, limit) {
  const items = [];
  const itemMatches = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches.slice(0, limit)) {
    const titleMatch = block.match(/<title>(?:<!\[CDATA\[(.*?)\]\]>|(.*?))<\/title>/is);
    const title = cleanHtml(titleMatch ? (titleMatch[1] || titleMatch[2] || '') : '');

    const linkMatch = block.match(/<link>(?:<!\[CDATA\[(.*?)\]\]>|(.*?))<\/link>/is);
    const link = (linkMatch ? (linkMatch[1] || linkMatch[2] || '') : '').trim();

    const descMatch = block.match(/<description>(?:<!\[CDATA\[(.*?)\]\]>|(.*?))<\/description>/is);
    const contentMatch = block.match(/<content:encoded>(?:<!\[CDATA\[(.*?)\]\]>|(.*?))<\/content:encoded>/is);
    const rawContent =
      (contentMatch ? (contentMatch[1] || contentMatch[2]) : null) ||
      (descMatch ? (descMatch[1] || descMatch[2]) : '') ||
      '';
    const content = cleanHtml(rawContent);

    const pubDateMatch = block.match(/<pubDate>(.*?)<\/pubDate>/is);
    const pubDate = pubDateMatch ? pubDateMatch[1].trim() : null;

    if (title || content) {
      items.push({
        id: crypto.createHash('sha256').update(link || title).digest('hex').slice(0, 16),
        title,
        link,
        pubDate,
        content: content.slice(0, 3000),
      });
    }
  }
  return items;
}

function isoFromDatetime(raw) {
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function isoFromPolishDate(text) {
  const m = String(text ?? '').match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const d = new Date(
    Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4] ?? 8), Number(m[5] ?? 0)),
  );
  return isNaN(d.getTime()) ? null : d.toISOString();
}

// ZTM Kielce: lista Joomla, karty com-content-category-blog__item.
export function parseKielceList(html, limit) {
  const cards = html.split(/com-content-category-blog__item(?!s)/i).slice(1);
  const items = [];
  for (const card of cards.slice(0, limit)) {
    const linkRe = /<a href="(\/aktualnosci\/[^"]+\.html)"[^>]*>([\s\S]*?)<\/a>/gi;
    let href = '';
    let title = '';
    let m;
    while ((m = linkRe.exec(card)) !== null) {
      const text = cleanHtml(m[2]).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      href = m[1].trim();
      title = text;
      break;
    }
    if (!href || !title) continue;
    const datetime = (card.match(/<time datetime="([^"]+)"[^>]*>/i) ?? [])[1] ?? '';
    const afterMeta = card.split(/<\/dl>/i)[1] ?? card;
    const lead = cleanHtml((afterMeta.match(/<p>([\s\S]*?)<\/p>/i) ?? [])[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    items.push({
      id: crypto.createHash('sha256').update(href).digest('hex').slice(0, 16),
      title,
      link: `https://ztm.kielce.pl${href}`,
      pubDate: isoFromDatetime(datetime),
      content: lead,
    });
  }
  return items;
}

// ZDiTM Szczecin: karty div.card z linkiem stretched-link.
export function parseSzczecinList(html, limit) {
  const cards = html.split(/<div class="card shadow img-hover/i).slice(1);
  const items = [];
  for (const card of cards.slice(0, limit)) {
    const m = card.match(
      /<a href="(https:\/\/www\.zditm\.szczecin\.pl\/pl\/pasazer\/informacje\/[^"]+)"[^>]*class="stretched-link"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!m) continue;
    const link = m[1].trim();
    if (/\/archiwum\/?$/.test(link)) continue;
    const title = cleanHtml(m[2]).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const datetime = (card.match(/<time datetime="([^"]+)"[^>]*>/i) ?? [])[1] ?? '';
    const lead = cleanHtml((card.match(/<p class="card-text[^"]*">([\s\S]*?)<\/p>/i) ?? [])[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    items.push({
      id: crypto.createHash('sha256').update(link).digest('hex').slice(0, 16),
      title,
      link,
      pubDate: isoFromDatetime(datetime),
      content: lead,
    });
  }
  return items;
}

// MZDiK Radom: karty article.section__article, link względny komunikaty/*.
export function parseRadomList(html, limit) {
  const cards = html.split(/<article class="section__article"/i).slice(1);
  const items = [];
  for (const card of cards.slice(0, limit)) {
    const linkM = card.match(
      /<h3[^>]*class="article__header"[^>]*>[\s\S]*?<a href="(komunikaty\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!linkM) continue;
    const href = linkM[1].trim();
    const title = cleanHtml(linkM[2]).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const lead = cleanHtml((card.match(/<div class="article__info">([\s\S]*?)<\/div>/i) ?? [])[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    items.push({
      id: crypto.createHash('sha256').update(href).digest('hex').slice(0, 16),
      title,
      link: `https://mzdik.pl/${href}`,
      pubDate: isoFromPolishDate(title),
      content: lead,
    });
  }
  return items;
}

// BKM Białystok: li.news__item, pełny tytuł w atrybucie title.
export function parseBialystokList(html, limit) {
  const blocks = html.match(/<li class="news__item">[\s\S]*?<\/li>/gi) ?? [];
  const items = [];
  for (const block of blocks.slice(0, limit)) {
    const linkM = block.match(/<a class="news__title" href="([^"]+)"[^>]*title="([^"]*)"/i);
    if (!linkM) continue;
    const href = linkM[1].trim();
    const link = href.startsWith('http') ? href : `https://komunikacja.bialystok.pl${href}`;
    const title = cleanHtml(linkM[2]).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const dateRaw = (block.match(/<div class="news__date">([^<]*)/i) ?? [])[1] ?? '';
    const lead = cleanHtml((block.match(/<div class="news__lead">([\s\S]*?)<\/div>/i) ?? [])[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    items.push({
      id: crypto.createHash('sha256').update(link).digest('hex').slice(0, 16),
      title,
      link,
      pubDate: isoFromPolishDate(dateRaw.trim()),
      content: lead,
    });
  }
  return items;
}

// ZDiTM Lublin: article.news z grupą dnia; karty bez daty dziedziczą poprzednią.
export function parseLublinList(html, limit) {
  const cards = html.split(/<article class="news">/i).slice(1);
  const items = [];
  let lastDate = null;
  for (const card of cards) {
    const dateRaw = (card.match(/<div class="data nowosc[\s\S]*?<h4>([^<]+)<\/h4>/i) ?? [])[1] ?? '';
    const parsedDate = isoFromDatetime(dateRaw.trim());
    if (parsedDate) lastDate = parsedDate;
    const tinies = card.split(/<article class="tiny/i).slice(1);
    const blocks = tinies.length > 0 ? tinies : [card];
    for (const tiny of blocks) {
      if (items.length >= limit) break;
      const linkM = tiny.match(
        /<a href="(\/pl\/aktualnosci\/[^"]+\.html)"[^>]*>(?:(?!<\/a>)[\s\S])*?Zobacz więcej/i,
      );
      if (!linkM) continue;
      const href = linkM[1].trim();
      const title = cleanHtml((tiny.match(/<h3 class="inline">([\s\S]*?)<\/h3>/i) ?? [])[1] ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!title) continue;
      const lead = cleanHtml((tiny.match(/<p[\s>][\s\S]*?<\/p>/i) ?? [])[0] ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 600);
      items.push({
        id: crypto.createHash('sha256').update(href).digest('hex').slice(0, 16),
        title,
        link: `https://www.zdtm.lublin.eu${href}`,
        pubDate: lastDate,
        content: lead,
      });
    }
  }
  return items.slice(0, limit);
}

const FEED_TIMEOUT_MS = 15000;

// Łódź ma w RSS generyczne tytuły ("Planowane zmiany w rozkładach jazdy").
// Tytuł karty bierzemy wtedy z początku treści, żeby LLM i cache miały
// czym odróżnić komunikaty.
const GENERIC_LODZ_TITLE = /^(planowane|aktualne) zmiany w rozkładach jazdy$/i;

export function lodzReadableTitle(item) {
  if (GENERIC_LODZ_TITLE.test(String(item.title ?? '').trim()) && item.content) {
    const text = String(item.content).replace(/\s+/g, ' ').trim().slice(0, 140);
    return { ...item, title: text || item.title };
  }
  return item;
}

// MPK Łódź serwuje RSS w ISO-8859-2, a fetch.text() dekoduje wszystko jako
// UTF-8 (krzaki zamiast ogonków). TextDecoder, a gdy silnik go nie zna,
// własna tablica Latin-2.
export const LATIN2_HIGH =
  '\u00a0Ą˘Ł¤ĽŚ§¨ŠŞŤŹ\u00adŽŻ°ą˛ł´ľśˇ¸šşťź˝žżŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢßŕáâăäĺćçčéęëěíîďđńňóôőö÷řůúűüýţ˙';

export function decodeLatin2(buf) {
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

// Łódź: XML w Latin-2, więc czytamy ArrayBuffer i dekodujemy sami.
async function fetchFeedLatin2(url, label, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${label}`);
  return decodeLatin2(await res.arrayBuffer());
}

// Pobiera feed z limitem czasu. XML/JSON musi wrócić jako dane, nie jako strona
// HTML, bo serwery potrafią oddać 200 z komunikatem błędu zamiast treści.
async function fetchFeed(url, label, headers, expect) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${label}`);
  const text = await res.text();
  if (expect !== 'html' && /^\s*(?:<!doctype html|<html)/i.test(text)) {
    throw new Error(`${label}: HTML zamiast ${expect}`);
  }
  if (expect === 'json') {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${label}: niepoprawny JSON`);
    }
  }
  return text;
}

async function fetchCityFeed(city, limit) {
  const browserHeaders = {
    'User-Agent':
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
    'Sec-Ch-Ua': '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Linux"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
  };

  switch (city) {
    case 'warszawa': {
      const text = await fetchFeed('https://www.wtp.waw.pl/feed/', 'WTP', browserHeaders, 'xml');
      return parseRssItems(text, limit);
    }
    case 'poznan': {
      // /komunikaty/feed/ to pusty RSS komentarzy WP; właściwe komunikaty leżą na /komunikaty/.
      const html = await fetchFeed('https://www.ztm.poznan.pl/komunikaty/', 'Poznan ZTM', browserHeaders, 'html');
      return parsePoznanList(html, limit);
    }
    case 'trojmiasto':
    case 'gdansk': {
      const data = await fetchFeed('https://files.cloudgdansk.pl/d/otwarte-dane/ztm/znt.json?v=1', 'ZTM Gdansk', undefined, 'json');
      const results = (data.results || []).slice(0, limit);
      return results.map((r) => ({
        id: String(r.id || crypto.createHash('sha256').update(r.title || '').digest('hex').slice(0, 16)),
        title: r.title || '',
        link: r.url || '',
        pubDate: r.publishFrom || null,
        content: cleanHtml(`${r.summary || ''}\n${r.content || ''}`).slice(0, 3000),
      }));
    }
    case 'wroclaw': {
      // Łączymy oficjalne komunikaty MPK Wrocław (priorytet) i bieżące awarie z wroclaw.pl/komunikacja/rss.
      const [mpkRes, wroRes] = await Promise.allSettled([
        fetchFeed(
          'https://mpk.wroc.pl/strefa-pasazera/zaplanuj-podroz/zmiany-w-komunikacji',
          'MPK Wroclaw',
          browserHeaders,
          'html',
        ),
        fetchFeed('https://www.wroclaw.pl/komunikacja/rss', 'Wroclaw RSS', browserHeaders, 'xml'),
      ]);
      const combined = [
        ...(mpkRes.status === 'fulfilled' ? parseMpkWroclawList(mpkRes.value, limit) : []),
        ...(wroRes.status === 'fulfilled' ? parseRssItems(wroRes.value, limit) : []),
      ];
      if (combined.length === 0) {
        const reason = mpkRes.status === 'rejected' ? mpkRes.reason : wroRes.status === 'rejected' ? wroRes.reason : null;
        throw reason instanceof Error ? reason : new Error('Wroclaw: puste kanaly');
      }
      const seen = new Set();
      return combined
        .filter((item) => {
          const key = item.link || item.id;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, limit * 2);
    }
    case 'gzm': {
      const html = await fetchFeed('https://rj.transportgzm.pl/v2/news/', 'ZTM GZM', browserHeaders, 'html');
      return parseGzmList(html, limit);
    }
    case 'krakow': {
      const text = await fetchFeed('https://ztp.krakow.pl/feed?post_type=komunikat', 'Krakow ZTP', browserHeaders, 'xml');
      return parseRssItems(text, limit);
    }
    case 'lodz': {
      // Dwa kanały MPK Łódź (zmiany w rozkładach + utrudnienia), oba
      // w ISO-8859-2. Kanały się dublują: ten sam link = jeden komunikat.
      const [rozklady, utrudnienia] = await Promise.allSettled([
        fetchFeedLatin2('https://mpk.lodz.pl/rozklady/rss/rozklady.jsp', 'Lodz MPK rozklady', browserHeaders),
        fetchFeedLatin2('https://mpk.lodz.pl/showrss.action?c=1211', 'Lodz MPK utrudnienia', browserHeaders),
      ]);
      const all = [
        ...(rozklady.status === 'fulfilled' ? parseRssItems(rozklady.value, limit) : []),
        ...(utrudnienia.status === 'fulfilled' ? parseRssItems(utrudnienia.value, limit) : []),
      ];
      if (all.length === 0) {
        const reason =
          rozklady.status === 'rejected' ? rozklady.reason : utrudnienia.status === 'rejected' ? utrudnienia.reason : null;
        throw reason instanceof Error ? reason : new Error('Lodz MPK: puste kanaly');
      }
      const seen = new Set();
      return all
        .filter((item) => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        })
        .map(lodzReadableTitle)
        .slice(0, limit);
    }
    case 'szczecin': {
      const html = await fetchFeed(
        'https://www.zditm.szczecin.pl/pl/pasazer/informacje',
        'ZDiTM Szczecin',
        browserHeaders,
        'html',
      );
      return parseSzczecinList(html, limit);
    }
    case 'kielce': {
      const html = await fetchFeed('https://ztm.kielce.pl/aktualnosci.html', 'ZTM Kielce', browserHeaders, 'html');
      return parseKielceList(html, limit);
    }
    case 'bialystok': {
      const html = await fetchFeed(
        'https://komunikacja.bialystok.pl/pl/informacje/wiadomosci/komunikaty/',
        'BKM Bialystok',
        browserHeaders,
        'html',
      );
      return parseBialystokList(html, limit);
    }
    case 'lublin': {
      const html = await fetchFeed('https://www.zdtm.lublin.eu/pl/aktualnosci', 'ZDiTM Lublin', browserHeaders, 'html');
      return parseLublinList(html, limit);
    }
    case 'radom': {
      const html = await fetchFeed('https://mzdik.pl/komunikaty', 'MZDiK Radom', browserHeaders, 'html');
      return parseRadomList(html, limit);
    }
    case 'olsztyn': {
      const text = await fetchFeed('https://zdzit.olsztyn.eu/feed/', 'Olsztyn ZDZiT', browserHeaders, 'xml');
      return parseRssItems(text, limit);
    }
    case 'opole': {
      const text = await fetchFeed('https://www.mzkopole.pl/category/aktualnosci/feed/', 'Opole MZK', browserHeaders, 'xml');
      return parseRssItems(text, limit);
    }
    case 'rzeszow': {
      const text = await fetchFeed('https://ztm.erzeszow.pl/feed/', 'Rzeszow ZTM', browserHeaders, 'xml');
      return parseRssItems(text, limit);
    }
    default:
      throw new Error(`Nieobsługiwane miasto: ${city}. Dostępne: ${SUPPORTED_CITIES.join(', ')}`);
  }
}

/** Miasta z gotowym feedem alerts, które nie potrzebują analizy LLM. */
async function fetchStructuredCityAlerts(city) {
  if (city !== 'warszawa') return null;
  const data = await fetchFeed(WARSAW_ALERTS_URL, 'WTP GTFS-RT', undefined, 'json');
  return warsawAlertsToDisruptions(data);
}

function writeDisruptions(city, alerts) {
  const cityDistDir = path.join(DIST_DIR, city);
  fs.mkdirSync(cityDistDir, { recursive: true });
  const disruptionsFile = path.join(cityDistDir, 'disruptions.json');
  const payload = {
    schema_version: 2,
    city,
    generated_at: new Date().toISOString(),
    alerts_count: alerts.length,
    alerts,
  };
  fs.writeFileSync(disruptionsFile, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`Zapisano ${alerts.length} alertów do: ${disruptionsFile}`);
}

const SYSTEM_INSTRUCTION = `Silnik analizy komunikatów transportu publicznego Kilometr. Zwróć WYŁĄCZNIE czysty JSON.

SCHEMAT (pomiń pola puste: null, [], false):
{
  "is_transit_alert": boolean,
  "headline": string, // maks. 8-10 słów, konkretnie
  "disruption_type": "accident"|"infrastructure_failure"|"planned_works"|"event"|"weather"|"fare"|"other",
  "scope": "stop"|"corridor"|"line"|"citywide", // stop: konkretne słupki bez objazdu; corridor: odcinek/ulica/węzeł; line: całe linie; citywide: święta/Sylwester/>15 linii
  "already_in_gtfs": boolean, // true dla stałych/długoterminowych zmian rozkładu i świąt; false dla nagłych awarii i doraźnych objazdów
  "is_emergency": boolean, // true tylko dla nagłych zdarzeń
  "is_resolved": boolean, // true jeśli komunikat ogłasza zakończenie/przywrócenie ruchu
  "severity": "info"|"minor"|"major"|"blocking",
  "map_label": string, // 1-3 słowa małymi literami (np. "objazd", "remont", "awaria sieci")
  "glance": { "problem": string, "solution": string, "timeframe": string }, // po 1 zwięzłym zdaniu
  "corridor": { "label": string, "from_stop": string, "to_stop": string },
  "ticket_honoring": { "active": boolean, "summary": string, "operators": string[] },
  "free_transit": { "active": boolean, "summary": string, "valid_from": string, "valid_to": string }, // tylko gdy tekst opisuje bezpłatne przejazdy lub promocję biletową
  "phases": [{ "label": string, "from": string, "to": string, "lines": string[], "summary": string }], // tylko gdy >=2 odrębne etapy w czasie
  "valid_from": string, // ISO 8601
  "valid_to": string, // ISO 8601 lub pomiń dla "do odwołania"
  "all_lines": string[], // wyłącznie linie zbiorkomu
  "line_changes": [{
    "line": string, // albo "lines": string[] dla grupowania identycznej zmiany wielu linii
    "direction": string, // mianownik lub "both"
    "change": "cancelled"|"detour"|"shortened"|"stops_skipped"|"schedule_change"|"frequency_change"|"route_restored"|"other",
    "from_stop": string, "to_stop": string,
    "via": string[], // zmieniony fragment trasy w kolejności (bez środka oznaczonego wielokropkiem)
    "omitted_stops": string[], "temporary_stops": string[], "transfer_stops": string[],
    "replacement_line": string,
    "hours": [{ "from": "HH:MM", "to": "HH:MM" }],
    "details": string // 1 krótkie zdanie
  }],
  "temporary_lines": [{ "line": string, "via": string[], "frequency_min": number, "days": string[], "hours": [{ "from": "HH:MM", "to": "HH:MM" }], "serves": string[], "details": string }],
  "stops": [{
    "name": string, // mianownik BEZ numeru słupka (np. "Małcużyńskiego")
    "platform_code": string, // numer stanowiska jeśli podany (np. "02", "01t")
    "action": "omitted"|"relocated"|"temporary"|"restored"|"board_opposite"|"replaced_by",
    "lines": string[], "replaced_by": string, "details": string
  }]
}

ZASADY:
1. ZERO EM DASH (U+2014) i formułek grzecznościowych. Zamiast pauz użyj dwukropka lub przecinka.
2. Oszczędzaj tokeny: grupuj identyczne zmiany wielu linii przez "lines": ["1","2","4"], pomijaj pola puste/false/[]/null.
3. Spam (przetargi, praca, życzenia, wypadki aut bez wpływu na zbiorkom): {"is_transit_alert":false,"severity":"info","glance":{"problem":"Informacja nieoperacyjna: powód"}}.
4. Nazwy przystanków i ulic kopiuj z treści lub kontekstu GTFS (mianownik w polach strukturalnych, zero zmyślonych form jak "Krzków"/"Włochów").
5. Nie dodawaj numerów dróg (DK, A, S), ustaw ani roczników do linii. Nie wymyślaj godzin, dat, tras ani honorowania spoza tekstu. Linie "bez zmian" pomijaj.
6. Nie mieszaj starego objazdu z przywróconą trasą: jeśli na górze jest aktualizacja o przywróceniu ruchu, ustaw is_resolved odpowiednio.`;

/**
 * Rozwija kompaktową odpowiedź LLM (grupowane lines[], pominięte puste pola,
 * sklejony platform_code) do pełnego schematu disruptions.json (schema_version: 2).
 */
export function expandAndNormalizeAnalysis(raw, item = {}) {
  if (!raw || typeof raw !== 'object') {
    return {
      is_transit_alert: false,
      severity: 'info',
      glance: { problem: 'Błąd analizy', solution: null, timeframe: '' },
    };
  }

  const isTransit = raw.is_transit_alert !== false;
  const rawChanges = Array.isArray(raw.line_changes)
    ? raw.line_changes
    : Array.isArray(raw.impacted_lines)
      ? raw.impacted_lines
      : [];

  const expandedChanges = [];
  for (const lc of rawChanges) {
    if (!lc || typeof lc !== 'object') continue;
    const grouped = Array.isArray(lc.lines) && lc.lines.length > 0 ? lc.lines : lc.line ? [lc.line] : [];
    for (const rawLine of grouped) {
      const line = String(rawLine ?? '').trim().toUpperCase();
      if (!line) continue;
      expandedChanges.push({
        line,
        direction: lc.direction || null,
        change: lc.change || 'other',
        from_stop: lc.from_stop || null,
        to_stop: lc.to_stop || null,
        via: Array.isArray(lc.via) && lc.via.length > 0 ? lc.via : null,
        omitted_stops: Array.isArray(lc.omitted_stops) ? lc.omitted_stops : [],
        temporary_stops: Array.isArray(lc.temporary_stops) ? lc.temporary_stops : [],
        transfer_stops: Array.isArray(lc.transfer_stops) ? lc.transfer_stops : [],
        replacement_line: lc.replacement_line || null,
        hours: Array.isArray(lc.hours) ? lc.hours : [],
        details: typeof lc.details === 'string' ? lc.details : '',
      });
    }
  }

  const stops = [];
  for (const st of Array.isArray(raw.stops) ? raw.stops : []) {
    if (!st || typeof st !== 'object' || !st.name) continue;
    const split = st.platform_code
      ? { name: String(st.name).trim(), platform_code: String(st.platform_code).trim() }
      : splitStopPlatformCode(st.name);
    stops.push({
      name: split.name,
      platform_code: split.platform_code || null,
      action: st.action || 'omitted',
      lines: Array.isArray(st.lines) ? st.lines.map((l) => String(l).trim().toUpperCase()).filter(Boolean) : [],
      replaced_by: st.replaced_by || null,
      details: typeof st.details === 'string' ? st.details : '',
    });
  }

  const allLinesSet = new Set();
  for (const src of [
    Array.isArray(raw.all_lines) ? raw.all_lines : [],
    expandedChanges.map((lc) => lc.line),
    Array.isArray(item.sourceLines) ? item.sourceLines : [],
  ]) {
    for (const l of src) {
      const norm = String(l ?? '').trim().toUpperCase();
      if (norm) allLinesSet.add(norm);
    }
  }
  const allLines = isTransit ? [...allLinesSet] : [];

  const corridor =
    raw.corridor && typeof raw.corridor === 'object' && raw.corridor.label
      ? {
          label: raw.corridor.label,
          from_stop: raw.corridor.from_stop || null,
          to_stop: raw.corridor.to_stop || null,
          ...(Array.isArray(raw.corridor.stops) ? { stops: raw.corridor.stops } : {}),
        }
      : null;

  const ticketHonoring =
    raw.ticket_honoring && typeof raw.ticket_honoring === 'object' && raw.ticket_honoring.summary
      ? {
          active: raw.ticket_honoring.active !== false,
          summary: raw.ticket_honoring.summary,
          operators: Array.isArray(raw.ticket_honoring.operators) ? raw.ticket_honoring.operators : [],
        }
      : null;

  const freeTransit =
    raw.free_transit && typeof raw.free_transit === 'object' && raw.free_transit.summary
      ? {
          active: raw.free_transit.active !== false,
          summary: raw.free_transit.summary,
          valid_from: raw.free_transit.valid_from || item.validFromHint || null,
          valid_to: raw.free_transit.valid_to || item.validToHint || null,
        }
      : null;

  const isEmergency = Boolean(raw.is_emergency);
  const isResolved = Boolean(raw.is_resolved);
  const rawScope = raw.scope;
  const titleLower = `${raw.headline || ''} ${item.title || ''}`.toLowerCase();
  const inferredScope =
    rawScope === 'stop' || rawScope === 'corridor' || rawScope === 'line' || rawScope === 'citywide'
      ? rawScope
      : allLines.length > 15 || /okres(?:ie)?\s+świąteczn|sylwest|noworoczn|ferie|wszystkich świętych/.test(titleLower)
        ? 'citywide'
        : stops.length > 0 && expandedChanges.length === 0 && !corridor
          ? 'stop'
          : corridor
            ? 'corridor'
            : 'line';

  const alreadyInGtfs =
    typeof raw.already_in_gtfs === 'boolean'
      ? raw.already_in_gtfs
      : !isEmergency && (inferredScope === 'citywide' || raw.disruption_type === 'planned_works');

  return {
    is_transit_alert: isTransit,
    headline: typeof raw.headline === 'string' && raw.headline.trim() ? raw.headline.trim() : item.title || 'Komunikat',
    disruption_type: raw.disruption_type || 'other',
    scope: inferredScope,
    already_in_gtfs: alreadyInGtfs,
    is_emergency: isEmergency,
    is_resolved: isResolved,
    severity: raw.severity || (isResolved ? 'info' : 'minor'),
    map_label: raw.map_label || null,
    glance: {
      problem: raw.glance?.problem || item.title || '',
      solution: raw.glance?.solution || null,
      timeframe: raw.glance?.timeframe || '',
    },
    corridor,
    ticket_honoring: ticketHonoring,
    free_transit: freeTransit,
    phases: Array.isArray(raw.phases) ? raw.phases : [],
    valid_from: raw.valid_from || item.validFromHint || item.pubDate || new Date().toISOString(),
    valid_to: raw.valid_to || item.validToHint || null,
    all_lines: allLines,
    line_changes: isTransit ? expandedChanges : [],
    temporary_lines: isTransit && Array.isArray(raw.temporary_lines) ? raw.temporary_lines : [],
    impacted_lines: [],
    stops: isTransit ? stops : [],
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Kontekst GTFS miasta z R2 (node:sqlite): kanoniczne przystanki i trasy linii
// ────────────────────────────────────────────────────────────────────────────

const gtfsIndexCache = new Map();

function loadGtfsIndexFromSqlite(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const routesRows = db.prepare('SELECT route_id, short, type FROM routes').all();
    const stopsRows = db.prepare('SELECT stop_id, name, lat, lon FROM stops').all();

    const stopsById = new Map();
    const stopsByNorm = new Map();
    for (const st of stopsRows) {
      stopsById.set(st.stop_id, {
        id: st.stop_id,
        name: st.name,
        lat: Number(st.lat),
        lon: Number(st.lon),
      });
      const norm = normalizeName(st.name);
      if (norm && !stopsByNorm.has(norm)) {
        stopsByNorm.set(norm, {
          id: st.stop_id,
          name: st.name,
          lat: Number(st.lat),
          lon: Number(st.lon),
        });
      }
    }

    // Dla każdego route_id bierzemy reprezentatywny kurs o najdłuższej sekwencji przystanków.
    const repTripStmt = db.prepare(`
      SELECT t.trip_id, t.headsign, COUNT(st.seq) AS cnt
      FROM trips t
      JOIN stop_times st ON st.trip_id = t.trip_id
      WHERE t.route_id = ?
      GROUP BY t.trip_id
      ORDER BY cnt DESC
      LIMIT 1
    `);
    const seqStmt = db.prepare(`
      SELECT stop_id FROM stop_times WHERE trip_id = ? ORDER BY seq ASC
    `);

    const byLine = new Map();
    for (const r of routesRows) {
      const short = String(r.short || '').trim().toUpperCase();
      if (!short) continue;
      const rep = repTripStmt.get(r.route_id);
      if (!rep?.trip_id) continue;
      const seqRows = seqStmt.all(rep.trip_id);
      const stopNames = [];
      const seen = new Set();
      for (const row of seqRows) {
        const stop = stopsById.get(row.stop_id);
        if (stop?.name && !seen.has(stop.name)) {
          seen.add(stop.name);
          stopNames.push(stop.name);
        }
      }
      if (stopNames.length === 0) continue;
      const existing = byLine.get(short);
      if (!existing || stopNames.length > existing.stops.length) {
        byLine.set(short, {
          line: short,
          routeId: r.route_id,
          type: Number(r.type),
          headsign: rep.headsign || stopNames[stopNames.length - 1] || '',
          stops: stopNames,
        });
      }
    }

    return { byLine, stopsById, stopsByNorm };
  } finally {
    db.close();
  }
}

async function getCityGtfsIndex(city) {
  if (NO_GTFS) return null;
  if (gtfsIndexCache.has(city)) return gtfsIndexCache.get(city);

  const localBuilt = path.join(DIST_DIR, city, 'kilometr-gtfs.db');
  if (fs.existsSync(localBuilt)) {
    try {
      const idx = loadGtfsIndexFromSqlite(localBuilt);
      gtfsIndexCache.set(city, idx);
      return idx;
    } catch (err) {
      console.warn(`    [GTFS] Nie udało się otworzyć lokalnej bazy ${localBuilt}: ${err.message}`);
    }
  }

  if (!PUBLIC_TIMETABLE_URL) {
    gtfsIndexCache.set(city, null);
    return null;
  }

  const tmpDbPath = path.join(os.tmpdir(), `kilometr-disruptions-${city}.db`);
  try {
    if (!fs.existsSync(tmpDbPath) || Date.now() - fs.statSync(tmpDbPath).mtimeMs > 6 * 3600 * 1000) {
      const gzUrl = `${PUBLIC_TIMETABLE_URL}/${city}/db/kilometr-gtfs.db.gz`;
      const res = await fetch(gzUrl, { signal: AbortSignal.timeout(25000) });
      if (!res.ok) {
        gtfsIndexCache.set(city, null);
        return null;
      }
      const gzBuf = Buffer.from(await res.arrayBuffer());
      const rawDb = zlib.gunzipSync(gzBuf);
      fs.writeFileSync(tmpDbPath, rawDb);
    }
    const idx = loadGtfsIndexFromSqlite(tmpDbPath);
    console.log(
      `    [GTFS] Załadowano topologię ${city}: ${idx.byLine.size} linii, ${idx.stopsByNorm.size} unikalnych przystanków.`,
    );
    gtfsIndexCache.set(city, idx);
    return idx;
  } catch (err) {
    console.warn(`    [GTFS] Pomijam kontekst GTFS dla ${city}: ${err.message}`);
    gtfsIndexCache.set(city, null);
    return null;
  }
}

const LINE_CONTEXT_RE =
  /\b(?:lini[aeięio]|liniach|tramwaj(?:e|u|ów|em|ach)?|autobus(?:y|u|ów|em|ach)?|trolejbus(?:y|u|ów|em|ach)?|nr)\s+(?:nr\.?\s*)?([A-Z0-9][A-Z0-9,\s/\-ioraz]{0,80})/gi;
const LINE_TOKEN_RE = /\b([A-Z]{1,2}-?\d{1,3}[A-Z]?|\d{1,3}[A-Z]?|[A-Z])\b/g;

export function extractCandidateLinesFromText(text, gtfsIndex) {
  if (!text || !gtfsIndex?.byLine) return [];
  const found = new Set();
  for (const m of String(text).matchAll(LINE_CONTEXT_RE)) {
    const snippet = m[1].toUpperCase();
    for (const tm of snippet.matchAll(LINE_TOKEN_RE)) {
      const token = tm[1];
      if (gtfsIndex.byLine.has(token)) {
        found.add(token);
      }
    }
  }
  return [...found];
}

function matchGtfsStopsInText(text, gtfsIndex, maxStops = 25) {
  if (!text || !gtfsIndex?.stopsByNorm) return [];
  const normText = normalizeName(text);
  const hits = [];
  const seen = new Set();

  for (const [normStop, stopObj] of gtfsIndex.stopsByNorm.entries()) {
    if (normStop.length < 4 || seen.has(stopObj.name)) continue;
    const words = normStop.split(' ').filter((w) => w.length >= 4);
    if (words.length === 0) continue;
    // Dopasowanie po pełnej nazwie lub rdzeniu pierwszego/ostatniego słowa dla krótkich nazw
    const matched =
      normText.includes(normStop) ||
      (words.length === 1 && words[0].length >= 6 && normText.includes(words[0].slice(0, 5)));
    if (matched) {
      seen.add(stopObj.name);
      hits.push(stopObj.name);
      if (hits.length >= maxStops) break;
    }
  }

  return hits;
}

export function buildGtfsPromptContext(item, gtfsIndex) {
  if (!gtfsIndex) return { promptBlock: '', allowedStops: null, allCityStops: null, matchedLines: [] };
  const text = `${item.title || ''}\n${item.fullContent || item.content || ''}`;
  const sourceLines = Array.isArray(item.sourceLines)
    ? item.sourceLines
        .map((l) => String(l ?? '').trim().toUpperCase())
        .filter((l) => gtfsIndex.byLine.has(l))
    : [];
  const matchedLines = (sourceLines.length > 0 ? sourceLines : extractCandidateLinesFromText(text, gtfsIndex)).slice(0, 10);
  const matchedStops = matchGtfsStopsInText(text, gtfsIndex, 25);

  const allowedStops = new Set(matchedStops.map((s) => normalizeName(s)));
  const allCityStops = new Set(gtfsIndex.stopsByNorm.keys());
  const normMatchedSet = new Set(matchedStops.map((s) => normalizeName(s)));

  const linesDesc = [];
  let budget = 750;
  for (const line of matchedLines) {
    const entry = gtfsIndex.byLine.get(line);
    if (!entry) continue;
    for (const st of entry.stops) {
      allowedStops.add(normalizeName(st));
    }
    if (budget <= 40) continue;

    let previewStops;
    if (entry.stops.length <= 8) {
      previewStops = entry.stops;
    } else {
      const hitIndices = [];
      entry.stops.forEach((st, idx) => {
        if (normMatchedSet.has(normalizeName(st))) hitIndices.push(idx);
      });
      if (hitIndices.length > 0) {
        const chosen = new Set();
        for (const hi of hitIndices.slice(0, 3)) {
          for (let k = Math.max(0, hi - 2); k <= Math.min(entry.stops.length - 1, hi + 2); k++) {
            chosen.add(k);
          }
        }
        previewStops = [...chosen].sort((a, b) => a - b).map((k) => entry.stops[k]);
      } else {
        previewStops = [entry.stops[0], '...', entry.stops[entry.stops.length - 1]];
      }
    }

    const row = `- Linia ${line}: ${previewStops.join(' -> ')}`;
    if (row.length <= budget) {
      linesDesc.push(row);
      budget -= row.length + 1;
    }
  }

  if (matchedStops.length === 0 && linesDesc.length === 0) {
    return { promptBlock: '', allowedStops, allCityStops, matchedLines };
  }

  const parts = ['\n\nKONTEKST GTFS:'];
  if (matchedStops.length > 0) {
    parts.push(`Przystanki GTFS w treści: ${matchedStops.join(', ')}.`);
  }
  if (linesDesc.length > 0) {
    parts.push(linesDesc.join('\n'));
  }
  const promptBlock = parts.join('\n').slice(0, 900);

  return { promptBlock, allowedStops, allCityStops, matchedLines };
}

/**
 * Heurystyka złożoności komunikatu: eskaluje do reasoning_effort 'high'
 * wyłącznie dla prac wieloetapowych lub >=3 odrębnych objazdów z sekwencją trasy.
 */
export function isComplexDisruptionText(title, content, _matchedLinesCount = 0) {
  const full = `${title || ''}\n${content || ''}`;
  if (/\betap\s+(i|ii|iii|1|2|3)\b/i.test(full)) return true;
  const routeSequenceMentions = (
    full.match(/(?:objazd|tras[aąę]\s+(?:zmienion|objazdow)|skrócon|skierowan)[^.\n]{0,180}(?:–|->|przez\s)/gi) || []
  ).length;
  return routeSequenceMentions >= 3;
}

export function needsEscalationAfterPrimary(analysis, sourceText) {
  if (!analysis || analysis.is_transit_alert === false) return false;
  const allLinesCount = Array.isArray(analysis.all_lines) ? analysis.all_lines.length : 0;
  const lineChangesCount = Array.isArray(analysis.line_changes) ? analysis.line_changes.length : 0;
  const lower = String(sourceText || '').toLowerCase();
  const mentionsChanges = /objazd|zawieszon|skrócon|zmienia\s+tras|zastępcz/.test(lower);
  if (allLinesCount >= 3 && lineChangesCount === 0 && mentionsChanges) {
    return true;
  }
  return false;
}

/**
 * Wzbogaca przeanalizowany alert o kanoniczne stop_id i współrzędne z GTFS
 * oraz uzupełnia brakujące pomijane przystanki z wyciętego odcinka linii,
 * jeśli model podał jednoznaczne granice from_stop i to_stop na trasie GTFS.
 */
export function enrichAlertWithGtfs(analysis, gtfsIndex) {
  if (!analysis || analysis.is_transit_alert === false || !gtfsIndex) return analysis;

  const resolveStop = (rawName) => {
    if (!rawName || rawName === 'both') return null;
    const norm = normalizeName(rawName);
    const direct = gtfsIndex.stopsByNorm.get(norm);
    if (direct) return direct;
    const { name: withoutPlatform } = splitStopPlatformCode(rawName);
    if (withoutPlatform && withoutPlatform !== rawName) {
      return gtfsIndex.stopsByNorm.get(normalizeName(withoutPlatform)) || null;
    }
    return null;
  };

  const coordMap = {};
  const rememberCoord = (stopObj) => {
    if (!stopObj || !Number.isFinite(stopObj.lat) || !Number.isFinite(stopObj.lon)) return;
    coordMap[stopObj.name] = {
      stop_id: stopObj.id,
      lat: Math.round(stopObj.lat * 1e5) / 1e5,
      lon: Math.round(stopObj.lon * 1e5) / 1e5,
    };
  };

  if (analysis.corridor) {
    const f = resolveStop(analysis.corridor.from_stop);
    const t = resolveStop(analysis.corridor.to_stop);
    if (f) {
      analysis.corridor.from_stop = f.name;
      rememberCoord(f);
    }
    if (t) {
      analysis.corridor.to_stop = t.name;
      rememberCoord(t);
    }
    if (analysis.corridor.from_stop && analysis.corridor.to_stop) {
      const candidateLines = [
        ...(Array.isArray(analysis.all_lines) ? analysis.all_lines : []),
        ...((analysis.line_changes || []).map((lc) => lc.line)),
      ];
      const seenLines = new Set();
      let bestStops = null;
      for (const rawLine of candidateLines) {
        const lineKey = String(rawLine || "").trim().toUpperCase();
        if (!lineKey || seenLines.has(lineKey)) continue;
        seenLines.add(lineKey);
        const lineEntry = gtfsIndex.byLine.get(lineKey);
        if (!lineEntry || !Array.isArray(lineEntry.stops)) continue;
        const idxA = lineEntry.stops.indexOf(analysis.corridor.from_stop);
        const idxB = lineEntry.stops.indexOf(analysis.corridor.to_stop);
        if (idxA !== -1 && idxB !== -1 && idxA !== idxB && Math.abs(idxB - idxA) <= 24) {
          const slice =
            idxA < idxB
              ? lineEntry.stops.slice(idxA, idxB + 1)
              : lineEntry.stops.slice(idxB, idxA + 1).reverse();
          if (!bestStops || slice.length < bestStops.length) {
            bestStops = slice;
          }
        }
      }
      if (bestStops && bestStops.length >= 2) {
        analysis.corridor.stops = bestStops;
        for (const stName of bestStops) {
          const hit = resolveStop(stName);
          if (hit) rememberCoord(hit);
        }
      }
    }
  }

  for (const lc of analysis.line_changes || []) {
    const f = resolveStop(lc.from_stop);
    const t = resolveStop(lc.to_stop);
    if (f) {
      lc.from_stop = f.name;
      rememberCoord(f);
    }
    if (t) {
      lc.to_stop = t.name;
      rememberCoord(t);
    }

    if (Array.isArray(lc.via)) {
      lc.via = lc.via.map((v) => {
        const hit = resolveStop(v);
        if (hit) rememberCoord(hit);
        return hit ? hit.name : v;
      });
    }
    if (Array.isArray(lc.omitted_stops)) {
      lc.omitted_stops = lc.omitted_stops.map((v) => {
        const hit = resolveStop(v);
        if (hit) rememberCoord(hit);
        return hit ? hit.name : v;
      });
    }
    if (Array.isArray(lc.temporary_stops)) {
      lc.temporary_stops = lc.temporary_stops.map((v) => {
        const hit = resolveStop(v);
        if (hit) rememberCoord(hit);
        return hit ? hit.name : v;
      });
    }
    if (Array.isArray(lc.transfer_stops)) {
      lc.transfer_stops = lc.transfer_stops.map((v) => {
        const hit = resolveStop(v);
        if (hit) rememberCoord(hit);
        return hit ? hit.name : v;
      });
    }

    // Jeśli to objazd między dwoma przystankami GTFS tej linii, a omitted_stops jest puste,
    // wyliczamy pominięte przystanki z kanonicznej sekwencji GTFS (maks. 12 przystanków).
    if (
      lc.change === 'detour' &&
      (!lc.omitted_stops || lc.omitted_stops.length === 0) &&
      lc.from_stop &&
      lc.to_stop
    ) {
      const lineEntry = gtfsIndex.byLine.get(String(lc.line || '').trim().toUpperCase());
      if (lineEntry) {
        const idxA = lineEntry.stops.indexOf(lc.from_stop);
        const idxB = lineEntry.stops.indexOf(lc.to_stop);
        if (idxA !== -1 && idxB !== -1 && Math.abs(idxB - idxA) > 1 && Math.abs(idxB - idxA) <= 13) {
          const lo = Math.min(idxA, idxB);
          const hi = Math.max(idxA, idxB);
          const viaSet = new Set((lc.via || []).map((x) => normalizeName(x)));
          const between = lineEntry.stops
            .slice(lo + 1, hi)
            .filter((stName) => !viaSet.has(normalizeName(stName)));
          if (between.length > 0) {
            lc.omitted_stops = between;
            for (const stName of between) {
              const hit = resolveStop(stName);
              if (hit) rememberCoord(hit);
            }
          }
        }
      }
    }
  }

  for (const tl of analysis.temporary_lines || []) {
    if (Array.isArray(tl.via)) {
      tl.via = tl.via.map((v) => {
        const hit = resolveStop(v);
        if (hit) rememberCoord(hit);
        return hit ? hit.name : v;
      });
    }
  }

  for (const st of analysis.stops || []) {
    const hit = resolveStop(st.name);
    if (hit) {
      st.name = hit.name;
      rememberCoord(hit);
    }
    const rep = resolveStop(st.replaced_by);
    if (rep) {
      st.replaced_by = rep.name;
      rememberCoord(rep);
    }
  }

  if (Object.keys(coordMap).length > 0) {
    analysis.stop_coords = coordMap;
  }

  return analysis;
}

function buildPrompt(item, city, gtfsPromptBlock = '', correction = []) {
  const cityName = CITY_NAMES[city] || city;
  const metaLines = [];
  if (item.sourceLines?.length > 0) metaLines.push(`Linie ze źródła: ${item.sourceLines.join(', ')}`);
  if (item.validFromHint) metaLines.push(`Obowiązuje od: ${item.validFromHint}`);
  if (item.validToHint) metaLines.push(`Obowiązuje do: ${item.validToHint}`);
  if (item.restoredNote) metaLines.push(`Aktualizacja na górze komunikatu: ${item.restoredNote} (nie mieszaj starego objazdu z przywróconą trasą)`);
  const metaBlock = metaLines.length > 0 ? `${metaLines.join('\n')}\n` : '';
  const base = `Komunikat (${cityName}):
Tytuł: ${item.title}
Data publikacji: ${item.pubDate || 'brak'}
${metaBlock}Treść:
${item.fullContent || item.content || item.title}${gtfsPromptBlock}`;
  if (correction.length === 0) return base;
  return `${base}

POPRAWA NAZW WŁASNYCH:
Nazwy spoza treści i GTFS: ${correction.map((name) => `"${name}"`).join(', ')}.
Przepisz JSON, kopiując nazwy z treści lub GTFS albo usuń zdanie z tą nazwą.`;
}

function providerError(message) {
  const err = new Error(message);
  err.providerFatal = true;
  return err;
}

async function callLlm(target, item, city, gtfsPromptBlock = '', correction = [], effort = 'low', maxRetries = 3) {
  const label = target.provider === 'opencode' ? 'OpenCode' : 'DeepSeek';
  const prompt = buildPrompt(item, city, gtfsPromptBlock, correction);

  const body = {
    model: target.model,
    messages: [
      { role: 'system', content: SYSTEM_INSTRUCTION },
      { role: 'user', content: prompt },
    ],
    response_format: { type: 'json_object' },
  };

  // Natywne DeepSeek API ma własny przełącznik thinking; OpenCode Console
  // (OpenAI-compatible) przyjmuje tylko reasoning_effort low/high/max.
  if (target.provider === 'deepseek' && target.model !== 'deepseek-flash' && !target.model.startsWith('deepseek-v4')) {
    body.temperature = 0.1;
  } else if (effort === 'none') {
    body.temperature = 0.1;
    if (target.provider === 'deepseek') body.thinking = { type: 'disabled' };
  } else {
    body.reasoning_effort = effort === 'medium' ? 'high' : effort;
  }

  let attempt = 0;
  while (attempt <= maxRetries) {
    attempt++;
    const start = Date.now();
    let res;
    try {
      res = await fetch(target.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${target.apiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch (netErr) {
      if (attempt <= maxRetries) {
        const delay = attempt * 2000;
        console.warn(`[!] Błąd sieci ${label}: ${netErr.message}. Ponawiam (${attempt}/${maxRetries}) za ${delay}ms...`);
        await sleep(delay);
        continue;
      }
      throw providerError(`${label}: błąd sieci: ${netErr.message}`);
    }

    const durationMs = Date.now() - start;

    if (res.status === 429 || res.status >= 500) {
      if (attempt <= maxRetries) {
        const delay = attempt * 2500;
        console.warn(`[!] ${label} API przeciążone (HTTP ${res.status}). Ponawiam (${attempt}/${maxRetries}) za ${delay}ms...`);
        await sleep(delay);
        continue;
      }
    }

    if (!res.ok) {
      const errorText = await res.text();
      throw providerError(`${label} API error (${res.status}): ${errorText}`);
    }

    const json = await res.json();
    const rawContent = json.choices?.[0]?.message?.content;
    if (!rawContent || !rawContent.trim()) throw new Error(`Brak treści JSON w odpowiedzi ${label}`);

    const parsed = JSON.parse(rawContent);
    return {
      parsed,
      modelUsed: `${target.provider}/${target.model}(${effort})`,
      usage: json.usage || null,
      durationMs,
    };
  }
}

/**
 * Woła pierwszego dostępnego dostawcę. Pierwszy błąd dostawcy (brak kredytów,
 * zły klucz, awaria) przełącza całe uruchomienie na fallback, żeby nie bić
 * w martwy endpoint przy każdym newsie.
 */
async function callLlmWithFallback(...args) {
  for (;;) {
    const target = LLM_TARGETS[llmTargetIndex];
    try {
      return await callLlm(target, ...args);
    } catch (err) {
      const next = LLM_TARGETS[llmTargetIndex + 1];
      if (!err.providerFatal || !next) throw err;
      console.warn(`[!] ${target.provider}/${target.model} niedostępny: ${err.message}`);
      console.warn(`[!] Przechodzę na ${next.provider}/${next.model} do końca uruchomienia.`);
      llmTargetIndex++;
    }
  }
}

function activeLlmLabel() {
  const target = LLM_TARGETS[llmTargetIndex];
  return target ? `${target.provider}/${target.model}` : 'brak dostawcy';
}

async function analyzeWithLlm(item, city, gtfsCtx) {
  const sourceText = `${item.title}\n${item.fullContent || item.content || ''}`;
  const complex = isComplexDisruptionText(
    item.title,
    item.fullContent || item.content || '',
    gtfsCtx.matchedLines.length,
  );

  const initialEffort = complex ? LLM_PLAN.deepEffort : LLM_PLAN.fastEffort;
  let result = await callLlmWithFallback(item, city, gtfsCtx.promptBlock, [], initialEffort);

  // Jeśli szybki przebieg (low) zgubił rozbicie line_changes na wielu liniach,
  // ponawiamy z głębokim rozumowaniem (high).
  if (initialEffort !== LLM_PLAN.deepEffort && needsEscalationAfterPrimary(result.parsed, sourceText)) {
    console.log(`    [~] Eskalacja złożonej topologii do ${activeLlmLabel()} (effort: ${LLM_PLAN.deepEffort})...`);
    try {
      result = await callLlmWithFallback(item, city, gtfsCtx.promptBlock, [], LLM_PLAN.deepEffort);
    } catch (escErr) {
      console.warn(`    [!] Eskalacja nieudana (${escErr.message}), zostaję przy pierwszym wyniku.`);
    }
  }

  let analysis = sanitizeAnalysisText(expandAndNormalizeAnalysis(result.parsed, item));

  if (analysis.is_transit_alert !== false) {
    const unknown = findUnknownNames(analysis, sourceText, gtfsCtx.allowedStops, gtfsCtx.allCityStops);
    if (unknown.length > 0) {
      console.log(`    [!] Nazwy poza treścią/GTFS: ${unknown.join(', ')}. Korekta (${activeLlmLabel()} high)...`);
      result = await callLlmWithFallback(item, city, gtfsCtx.promptBlock, unknown, LLM_PLAN.deepEffort);
      analysis = sanitizeAnalysisText(expandAndNormalizeAnalysis(result.parsed, item));
      const still = findUnknownNames(analysis, sourceText, gtfsCtx.allowedStops, gtfsCtx.allCityStops);
      if (still.length > 0) {
        return { rejectedReason: `nazwy nadal poza treścią: ${still.join(', ')}` };
      }
    }
    analysis = enrichAlertWithGtfs(analysis, gtfsCtx.gtfsIndex);
  }

  return {
    analysis,
    modelUsed: result.modelUsed,
    durationMs: result.durationMs,
  };
}

function loadCache() {
  if (!fs.existsSync(CACHE_FILE)) {
    return { version: 1, entries: {} };
  }
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { version: 1, entries: {} };
  }
}

function saveCache(cache) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  // Czyszczenie wpisów starszych niż 21 dni
  const cutoffMs = Date.now() - 21 * 24 * 3600 * 1000;
  for (const [key, entry] of Object.entries(cache.entries)) {
    const entryTime = new Date(entry.lastUpdated || entry.firstSeen || 0).getTime();
    if (entryTime < cutoffMs) {
      delete cache.entries[key];
    }
  }
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
}

function computeContentHash(item) {
  const content = `${PROMPT_VERSION}\n${item.title}\n${item.fullContent || item.content || ''}`;
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function isExpiredResolvedAlert(analysis, nowMs = Date.now()) {
  if (!analysis) return false;
  if (analysis.valid_to) {
    const endMs = new Date(analysis.valid_to).getTime();
    if (!Number.isNaN(endMs) && nowMs - endMs > 12 * 3600 * 1000) {
      return true;
    }
  }
  return false;
}

async function processCity(city, limit, cache) {
  console.log(`\n============================================================`);
  console.log(`Miasto: ${city.toUpperCase()} | Pobieranie feedu...`);

  // Warszawa ma gotowe GTFS-RT alerts: parsujemy markdown WTP i wzbogacamy
  // o współrzędne GTFS bez wywołań LLM.
  if (city === 'warszawa') {
    let structured = null;
    try {
      structured = await fetchStructuredCityAlerts(city);
    } catch (err) {
      console.warn(`[!] Warszawa: brak GTFS-RT alerts (${err.message}), próbuję RSS WTP.`);
    }
    if (structured) {
      if (structured.length === 0) {
        console.error(`[!] Pusty feed GTFS-RT dla ${city}.`);
        console.error(`[!] Zostawiam poprzednie ${city}/disruptions.json w R2.`);
        return null;
      }
      const gtfsIndex = await getCityGtfsIndex('warszawa');
      if (gtfsIndex) {
        for (const alert of structured) enrichAlertWithGtfs(alert, gtfsIndex);
      }
      console.log(`Pobrano ${structured.length} alertów GTFS-RT (0 tokenów LLM).`);
      if (DRY_RUN) {
        for (const alert of structured) {
          const coordsCount = alert.stop_coords ? Object.keys(alert.stop_coords).length : 0;
          console.log(
            `--- [${alert.scope}|gtfs:${alert.already_in_gtfs}|res:${alert.is_resolved}] ${alert.headline} | linie=${alert.all_lines.length} | stops=${alert.stops.length} | lc=${alert.line_changes.length} | coords=${coordsCount} | from=${alert.valid_from}`,
          );
        }
      } else {
        writeDisruptions(city, structured);
      }
      return structured;
    }
  }

  let items = [];
  try {
    items = await fetchCityFeed(city, limit);
  } catch (err) {
    console.error(`[!] Błąd pobierania feedu dla ${city}:`, err.message);
    console.error(`[!] Zostawiam poprzednie ${city}/disruptions.json w R2.`);
    return null;
  }

  if (items.length === 0) {
    console.error(`[!] Pusty feed dla ${city} (0 pozycji).`);
    console.error(`[!] Zostawiam poprzednie ${city}/disruptions.json w R2.`);
    return null;
  }

  console.log(`Pobrano ${items.length} pozycji.`);

  const gtfsIndex = !DRY_RUN ? await getCityGtfsIndex(city) : null;
  const acceptedAlerts = [];
  const stats = { skippedExpired: 0, skippedJunk: 0, zeroTokenParsed: 0, cacheHits: 0, toLlm: 0 };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    console.log(`--- [${i + 1}/${items.length}] ${item.title}`);

    if (isExpiredTimestamp(item.validToHint)) {
      stats.skippedExpired++;
      console.log(`    [POMINIĘTY WYGASŁY PRZED POBRANIEM]: valid_to=${item.validToHint}`);
      continue;
    }

    if (isObviousJunk(item.title, item.content)) {
      stats.skippedJunk++;
      console.log(`    [ODRZUCONY LOKALNIE]: słowa kluczowe spamu/ogłoszenia`);
      continue;
    }

    // Prefiltr domenowy dla wroclaw.pl RSS (mpk.wroc.pl to wyłącznie komunikaty MPK).
    if (city === 'wroclaw' && /wroclaw\.pl/i.test(item.link || '') && !/mpk\.wroc\.pl/i.test(item.link || '')) {
      if (!isWroclawRelevantTransit(item.title, item.content, item.pubDate)) {
        stats.skippedJunk++;
        console.log(`    [ODRZUCONY PREFILTREM WROCLAW.PL]: 0 tokenów LLM`);
        continue;
      }
    }

    const article = await fetchFullArticle(item.link);
    if (article) {
      if (article.text && article.text.length >= (item.content || '').length) {
        item.fullContent = article.text;
      } else {
        item.fullContent = item.content || article.text;
      }
      if (article.sourceLines?.length > 0) {
        item.sourceLines = [...new Set([...(item.sourceLines || []), ...article.sourceLines])];
      }
      if (!item.validFromHint && article.validFromHint) item.validFromHint = article.validFromHint;
      if (!item.validToHint && article.validToHint) item.validToHint = article.validToHint;
    } else {
      item.fullContent = item.content;
    }

    if (isExpiredTimestamp(item.validToHint)) {
      stats.skippedExpired++;
      console.log(`    [POMINIĘTY WYGASŁY PO METADANYCH]: valid_to=${item.validToHint}`);
      continue;
    }

    if (city === 'wroclaw' && /wroclaw\.pl/i.test(item.link || '') && !/mpk\.wroc\.pl/i.test(item.link || '')) {
      if (!isWroclawRelevantTransit(item.title, item.fullContent, item.pubDate)) {
        stats.skippedJunk++;
        console.log(`    [ODRZUCONY PREFILTREM WROCLAW.PL]: 0 tokenów LLM`);
        continue;
      }
    }

    // GZM: dedykowane ścieżki 0 tokenów LLM dla komunikatu bieżącego i tabeli przystankowej.
    if (city === 'gzm') {
      const isLiveStatus =
        /\/v2\/news\/i\/3224\/?$/i.test(item.link || '') || /bieżących utrudnieniach/i.test(item.title || '');
      if (isLiveStatus && /Brak znaczących utrudnień w funkcjonowaniu komunikacji miejskiej/i.test(item.fullContent || '')) {
        stats.skippedJunk++;
        console.log(`    [GZM 3224 BRAK UTRUDNIEŃ]: pominięto za 0 tokenów LLM`);
        continue;
      }

      const isStopTable =
        (/\/v2\/news\/i\/3229\/?$/i.test(item.link || '') ||
          /zmiany w zakresie obsługi przystanków/i.test(item.title || '')) &&
        /<table\b/i.test(article?.html || '');
      if (isStopTable) {
        const stopAlerts = parseGzmStopTable(article.html, item);
        if (gtfsIndex) {
          for (const sa of stopAlerts) enrichAlertWithGtfs(sa, gtfsIndex);
        }
        acceptedAlerts.push(...stopAlerts);
        stats.zeroTokenParsed++;
        console.log(`    [GZM TABELA PRZYSTANKÓW]: sparsowano ${stopAlerts.length} wierszy za 0 tokenów LLM`);
        continue;
      }

      const restored = detectGzmRestoredNote(item.fullContent);
      if (restored.hasRestoredNote) {
        if (restored.expired) {
          stats.skippedExpired++;
          console.log(`    [GZM PRZYWRÓCONE TRASY WYGASŁE]: ${restored.note}`);
          continue;
        }
        item.restoredNote = restored.note;
      }
    }

    const contentHash = computeContentHash(item);
    const cached = cache.entries[item.id];

    if (!FORCE_REFRESH && cached && cached.contentHash === contentHash) {
      stats.cacheHits++;
      console.log(`    [CACHE HIT] (hash: ${contentHash}): pomijam wywołanie LLM`);
      if (cached.analysis?.is_transit_alert && !isExpiredResolvedAlert(cached.analysis)) {
        const normalizedCached = expandAndNormalizeAnalysis(cached.analysis, item);
        const enrichedCached = gtfsIndex
          ? enrichAlertWithGtfs(sanitizeAnalysisText(normalizedCached), gtfsIndex)
          : sanitizeAnalysisText(normalizedCached);
        acceptedAlerts.push({
          id: item.id,
          source_title: item.title,
          link: item.link,
          published_at: item.pubDate,
          ...enrichedCached,
        });
      }
      continue;
    }

    stats.toLlm++;
    if (DRY_RUN) {
      const meta = [
        item.sourceLines?.length ? `linie=[${item.sourceLines.join(',')}]` : '',
        item.validFromHint ? `od=${item.validFromHint.slice(0, 10)}` : '',
        item.validToHint ? `do=${item.validToHint.slice(0, 10)}` : '',
        `len=${(item.fullContent || '').length}`,
      ]
        .filter(Boolean)
        .join(' ');
      console.log(`    [DRY-RUN -> LLM] hash=${contentHash} ${meta}`);
      const preview = (item.fullContent || item.content || '').replace(/\s+/g, ' ').trim().slice(0, 320);
      console.log(`      TREŚĆ: ${preview}`);
      continue;
    }

    try {
      const gtfsCtx = {
        ...buildGtfsPromptContext(item, gtfsIndex),
        gtfsIndex,
      };
      const outcome = await analyzeWithLlm(item, city, gtfsCtx);
      if (outcome.rejectedReason) {
        console.log(`    [ODRZUCONY]: ${outcome.rejectedReason}`);
        continue;
      }

      const { analysis, modelUsed, durationMs } = outcome;

      cache.entries[item.id] = {
        city,
        contentHash,
        firstSeen: cached?.firstSeen || new Date().toISOString(),
        lastUpdated: new Date().toISOString(),
        item: {
          id: item.id,
          title: item.title,
          link: item.link,
          pubDate: item.pubDate,
        },
        analysis,
      };

      if (!analysis.is_transit_alert) {
        console.log(`    [ODRZUCONY PRZEZ MODEL ${modelUsed}]: ${analysis.glance?.problem || 'Nie dotyczy zbiorkomu'}`);
      } else if (isExpiredResolvedAlert(analysis)) {
        console.log(`    [POMINIĘTY WYGASŁY]: ${analysis.headline}`);
      } else {
        const badge = analysis.is_resolved
          ? '[ZAKOŃCZONE]'
          : analysis.is_emergency
            ? '[AWARIA W TOKU]'
            : '[PLANOWANE]';
        console.log(`    [NOWY ALERT ${badge}] ${analysis.headline} (${modelUsed}, ${durationMs}ms)`);
        acceptedAlerts.push({
          id: item.id,
          source_title: item.title,
          link: item.link,
          published_at: item.pubDate,
          ...analysis,
        });
      }
    } catch (err) {
      console.error(`    [!] Błąd analizy:`, err.message);
    }
  }

  console.log(
    `Podsumowanie ${city.toUpperCase()}: wygasłe=${stats.skippedExpired}, odrzucone=${stats.skippedJunk}, 0-LLM=${stats.zeroTokenParsed}, cache=${stats.cacheHits}, do_LLM=${stats.toLlm}`,
  );
  if (!DRY_RUN) {
    writeDisruptions(city, acceptedAlerts);
  }
  return acceptedAlerts;
}

async function main() {
  console.log(`=== Kilometr: Agregator i Silnik Topologii Utrudnień ===`);
  console.log(
    `Model: ${LLM_PLAN.provider}/${LLM_PLAN.model} (adaptacyjny effort: ${LLM_PLAN.fastEffort}/${LLM_PLAN.deepEffort}) | Limit: ${LIMIT}`,
  );
  if (LLM_PLAN.fallback) {
    console.log(`Fallback: ${LLM_PLAN.fallback.provider}/${LLM_PLAN.fallback.model}`);
  }

  const cache = loadCache();
  const cachedCount = Object.keys(cache.entries).length;
  console.log(`Załadowano cache lokalny: ${cachedCount} wpisów.`);

  const requestedCities =
    CITY_ARG === 'all'
      ? SUPPORTED_CITIES
      : CITY_ARG.split(',').map((city) => city.trim()).filter(Boolean);
  const targetCities = requestedCities.filter((city) => {
    if (SUPPORTED_CITIES.includes(city)) return true;
    console.warn(`[!] Pomijam nieobsługiwane miasto: ${city}`);
    return false;
  });
  if (targetCities.length === 0) {
    console.error('Brak obsługiwanych miast do przetworzenia.');
    process.exit(1);
  }
  console.log(`Miasta: ${targetCities.join(', ')}`);

  const needsLlm = targetCities.some((city) => city !== 'warszawa');
  if (needsLlm && LLM_TARGETS.length === 0 && !DRY_RUN) {
    console.error(`\n[!] Brak klucza OPENCODE_API_KEY i DEEPSEEK_API_KEY.`);
    process.exit(1);
  }

  let totalAccepted = 0;
  let failedCities = 0;
  for (const city of targetCities) {
    const alerts = await processCity(city, LIMIT, cache);
    if (alerts === null) {
      failedCities++;
      continue;
    }
    totalAccepted += alerts.length;
  }

  if (failedCities > 0) {
    console.warn(`[!] Bez świeżego feedu: ${failedCities}/${targetCities.length} miast, poprzednie pliki zostały w R2.`);
    if (failedCities === targetCities.length) {
      process.exitCode = 1;
    }
  }

  if (!DRY_RUN) {
    saveCache(cache);
    console.log(`\nZaktualizowano stan cache (${Object.keys(cache.entries).length} wpisów).`);
  }

  console.log(`\nZakończono. Łącznie aktywnych/niedawnych alertów: ${totalAccepted}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Błąd krytyczny:', err);
    process.exit(1);
  });
}
