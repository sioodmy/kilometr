// Uziemienie komunikatów pasażerskich w lokalnej bazie GTFS.
// Potok LLM zwraca linie i przystanki jako tekst (mianownik, ale nie zawsze
// identyczny z GTFS). Tutaj dopasowujemy je do route_id / stop_id, żeby
// aplikacja porównywała alert z konkretnym kursem i przystankiem na trasie
// pasażera zamiast po fuzzy stringach.
//
// Grounding jest po stronie aplikacji, nie potoku, bo GTFS zmienia się raz na
// dobę a disruptions.json co 20 minut: ID wyliczone serwerowo mogłyby chwilowo
// nie istnieć w bazie na telefonie. Tu zawsze mamy spójny stan z planerem.

import { normalizePolish } from '../gtfs/geo';
import { fuzzyMatchBatch } from '../gtfs/fuzzy';
import { gtfsStore, type LocalGtfsStore } from './routing/store';
import { getUiYieldBudgetMs, yieldToUiFrame } from './routing/yieldFrame';
import type { DisruptionAlert } from './mpkNews';

/** Przystanek uziemiony: nazwa z komunikatu -> stop_id + kanoniczna nazwa. */
export interface GroundedStop {
  /** Nazwa dokładnie taka, jakiej użył LLM. */
  raw: string;
  stop_id: string;
  /** Kanoniczna stop_name z GTFS. */
  name: string;
  platform_code?: string | null;
  lat: number;
  lon: number;
}

const PLATFORM_SUFFIX_RE = /\s+(0[1-9]|[1-9]\d)([a-z]?)$/i;
const STOP_ID_PLATFORM_RE = /(?:^|[_:\-\s])(0[1-9]|[1-9]\d)([a-z]?)$/i;

/** Normalizuje numer słupka do porównań (np. "02" -> "2", "01t" -> "1t"). */
export function normalizePlatformCode(code: string): string {
  const clean = code.trim().toLowerCase();
  if (!clean) return '';
  return clean.replace(/^0+(?=\d)/, '');
}

/**
 * Rozdziela nazwę przystanku i kod słupka z jawnego pola lub sufiksu nazwy.
 * Ignoruje 4-cyfrowe lata i liczby wewnątrz nazw (np. "Bitwy Warszawskiej 1920 r.", "3 Maja").
 */
export function parseStopNameAndPlatform(
  raw: string,
  explicitPlatform?: string | null,
): { baseName: string; platformCode: string | null } {
  const trimmed = (raw ?? '').trim().replace(/\s+/g, ' ');
  const explicit = explicitPlatform?.trim() || null;
  if (!trimmed) return { baseName: '', platformCode: explicit };

  const m = trimmed.match(PLATFORM_SUFFIX_RE);
  if (m && m.index != null && m.index > 0) {
    const extracted = `${m[1]}${m[2] ?? ''}`;
    const base = trimmed.slice(0, m.index).trim();
    if (explicit) {
      return {
        baseName:
          normalizePlatformCode(extracted) === normalizePlatformCode(explicit) ? base : trimmed,
        platformCode: explicit,
      };
    }
    return { baseName: base, platformCode: extracted };
  }
  return { baseName: trimmed, platformCode: explicit };
}

/** Linia uziemiona: oznaczenie z komunikatu -> route_id. */
interface GroundedLine {
  line: string;
  route_ids: string[];
}

export interface GroundedDisruption {
  /** Unikalne route_id wszystkich linii alertu. */
  routeIds: string[];
  /** Unikalne stop_id przystanków, których dotyczy alert. */
  stopIds: string[];
  /** Per-linia dopasowanie do route_id (tylko linie z trafieniem). */
  lines: GroundedLine[];
  /** Per-nazwa dopasowanie do stop_id (tylko nazwy z trafieniem). */
  stops: GroundedStop[];
}

interface StopIndex {
  /** normalized stop_name -> lista stop_id (nazwy mogą się powtarzać). */
  byName: Map<string, string[]>;
  /** Równoległe listy do fuzzyMatchBatch: nazwa i odpowiadający stop_id. */
  names: string[];
  ids: string[];
}

// Indeks budowany raz na generację sklepu (reset() przy imporcie czyści dane).
const indexCache = new WeakMap<LocalGtfsStore, { generation: number; stopCount: number; index: StopIndex }>();

// Grounding tego samego alertu liczymy raz: karta połączenia i ekran
// aktualności pytały o te same komunikaty przy każdym wejściu, a fuzzy
// dopasowanie dziesiątek nazw przystanków blokowało JS na setki ms.
// Klucz to tożsamość obiektu alertu (WeakMap), nie id: różne komunikaty
// potrafią mieć to samo id, a wtedy cache oddawał wynik innego alertu.
const groundCache = new WeakMap<
  DisruptionAlert,
  { generation: number; stopCount: number; value: GroundedDisruption }
>();

// Drugi poziom: cache po treści. fetchCityNews na każdym otwarciu ekranu
// szczegółów wymienia obiekty alertów na świeże, więc WeakMap nierelewantny,
// a grounding przelicza te same dane od zera (sekundy fuzzy na wątku JS).
// Fingerprint obejmuje tylko pola, których używa grounding.
function alertFingerprint(a: DisruptionAlert): string {
  return JSON.stringify([
    a.all_lines,
    a.line_changes ?? null,
    a.temporary_lines ?? null,
    a.impacted_lines ?? null,
    a.corridor ?? null,
    a.stops ?? null,
  ]);
}
const CONTENT_CACHE_MAX = 200;
const groundByContent = new Map<
  string,
  { fingerprint: string; generation: number; stopCount: number; value: GroundedDisruption }
>();

// Te same nazwy przystanków powtarzają się między alertami (korytarz objazdu
// i komunikat o linii wspominają te same słupki): wynik zapytania cache'ujemy
// po znormalizowanej nazwie, walidacja po generacji sklepu jak w indexCache.
const QUERY_CACHE_MAX = 1000;
const stopQueryCache = new WeakMap<
  LocalGtfsStore,
  {
    generation: number;
    stopCount: number;
    hits: Map<string, GroundedStop | null>;
  }
>();

function ensureStopQueryCache(store: LocalGtfsStore): Map<string, GroundedStop | null> {
  const cached = stopQueryCache.get(store);
  if (
    cached &&
    cached.generation === store.currentGeneration &&
    cached.stopCount === store.stops.size
  ) {
    return cached.hits;
  }
  const hits = new Map<string, GroundedStop | null>();
  stopQueryCache.set(store, {
    generation: store.currentGeneration,
    stopCount: store.stops.size,
    hits,
  });
  return hits;
}

function buildStopIndex(store: LocalGtfsStore): StopIndex {
  const byName = new Map<string, string[]>();
  const names: string[] = [];
  const ids: string[] = [];
  for (const stop of store.stops.values()) {
    const key = normalizePolish(stop.stop_name);
    const existing = byName.get(key);
    if (existing) {
      existing.push(stop.stop_id);
    } else {
      byName.set(key, [stop.stop_id]);
      // Wsadowe fuzzy szuka po unikalnych nazwach przystanków bez duplikatów słupków.
      names.push(key);
      ids.push(stop.stop_id);
    }
  }
  return { byName, names, ids };
}

const indexPromises = new WeakMap<
  LocalGtfsStore,
  { generation: number; stopCount: number; promise: Promise<StopIndex> }
>();

async function ensureStopIndexAsync(store: LocalGtfsStore): Promise<StopIndex> {
  const cached = indexCache.get(store);
  if (
    cached &&
    cached.generation === store.currentGeneration &&
    cached.stopCount === store.stops.size
  ) {
    return cached.index;
  }
  const pending = indexPromises.get(store);
  if (
    pending &&
    pending.generation === store.currentGeneration &&
    pending.stopCount === store.stops.size
  ) {
    return pending.promise;
  }
  const generation = store.currentGeneration;
  const stopCount = store.stops.size;
  const promise = (async () => {
    const byName = new Map<string, string[]>();
    const names: string[] = [];
    const ids: string[] = [];
    let sliceStart = performance.now();
    let count = 0;
    for (const stop of store.stops.values()) {
      const key = normalizePolish(stop.stop_name);
      const existing = byName.get(key);
      if (existing) {
        existing.push(stop.stop_id);
      } else {
        byName.set(key, [stop.stop_id]);
        names.push(key);
        ids.push(stop.stop_id);
      }
      if ((++count & 127) === 0 && performance.now() - sliceStart >= getUiYieldBudgetMs()) {
        await yieldToUiFrame();
        sliceStart = performance.now();
      }
    }
    const index = { byName, names, ids };
    if (store.currentGeneration === generation && store.stops.size === stopCount) {
      indexCache.set(store, { generation, stopCount, index });
    }
    return index;
  })();
  indexPromises.set(store, { generation, stopCount, promise });
  return promise;
}

function ensureStopIndex(store: LocalGtfsStore): StopIndex {
  const cached = indexCache.get(store);
  if (
    cached &&
    cached.generation === store.currentGeneration &&
    cached.stopCount === store.stops.size
  ) {
    return cached.index;
  }
  const index = buildStopIndex(store);
  indexCache.set(store, {
    generation: store.currentGeneration,
    stopCount: store.stops.size,
    index,
  });
  return index;
}

/** Próg fuzzyMatchBatch (0..100): exact=100, startsWith=90, no-space=98. */
const FUZZY_THRESHOLD = 80;

type StoreStopValue = LocalGtfsStore['stops'] extends Map<string, infer V> ? V : never;

function codeEquals(candidate: string | null | undefined, targetRaw: string, targetNorm: string): boolean {
  const clean = (candidate ?? '').trim().toLowerCase();
  if (!clean) return false;
  return clean === targetRaw || normalizePlatformCode(clean) === targetNorm;
}

function getExplicitStopPlatform(stop: StoreStopValue): string | null {
  const val = (stop as { platform_code?: string | null }).platform_code;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function pickPlatformCandidate(
  candidates: readonly string[],
  store: LocalGtfsStore,
  platformCode: string,
): string {
  const targetRaw = platformCode.trim().toLowerCase();
  const targetNorm = normalizePlatformCode(platformCode);
  if (!targetRaw || candidates.length <= 1) return candidates[0];

  // Najpierw sprawdzamy jawne pola i sufiks nazwy, dopiero potem końcówkę stop_id.
  for (const id of candidates) {
    const stop = store.stops.get(id);
    if (!stop) continue;
    if (codeEquals(stop.stop_code, targetRaw, targetNorm)) return id;
    if (codeEquals(getExplicitStopPlatform(stop), targetRaw, targetNorm)) return id;
    const suffix = parseStopNameAndPlatform(stop.stop_name).platformCode;
    if (codeEquals(suffix, targetRaw, targetNorm)) return id;
  }
  for (const id of candidates) {
    const idMatch = id.match(STOP_ID_PLATFORM_RE);
    if (idMatch && codeEquals(`${idMatch[1]}${idMatch[2] ?? ''}`, targetRaw, targetNorm)) {
      return id;
    }
  }
  return candidates[0];
}

function groundStopName(
  raw: string,
  index: StopIndex,
  store: LocalGtfsStore,
  platformCode?: string | null,
): GroundedStop | null {
  const query = normalizePolish(raw);
  if (!query) return null;

  const explicitPlat = platformCode?.trim() || null;
  const cacheKey = `${query}\u0000${explicitPlat?.toLowerCase() ?? ''}`;
  const hits = ensureStopQueryCache(store);
  const hit = hits.get(cacheKey);
  if (hit !== undefined) {
    return hit;
  }

  const parsed = parseStopNameAndPlatform(raw, explicitPlat);
  const effectivePlatform = parsed.platformCode;
  const baseNorm = normalizePolish(parsed.baseName);

  let stopId: string | null = null;

  // 1. Pełna nazwa (np. GTFS Warszawy/GZM trzyma "Małcużyńskiego 02" w stop_name).
  const exactFull = index.byName.get(query);
  if (exactFull && exactFull.length > 0) {
    stopId = effectivePlatform
      ? pickPlatformCandidate(exactFull, store, effectivePlatform)
      : exactFull[0];
  }

  // 2. Jawne platform_code doklejone do baseName (gdy GTFS ma "Małcużyńskiego 02", a LLM rozdzielił pola).
  if (!stopId && effectivePlatform && baseNorm) {
    const variants = [effectivePlatform, normalizePlatformCode(effectivePlatform)];
    for (const v of variants) {
      if (!v) continue;
      const combined = normalizePolish(`${parsed.baseName} ${v}`);
      const exactCombined = index.byName.get(combined);
      if (exactCombined && exactCombined.length > 0) {
        stopId = pickPlatformCandidate(exactCombined, store, effectivePlatform);
        break;
      }
    }
  }

  // 3. Sama nazwa bazowa z wyborem właściwego słupka po kodzie.
  if (!stopId && baseNorm && baseNorm !== query) {
    const exactBase = index.byName.get(baseNorm);
    if (exactBase && exactBase.length > 0) {
      stopId = effectivePlatform
        ? pickPlatformCandidate(exactBase, store, effectivePlatform)
        : exactBase[0];
    }
  }

  // 4. Dopasowanie rozmyte jako ostateczny fallback.
  if (!stopId) {
    const fuzzyQuery = baseNorm || query;
    const scores = fuzzyMatchBatch(fuzzyQuery, index.names);
    let bestScore = 0;
    let bestIdx = -1;
    for (let i = 0; i < scores.length; i++) {
      if (scores[i].matches && scores[i].score > bestScore) {
        bestScore = scores[i].score;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && bestScore >= FUZZY_THRESHOLD) {
      const candidates = index.byName.get(index.names[bestIdx]);
      if (candidates && candidates.length > 0 && effectivePlatform) {
        stopId = pickPlatformCandidate(candidates, store, effectivePlatform);
      } else {
        stopId = index.ids[bestIdx];
      }
    }
  }

  if (!stopId) {
    hits.set(cacheKey, null);
    return null;
  }
  const stop = store.stops.get(stopId);
  if (!stop) {
    hits.set(cacheKey, null);
    return null;
  }
  const resolvedPlatform =
    effectivePlatform ??
    parseStopNameAndPlatform(stop.stop_name).platformCode ??
    getExplicitStopPlatform(stop);
  const value: GroundedStop = {
    raw,
    stop_id: stopId,
    name: stop.stop_name,
    ...(resolvedPlatform ? { platform_code: resolvedPlatform } : {}),
    lat: stop.stop_lat,
    lon: stop.stop_lon,
  };
  if (hits.size > QUERY_CACHE_MAX) hits.clear();
  hits.set(cacheKey, value);
  return value;
}

/** Synchroniczne dopasowanie pojedynczej nazwy przystanku (opcjonalnie konkretnego słupka) do GTFS. */
export function resolveGroundedStopSync(
  raw: string,
  store: LocalGtfsStore = gtfsStore,
  platformCode?: string | null,
): GroundedStop | null {
  if (!raw || store.stops.size === 0) return null;
  return groundStopName(raw, ensureStopIndex(store), store, platformCode);
}

/**
 * Dopasowuje alert do GTFS. Zwraca puste listy, gdy sklep nie jest gotowy
 * (baza w imporcie): alerty są dodatkiem, nie mogą blokować trasy.
 */
export async function groundDisruption(alert: DisruptionAlert): Promise<GroundedDisruption> {
  const cached = groundCache.get(alert);
  if (
    cached &&
    cached.generation === gtfsStore.currentGeneration &&
    cached.stopCount === gtfsStore.stops.size
  ) {
    return cached.value;
  }

  const fingerprint = alertFingerprint(alert);
  const byContent = groundByContent.get(alert.id);
  if (
    byContent &&
    byContent.fingerprint === fingerprint &&
    byContent.generation === gtfsStore.currentGeneration &&
    byContent.stopCount === gtfsStore.stops.size
  ) {
    groundCache.set(alert, {
      generation: gtfsStore.currentGeneration,
      stopCount: gtfsStore.stops.size,
      value: byContent.value,
    });
    return byContent.value;
  }

  try {
    await gtfsStore.load();
  } catch {
    return { routeIds: [], stopIds: [], lines: [], stops: [] };
  }
  const index = await ensureStopIndexAsync(gtfsStore);

  const rawLines = new Set<string>();
  for (const l of alert.all_lines ?? []) if (l) rawLines.add(l);
  for (const lc of alert.line_changes ?? []) if (lc.line) rawLines.add(lc.line);
  for (const tl of alert.temporary_lines ?? []) if (tl.line) rawLines.add(tl.line);
  for (const imp of alert.impacted_lines ?? []) if (imp.line) rawLines.add(imp.line);

  const lines: GroundedLine[] = [];
  for (const line of rawLines) {
    const route_ids = gtfsStore.getRouteIdsByShortName(line);
    if (route_ids.length > 0) lines.push({ line, route_ids });
  }

  const rawStops = new Map<string, { name: string; platformCode: string | null }>();
  const addRawStop = (name?: string | null, platformCode?: string | null) => {
    if (!name) return;
    const plat = platformCode?.trim() || null;
    const key = `${name}\u0000${plat?.toLowerCase() ?? ''}`;
    if (!rawStops.has(key)) rawStops.set(key, { name, platformCode: plat });
  };
  if (alert.corridor) {
    addRawStop(alert.corridor.from_stop);
    addRawStop(alert.corridor.to_stop);
    for (const n of alert.corridor.stops ?? []) addRawStop(n);
  }
  for (const st of alert.stops ?? []) {
    addRawStop(st.name, st.platform_code);
    addRawStop(st.replaced_by);
  }
  for (const lc of alert.line_changes ?? []) {
    addRawStop(lc.from_stop);
    addRawStop(lc.to_stop);
    for (const n of lc.via ?? []) addRawStop(n);
    for (const n of lc.omitted_stops ?? []) addRawStop(n);
    for (const n of lc.temporary_stops ?? []) addRawStop(n);
    for (const n of lc.transfer_stops ?? []) addRawStop(n);
  }
  for (const imp of alert.impacted_lines ?? []) {
    for (const n of imp.omitted_stops ?? []) addRawStop(n);
    for (const n of imp.temporary_stops ?? []) addRawStop(n);
  }
  for (const tl of alert.temporary_lines ?? []) {
    for (const n of tl.via ?? []) addRawStop(n);
  }

  const stops: GroundedStop[] = [];
  let sliceStart = performance.now();
  for (const entry of rawStops.values()) {
    if (performance.now() - sliceStart >= getUiYieldBudgetMs()) {
      await yieldToUiFrame();
      sliceStart = performance.now();
    }
    const grounded = groundStopName(entry.name, index, gtfsStore, entry.platformCode);
    if (grounded) stops.push(grounded);
  }

  const value: GroundedDisruption = {
    routeIds: [...new Set(lines.flatMap((l) => l.route_ids))],
    stopIds: [...new Set(stops.map((s) => s.stop_id))],
    lines,
    stops,
  };
  groundCache.set(alert, {
    generation: gtfsStore.currentGeneration,
    stopCount: gtfsStore.stops.size,
    value,
  });
  if (groundByContent.size > CONTENT_CACHE_MAX) groundByContent.clear();
  groundByContent.set(alert.id, {
    fingerprint,
    generation: gtfsStore.currentGeneration,
    stopCount: gtfsStore.stops.size,
    value,
  });
  return value;
}
