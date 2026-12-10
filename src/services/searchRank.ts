// Ranking podpowiedzi wykonywany w Rust (`CMD_DEDUPE_AND_SORT`).
// Zasady: przystanki i stacje kolejowe zawsze przed adresami, adresy przed POI,
// w obrębie grupy dokładne dopasowanie, nazwa bez kary za dystans i waga.

import {
  BinaryReader,
  BinaryWriter,
  CMD_DEDUPE_AND_SORT,
  invokeRustSync,
} from '../../modules/kilometr-raptor';
import { distanceMeters, normalizePolish } from '../gtfs/geo';
import { fuzzyMatch } from '../gtfs/fuzzy';
import type { Suggestion } from '../types/models';
import { BOUNDS, activeBounds } from './gtfsConfig';

/**
 * Czy podpowiedź z indeksu POI lub Nominatim jest stacją/przystankiem kolejowym.
 * Lotniska współdzielą kategorię `train` w klasyfikacji POI, więc je wykluczamy.
 */
export function isRailwayStationSuggestion(
  item: Pick<Suggestion, 'kind' | 'category' | 'address' | 'aliases'>,
): boolean {
  if (item.kind === 'stop' || item.category !== 'train') return false;
  const meta = `${item.address ?? ''} ${item.aliases?.[0] ?? ''}`.toLowerCase();
  return !meta.includes('lotnisk') && !meta.includes('airport');
}

function candidateKindRank(item: Suggestion): number {
  if (item.kind === 'stop') return 0;
  if (isRailwayStationSuggestion(item)) return 1;
  if (item.kind === 'address') return 2;
  return 3;
}

/** Ścisły filtr: punkt w granicach aktywnego miasta. Viewbox Nominatim nie wystarcza. */
export function inCity(lat: number, lon: number): boolean {
  let b: { minLat: number; maxLat: number; minLon: number; maxLon: number } = BOUNDS;
  try {
    b = activeBounds();
  } catch {
    // storage jeszcze nie gotowy, legacy Wrocław
  }
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= b.minLat &&
    lat <= b.maxLat &&
    lon >= b.minLon &&
    lon <= b.maxLon
  );
}

/** Odległości liczone na końcu (cache trzyma surowe wyniki bez pozycji usera). */
export function withDistances(
  items: Suggestion[],
  userLat?: number,
  userLon?: number,
): Suggestion[] {
  if (userLat === undefined || userLon === undefined) return items;
  return items.map((item) => ({
    ...item,
    distanceM: Math.round(distanceMeters(userLat, userLon, item.lat, item.lon)),
  }));
}

/**
 * Kara za adres poza zasięgiem transportu (dystans do najbliższego przystanku
 * GTFS). 1:1 z `stop_penalty` w Rust: do 1,2 km bez kary, pełna od ~4,2 km.
 */
export function stopPenalty(stopM?: number): number {
  if (stopM == null || !Number.isFinite(stopM)) return 0;
  return Math.min(50, Math.max(0, (stopM - 1200) / 60));
}

const DIST_PENALTY_CAP = 40;
const DIST_PENALTY_PER_M = 250;

function distPenalty(s: Suggestion, hasUserPos: boolean): number {
  if (!hasUserPos) return 0;
  return Math.min(DIST_PENALTY_CAP, (s.distanceM ?? Infinity) / DIST_PENALTY_PER_M);
}

function nameScore(s: Suggestion, normQ: string): number {
  if (!normQ) return 50;
  const titleMatch = fuzzyMatch(normQ, s.title);
  let best = titleMatch.matches ? titleMatch.score : 0;
  for (const alias of s.aliases ?? []) {
    const aliasMatch = fuzzyMatch(normQ, alias);
    if (aliasMatch.matches) {
      const effective =
        s.kind === 'address' && !titleMatch.matches
          ? Math.max(30, aliasMatch.score - 20)
          : aliasMatch.score;
      if (effective > best) best = effective;
    }
  }
  if (s.address) {
    const addrMatch = fuzzyMatch(normQ, s.address);
    if (addrMatch.matches) {
      const effective = Math.max(30, addrMatch.score - 20);
      if (effective > best) best = effective;
    }
  }
  return best > 0 ? best : 10;
}

/** Bonus za popularność przystanku (waga = liczba odjazdów). */
function weightBonus(s: Suggestion): number {
  return Math.min(12, (s.weight ?? 0) / 100);
}

/** Przystanek/adres/POI z dopasowaniem nazwy lub prefiksu (nie literówką/środkiem słowa). */
const STRONG_MATCH_SCORE = 80;

/**
 * Deduplikacja ze współrzędnymi (~100 m) i ranking wykonywany natywnie w Rust:
 * przystanki i stacje kolejowe, potem adresy, potem POI (w obrębie silnych
 * i słabych dopasowań), dalej dokładne trafienie, wynik nazwy, dystans i waga.
 */
export function dedupeAndSort(
  local: Suggestion[],
  nominatim: Suggestion[],
  hasUserPos: boolean,
  normQ?: string,
): Suggestion[] {
  const combined = [...local, ...nominatim];
  if (combined.length === 0) return [];

  const w = new BinaryWriter(64 + combined.length * 96);
  w.u8Val(hasUserPos ? 1 : 0)
    .str(normQ ?? '')
    .u32(combined.length);

  for (let i = 0; i < combined.length; i++) {
    const item = combined[i];
    const kindCode = candidateKindRank(item);
    const hasDist = item.distanceM !== undefined && Number.isFinite(item.distanceM);
    const aliases = item.aliases ?? [];
    w.u32(i)
      .u8Val(kindCode)
      .str(item.title)
      .str(item.address ?? '')
      .str(item.category || item.kind)
      .f64(item.lat)
      .f64(item.lon)
      .u8Val(hasDist ? 1 : 0)
      .f64(hasDist ? item.distanceM! : 0)
      .f64(item.weight ?? 0)
      .u16(aliases.length);
    for (let j = 0; j < aliases.length; j++) {
      w.str(aliases[j]);
    }
  }

  const res = invokeRustSync(CMD_DEDUPE_AND_SORT, w.finish());
  if (res && res.byteLength >= 4) {
    const r = new BinaryReader(res);
    const outCount = r.u32();
    const out: Suggestion[] = new Array(outCount);
    for (let i = 0; i < outCount; i++) {
      out[i] = combined[r.u32()];
    }
    return out;
  }

  const seen = new Set<string>();
  const out: Suggestion[] = [];
  for (const item of combined) {
    const key = `${normalizePolish(item.title)}-${item.category || item.kind}-${item.lat.toFixed(3)}-${item.lon.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }

  const q = normalizePolish(normQ ?? '');
  const meta = new Map(
    out.map((s) => {
      const ns = nameScore(s, q);
      return [
        s,
        {
          strong: !q || ns >= STRONG_MATCH_SCORE,
          kindRank: candidateKindRank(s),
          exact: !!q && normalizePolish(s.title) === q,
          score: ns - distPenalty(s, hasUserPos) + weightBonus(s),
        },
      ];
    }),
  );

  out.sort((a, b) => {
    const ma = meta.get(a)!;
    const mb = meta.get(b)!;
    return (
      Number(mb.strong) - Number(ma.strong) ||
      ma.kindRank - mb.kindRank ||
      Number(mb.exact) - Number(ma.exact) ||
      mb.score - ma.score
    );
  });
  return out;
}
