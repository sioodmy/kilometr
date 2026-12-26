// Walidacja nazw własnych w analizie względem treści źródłowej.
// Model ma kopiować nazwy z komunikatu, a nie tworzyć własne formy typu
// "Krzków" zamiast "Krzyki" albo "Włochów" zamiast "Włochy".

const DIACRITICS = {
  ą: 'a',
  ć: 'c',
  ę: 'e',
  ł: 'l',
  ń: 'n',
  ó: 'o',
  ś: 's',
  ź: 'z',
  ż: 'z',
};

export function normalizeName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[ąćęłńóśźż]/g, (char) => DIACRITICS[char])
    .replace(/\s+/g, ' ')
    .trim();
}

function stem(value, length = 4) {
  return normalizeName(value).slice(0, length);
}

const CAPITALIZED_RE = /\b[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż]+(?:\s+[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż]+)*/g;

// Pomija pierwszy wyraz zdania: w polszczyźnie to zwykle zwykłe słowo z wielkiej litery.
function proseNames(text) {
  const names = [];
  for (const sentence of String(text ?? '').split(/(?<=[.!?:])\s+/)) {
    for (const match of sentence.matchAll(CAPITALIZED_RE)) {
      if (match.index === 0) continue;
      names.push(match[0]);
    }
  }
  return names;
}

const IGNORED_COMMON_WORDS = new Set([
  // Miesiące
  'styczen', 'stycznia', 'styczniu', 'luty', 'lutego', 'lutym', 'marzec', 'marca', 'marcu',
  'kwiecien', 'kwietnia', 'kwietniu', 'maj', 'maja', 'maju', 'czerwiec', 'czerwca', 'czerwcu',
  'lipiec', 'lipca', 'lipcu', 'sierpien', 'sierpnia', 'sierpniu', 'wrzesien', 'wrzesnia', 'wrzesniu',
  'pazdziernik', 'pazdziernika', 'pazdzierniku', 'listopad', 'listopada', 'listopadzie',
  'grudzien', 'grudnia', 'grudniu',
  // Święta i okresy
  'sylwester', 'sylwestra', 'sylwestrowa', 'sylwestrowy', 'sylwestrowym', 'sylwestrowego',
  'boze', 'bozego', 'narodzenie', 'narodzenia', 'nowy', 'nowego', 'rok', 'roku',
  'wigilia', 'wigilii', 'trzech', 'kroli', 'wszystkich', 'swietych', 'swieto', 'swieta',
  'wielkanoc', 'wielkanocy', 'majowka',
  // Skróty organizatorów i przewoźników
  'mpk', 'ztm', 'ztp', 'wtp', 'gzm', 'pkp', 'skm', 'kd', 'kmk', 'wkd', 'km', 'zkm', 'mzk',
  'zditm', 'mzdik', 'bkm', 'zdzit', 'kzk', 'pr', 'plk', 'imgw',
  // Ogólne rzeczowniki z wielkiej litery w tytułach i przystankach
  'dworzec', 'dworca', 'rondo', 'ronda', 'plac', 'placu', 'osiedle', 'osiedla',
  'metro', 'metra', 'galeria', 'galerii', 'aleja', 'alei', 'ulica', 'ulicy',
  'most', 'mostu', 'petla', 'petli', 'przystanek', 'przystanku', 'slupek', 'slupka',
  'linia', 'linii', 'linie', 'etap', 'kierunek', 'kierunku', 'komunikacja', 'komunikacji',
  'tramwaj', 'tramwaje', 'autobus', 'autobusy', 'bezplatne', 'przejazdy',
]);

function isIgnoredName(name) {
  const raw = String(name ?? '').trim();
  if (!raw || raw.toUpperCase() === 'P+R') return true;
  const words = normalizeName(raw).split(' ').filter(Boolean);
  if (words.length === 0) return true;
  return words.every((w) => w.length <= 2 || IGNORED_COMMON_WORDS.has(w));
}

// Nazwa może być odmieniona, ale jej rdzeń musi być w treści.
function nameMatchesSource(name, source) {
  const words = normalizeName(name)
    .split(' ')
    .filter((word) => word.length > 2 && !IGNORED_COMMON_WORDS.has(word));
  if (words.length === 0) return true;
  return words.every((word) => source.includes(word.slice(0, 4)));
}

/**
 * Zwraca nazwy własne, których nie ma w treści źródłowej ani w dozwolonym
 * zestawie przystanków GTFS linii z komunikatu lub całego miasta.
 * Prozę sprawdza po rdzeniu, żeby dopuścić poprawną odmianę, ale wyłapać
 * nazwy spoza treści. Przystanki sprawdza tak samo, bo w JSON mają być
 * w mianowniku.
 */
export function findUnknownNames(analysis, sourceText, allowedGtfsStops = null, allCityStops = null) {
  if (!analysis || analysis.is_transit_alert === false) return [];
  const source = normalizeName(sourceText);
  if (!source) return [];

  const unknown = new Set();
  const hasAllowedStop = (value) => {
    const norm = normalizeName(value);
    if (!norm) return false;
    if (allowedGtfsStops && allowedGtfsStops.size > 0 && allowedGtfsStops.has(norm)) return true;
    if (allCityStops && allCityStops.size > 0 && allCityStops.has(norm)) return true;
    return false;
  };

  for (const text of [
    analysis.headline,
    analysis.glance?.problem,
    analysis.glance?.solution,
    analysis.ticket_honoring?.summary,
    analysis.free_transit?.summary,
  ]) {
    for (const name of proseNames(text)) {
      if (isIgnoredName(name)) continue;
      if (!nameMatchesSource(name, source) && !hasAllowedStop(name)) unknown.add(name);
    }
  }

  const checkStop = (value) => {
    const normalized = normalizeName(value);
    if (!normalized || normalized === 'both') return;
    if (isIgnoredName(value)) return;
    if (hasAllowedStop(value)) return;
    if (!source.includes(stem(value))) unknown.add(value);
  };

  if (analysis.corridor) {
    checkStop(analysis.corridor.from_stop);
    checkStop(analysis.corridor.to_stop);
    for (const stop of analysis.corridor.stops || []) checkStop(stop);
  }

  for (const stop of analysis.stops || []) {
    checkStop(stop.name);
    checkStop(stop.replaced_by);
  }
  const checkLineChange = (lc) => {
    checkStop(lc.direction);
    checkStop(lc.from_stop);
    checkStop(lc.to_stop);
    for (const v of lc.via || []) checkStop(v);
    for (const stop of lc.omitted_stops || []) checkStop(stop);
    for (const stop of lc.temporary_stops || []) checkStop(stop);
    for (const stop of lc.transfer_stops || []) checkStop(stop);
  };
  for (const line of analysis.line_changes || []) checkLineChange(line);
  // Kompatybilność ze starym polem: analyzed przed 2026-11 używały impacted_lines.
  for (const line of analysis.impacted_lines || []) checkLineChange(line);
  for (const t of analysis.temporary_lines || []) {
    for (const v of t.via || []) checkStop(v);
  }

  return [...unknown];
}

const SLOP_PHRASES_RE =
  /\b(przepraszamy za (utrudnienia|niedogodności)|za utrudnienia przepraszamy|prosimy o wyrozumiałość)\b\.?/gi;

function cleanProseField(text) {
  if (typeof text !== 'string') return text;
  const cleaned = text
    .replace(/\u2014/g, ': ')
    .replace(/\s+\u2013\s+/g, ', ')
    .replace(/\s+--\s+/g, ', ')
    .replace(/\s+-\s+/g, ', ')
    .replace(SLOP_PHRASES_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,:;!?])/g, '$1')
    .trim();
  return cleaned;
}

function cleanMapLabel(value) {
  if (typeof value !== 'string') return null;
  const cleaned = cleanProseField(value)
    .replace(/[.,:;!?]+$/g, '')
    .toLowerCase()
    .trim();
  if (!cleaned) return null;
  const words = cleaned.split(/\s+/).slice(0, 3);
  let out = '';
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > 26 && out) break;
    out = next;
  }
  return (out.length > 26 ? out.slice(0, 26) : out).replace(/[.,:;!?]+$/g, "").trim();
}

/**
 * Czyści teksty wygenerowane przez LLM z pauz em dash (U+2014), spacjonowanych
 * łączników i urzędowych formułek grzecznościowych przed zapisem do R2.
 */
export function sanitizeAnalysisText(analysis) {
  if (!analysis || typeof analysis !== 'object') return analysis;
  if (typeof analysis.headline === 'string') {
    analysis.headline = cleanProseField(analysis.headline);
  }
  if ('map_label' in analysis) {
    analysis.map_label = cleanMapLabel(analysis.map_label);
  }
  if (analysis.glance && typeof analysis.glance === 'object') {
    if (typeof analysis.glance.problem === 'string') {
      analysis.glance.problem = cleanProseField(analysis.glance.problem);
    }
    if (typeof analysis.glance.solution === 'string') {
      analysis.glance.solution = cleanProseField(analysis.glance.solution) || null;
    }
    if (typeof analysis.glance.timeframe === 'string') {
      analysis.glance.timeframe = cleanProseField(analysis.glance.timeframe);
    }
  }
  if (analysis.corridor && typeof analysis.corridor.label === 'string') {
    analysis.corridor.label = cleanProseField(analysis.corridor.label);
  }
  if (analysis.ticket_honoring && typeof analysis.ticket_honoring.summary === 'string') {
    analysis.ticket_honoring.summary = cleanProseField(analysis.ticket_honoring.summary) || null;
  }
  if (analysis.free_transit && typeof analysis.free_transit.summary === 'string') {
    analysis.free_transit.summary = cleanProseField(analysis.free_transit.summary) || '';
  }
  for (const lc of analysis.line_changes || []) {
    if (typeof lc.details === 'string') lc.details = cleanProseField(lc.details);
  }
  for (const tl of analysis.temporary_lines || []) {
    if (typeof tl.details === 'string') tl.details = cleanProseField(tl.details);
  }
  for (const st of analysis.stops || []) {
    if (typeof st.details === 'string') st.details = cleanProseField(st.details);
  }
  return analysis;
}
