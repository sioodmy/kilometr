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

function isAllCaps(text: string): boolean {
  const letters = text.match(/\p{L}/gu);
  if (!letters || letters.length < 3) return false;
  const upperCount = letters.filter((ch) => ch === ch.toLocaleUpperCase('pl-PL')).length;
  return upperCount === letters.length;
}

function titleToken(token: string, index: number): string {
  const match = token.match(/^([^\p{L}\p{N}]*)([\p{L}\p{N}.]+)([^\p{L}\p{N}]*)$/u);
  if (!match) return token;
  const [, lead, core, tail] = match;
  const upper = core.toLocaleUpperCase('pl-PL');
  const lower = core.toLocaleLowerCase('pl-PL');

  const acronym = ACRONYMS.get(upper);
  if (acronym) return `${lead}${acronym}${tail}`;
  if (LOWER_PREFIXES.has(lower)) return `${lead}${lower}${tail}`;
  if (index > 0 && LOWER_WORDS.has(lower)) return `${lead}${lower}${tail}`;
  if (core.length === 1 && /^\p{L}$/u.test(core)) return `${lead}${upper}${tail}`;

  const first = lower.charAt(0).toLocaleUpperCase('pl-PL');
  return `${lead}${first}${lower.slice(1)}${tail}`;
}

/** Normalizuje nazwy przystanków z GTFS pisane wielkimi literami do czytelnego Title Case. */
export function formatStopTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !isAllCaps(trimmed)) return trimmed;
  let tokenIndex = 0;
  return trimmed.replace(/[^\s/\-()]+/g, (token) => {
    const out = titleToken(token, tokenIndex);
    tokenIndex += 1;
    return out;
  });
}
