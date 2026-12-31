/**
 * Gramatyka nawigacyjna po polsku dla głosowych wskazówek rowerowych (Wilga TTS, głos Marta).
 * Zapewnia naturalną odmianę nazw ulic, alei, placów, mostów, rond, rzek i punktów orientacyjnych
 * oraz filtrowanie mało czytelnych POI.
 */

import type { BikeLandmarkPoi, LandmarkRelation, LandmarkSide } from './types';
import {
  inflectStopName,
  isBareBikeSystemName,
  lookupInflectedPoi,
} from './polishInflection';

export { inflectStopName, isBareBikeSystemName };

const GARBAGE_STREET_RE =
  /^(?:bez\s+nazwy|trasa\s+bez\s+nazwy|n\/a|droga\s+wewnętrzna|dojazd|parking|ścieżka|chodnik)$/i;

const GARBAGE_POI_RE =
  /(?:paczkomat|inpost|orlen\s+paczka|dpd\s+pickup|dhl\s+pop|allegro\s+one|atm\b|bankomat|wpłatomat|euronet|planet\s+cash|toaleta|wc\b|public\s+toilet|parking|stacja\s+ładowania|ev\s+charger|ładowarka|e\.on\s+drive|greenway|orlen\s+charge|elocity|ionity|powerdot|supercharger|charge\b|bike\s+rental|wypożyczalnia\s+rowerów|veturilo|metrorower|wrm\b|nextbike|mevo|rower\s+miejski|wejście|winda|schody|przystanek\s+rowerowy|ławeczk|fontanna\s+z\s+wodą|poidełko|biuro\s+rachunkowe|kancelaria|gabinet|notariusz|komornik|ubezpieczenia|kantor|lombard|punkt\s+ksero|ksero|dorabianie\s+kluczy|szewc|krawiec|fryzjer|barber|salon\s+urody|paznokcie|solarium|pieczywo|piekarni|cukierni|wędlin|mięsn|warzyw|owoc|warzywniak|alkohol|monopolow|sklep\s+spożywcz|spożywcz|kiosk|lodziarni|kebab|pizzeri|lumpeks|second\s+hand|odzież|obuwie|kwiaciarni|kwiaty|weterynar|stomatolog|dentyst|optyk|komis|wulkanizac|myjni|warsztat|pralni|bukmacher|salon\s+gier|tatuaż|lotto\b|\bsts\b|\bfortuna\b|\s\d{2}$)/i;

const GENERIC_EXACT_POI_RE =
  /^(?:sklep|market|supermarket|delikatesy|bar|bistro|pub|kawiarnia|restauracja|pieczywo|piekarnia|cukiernia|apteka|poczta|bank|hotel|parking|szkoła|przedszkole|żłobek|kościół|park|skwer|plac|hala|centrum|galeria|dworzec|stacja|stacja\s+paliw|paliwo|kino|teatr|muzeum|przystanek|abc|groszek|odido|freshmarket)$/i;

const GENERIC_CATEGORY_NOISE_RE =
  /^(?:sklep|market|supermarket|delikatesy|hala|centrum|galeria|stacja|stacja\s+paliw|paliwo|kino|teatr|hotel|parking)$/i;

const FEMININE_SAINT_NAMES_RE =
  /^(?:jadwigi|anny|katarzyny|barbary|agnieszki|gertrudy|marii|elżbiety|zofii|heleny|doroty|teresy|klary|magdaleny|kingi|anieli|rozalii|małgorzaty|urszuli|moniki|ewy|weroniki|franciszki|celiny|łucji|ryty|joanny|pauliny|karoliny|marty|brygidy)\b/i;

const MACHINE_CODE_RE = /\b[A-Z]{2,4}\d{2,5}[A-Z]?\b/;

const KEEP_UNCHANGED_STREET_WORDS = new Set([
  'abrahama', 'andersa', 'armii', 'asnyka', 'bema', 'bohaterów', 'boranta', 'chopina',
  'dietla', 'dwernickiego', 'fieldorfa', 'fredry', 'gagarina', 'grottgera', 'hallera',
  'herberta', 'jana', 'kard', 'korfantego', 'kościuszki', 'królowej', 'lubicz', 'maja',
  'mickiewicza', 'niepodległości', 'norwida', 'obrońców', 'piłsudskiego', 'plater',
  'pokoju', 'powstańców', 'prusa', 'reja', 'roosevelta', 'sienkiewicza', 'skorupki',
  'słowackiego', 'sobieskiego', 'solidarności', 'staszica', 'stawki', 'szucha', 'tamka',
  'traugutta', 'tuwima', 'waryńskiego', 'westerplatte', 'wilsona', 'witosa', 'wojska',
  'wolności', 'woronicza', 'wyzwolenia', 'zgoda', 'zwycięstwa', 'zwycięzców',
]);

const GENITIVE_ENDINGS_RE =
  /(?:ego|ej|ów|ow|maja|listopada|stycznia|lutego|marca|kwietnia|czerwca|lipca|sierpnia|września|października|grudnia|solidarności|wolności|niepodległości|zwycięstwa|pokoju|przyjaźni|konstytucji|powstania|wojska|armii|narodu|pracy|bohaterów|obrońców|powstańców|żołnierzy|strzelców|ułanów|pułku|brygady)$/i;

const KNOWN_FEMININE_ADJ = new Set([
  'biała', 'boczna', 'bracka', 'brukowa', 'cicha', 'ciepła', 'chłodna', 'chmielna',
  'czarna', 'czerwona', 'czysta', 'długa', 'dobra', 'dolna', 'dzika', 'głęboka', 'główna',
  'górna', 'graniczna', 'hoża', 'jasna', 'kamienna', 'krótka', 'krucza', 'krzywa', 'leśna',
  'mała', 'młodzieńcza', 'niska', 'nowa', 'odkryta', 'okrężna', 'orla', 'pawia', 'piękna',
  'piwna', 'pogodna', 'polna', 'północna', 'południowa', 'poprzeczna', 'prosta', 'rolna',
  'różana', 'rybna', 'rzeczna', 'skrajna', 'skośna', 'ślężna', 'słoneczna', 'sokola',
  'spokojna', 'średnia', 'środkowa', 'stara', 'starowiślna', 'sucha', 'szeroka', 'twarda',
  'wąska', 'wielka', 'wilcza', 'wodna', 'wschodnia', 'wspólna', 'wysoka', 'zachodnia',
  'zajęcza', 'zawiła', 'żelazna', 'zielona', 'zimna', 'złota', 'żurawia',
]);

const FEMININE_ADJ_SUFFIX_RE =
  /(?:ska|cka|zka|owa|ewa|ana|nicza|ista|ysta|alna|elna|olna|ulna|arna|erna|orna|urna|iczna|yczna|eczna|oczna|ienna|anna|enna|inna|onna|unna|ejna|ijna|yjna|ajna|ojna|ujna|owna|ewna|ywna|iwna|awna|żna|źna|śna|ćna|ślna|bna|dna|gna|kna|lna|mna|pna|rna|sna|tna|wna|zna|dzka|czka|szka|żka|lska|rska|nska|mska|wska|ńcza|rcza|wcza|ższa|ęża|ąża|oża)$/;

const FEMININE_NOUN_EXCEPTIONS = new Set([
  'wisła', 'odra', 'warta', 'nysa', 'bystrzyca', 'widawa', 'oława', 'ślęza', 'rudawa',
  'wilga', 'rawa', 'kłodnica', 'brynica', 'przemsza', 'arena', 'korona', 'wola', 'praga',
  'ochota', 'wesoła', 'stolica', 'granica', 'winnica', 'kuźnica', 'leśnica', 'świdnica',
  'warszawa', 'polska', 'góra', 'dolina', 'rzeka', 'łąka', 'aleja', 'szosa', 'droga',
  'pętla', 'stacja', 'hala', 'poczta', 'szkoła', 'katedra', 'brama', 'fosa', 'grobla',
  'wyspa', 'polana', 'dębina', 'brzezina', 'olszyna', 'kalina', 'malina', 'kotlina',
]);

function expandPolishAbbreviationsForSpeech(raw: string): string {
  return raw
    .replace(/\bJana Pawła II\b/gi, 'Jana Pawła Drugiego')
    .replace(/\bJana III\b/gi, 'Jana Trzeciego')
    .replace(/\bKazimierza III\b/gi, 'Kazimierza Trzeciego')
    .replace(/\bZygmunta III\b/gi, 'Zygmunta Trzeciego')
    .replace(/\bWładysława IV\b/gi, 'Władysława Czwartego')
    .replace(/\bStanisława Augusta\b/gi, 'Stanisława Augusta')
    .replace(/\b3\s+Maja\b/gi, 'Trzeciego Maja')
    .replace(/\b1\s+Maja\b/gi, 'Pierwszego Maja')
    .replace(/\b11\s+Listopada\b/gi, 'Jedenastego Listopada')
    .replace(/\b29\s+Listopada\b/gi, 'Dwudziestego Dziewiątego Listopada')
    .replace(/(^|[\s,(])św\.\s+([A-ZĄĆĘŁŃÓŚŹŻa-ząćęłńóśźż]+)/gi, (_m, lead: string, next: string) =>
      `${lead}${FEMININE_SAINT_NAMES_RE.test(next) ? 'świętej' : 'świętego'} ${next}`,
    )
    .replace(/\bgen\.\s+/gi, 'generała ')
    .replace(/\bks\.\s+/gi, 'księdza ')
    .replace(/\bpłk\.\s+/gi, 'pułkownika ')
    .replace(/\bmjr\.\s+/gi, 'majora ')
    .replace(/\bkpt\.\s+/gi, 'kapitana ')
    .replace(/\bprof\.\s+/gi, 'profesora ')
    .replace(/\bdr\.\s+/gi, 'doktora ')
    .replace(/\bkard\.\s+/gi, 'kardynała ')
    .replace(/\babp\.\s+/gi, 'arcybiskupa ')
    .replace(/\bbp\.\s+/gi, 'biskupa ')
    .replace(/\bim\.\s+/gi, 'imienia ')
    .replace(/\bpl\.\s+/gi, 'plac ')
    .replace(/\bos\.\s+/gi, 'osiedle ')
    .replace(/\bwyb\.\s+/gi, 'wybrzeże ')
    .replace(/\bAl\.\s+/g, 'Aleja ')
    .replace(/\bal\.\s+/gi, 'aleja ')
    .replace(/\bul\.\s+/gi, 'ulica ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Czyści dowolny tekst zewnętrzny (np. nazwę przystanku lub stopHint) pod naturalny odczyt TTS. */
export function sanitizeSpeechText(raw?: string | null): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/#/g, 'numer ')
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/\s+-\s+/g, ', ')
    .replace(/(^|[\s,(])(przy|obok|koło|do|z|ze|od|wzdłuż)\s+ul\.\s+/gi, '$1$2 ulicy ')
    .replace(/(^|[\s,(])(przy|obok|koło|do|z|ze|od|wzdłuż)\s+al\.\s+/gi, '$1$2 alei ')
    .replace(/(^|[\s,(])(przy|obok|koło|na)\s+pl\.\s+/gi, (_m, lead: string, prep: string) =>
      `${lead}${prep} ${prep.toLowerCase() === 'na' ? 'plac' : 'placu'} `,
    )
    .replace(/(^|[\s,(])(w|na)\s+ul\.\s+/gi, '$1$2 ulicę ')
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/^[,.\s]+|,\s*$/g, '')
    .trim();
  if (!cleaned) return '';
  return expandPolishAbbreviationsForSpeech(cleaned);
}

function isFeminineAdjectiveWord(word: string): boolean {
  const lower = word.toLowerCase();
  if (KEEP_UNCHANGED_STREET_WORDS.has(lower)) return false;
  if (GENITIVE_ENDINGS_RE.test(lower)) return false;
  if (FEMININE_NOUN_EXCEPTIONS.has(lower)) return false;
  return KNOWN_FEMININE_ADJ.has(lower) || FEMININE_ADJ_SUFFIX_RE.test(lower);
}

function declineFemAdj(word: string, target: 'acc' | 'gen'): string {
  if (!isFeminineAdjectiveWord(word)) return word;
  if (target === 'acc') {
    return /a$/i.test(word) ? `${word.slice(0, -1)}ą` : word;
  }
  if (/[kg]a$/i.test(word)) return `${word.slice(0, -1)}iej`;
  if (/ia$/i.test(word)) return `${word.slice(0, -1)}ej`;
  if (/a$/i.test(word)) return `${word.slice(0, -1)}ej`;
  return word;
}

function declineMascAdjLoc(word: string): string {
  const lower = word.toLowerCase();
  if (KEEP_UNCHANGED_STREET_WORDS.has(lower) || GENITIVE_ENDINGS_RE.test(lower)) return word;
  if (/(?:ski|cki|zki|dzki|ński|wski|lski|rski|mski|ecki|icki|ycki|acki|ni)$/.test(lower)) {
    return `${word}m`;
  }
  if (/(?:ny|wy|ly|ry|ty|dy|by|my|py|sy|zy|cy|czy|szy|ży|owy|ewy|iwy|ły)$/.test(lower)) {
    return `${word}m`;
  }
  return word;
}

function declineMascAdjGen(word: string): string {
  const lower = word.toLowerCase();
  if (KEEP_UNCHANGED_STREET_WORDS.has(lower) || GENITIVE_ENDINGS_RE.test(lower)) return word;
  if (/(?:ski|cki|zki|dzki|ński|wski|lski|rski|mski|ecki|icki|ycki|acki|ni)$/.test(lower)) {
    return `${word}ego`;
  }
  if (/(?:ny|wy|ly|ry|ty|dy|by|my|py|sy|zy|cy|czy|szy|ży|owy|ewy|iwy|ły)$/.test(lower)) {
    return `${word.slice(0, -1)}ego`;
  }
  return word;
}

function declinePluralAdjGen(word: string): string {
  const lower = word.toLowerCase();
  if (/(?:skie|ckie|zkie|dzkie|ńskie|wskie)$/.test(lower)) return `${word.slice(0, -1)}ch`;
  if (/(?:ne|we|le|re|te|de|be|me|pe|se|ze|ce|cze|sze|że)$/.test(lower)) {
    return `${word.slice(0, -1)}ych`;
  }
  return word;
}

function declinePluralAdjInst(word: string): string {
  const lower = word.toLowerCase();
  if (/(?:skie|ckie|zkie|dzkie|ńskie|wskie)$/.test(lower)) return `${word.slice(0, -1)}mi`;
  if (/(?:ne|we|le|re|te|de|be|me|pe|se|ze|ce|cze|sze|że)$/.test(lower)) {
    return `${word.slice(0, -1)}ymi`;
  }
  return word;
}

/** Odmienia przymiotnik nazwy parku lub dworca (także przed skrótem typu PKP/PKS). */
function declineMascNameTail(tail: string, target: 'inst' | 'gen'): string {
  const words = tail.trim().split(/\s+/);
  if (words.length === 1) {
    return target === 'inst' ? declineMascAdjLoc(words[0]) : declineMascAdjGen(words[0]);
  }
  if (words.length === 2 && /^(?:pkp|pks|mpk|skm|wkd)$/i.test(words[1])) {
    const first = target === 'inst' ? declineMascAdjLoc(words[0]) : declineMascAdjGen(words[0]);
    return `${first} ${words[1]}`;
  }
  return tail;
}

/** Usuwa techniczne kody numeryczne stacji rowerów miejskich (np. "Metrorower #27458" -> "Metrorower"). */
export function cleanStationNameForSpeech(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  let s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  // Wytnij prefiks marki (z opcjonalnym kodem miasta) lub sam numer, jeśli dalej jest nazwa lokalizacji.
  const separated = s.match(
    /^(?:(?:wrm|veturilo|metrorower|mevo|nextbike|lrm|rowelo)(?:\s+[A-Z]{2,4})?\s*)?#?\d{2,6}\s*[-\u2013\u2014:,/]\s*(.+)$/i,
  );
  if (separated?.[1]) {
    s = separated[1].trim();
  }
  s = s
    .replace(/\s*\(\s*#?\d{2,6}\s*\)/g, '')
    .replace(/\s*#\s*\d+\b/g, '')
    .replace(/\b(?:nr|numer)\.?\s*\d{3,6}\b/gi, '')
    .replace(/\b\d{4,6}\b/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s*[-\u2013\u2014]\s*/g, ', ')
    .replace(/^[\s,/\u2013\u2014-]+|[\s,/\u2013\u2014-]+$/g, '')
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return undefined;
  return expandPolishAbbreviationsForSpeech(s);
}

export function cleanStreetName(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 2 || GARBAGE_STREET_RE.test(cleaned)) return undefined;
  return cleaned;
}

type StreetPrefixKind =
  | 'ulica'
  | 'aleja'
  | 'aleje'
  | 'plac'
  | 'most'
  | 'rondo'
  | 'skwer'
  | 'bulwar'
  | 'wybrzeze'
  | 'rynek'
  | 'trakt'
  | 'szosa'
  | 'podwale'
  | 'przejscie'
  | 'bare';

interface ParsedStreet {
  kind: StreetPrefixKind;
  core: string;
}

function parseStreetName(raw: string): ParsedStreet {
  const expanded = expandPolishAbbreviationsForSpeech(raw);
  const lower = expanded.toLowerCase();

  if (/^aleje\s+/.test(lower)) return { kind: 'aleje', core: expanded.slice(6).trim() };
  if (/^aleja\s+/.test(lower)) {
    const core = expanded.slice(6).trim();
    if (/^(?:jerozolimskie|ujazdowskie|trzech\s+wieszczów|słowackiego\s+i)/i.test(core)) {
      return { kind: 'aleje', core };
    }
    return { kind: 'aleja', core };
  }
  if (/^ulica\s+/.test(lower)) {
    const core = expanded.slice(6).trim();
    const coreLower = core.toLowerCase();
    if (/^podwale(?:\s|$)/.test(coreLower)) return { kind: 'podwale', core };
    if (/^rynek(?:\s|$)/.test(coreLower)) return { kind: 'rynek', core };
    return { kind: 'ulica', core };
  }
  if (/^plac\s+/.test(lower)) return { kind: 'plac', core: expanded.slice(5).trim() };
  if (/^most\s+/.test(lower)) return { kind: 'most', core: expanded.slice(5).trim() };
  if (/^kładka\s+/.test(lower)) return { kind: 'most', core: expanded.trim() };
  if (/^rondo\s+/.test(lower)) return { kind: 'rondo', core: expanded.slice(6).trim() };
  if (/^skwer\s+/.test(lower)) return { kind: 'skwer', core: expanded.slice(6).trim() };
  if (/^bulwar\s+/.test(lower)) return { kind: 'bulwar', core: expanded.slice(7).trim() };
  if (/^bulwary\s+/.test(lower)) return { kind: 'bulwar', core: expanded.trim() };
  if (/^wybrzeże\s+/.test(lower)) return { kind: 'wybrzeze', core: expanded.slice(9).trim() };
  if (/^rynek(?:\s|$)/.test(lower)) return { kind: 'rynek', core: expanded };
  if (/^trakt\s+/.test(lower)) return { kind: 'trakt', core: expanded.slice(6).trim() };
  if (/^szosa\s+/.test(lower)) return { kind: 'szosa', core: expanded.slice(6).trim() };
  if (/^podwale(?:\s|$)/.test(lower)) return { kind: 'podwale', core: expanded };
  if (/^przejście\s+/.test(lower)) return { kind: 'przejscie', core: expanded };
  return { kind: 'bare', core: expanded };
}

function declineCoreWords(core: string, target: 'acc' | 'gen'): string {
  const exactGen: Record<string, string> = {
    'nowy świat': 'Nowego Światu',
    'krakowskie przedmieście': 'Krakowskiego Przedmieścia',
    'stare miasto': 'Starego Miasta',
    'podwale': 'Podwala',
    'rynek': 'Rynku',
  };
  const exactAcc: Record<string, string> = {
    'nowy świat': 'Nowy Świat',
    'krakowskie przedmieście': 'Krakowskie Przedmieście',
    'stare miasto': 'Stare Miasto',
    'podwale': 'Podwale',
    'rynek': 'Rynek',
  };
  const key = core.toLowerCase();
  if (target === 'gen' && exactGen[key]) return exactGen[key];
  if (target === 'acc' && exactAcc[key]) return exactAcc[key];

  const words = core.split(/\s+/);
  if (words.length === 1) {
    return declineFemAdj(words[0], target);
  }
  if (words.length === 2 && isFeminineAdjectiveWord(words[0]) && isFeminineAdjectiveWord(words[1])) {
    return `${declineFemAdj(words[0], target)} ${declineFemAdj(words[1], target)}`;
  }
  if (isFeminineAdjectiveWord(words[words.length - 1]) && !GENITIVE_ENDINGS_RE.test(words[0].toLowerCase())) {
    const first = isFeminineAdjectiveWord(words[0]) ? declineFemAdj(words[0], target) : words[0];
    const last = declineFemAdj(words[words.length - 1], target);
    return [first, ...words.slice(1, -1), last].join(' ');
  }
  return core;
}

function declineKladkaAcc(name: string): string {
  return name.replace(/^(kładk)a\b/i, '$1ę');
}

function declinePodwale(core: string, target: 'gen' | 'inst'): string {
  const rest = core.replace(/^podwale\s*/i, '').trim();
  if (!rest) return target === 'gen' ? 'Podwala' : 'Podwalem';
  const words = rest.split(/\s+/);
  let tail = rest;
  if (words.length === 1) {
    const w = words[0];
    const lower = w.toLowerCase();
    if (/(?:skie|ckie|zkie|dzkie|ńskie|wskie)$/.test(lower)) {
      tail = target === 'gen' ? `${w.slice(0, -1)}ego` : `${w.slice(0, -1)}m`;
    } else if (/(?:ne|we|le|re|te|de|be|me|pe|se|ze|ce|cze|sze|że)$/.test(lower)) {
      tail = target === 'gen' ? `${w.slice(0, -1)}ego` : `${w.slice(0, -1)}ym`;
    } else {
      tail = declineMascNameTail(w, target);
    }
  }
  return `${target === 'gen' ? 'Podwala' : 'Podwalem'} ${tail}`;
}

function declineBulwaryGen(name: string): string {
  const rest = name.replace(/^bulwary\s*/i, '').trim();
  if (!rest) return 'Bulwarów';
  const words = rest.split(/\s+/);
  const decl = words.length === 1 ? declinePluralAdjGen(words[0]) : rest;
  return `Bulwarów ${decl}`;
}

/**
 * Zwraca frazę wjazdu w ulicę, np.:
 * "w ulicę Świdnicką", "w aleję Korfantego", "w Aleje Jerozolimskie", "na plac Grunwaldzki", "na most Grunwaldzki".
 */
export function formatTurnIntoStreet(raw?: string | null): string | undefined {
  const cleaned = cleanStreetName(raw);
  if (!cleaned) return undefined;
  const parsed = parseStreetName(cleaned);
  switch (parsed.kind) {
    case 'aleje':
      return `w Aleje ${parsed.core}`;
    case 'aleja':
      return `w aleję ${declineCoreWords(parsed.core, 'acc')}`;
    case 'plac':
      return `na plac ${parsed.core}`;
    case 'most':
      return /^kładka/i.test(parsed.core) ? `na ${declineKladkaAcc(parsed.core)}` : `na most ${parsed.core}`;
    case 'rondo':
      return `na rondo ${parsed.core}`;
    case 'skwer':
      return `na skwer ${parsed.core}`;
    case 'bulwar':
      return /^bulwary/i.test(parsed.core) ? `na ${parsed.core}` : `na bulwar ${parsed.core}`;
    case 'wybrzeze':
      return `na wybrzeże ${parsed.core}`;
    case 'rynek':
      return `na ${parsed.core}`;
    case 'trakt':
      return `w trakt ${parsed.core}`;
    case 'szosa':
      return `w szosę ${declineCoreWords(parsed.core, 'acc')}`;
    case 'podwale':
      return `w ${parsed.core}`;
    case 'przejscie':
      return `w ${parsed.core}`;
    case 'ulica':
    case 'bare': {
      const low = parsed.core.toLowerCase();
      if (low === 'nowy świat' || low === 'krakowskie przedmieście') {
        return `w ${parsed.core}`;
      }
      return `w ulicę ${declineCoreWords(parsed.core, 'acc')}`;
    }
  }
}

/**
 * Zwraca frazę jazdy wzdłuż ulicy, np.:
 * "wzdłuż ulicy Marszałkowskiej", "wzdłuż alei Korfantego", "wzdłuż Alei Jerozolimskich", "przez plac Grunwaldzki".
 */
export function formatAlongStreet(raw?: string | null): string | undefined {
  const cleaned = cleanStreetName(raw);
  if (!cleaned) return undefined;
  const parsed = parseStreetName(cleaned);
  switch (parsed.kind) {
    case 'aleje': {
      const words = parsed.core.split(/\s+/);
      const decl = words.length === 1 ? declinePluralAdjGen(words[0]) : parsed.core;
      return `wzdłuż Alei ${decl}`;
    }
    case 'aleja':
      return `wzdłuż alei ${declineCoreWords(parsed.core, 'gen')}`;
    case 'plac':
      return `przez plac ${parsed.core}`;
    case 'most':
      return /^kładka/i.test(parsed.core) ? `przez ${declineKladkaAcc(parsed.core)}` : `przez most ${parsed.core}`;
    case 'rondo':
      return `przez rondo ${parsed.core}`;
    case 'bulwar':
      return /^bulwary/i.test(parsed.core) ? `wzdłuż ${declineBulwaryGen(parsed.core)}` : `wzdłuż bulwaru ${parsed.core}`;
    case 'wybrzeze':
      return `wzdłuż wybrzeża ${parsed.core}`;
    case 'rynek':
      return `przez ${parsed.core}`;
    case 'podwale':
      return `wzdłuż ${declinePodwale(parsed.core, 'gen')}`;
    case 'przejscie':
      return `przez ${parsed.core}`;
    case 'szosa':
      return `wzdłuż szosy ${declineCoreWords(parsed.core, 'gen')}`;
    case 'trakt':
      return `wzdłuż traktu ${parsed.core}`;
    case 'skwer':
      return `obok skweru ${parsed.core}`;
    case 'ulica':
    case 'bare': {
      const low = parsed.core.toLowerCase();
      if (low === 'nowy świat') return 'wzdłuż Nowego Światu';
      if (low === 'krakowskie przedmieście') return 'wzdłuż Krakowskiego Przedmieścia';
      return `wzdłuż ulicy ${declineCoreWords(parsed.core, 'gen')}`;
    }
  }
}

/**
 * Naturalna, krótsza forma wjazdu w ulicę przymiotnikową (np. "w Świdnicką", "w Marszałkowską"),
 * a dla pozostałych pełna forma z "formatTurnIntoStreet" (np. "w aleję Korfantego", "w ulicę Królowej Jadwigi").
 */
export function formatTurnIntoStreetNatural(raw?: string | null, compact = false): string | undefined {
  if (!compact) return formatTurnIntoStreet(raw);
  const cleaned = cleanStreetName(raw);
  if (!cleaned) return undefined;
  const parsed = parseStreetName(cleaned);
  if (parsed.kind === 'ulica' || parsed.kind === 'bare') {
    const words = parsed.core.split(/\s+/);
    if (words.length === 1 && isFeminineAdjectiveWord(words[0])) {
      return `w ${declineFemAdj(words[0], 'acc')}`;
    }
  }
  return formatTurnIntoStreet(raw);
}

/**
 * Naturalna forma jazdy/marszu ulicą w narzędniku:
 * "ulicą Świdnicką", "aleją Korfantego", "Alejami Jerozolimskimi", "Nowym Światem", "przez plac Grunwaldzki".
 */
export function formatViaStreet(raw?: string | null): string | undefined {
  const cleaned = cleanStreetName(raw);
  if (!cleaned) return undefined;
  const parsed = parseStreetName(cleaned);
  switch (parsed.kind) {
    case 'aleje': {
      const words = parsed.core.split(/\s+/);
      const decl = words.length === 1 ? declinePluralAdjInst(words[0]) : parsed.core;
      return `Alejami ${decl}`;
    }
    case 'aleja':
      return `aleją ${declineCoreWords(parsed.core, 'acc')}`;
    case 'plac':
      return `przez plac ${parsed.core}`;
    case 'most':
      return /^kładka/i.test(parsed.core) ? `przez ${declineKladkaAcc(parsed.core)}` : `przez most ${parsed.core}`;
    case 'rondo':
      return `przez rondo ${parsed.core}`;
    case 'bulwar':
      return /^bulwary/i.test(parsed.core) ? `przez ${parsed.core}` : `bulwarem ${parsed.core}`;
    case 'wybrzeze':
      return `wybrzeżem ${parsed.core}`;
    case 'rynek':
      return `przez ${parsed.core}`;
    case 'podwale':
      return declinePodwale(parsed.core, 'inst');
    case 'przejscie':
      return `przez ${parsed.core}`;
    case 'szosa':
      return `szosą ${declineCoreWords(parsed.core, 'acc')}`;
    case 'trakt':
      return `traktem ${parsed.core}`;
    case 'skwer':
      return `obok skweru ${parsed.core}`;
    case 'ulica':
    case 'bare': {
      const low = parsed.core.toLowerCase();
      if (low === 'nowy świat') return 'Nowym Światem';
      if (low === 'krakowskie przedmieście') return 'Krakowskim Przedmieściem';
      return `ulicą ${declineCoreWords(parsed.core, 'acc')}`;
    }
  }
}

/** Zwraca frazę dla nazwy ronda, np. "na rondzie Dmowskiego" lub "na rondzie Grunwaldzkim". */
export function formatAtRoundabout(raw?: string | null): string | undefined {
  const cleaned = cleanStreetName(raw);
  if (!cleaned) return undefined;
  const parsed = parseStreetName(cleaned);
  if (parsed.kind !== 'rondo' && parsed.kind !== 'plac') return undefined;
  const coreNoIm = parsed.core.replace(/^imienia\s+/i, '').trim();
  if (parsed.kind === 'rondo') {
    const words = coreNoIm.split(/\s+/);
    const decl =
      words.length === 1 && /ie$/i.test(words[0])
        ? `${words[0].slice(0, -1)}m`
        : coreNoIm;
    return `na rondzie ${decl}`;
  }
  const words = coreNoIm.split(/\s+/);
  const decl = words.length === 1 ? declineMascAdjLoc(words[0]) : coreNoIm;
  return `na placu ${decl}`;
}

/** Odmienia nazwę parku do formy "obok Parku ..." w dopełniaczu. */
export function formatNearPark(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const expanded = expandPolishAbbreviationsForSpeech(raw.replace(/\s+/g, ' ').trim());
  if (expanded.length < 4) return undefined;
  if (/^park\s+/i.test(expanded)) {
    const tail = expanded.slice(5).trim();
    return `obok Parku ${declineMascNameTail(tail, 'gen')}`;
  }
  return `obok parku ${expanded}`;
}

/** Odmiana nazwy rzeki po "nad": Odra -> nad Odrą, Wisła -> nad Wisłą, Rawa -> nad Rawą. */
export function formatOverRiver(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().replace(/^rzeka\s+/i, '');
  if (clean.length < 3) return undefined;
  const exact: Record<string, string> = {
    odra: 'nad Odrą',
    wisła: 'nad Wisłą',
    warta: 'nad Wartą',
    rawa: 'nad Rawą',
    oława: 'nad Oławą',
    ślęza: 'nad Ślęzą',
    bystrzyca: 'nad Bystrzycą',
    widawa: 'nad Widawą',
    motława: 'nad Motławą',
    brda: 'nad Brdą',
    kłodnica: 'nad Kłodnicą',
    brynica: 'nad Brynicą',
    rudawa: 'nad Rudawą',
    wilga: 'nad Wilgą',
    fosa: 'nad fosą',
    'fosa miejska': 'nad Fosą Miejską',
    'kanał powodziowy': 'nad Kanałem Powodziowym',
    'kanał żeglugowy': 'nad Kanałem Żeglugowym',
    'stara odra': 'nad Starą Odrą',
    'martwa wisła': 'nad Martwą Wisłą',
    'czarna przemsza': 'nad Czarną Przemszą',
    'stara rawa': 'nad Starą Rawą',
    'mała panew': 'nad Małą Panwią',
  };
  const key = clean.toLowerCase();
  if (exact[key]) return exact[key];
  if (/a$/i.test(clean)) return `nad ${clean.slice(0, -1)}ą`;
  return undefined;
}

/** Krótka nazwa ulicy do wyświetlenia na banerze UI (np. "ul. Świdnicka"). */
export function formatStreetDisplay(raw?: string | null): string | undefined {
  const cleaned = cleanStreetName(raw);
  if (!cleaned) return undefined;
  return cleaned
    .replace(/^ulica\s+/i, 'ul. ')
    .replace(/^aleja\s+/i, 'al. ')
    .replace(/^plac\s+/i, 'pl. ');
}

/** Liczebnik porządkowy zjazdu z ronda w narzędniku ("pierwszym zjazdem"). */
export function formatRoundaboutExitOrdinal(exitNum: number): string {
  switch (exitNum) {
    case 1:
      return 'pierwszym zjazdem';
    case 2:
      return 'drugim zjazdem';
    case 3:
      return 'trzecim zjazdem';
    case 4:
      return 'czwartym zjazdem';
    case 5:
      return 'piątym zjazdem';
    case 6:
      return 'szóstym zjazdem';
    case 7:
      return 'siódmym zjazdem';
    case 8:
      return 'ósmym zjazdem';
    case 9:
      return 'dziewiątym zjazdem';
    case 10:
      return 'dziesiątym zjazdem';
    default:
      return `${exitNum}. zjazdem`;
  }
}

/**
 * Naturalne zaokrąglenie i opis odległości po polsku dla głosu rowerowego.
 * Unika aptekarskiego "za 143 metry" i zawsze daje czysty, łatwy do zrozumienia dystans.
 */
export function formatSpokenDistance(meters: number): string {
  const m = Math.max(10, Math.round(meters));
  if (m < 26) return 'za dwadzieścia metrów';
  if (m < 38) return 'za trzydzieści metrów';
  if (m < 48) return 'za czterdzieści metrów';
  if (m < 62) return 'za pięćdziesiąt metrów';
  if (m < 75) return 'za siedemdziesiąt metrów';
  if (m < 92) return 'za osiemdziesiąt metrów';
  if (m < 125) return 'za sto metrów';
  if (m < 175) return 'za sto pięćdziesiąt metrów';
  if (m < 225) return 'za dwieście metrów';
  if (m < 275) return 'za dwieście pięćdziesiąt metrów';
  if (m < 350) return 'za trzysta metrów';
  if (m < 450) return 'za czterysta metrów';
  if (m < 550) return 'za pół kilometra';
  if (m < 650) return 'za sześćset metrów';
  if (m < 750) return 'za siedemset metrów';
  if (m < 850) return 'za osiemset metrów';
  if (m < 950) return 'za dziewięćset metrów';
  if (m < 1150) return 'za kilometr';
  if (m < 1350) return 'za kilometr dwieście';
  if (m < 1650) return 'za półtora kilometra';
  const kmRounded = Math.round(m / 100) / 10;
  const whole = Math.floor(kmRounded);
  const tenths = Math.round((kmRounded - whole) * 10);
  if (tenths === 0) {
    return whole === 1 ? 'za kilometr' : whole <= 4 ? `za ${whole} kilometry` : `za ${whole} kilometrów`;
  }
  if (tenths === 5) {
    return `za ${whole} i pół kilometra`;
  }
  // Wilga poprawnie czyta zapis z przecinkiem ("1,2" -> "jeden przecinek dwa"); forma słowna "przecinek 2" psuła przypadek.
  return `za ${whole},${tenths} kilometra`;
}

/** Długość prostego odcinka bez "za", np. "około sześciuset metrów" / "ponad kilometr". */
export function formatStraightRunLength(meters: number): string {
  const m = Math.round(meters);
  if (m < 240) return 'około dwustu metrów';
  if (m < 290) return 'około dwustu pięćdziesięciu metrów';
  if (m < 360) return 'około trzystu metrów';
  if (m < 450) return 'około czterystu metrów';
  if (m < 580) return 'około pół kilometra';
  if (m < 720) return 'około sześciuset metrów';
  if (m < 880) return 'około ośmiuset metrów';
  if (m < 1150) return 'około kilometra';
  if (m < 1400) return 'ponad kilometr';
  if (m < 1700) return 'około półtora kilometra';
  const km = Math.round(m / 500) / 2;
  if (km === Math.floor(km)) {
    return `około ${km} kilometrów`;
  }
  return `około ${Math.floor(km)} i pół kilometra`;
}

// Ocena jakości i odmiana punktów orientacyjnych (POI)

interface BrandVoiceSpec {
  pattern: RegExp;
  label: string;
  category: string;
  /** Wyższa wartość = bardziej widoczny i jednoznaczny punkt z siodełka. */
  salience: number;
  before: string;
  at: string;
  ahead: string;
}

const KNOWN_BRAND_SPECS: BrandVoiceSpec[] = [
  { pattern: /\borlen\b/i, label: 'Orlen', category: 'fuel', salience: 100, before: 'za stacją Orlen', at: 'przy stacji Orlen', ahead: 'do stacji Orlen' },
  { pattern: /\bbp\b/i, label: 'BP', category: 'fuel', salience: 98, before: 'za stacją BP', at: 'przy stacji BP', ahead: 'do stacji BP' },
  { pattern: /\bshell\b/i, label: 'Shell', category: 'fuel', salience: 98, before: 'za stacją Shell', at: 'przy stacji Shell', ahead: 'do stacji Shell' },
  { pattern: /\bcircle\s*k\b/i, label: 'Circle K', category: 'fuel', salience: 96, before: 'za stacją Circle K', at: 'przy stacji Circle K', ahead: 'do stacji Circle K' },
  { pattern: /\bmoya\b/i, label: 'Moya', category: 'fuel', salience: 92, before: 'za stacją Moya', at: 'przy stacji Moya', ahead: 'do stacji Moya' },
  { pattern: /\bamic\b/i, label: 'Amic', category: 'fuel', salience: 90, before: 'za stacją Amic', at: 'przy stacji Amic', ahead: 'do stacji Amic' },
  { pattern: /\bmol\b/i, label: 'MOL', category: 'fuel', salience: 90, before: 'za stacją MOL', at: 'przy stacji MOL', ahead: 'do stacji MOL' },
  { pattern: /\bbiedronk[aię]\b/i, label: 'Biedronka', category: 'supermarket', salience: 94, before: 'za Biedronką', at: 'przy Biedronce', ahead: 'do Biedronki' },
  { pattern: /\blidl\b/i, label: 'Lidl', category: 'supermarket', salience: 94, before: 'za Lidlem', at: 'przy Lidlu', ahead: 'do Lidla' },
  { pattern: /\bkaufland\b/i, label: 'Kaufland', category: 'supermarket', salience: 92, before: 'za Kauflandem', at: 'przy Kauflandzie', ahead: 'do Kauflandu' },
  { pattern: /\bauchan\b/i, label: 'Auchan', category: 'supermarket', salience: 90, before: 'za Auchan', at: 'przy Auchan', ahead: 'do Auchan' },
  { pattern: /\bcarrefour\b/i, label: 'Carrefour', category: 'supermarket', salience: 88, before: 'za Carrefourem', at: 'przy Carrefourze', ahead: 'do Carrefoura' },
  { pattern: /\baldi\b/i, label: 'Aldi', category: 'supermarket', salience: 88, before: 'za sklepem Aldi', at: 'przy sklepie Aldi', ahead: 'do sklepu Aldi' },
  { pattern: /\bdino\b/i, label: 'Dino', category: 'supermarket', salience: 86, before: 'za marketem Dino', at: 'przy markecie Dino', ahead: 'do marketu Dino' },
  { pattern: /\bnetto\b/i, label: 'Netto', category: 'supermarket', salience: 84, before: 'za Netto', at: 'przy Netto', ahead: 'do Netto' },
  { pattern: /\bżabk[aię]\b|\bzabka\b/i, label: 'Żabka', category: 'convenience', salience: 82, before: 'za Żabką', at: 'przy Żabce', ahead: 'do Żabki' },
  { pattern: /\brossmann\b/i, label: 'Rossmann', category: 'shop', salience: 84, before: 'za Rossmannem', at: 'przy Rossmannie', ahead: 'do Rossmanna' },
  { pattern: /\bstokrotk[aię]\b/i, label: 'Stokrotka', category: 'supermarket', salience: 82, before: 'za Stokrotką', at: 'przy Stokrotce', ahead: 'do Stokrotki' },
  { pattern: /\blewiatan\b/i, label: 'Lewiatan', category: 'supermarket', salience: 80, before: 'za Lewiatanem', at: 'przy Lewiatanie', ahead: 'do Lewiatana' },
  { pattern: /\bmcdonald/i, label: "McDonald's", category: 'fast_food', salience: 94, before: 'za McDonaldsem', at: 'przy McDonaldsie', ahead: 'do McDonaldsa' },
  { pattern: /\bkfc\b/i, label: 'KFC', category: 'fast_food', salience: 90, before: 'za KFC', at: 'przy KFC', ahead: 'do KFC' },
  { pattern: /\bburger\s+king\b/i, label: 'Burger King', category: 'fast_food', salience: 88, before: 'za Burger Kingiem', at: 'przy Burger Kingu', ahead: 'do Burger Kinga' },
  { pattern: /\bstarbucks\b/i, label: 'Starbucks', category: 'cafe', salience: 84, before: 'za Starbucksem', at: 'przy Starbucksie', ahead: 'do Starbucksa' },
  { pattern: /\bcosta\s+coffee\b/i, label: 'Costa Coffee', category: 'cafe', salience: 80, before: 'za kawiarnią Costa', at: 'przy kawiarni Costa', ahead: 'do kawiarni Costa' },
  { pattern: /\bempik\b/i, label: 'Empik', category: 'shop', salience: 84, before: 'za Empikiem', at: 'przy Empiku', ahead: 'do Empiku' },
  { pattern: /\bdecathlon\b/i, label: 'Decathlon', category: 'shop', salience: 90, before: 'za Decathlonem', at: 'przy Decathlonie', ahead: 'do Decathlonu' },
  { pattern: /\bcastorama\b/i, label: 'Castorama', category: 'shop', salience: 92, before: 'za Castoramą', at: 'przy Castoramie', ahead: 'do Castoramy' },
  { pattern: /\bleroy\s+merlin\b/i, label: 'Leroy Merlin', category: 'shop', salience: 90, before: 'za Leroy Merlin', at: 'przy Leroy Merlin', ahead: 'do Leroy Merlin' },
  { pattern: /\bobi\b/i, label: 'OBI', category: 'shop', salience: 90, before: 'za sklepem Obi', at: 'przy sklepie Obi', ahead: 'do sklepu Obi' },
  { pattern: /\bmedia\s*markt\b/i, label: 'Media Markt', category: 'shop', salience: 88, before: 'za Media Markt', at: 'przy Media Markt', ahead: 'do Media Markt' },
  { pattern: /\bintermarch[eé]\b/i, label: 'Intermarché', category: 'supermarket', salience: 86, before: 'za Intermarche', at: 'przy Intermarche', ahead: 'do Intermarche' },
  { pattern: /\bpolomarket\b/i, label: 'Polomarket', category: 'supermarket', salience: 84, before: 'za Polomarketem', at: 'przy Polomarkecie', ahead: 'do Polomarketu' },
  { pattern: /\bhebe\b/i, label: 'Hebe', category: 'shop', salience: 78, before: 'za drogerią Hebe', at: 'przy drogerii Hebe', ahead: 'do drogerii Hebe' },
  { pattern: /\bpepco\b/i, label: 'Pepco', category: 'shop', salience: 78, before: 'za Pepco', at: 'przy Pepco', ahead: 'do Pepco' },
  { pattern: /\bikea\b/i, label: 'IKEA', category: 'shop', salience: 96, before: 'za Ikeą', at: 'przy Ikei', ahead: 'do Ikei' },
];

export interface ScoredPoiPhrase {
  displayName: string;
  category: string;
  salience: number;
  requiresCloseRange?: boolean;
  verified?: boolean;
  phraseFor: (relation: LandmarkRelation, side: LandmarkSide, includeSide?: boolean) => string;
}

const HIDDEN_STOREFRONT_RE = /\b(?:pepco|hebe|action|tedi|dealz)\b/i;

const DB_SUBTYPE_MAP: Record<string, [string, string]> = {
  'galeria handlowa': ['shop', 'mall'],
  'dom handlowy': ['shop', 'department_store'],
  supermarket: ['grocery', 'supermarket'],
  'stacja kolejowa': ['railway', 'station'],
  'przystanek kolejowy': ['railway', 'halt'],
  'stacja paliw': ['fuel', 'fuel'],
  apteka: ['pharmacy', 'pharmacy'],
  szpital: ['hospital', 'hospital'],
  uczelnia: ['college', 'university'],
  'szkoła wyższa': ['college', 'university'],
  kościół: ['place_of_worship', 'church'],
  katedra: ['place_of_worship', 'cathedral'],
  park: ['park', 'park'],
  ogród: ['park', 'garden'],
  kino: ['cinema', 'cinema'],
  teatr: ['theatre', 'theatre'],
  'sala koncertowa': ['theatre', 'theatre'],
  muzeum: ['museum', 'museum'],
  stadion: ['stadium', 'stadium'],
  'obiekt sportowy': ['stadium', 'stadium'],
  hotel: ['lodging', 'hotel'],
  poczta: ['post', 'post_office'],
  'przystanek autobusowy': ['bus', 'bus_stop'],
  'przystanek tramwajowy': ['bus', 'tram_stop'],
  'przystanek': ['bus', 'bus_stop'],
};

function normalizePoiClassSubclass(poi: BikeLandmarkPoi): [string, string] {
  const cls = poi.class.toLowerCase();
  const sub = poi.subclass.toLowerCase();
  if (poi.source === 'db') {
    const mapped = DB_SUBTYPE_MAP[sub];
    if (mapped) return mapped;
    if (cls === 'worship') return ['place_of_worship', 'church'];
    if (cls === 'fuel') return ['fuel', 'fuel'];
    if (cls === 'hotel') return ['lodging', 'hotel'];
    if (cls === 'train') return ['railway', 'station'];
    if (cls === 'medical' && sub.includes('szpital')) return ['hospital', 'hospital'];
    if (cls === 'medical' && sub.includes('apteka')) return ['pharmacy', 'pharmacy'];
  }
  return [cls, sub];
}

function isHighRankPoi(poi: BikeLandmarkPoi, maxMvtRank: number): boolean {
  // Baza SQLite ma odwróconą skalę 1..1000 (wyżej = ważniejszy); MVT ma 1..N (niżej = ważniejszy).
  if (poi.source === 'db') {
    return maxMvtRank <= 20 ? poi.rank >= 420 : poi.rank >= 280;
  }
  return poi.rank <= maxMvtRank;
}

/** Wyciąga znormalizowaną nazwę ulicy do porównania z `fromStreetName`/`streetName`. */
export function normalizeStreetKey(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .toLowerCase()
    .replace(/\b(?:ul|al|pl|os|wyb|gen|ks|płk|mjr|kpt|prof|dr|kard|abp|bp|św|im)\.?\s+/g, ' ')
    .replace(/\b(?:ulica|ulicy|ulicę|aleja|alei|aleję|aleje|plac|placu|most|rondo|skwer|bulwar|wybrzeże|rynek)\s+/g, ' ')
    .replace(/\b\d+[a-z]?(?:\s*\/\s*\d+[a-z]?)?\b/g, ' ')
    .replace(/[ąćęłńóśźż]/g, (c) => ({ ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' })[c] || c)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function addSideSuffix(phrase: string, side: LandmarkSide, includeSide: boolean): string {
  if (!includeSide || side === 'ahead') return phrase;
  return side === 'left' ? `${phrase} po lewej` : `${phrase} po prawej`;
}

/**
 * Ocenia czy POI nadaje się na punkt orientacyjny w nawigacji
 * i buduje dla niego naturalną polską odmianę.
 */
export function evaluateLandmarkPoi(poi: BikeLandmarkPoi): ScoredPoiPhrase | null {
  if (poi.navVoice === false) return null;

  const [cls, sub] = normalizePoiClassSubclass(poi);

  // Zweryfikowany przez DeepSeek punkt orientacyjny ma pierwszeństwo nad heurystykami.
  if (poi.navVoice === true && (poi.navAt || poi.navBefore || poi.navAhead)) {
    const cleanAt = poi.navAt?.trim() || poi.navBefore?.trim() || poi.navAhead?.trim() || '';
    const cleanBefore = poi.navBefore?.trim() || cleanAt;
    const cleanAhead = poi.navAhead?.trim() || cleanAt;
    return {
      displayName: poi.name.replace(/\s+/g, ' ').trim(),
      category: sub || cls || 'landmark',
      salience: poi.navSalience != null && Number.isFinite(poi.navSalience) ? poi.navSalience : 88,
      verified: true,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return cleanBefore;
        if (rel === 'ahead') return cleanAhead;
        const alreadyHasSide = /\bpo\s+(?:lewej|prawej)\b/i.test(cleanAt);
        return addSideSuffix(cleanAt, side, allowSide && !alreadyHasSide);
      },
    };
  }

  const name = poi.name.replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 42) return null;
  if (GARBAGE_POI_RE.test(name) || MACHINE_CODE_RE.test(name) || GENERIC_CATEGORY_NOISE_RE.test(name)) return null;
  // Sieci często siedzące w galeriach lub w głębi lokali pomijamy, chyba że zweryfikuje je etap DeepSeek.
  if (HIDDEN_STOREFRONT_RE.test(name)) return null;

  // Przystanki tramwajowe i autobusowe z warstwy POI pomijamy jako słupki (szum na skrzyżowaniach).
  if (cls === 'bus' || sub === 'tram_stop' || sub === 'bus_stop' || sub === 'platform') {
    return null;
  }

  // 1. Rozpoznawalne sieci i stacje paliw (najwyższa czytelność w terenie).
  for (const spec of KNOWN_BRAND_SPECS) {
    if (spec.pattern.test(name)) {
      return {
        displayName: spec.label,
        category: spec.category,
        salience: spec.salience,
        phraseFor: (rel, side, allowSide = true) => {
          if (rel === 'before') return spec.before;
          if (rel === 'ahead') return spec.ahead;
          return addSideSuffix(spec.at, side, allowSide && rel === 'at');
        },
      };
    }
  }

  // 1b. Rozszerzony słownik polskich POI (uczelnie, urzędy, areny, galerie, sieci).
  const extraPoi = lookupInflectedPoi(name);
  if (extraPoi) {
    return {
      displayName: extraPoi.label,
      category: extraPoi.category,
      salience: extraPoi.salience,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return extraPoi.before;
        if (rel === 'ahead') return extraPoi.ahead;
        return addSideSuffix(extraPoi.at, side, allowSide && rel === 'at');
      },
    };
  }

  // 2. Wyraźne obiekty miejskie z pełną nazwą lub czytelnym typem.
  const expanded = expandPolishAbbreviationsForSpeech(name);

  if ((cls === 'fuel' || sub === 'fuel') && !/charge|electric|ev\b|drive/i.test(name)) {
    return {
      displayName: name,
      category: 'fuel',
      salience: 92,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return `za stacją paliw ${expanded}`;
        if (rel === 'ahead') return `do stacji paliw ${expanded}`;
        return addSideSuffix(`przy stacji paliw ${expanded}`, side, allowSide);
      },
    };
  }

  if (
    sub === 'mall' ||
    sub === 'department_store' ||
    (/^(?:galeria|centrum\s+handlowe|dom\s+handlowy|renoma|pasaż|arkady|magnolia|wroclavia|silesia|supersam|złote\s+tarasy|arkadia)\b/i.test(name) &&
      cls !== 'railway' &&
      sub !== 'station')
  ) {
    const isGaleria = /^galeria\s+/i.test(expanded);
    const tail = isGaleria ? expanded.slice(8).trim() : expanded;
    const declTail = isGaleria ? declineCoreWords(tail, 'gen') : expanded;
    const declInst = isGaleria ? `Galerią ${declineCoreWords(tail, 'acc')}` : expanded;
    return {
      displayName: name,
      category: 'mall',
      salience: 95,
      phraseFor: (rel, side, allowSide = true) => {
        if (isGaleria) {
          if (rel === 'before') return `za ${declInst}`;
          if (rel === 'ahead') return `do Galerii ${declTail}`;
          return addSideSuffix(`przy Galerii ${declTail}`, side, allowSide);
        }
        if (rel === 'before') return `za centrum ${expanded}`;
        if (rel === 'ahead') return `do ${expanded}`;
        return addSideSuffix(`przy ${expanded}`, side, allowSide);
      },
    };
  }

  if (sub === 'subway' || /^metro\s+/i.test(name)) {
    const cleanMetro = expanded.replace(/^stacja\s+/i, '').replace(/^metro\s+/i, '');
    return {
      displayName: name,
      category: 'metro',
      salience: 94,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return `za wejściem do metra ${cleanMetro}`;
        if (rel === 'ahead') return `do stacji metra ${cleanMetro}`;
        return addSideSuffix(`przy stacji metra ${cleanMetro}`, side, allowSide);
      },
    };
  }

  // Tylko realne dworce kolejowe (nie przystanki tramwajowe ani węzły autobusowe).
  if (
    (cls === 'railway' && sub === 'station' && /(?:główny|centralna|śródmieście|wschodni|zachodni|powiśle|stadion|mikołajów|nadodrze|ligota|brynów|dworzec)/i.test(name)) ||
    /^dworzec\b/i.test(name)
  ) {
    const bareDworzec = expanded.replace(/^dworzec\s*/i, '').trim();
    const instTail = bareDworzec ? ` ${declineMascNameTail(bareDworzec, 'inst')}` : '';
    const genTail = bareDworzec ? ` ${declineMascNameTail(bareDworzec, 'gen')}` : '';
    return {
      displayName: name,
      category: 'station',
      salience: 92,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return `za Dworcem${instTail}`;
        if (rel === 'ahead') return `do Dworca${genTail}`;
        return addSideSuffix(`przy Dworcu${instTail}`, side, allowSide);
      },
    };
  }

  if (cls === 'place_of_worship' || sub === 'church' || sub === 'cathedral' || /^(?:kościół|katedra|bazylika|cerkiew)/i.test(name)) {
    const isCathedral = /katedr/i.test(name);
    return {
      displayName: isCathedral ? 'Katedra' : 'Kościół',
      category: 'church',
      salience: 88,
      requiresCloseRange: true,
      phraseFor: (rel, side, allowSide = true) => {
        if (isCathedral) {
          if (rel === 'before') return 'za katedrą';
          if (rel === 'ahead') return 'do katedry';
          return addSideSuffix('przy katedrze', side, allowSide);
        }
        if (rel === 'before') return 'za kościołem';
        if (rel === 'ahead') return 'do kościoła';
        return addSideSuffix('przy kościele', side, allowSide);
      },
    };
  }

  if (cls === 'park' || sub === 'park' || sub === 'garden' || /^park\s+/i.test(name)) {
    const isShortPark = /^park\s+\S+$/i.test(expanded);
    const tail = isShortPark ? expanded.slice(5).trim() : '';
    const instTail = tail ? ` ${declineMascNameTail(tail, 'inst')}` : '';
    const genTail = tail ? ` ${declineMascNameTail(tail, 'gen')}` : '';
    return {
      displayName: name,
      category: 'park',
      salience: 86,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return isShortPark ? `za Parkiem${instTail}` : 'za parkiem';
        if (rel === 'ahead') return isShortPark ? `do Parku${genTail}` : 'do parku';
        return addSideSuffix(isShortPark ? `przy Parku${instTail}` : 'przy parku', side, allowSide);
      },
    };
  }

  if (cls === 'cinema' || sub === 'cinema' || /^(?:kino|helios|multikino|cinema\s+city)/i.test(name)) {
    return {
      displayName: name,
      category: 'cinema',
      salience: 86,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return `za kinem ${expanded.replace(/^kino\s+/i, '')}`;
        if (rel === 'ahead') return `do kina ${expanded.replace(/^kino\s+/i, '')}`;
        return addSideSuffix(`przy kinie ${expanded.replace(/^kino\s+/i, '')}`, side, allowSide);
      },
    };
  }

  if (cls === 'theatre' || sub === 'theatre' || /^(?:teatr|opera|filharmonia|nospr)/i.test(name)) {
    const isOpera = /^opera\b/i.test(name);
    const isPhil = /^(?:filharmonia|nospr)/i.test(name);
    return {
      displayName: name,
      category: 'culture',
      salience: 90,
      phraseFor: (rel, side, allowSide = true) => {
        if (isOpera) {
          if (rel === 'before') return 'za Operą';
          if (rel === 'ahead') return 'do Opery';
          return addSideSuffix('przy Operze', side, allowSide);
        }
        if (isPhil) {
          if (rel === 'before') return `za ${/nospr/i.test(name) ? 'budynkiem NOSPR' : 'filharmonią'}`;
          if (rel === 'ahead') return `do ${/nospr/i.test(name) ? 'NOSPR' : 'filharmonii'}`;
          return addSideSuffix(`przy ${/nospr/i.test(name) ? 'NOSPR' : 'filharmonii'}`, side, allowSide);
        }
        const shortName = expanded.replace(/^teatr\s+/i, '');
        if (rel === 'before') return `za teatrem ${shortName}`;
        if (rel === 'ahead') return `do teatru ${shortName}`;
        return addSideSuffix(`przy teatrze ${shortName}`, side, allowSide);
      },
    };
  }

  if (cls === 'museum' || sub === 'museum' || /^muzeum\b/i.test(name)) {
    return {
      displayName: name,
      category: 'museum',
      salience: 86,
      requiresCloseRange: true,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return `za muzeum`;
        if (rel === 'ahead') return `do muzeum`;
        return addSideSuffix(`przy muzeum`, side, allowSide);
      },
    };
  }

  if (cls === 'stadium' || sub === 'stadium' || /^(?:spodek|stadion|hala\s+stulecia|pge\s+narodowy|arena)/i.test(name)) {
    const isSpodek = /^spodek$/i.test(name);
    return {
      displayName: name,
      category: 'landmark',
      salience: 96,
      phraseFor: (rel, side, allowSide = true) => {
        if (isSpodek) {
          if (rel === 'before') return 'za Spodkiem';
          if (rel === 'ahead') return 'pod Spodek';
          return addSideSuffix('przy Spodku', side, allowSide);
        }
        if (rel === 'before') return `za obiektem ${expanded}`;
        if (rel === 'ahead') return `do ${expanded}`;
        return addSideSuffix(`przy ${expanded}`, side, allowSide);
      },
    };
  }

  if (cls === 'pharmacy' || sub === 'pharmacy' || /^apteka\b/i.test(name)) {
    return {
      displayName: 'Apteka',
      category: 'pharmacy',
      salience: 64,
      requiresCloseRange: true,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return 'za apteką';
        if (rel === 'ahead') return 'do apteki';
        return addSideSuffix('przy aptece', side, allowSide);
      },
    };
  }

  if (cls === 'post' || sub === 'post_office' || /^poczta\b/i.test(name)) {
    return {
      displayName: 'Poczta',
      category: 'post',
      salience: 68,
      requiresCloseRange: true,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return 'za pocztą';
        if (rel === 'ahead') return 'do poczty';
        return addSideSuffix('przy poczcie', side, allowSide);
      },
    };
  }

  if (cls === 'hospital' || sub === 'hospital' || /^szpital\b/i.test(name)) {
    return {
      displayName: 'Szpital',
      category: 'hospital',
      salience: 84,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return 'za szpitalem';
        if (rel === 'ahead') return 'do szpitala';
        return addSideSuffix('przy szpitalu', side, allowSide);
      },
    };
  }

  if (cls === 'college' || sub === 'university' || /^(?:uniwersytet|politechnika|akademia)/i.test(name)) {
    return {
      displayName: name,
      category: 'university',
      salience: 84,
      requiresCloseRange: true,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return 'za budynkiem uczelni';
        if (rel === 'ahead') return 'do budynku uczelni';
        return addSideSuffix('przy uczelni', side, allowSide);
      },
    };
  }

  if (cls === 'lodging' || sub === 'hotel' || /^hotel\b/i.test(name)) {
    const cleanHotel = expanded.replace(/^hotel\s+/i, '');
    if (cleanHotel.length >= 3 && cleanHotel.length <= 20) {
      return {
        displayName: name,
        category: 'hotel',
        salience: 72,
        phraseFor: (rel, side, allowSide = true) => {
          if (rel === 'before') return `za hotelem ${cleanHotel}`;
          if (rel === 'ahead') return `do hotelu ${cleanHotel}`;
          return addSideSuffix(`przy hotelu ${cleanHotel}`, side, allowSide);
        },
      };
    }
  }

  if (sub === 'supermarket' && isHighRankPoi(poi, 25) && name.length >= 4 && name.length <= 20 && !GENERIC_EXACT_POI_RE.test(name)) {
    return {
      displayName: name,
      category: 'supermarket',
      salience: 70,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return `za sklepem ${expanded}`;
        if (rel === 'ahead') return `do sklepu ${expanded}`;
        return addSideSuffix(`przy sklepie ${expanded}`, side, allowSide);
      },
    };
  }

  // Tylko znane, duże budynki albo zamki/ratusze o czytelnej odmianie (bez drobnych sklepików i piekarni).
  if (isHighRankPoi(poi, 20) && (cls === 'castle' || cls === 'town_hall')) {
    return {
      displayName: name,
      category: cls,
      salience: 86,
      phraseFor: (rel, side, allowSide = true) => {
        if (rel === 'before') return cls === 'town_hall' ? 'za ratuszem' : 'za zamkiem';
        if (rel === 'ahead') return cls === 'town_hall' ? 'do ratusza' : 'do zamku';
        return addSideSuffix(cls === 'town_hall' ? 'przy ratuszu' : 'przy zamku', side, allowSide);
      },
    };
  }

  return null;
}
