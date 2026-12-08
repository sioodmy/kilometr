import { fuzzyMatchBatch } from '../gtfs/fuzzy';
import { normalizePolish } from '../gtfs/geo';
import type { Suggestion } from '../types/models';
import { isRailwayStationSuggestion, stopPenalty } from './searchRank';

const HALF_LIFE_MS = 14 * 86400000;

/** Każdy wybór dodaje punkt; po 14 dniach jego wpływ maleje o połowę. */
export function frecency(item: Suggestion, now = Date.now()): number {
  const usage = item.searchUsage;
  if (!usage || !Number.isFinite(usage.score) || !Number.isFinite(usage.lastUsedAt)) return 0;
  return Math.max(0, usage.score) * 2 ** (-Math.max(0, now - usage.lastUsedAt) / HALF_LIFE_MS);
}

export function suggestionIdentity(item: Suggestion): string {
  return `${normalizePolish(item.title)}:${item.lat.toFixed(4)}:${item.lon.toFixed(4)}`;
}

/** Jedna paczka do silnika fuzzy obejmuje nazwy, aliasy i adresy. */
export function matchSuggestions(query: string, items: Suggestion[]): number[] {
  const targets = items.flatMap((item) => [item.title, ...(item.aliases ?? []), item.address]);
  const matches = fuzzyMatchBatch(query, targets);
  let offset = 0;
  return items.map((item) => {
    const titleMatch = matches[offset++];
    let score = titleMatch?.matches ? titleMatch.score : 0;
    const aliasCount = item.aliases?.length ?? 0;
    for (let i = 0; i < aliasCount; i++) {
      const aliasMatch = matches[offset++];
      if (aliasMatch?.matches) {
        // Alias adresu zawiera miejscowość; bez trafienia w tytuł karzemy go jak adres.
        const aliasScore =
          item.kind === 'address' && !titleMatch?.matches
            ? Math.max(30, aliasMatch.score - 20)
            : aliasMatch.score;
        score = Math.max(score, aliasScore);
      }
    }
    const address = matches[offset++];
    if (address?.matches) score = Math.max(score, address.score - 20);
    return score;
  });
}

function priorityTier(item: Suggestion, match: number, exact: boolean): number {
  const isSaved = item.savedIcon != null;
  if (isSaved && match >= 85) return exact ? 13 : 12;
  if (match >= 80) {
    if (item.kind === 'stop') return exact ? 11 : 10;
    if (isRailwayStationSuggestion(item)) return exact ? 9 : 8;
    if (item.kind === 'address') return exact ? 7 : 6;
    return exact ? 5 : 4;
  }
  if (isSaved && match >= 65) return 3;
  if ((item.kind === 'stop' || isRailwayStationSuggestion(item)) && match > 0) return 2;
  if (item.kind === 'address' && match > 0) return 1;
  return 0;
}

/** Frecency rozstrzyga remisy wewnątrz priorytetu: przystanki i stacje, potem adresy, potem POI. */
export function rankWithFrecency(
  items: Suggestion[],
  history: Suggestion[],
  query: string,
  now = Date.now(),
): Suggestion[] {
  const byId = new Map(history.map((item) => [item.id, item]));
  const byPlace = new Map(history.map((item) => [suggestionIdentity(item), item]));
  const matches = matchSuggestions(query, items);
  const normQuery = normalizePolish(query);
  return items
    .map((item, index) => {
      const remembered = byId.get(item.id) ?? byPlace.get(suggestionIdentity(item)) ?? item;
      const match = matches[index];
      const exact = Boolean(normQuery) && normalizePolish(item.title) === normQuery;
      const tier = priorityTier(item, match, exact);
      const usage = frecency(remembered, now);
      const bonus = 24 * usage / (usage + 4);
      const score =
        match +
        bonus -
        Math.min(40, (item.distanceM ?? 0) / 250) +
        Math.min(12, (item.weight ?? 0) / 100) -
        stopPenalty(item.stopM);
      return {
        item: remembered.searchUsage ? { ...item, searchUsage: remembered.searchUsage } : item,
        tier, score, index,
      };
    })
    .sort((a, b) => b.tier - a.tier || b.score - a.score || a.index - b.index)
    .map(({ item }) => item);
}
