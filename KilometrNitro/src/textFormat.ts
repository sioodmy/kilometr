const ACRONYMS = new Map<string, string>([
  ['PKP', 'PKP'],
  ['PWR', 'PWr'],
  ['SKM', 'SKM'],
  ['MPK', 'MPK'],
  ['NFM', 'NFM'],
  ['GZM', 'GZM'],
  ['ZTM', 'ZTM'],
  ['WKD', 'WKD'],
  ['KM', 'KM'],
  ['MZK', 'MZK'],
  ['MKS', 'MKS'],
  ['KMK', 'KMK'],
  ['CH', 'CH'],
  ['II', 'II'],
  ['III', 'III'],
  ['IV', 'IV'],
  ['VI', 'VI'],
  ['VII', 'VII'],
  ['VIII', 'VIII'],
  ['IX', 'IX'],
  ['XI', 'XI'],
  ['XII', 'XII'],
  ['PG', 'PG'],
  ['UG', 'UG'],
  ['UJ', 'UJ'],
  ['UW', 'UW'],
  ['A4', 'A4'],
  ['S8', 'S8'],
  ['DW', 'DW'],
]);

const LOWER_PREFIXES = new Set(['pl.', 'al.', 'ul.', 'os.', 'ks.', 'św.', 'gen.', 'im.']);
const LOWER_WORDS = new Set(['nad', 'pod', 'przy', 'w', 'z', 'i', 'na', 'do', 'od', 'po', 'za']);

const UPPER_MAP: Record<string, string> = {
  ą: 'Ą', ć: 'Ć', ę: 'Ę', ł: 'Ł', ń: 'Ń', ó: 'Ó', ś: 'Ś', ź: 'Ź', ż: 'Ż',
  à: 'À', á: 'Á', â: 'Â', ã: 'Ã', ä: 'Ä', å: 'Å', ç: 'Ç', è: 'È', é: 'É',
  ê: 'Ê', ë: 'Ë', ì: 'Ì', í: 'Í', î: 'Î', ï: 'Ï', ñ: 'Ñ', ò: 'Ò', ô: 'Ô',
  õ: 'Õ', ö: 'Ö', ù: 'Ù', ú: 'Ú', û: 'Û', ü: 'Ü', ý: 'Ý', š: 'Š', ž: 'Ž',
  č: 'Č', ř: 'Ř', ě: 'Ě', ů: 'Ů', ď: 'Ď', ť: 'Ť', ň: 'Ň',
};
const LOWER_MAP: Record<string, string> = {};
for (const [lo, up] of Object.entries(UPPER_MAP)) LOWER_MAP[up] = lo;

// W Hermes na Androidzie toLocaleUpperCase('pl-PL') przechodzi przez Java LocaleMatcher.bestFitMatch
// i przy każdej literze alokuje pełną listę ULocale (~200 MB GC/znak w listach przystanków).
function toUpperFast(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      out += String.fromCharCode(code - 32);
    } else if (code < 128) {
      out += text[i];
    } else {
      const ch = text[i];
      out += UPPER_MAP[ch] ?? (ch in LOWER_MAP ? ch : ch.toUpperCase());
    }
  }
  return out;
}

function toLowerFast(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      out += String.fromCharCode(code + 32);
    } else if (code < 128) {
      out += text[i];
    } else {
      const ch = text[i];
      out += LOWER_MAP[ch] ?? (ch in UPPER_MAP ? ch : ch.toLowerCase());
    }
  }
  return out;
}

function isLetterCode(code: number, ch: string): boolean {
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return true;
  if (code < 128) return false;
  return ch in UPPER_MAP || ch in LOWER_MAP || /\p{L}/u.test(ch);
}

function isAllCaps(text: string): boolean {
  let letters = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 97 && code <= 122) return false;
    if (code >= 65 && code <= 90) {
      letters += 1;
      continue;
    }
    if (code < 128) continue;
    const ch = text[i];
    if (ch in UPPER_MAP) return false;
    if (ch in LOWER_MAP) {
      letters += 1;
      continue;
    }
    if (isLetterCode(code, ch)) {
      if (ch !== ch.toUpperCase()) return false;
      letters += 1;
    }
  }
  return letters >= 3;
}

function titleToken(token: string, index: number): string {
  const match = token.match(/^([^\p{L}\p{N}]*)([\p{L}\p{N}.]+)([^\p{L}\p{N}]*)$/u);
  if (!match) return token;
  const [, lead, core, tail] = match;
  const upper = toUpperFast(core);
  const lower = toLowerFast(core);

  const acronym = ACRONYMS.get(upper);
  if (acronym) return `${lead}${acronym}${tail}`;
  if (LOWER_PREFIXES.has(lower)) return `${lead}${lower}${tail}`;
  if (index > 0 && LOWER_WORDS.has(lower)) return `${lead}${lower}${tail}`;
  if (core.length === 1 && isLetterCode(core.charCodeAt(0), core)) return `${lead}${upper}${tail}`;

  const first = toUpperFast(lower.charAt(0));
  return `${lead}${first}${lower.slice(1)}${tail}`;
}

const FORMAT_CACHE_MAX = 512;
const formatCache = new Map<string, string>();

/** Normalizuje nazwy przystanków z GTFS pisane wielkimi literami do czytelnego Title Case. */
export function formatStopTitle(raw: string): string {
  const cached = formatCache.get(raw);
  if (cached !== undefined) return cached;
  const trimmed = raw.trim();
  let formatted = trimmed;
  if (trimmed && isAllCaps(trimmed)) {
    let tokenIndex = 0;
    formatted = trimmed.replace(/[^\s/\-()]+/g, (token) => {
      const out = titleToken(token, tokenIndex);
      tokenIndex += 1;
      return out;
    });
  }
  if (formatCache.size >= FORMAT_CACHE_MAX) {
    const oldest = formatCache.keys().next().value;
    if (oldest !== undefined) formatCache.delete(oldest);
  }
  formatCache.set(raw, formatted);
  return formatted;
}
