/**
 * Gramatyka nawigacyjna po polsku dla głosowych wskazówek rowerowych (Wilga TTS, głos Marta).
 * Zapewnia naturalną odmianę nazw ulic, alei, placów, mostów, rond, rzek i punktów orientacyjnych
 * oraz filtrowanie mało czytelnych POI.
 */

import type { BikeLandmarkPoi, LandmarkRelation, LandmarkSide } from './types';

const GARBAGE_STREET_RE =
  /^(?:bez\s+nazwy|trasa\s+bez\s+nazwy|n\/a|droga\s+wewnętrzna|dojazd|parking|ścieżka|chodnik)$/i;

const GARBAGE_POI_RE =
  /(?:paczkomat|inpost|orlen\s+paczka|dpd\s+pickup|dhl\s+pop|allegro\s+one|atm\b|bankomat|wpłatomat|euronet|planet\s+cash|toaleta|wc\b|public\s+toilet|parking|stacja\s+ładowania|ev\s+charger|ładowarka|e\.on\s+drive|greenway|orlen\s+charge|elocity|ionity|powerdot|supercharger|charge\b|bike\s+rental|wypożyczalnia\s+rowerów|veturilo|metrorower|wrm\b|nextbike|mevo|rower\s+miejski|wejście|winda|schody|przystanek\s+rowerowy|ławeczk|fontanna\s+z\s+wodą|poidełko|biuro\s+rachunkowe|kancelaria|gabinet|notariusz|komornik|ubezpieczenia|kantor|lombard|punkt\s+ksero|dorabianie\s+kluczy|szewc|krawiec|fryzjer|barber|salon\s+urody|paznokcie|solarium|\s\d{2}$)/i;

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
    .replace(/\bśw\.\s+/gi, 'świętego ')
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
  if (/(?:ski|cki|zki|dzki|ński|wski|lski|rski|mski|cki|ecki|icki|ycki|acki)$/.test(lower)) {
    return `${word}m`;
  }
  if (/(?:ny|wy|ly|ry|ty|dy|by|my|py|sy|zy|cy|czy|szy|ży|owy|ewy|iwy)$/.test(lower)) {
    return `${word}m`;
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
  if (/^ulica\s+/.test(lower)) return { kind: 'ulica', core: expanded.slice(6).trim() };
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
      return /^kładka/i.test(parsed.core) ? `na ${parsed.core}` : `na most ${parsed.core}`;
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
      return /^kładka/i.test(parsed.core) ? `przez ${parsed.core}` : `przez most ${parsed.core}`;
    case 'rondo':
      return `przez rondo ${parsed.core}`;
    case 'bulwar':
      return /^bulwary/i.test(parsed.core) ? `wzdłuż ${parsed.core}` : `wzdłuż bulwaru ${parsed.core}`;
    case 'wybrzeze':
      return `wzdłuż wybrzeża ${parsed.core}`;
    case 'rynek':
      return `przez ${parsed.core}`;
    case 'podwale':
      return `wzdłuż Podwala`;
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

/** Zwraca frazę dla nazwy ronda, np. "na rondzie Dmowskiego". */
export function formatAtRoundabout(raw?: string | null): string | undefined {
  const cleaned = cleanStreetName(raw);
  if (!cleaned) return undefined;
  const parsed = parseStreetName(cleaned);
  if (parsed.kind !== 'rondo' && parsed.kind !== 'plac') return undefined;
  if (parsed.kind === 'rondo') {
    const words = parsed.core.split(/\s+/);
    const decl =
      words.length === 1 && /ie$/i.test(words[0])
        ? `${words[0].slice(0, -1)}m`
        : parsed.core;
    return `na rondzie ${decl}`;
  }
  const words = parsed.core.split(/\s+/);
  const decl = words.length === 1 ? declineMascAdjLoc(words[0]) : parsed.core;
  return `na placu ${decl}`;
}

/** Odmiana nazwy rzeki po "nad": Odra -> nad Odrą, Wisła -> nad Wisłą, Rawa -> nad Rawą. */
export function formatOverRiver(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim();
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
  if (m < 35) return 'za dwadzieścia metrów';
  if (m < 55) return 'za pięćdziesiąt metrów';
  if (m < 70) return 'za sześćdziesiąt metrów';
  if (m < 90) return 'za osiemdziesiąt metrów';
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
  return `za ${whole} przecinek ${tenths} kilometra`;
}

/** Długość prostego odcinka bez "za", np. "około sześćset metrów" / "ponad kilometr". */
export function formatStraightRunLength(meters: number): string {
  const m = Math.round(meters);
  if (m < 350) return 'około trzystu metrów';
  if (m < 450) return 'około czterystu metrów';
  if (m < 580) return 'około pół kilometra';
  if (m < 720) return 'około sześciuset metrów';
  if (m < 880) return 'około ośmiuset metrów';
  if (m < 1150) return 'około kilometra';
  if (m < 1400) return 'ponad kilometr';
  if (m < 1700) return 'około półtora kilometra';
  const km = Math.round(m / 500) / 2;
  if (km === Math.floor(km)) {
    return km <= 4 ? `około ${km} kilometrów` : `około ${km} kilometrów`;
  }
  return `około ${Math.floor(km)} i pół kilometra`;
}

// ─── Ocena jakości i odmiana punktów orientacyjnych (POI) ────────────────────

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
  { pattern: /\bikea\b/i, label: 'IKEA', category: 'shop', salience: 96, before: 'za Ikeą', at: 'przy Ikei', ahead: 'do Ikei' },
];

export interface ScoredPoiPhrase {
  displayName: string;
  category: string;
  salience: number;
  phraseFor: (relation: LandmarkRelation, side: LandmarkSide) => string;
}

function addSideSuffix(phrase: string, side: LandmarkSide, includeSide: boolean): string {
  if (!includeSide || side === 'ahead') return phrase;
  return side === 'left' ? `${phrase} po lewej` : `${phrase} po prawej`;
}

/**
 * Ocenia czy POI nadaje się na punkt orientacyjny w nawigacji rowerowej
 * i buduje dla niego naturalną polską odmianę.
 */
export function evaluateLandmarkPoi(poi: BikeLandmarkPoi): ScoredPoiPhrase | null {
  const name = poi.name.replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 42) return null;
  if (GARBAGE_POI_RE.test(name) || MACHINE_CODE_RE.test(name)) return null;

  const cls = poi.class.toLowerCase();
  const sub = poi.subclass.toLowerCase();

  // Przystanki tramwajowe i autobusowe z warstwy POI pomijamy jako słupki (szum na skrzyżowaniach).
  if (cls === 'bus' || sub === 'tram_stop' || sub === 'bus_stop' || sub === 'platform') {
    return null;
  }

  // 1. Rozpoznawalne sieci i stacje paliw (najwyższa czytelność z siodełka).
  for (const spec of KNOWN_BRAND_SPECS) {
    if (spec.pattern.test(name)) {
      return {
        displayName: spec.label,
        category: spec.category,
        salience: spec.salience,
        phraseFor: (rel, side) => {
          if (rel === 'before') return spec.before;
          if (rel === 'ahead') return spec.ahead;
          return addSideSuffix(spec.at, side, rel === 'at');
        },
      };
    }
  }

  // 2. Wyraźne obiekty miejskie z pełną nazwą lub czytelnym typem.
  const expanded = expandPolishAbbreviationsForSpeech(name);

  if ((cls === 'fuel' || sub === 'fuel') && !/charge|electric|ev\b|drive/i.test(name)) {
    return {
      displayName: name,
      category: 'fuel',
      salience: 92,
      phraseFor: (rel, side) => {
        if (rel === 'before') return `za stacją paliw ${expanded}`;
        if (rel === 'ahead') return `do stacji paliw ${expanded}`;
        return addSideSuffix(`przy stacji paliw ${expanded}`, side, true);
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
      phraseFor: (rel, side) => {
        if (isGaleria) {
          if (rel === 'before') return `za ${declInst}`;
          if (rel === 'ahead') return `do Galerii ${declTail}`;
          return addSideSuffix(`przy Galerii ${declTail}`, side, true);
        }
        if (rel === 'before') return `za centrum ${expanded}`;
        if (rel === 'ahead') return `do ${expanded}`;
        return addSideSuffix(`przy ${expanded}`, side, true);
      },
    };
  }

  if (sub === 'subway' || /^metro\s+/i.test(name)) {
    const cleanMetro = expanded.replace(/^stacja\s+/i, '').replace(/^metro\s+/i, '');
    return {
      displayName: name,
      category: 'metro',
      salience: 94,
      phraseFor: (rel, side) => {
        if (rel === 'before') return `za wejściem do metra ${cleanMetro}`;
        if (rel === 'ahead') return `do stacji metra ${cleanMetro}`;
        return addSideSuffix(`przy stacji metra ${cleanMetro}`, side, true);
      },
    };
  }

  // Tylko realne dworce kolejowe (nie przystanki tramwajowe ani węzły autobusowe).
  if (
    (cls === 'railway' && sub === 'station' && /(?:główny|centralna|śródmieście|wschodni|zachodni|powiśle|stadion|mikołajów|nadodrze|ligota|brynów|dworzec)/i.test(name)) ||
    /^dworzec\b/i.test(name)
  ) {
    const shortDworzec = /^dworzec/i.test(expanded) ? expanded : `dworcem ${expanded}`;
    return {
      displayName: name,
      category: 'station',
      salience: 92,
      phraseFor: (rel, side) => {
        if (rel === 'before') return `za ${shortDworzec}`;
        if (rel === 'ahead') return `w stronę dworca ${expanded.replace(/^dworzec\s+/i, '')}`;
        return addSideSuffix(`przy dworcu ${expanded.replace(/^dworzec\s+/i, '')}`, side, true);
      },
    };
  }

  if (cls === 'place_of_worship' || sub === 'church' || sub === 'cathedral' || /^(?:kościół|katedra|bazylika|cerkiew)/i.test(name)) {
    const isCathedral = /katedr/i.test(name);
    return {
      displayName: isCathedral ? 'Katedra' : 'Kościół',
      category: 'church',
      salience: 88,
      phraseFor: (rel, side) => {
        if (isCathedral) {
          if (rel === 'before') return 'za katedrą';
          if (rel === 'ahead') return 'do katedry';
          return addSideSuffix('przy katedrze', side, true);
        }
        if (rel === 'before') return 'za kościołem';
        if (rel === 'ahead') return 'do kościoła';
        return addSideSuffix('przy kościele', side, true);
      },
    };
  }

  if (cls === 'park' || sub === 'park' || sub === 'garden' || /^park\s+/i.test(name)) {
    const isShortPark = /^park\s+\S+$/i.test(expanded);
    const label = isShortPark ? expanded : 'park';
    return {
      displayName: name,
      category: 'park',
      salience: 86,
      phraseFor: (rel, side) => {
        if (rel === 'before') return isShortPark ? `za parkiem ${expanded.slice(5)}` : 'za parkiem';
        if (rel === 'ahead') return `do parku`;
        return addSideSuffix(label === 'park' ? 'przy parku' : `przy ${label}`, side, true);
      },
    };
  }

  if (cls === 'cinema' || sub === 'cinema' || /^(?:kino|helios|multikino|cinema\s+city)/i.test(name)) {
    return {
      displayName: name,
      category: 'cinema',
      salience: 86,
      phraseFor: (rel, side) => {
        if (rel === 'before') return `za kinem ${expanded.replace(/^kino\s+/i, '')}`;
        if (rel === 'ahead') return `do kina ${expanded.replace(/^kino\s+/i, '')}`;
        return addSideSuffix(`przy kinie ${expanded.replace(/^kino\s+/i, '')}`, side, true);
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
      phraseFor: (rel, side) => {
        if (isOpera) {
          if (rel === 'before') return 'za Operą';
          if (rel === 'ahead') return 'do Opery';
          return addSideSuffix('przy Operze', side, true);
        }
        if (isPhil) {
          if (rel === 'before') return `za ${/nospr/i.test(name) ? 'budynkiem NOSPR' : 'filharmonią'}`;
          if (rel === 'ahead') return `do ${/nospr/i.test(name) ? 'NOSPR' : 'filharmonii'}`;
          return addSideSuffix(`przy ${/nospr/i.test(name) ? 'NOSPR' : 'filharmonii'}`, side, true);
        }
        const shortName = expanded.replace(/^teatr\s+/i, '');
        if (rel === 'before') return `za teatrem ${shortName}`;
        if (rel === 'ahead') return `do teatru ${shortName}`;
        return addSideSuffix(`przy teatrze ${shortName}`, side, true);
      },
    };
  }

  if (cls === 'museum' || sub === 'museum' || /^muzeum\b/i.test(name)) {
    return {
      displayName: name,
      category: 'museum',
      salience: 86,
      phraseFor: (rel, side) => {
        if (rel === 'before') return `za muzeum`;
        if (rel === 'ahead') return `do muzeum`;
        return addSideSuffix(`przy muzeum`, side, true);
      },
    };
  }

  if (cls === 'stadium' || sub === 'stadium' || /^(?:spodek|stadion|hala\s+stulecia|pge\s+narodowy|arena)/i.test(name)) {
    const isSpodek = /^spodek$/i.test(name);
    return {
      displayName: name,
      category: 'landmark',
      salience: 96,
      phraseFor: (rel, side) => {
        if (isSpodek) {
          if (rel === 'before') return 'za Spodkiem';
          if (rel === 'ahead') return 'pod Spodkiem';
          return addSideSuffix('przy Spodku', side, true);
        }
        if (rel === 'before') return `za obiektem ${expanded}`;
        if (rel === 'ahead') return `do ${expanded}`;
        return addSideSuffix(`przy ${expanded}`, side, true);
      },
    };
  }

  if (cls === 'pharmacy' || sub === 'pharmacy' || /^apteka\b/i.test(name)) {
    return {
      displayName: 'Apteka',
      category: 'pharmacy',
      salience: 76,
      phraseFor: (rel, side) => {
        if (rel === 'before') return 'za apteką';
        if (rel === 'ahead') return 'do apteki';
        return addSideSuffix('przy aptece', side, true);
      },
    };
  }

  if (cls === 'post' || sub === 'post_office' || /^poczta\b/i.test(name)) {
    return {
      displayName: 'Poczta',
      category: 'post',
      salience: 78,
      phraseFor: (rel, side) => {
        if (rel === 'before') return 'za pocztą';
        if (rel === 'ahead') return 'do poczty';
        return addSideSuffix('przy poczcie', side, true);
      },
    };
  }

  if (cls === 'hospital' || sub === 'hospital' || /^szpital\b/i.test(name)) {
    return {
      displayName: 'Szpital',
      category: 'hospital',
      salience: 84,
      phraseFor: (rel, side) => {
        if (rel === 'before') return 'za szpitalem';
        if (rel === 'ahead') return 'do szpitala';
        return addSideSuffix('przy szpitalu', side, true);
      },
    };
  }

  if (cls === 'college' || sub === 'university' || /^(?:uniwersytet|politechnika|akademia)/i.test(name)) {
    return {
      displayName: name,
      category: 'university',
      salience: 84,
      phraseFor: (rel, side) => {
        if (rel === 'before') return 'za budynkiem uczelni';
        if (rel === 'ahead') return 'do budynku uczelni';
        return addSideSuffix('przy uczelni', side, true);
      },
    };
  }

  if (cls === 'lodging' || sub === 'hotel' || /^hotel\b/i.test(name)) {
    const cleanHotel = expanded.replace(/^hotel\s+/i, '');
    if (cleanHotel.length <= 20) {
      return {
        displayName: name,
        category: 'hotel',
        salience: 76,
        phraseFor: (rel, side) => {
          if (rel === 'before') return `za hotelem ${cleanHotel}`;
          if (rel === 'ahead') return `do hotelu ${cleanHotel}`;
          return addSideSuffix(`przy hotelu ${cleanHotel}`, side, true);
        },
      };
    }
  }

  if (sub === 'supermarket' && name.length <= 22) {
    return {
      displayName: name,
      category: 'supermarket',
      salience: 74,
      phraseFor: (rel, side) => {
        if (rel === 'before') return `za sklepem ${expanded}`;
        if (rel === 'ahead') return `do sklepu ${expanded}`;
        return addSideSuffix(`przy sklepie ${expanded}`, side, true);
      },
    };
  }

  if (sub === 'bakery' && name.length <= 22) {
    return {
      displayName: name,
      category: 'bakery',
      salience: 70,
      phraseFor: (rel, side) => {
        if (rel === 'before') return 'za piekarnią';
        if (rel === 'ahead') return 'do piekarni';
        return addSideSuffix('przy piekarni', side, true);
      },
    };
  }

  // Tylko znane, duże budynki albo zamki/ratusze o czytelnej odmianie (bez drobnych pomników i ławeczek).
  if (poi.rank <= 20 && (cls === 'castle' || cls === 'town_hall')) {
    const label = cls === 'town_hall' ? 'ratusz' : 'zamek';
    return {
      displayName: name,
      category: cls,
      salience: 86,
      phraseFor: (rel, side) => {
        if (rel === 'before') return cls === 'town_hall' ? 'za ratuszem' : 'za zamkiem';
        if (rel === 'ahead') return cls === 'town_hall' ? 'do ratusza' : 'do zamku';
        return addSideSuffix(cls === 'town_hall' ? 'przy ratuszu' : `przy ${label}u`, side, true);
      },
    };
  }

  return null;
}
