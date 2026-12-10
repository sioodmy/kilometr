// Lokalny indeks miejsc (POI) aktywnego miasta na telefonie.
// W miastach z osobną bazą POI korzysta z wieloźródłowego indeksu `poi_terms`
// (Overture + OSM + Wolt + CWOH + Wikidata), a w pozostałych miastach wraca
// do tabeli `pois` w bazie GTFS. Działa w 100% offline.

import { fuzzyMatchBatch } from '../gtfs/fuzzy';
import { distanceMeters, normalizePolish } from '../gtfs/geo';
import type { Suggestion } from '../types/models';
import { getActiveCityIdSync } from './cityStore';
import { findPoiCandidates, type PoiRow } from './gtfsDatabase';
import { hasPoiDb, queryRichPoiCandidates, type RichPoiRow } from './poiDatabase';

/** Kompatybilność wsteczna - baza POI synchronizuje się w tle przez poiSync. */
export function ensurePoiIndex(): void {}

const DIST_PENALTY_CAP = 40;
const DIST_PENALTY_PER_M = 250;

function scoreRichRowsBatch(
  rich: RichPoiRow[],
  normQ: string,
  nameMatches: { matches: boolean; score: number }[],
  hasPos: boolean,
  userLat?: number,
  userLon?: number,
): { row: RichPoiRow; score: number; distM?: number }[] {
  // Zbieramy wszystkie nietrafione po nazwie pola meta do jednego wywołania fuzzyMatchBatch,
  // zamiast wykonywać do 300 pojedynczych przejść przez mostek JNI/WASM.
  const metaTexts: string[] = [];
  const metaRefs: { idx: number; tagIdx: number; subIdx: number; addrIdx: number }[] = [];
  for (let i = 0; i < rich.length; i++) {
    if (nameMatches[i]?.matches && nameMatches[i].score > 0) continue;
    const row = rich[i];
    let tagIdx = -1;
    if (row.tags) {
      tagIdx = metaTexts.length;
      metaTexts.push(row.tags.replace(/,/g, ' '));
    }
    const subIdx = metaTexts.length;
    metaTexts.push(row.subtype);
    let addrIdx = -1;
    if (row.street || row.district) {
      addrIdx = metaTexts.length;
      metaTexts.push(`${row.district ?? ''} ${row.street ?? ''}`);
    }
    metaRefs.push({ idx: i, tagIdx, subIdx, addrIdx });
  }

  const metaResults = metaTexts.length > 0 ? fuzzyMatchBatch(normQ, metaTexts) : [];
  const metaBaseByRow = new Map<number, number>();
  for (const ref of metaRefs) {
    const tagMatch = ref.tagIdx >= 0 ? metaResults[ref.tagIdx] : undefined;
    const subMatch = metaResults[ref.subIdx];
    const addrMatch = ref.addrIdx >= 0 ? metaResults[ref.addrIdx] : undefined;
    const bestMeta = Math.max(
      tagMatch?.matches ? tagMatch.score : 0,
      subMatch?.matches ? subMatch.score : 0,
      addrMatch?.matches ? Math.max(55, addrMatch.score - 10) : 0,
    );
    if (bestMeta > 0) {
      metaBaseByRow.set(ref.idx, Math.min(84, Math.max(66, bestMeta - 6)));
    }
  }

  const scored: { row: RichPoiRow; score: number; distM?: number }[] = [];
  for (let i = 0; i < rich.length; i++) {
    const row = rich[i];
    const match = nameMatches[i];
    const base = match?.matches && match.score > 0 ? match.score : (metaBaseByRow.get(i) ?? 0);
    if (base <= 0) continue;
    const distM =
      hasPos && userLat !== undefined && userLon !== undefined
        ? Math.round(distanceMeters(userLat, userLon, row.lat, row.lon))
        : undefined;
    const rankBonus = Math.min(24, Math.round(row.rank / 42));
    const distPenalty = distM !== undefined ? Math.min(DIST_PENALTY_CAP, distM / DIST_PENALTY_PER_M) : 0;
    scored.push({ row, score: base + rankBonus - distPenalty, distM });
  }
  return scored;
}

function buildAliases(row: RichPoiRow): string[] | undefined {
  const out: string[] = [];
  if (row.subtype) out.push(row.subtype);
  if (row.tags) {
    for (const tag of row.tags.split(',')) {
      const clean = tag.trim();
      if (clean && !out.includes(clean)) out.push(clean);
      if (out.length >= 4) break;
    }
  }
  return out.length ? out : undefined;
}

/**
 * Wyszukiwarka POI: dla miast z osobną bazą używa `poi_terms` + rankingu jakości,
 * dla pozostałych miast korzysta z tabeli `pois` w bazie rozkładu.
 */
export async function searchPois(
  query: string,
  userLat?: number,
  userLon?: number,
  limit = 8,
): Promise<Suggestion[]> {
  const normQ = normalizePolish(query.trim());
  if (!normQ || normQ.length < 2) return [];
  const hasPos = userLat !== undefined && userLon !== undefined;
  const cityId = getActiveCityIdSync();

  if (await hasPoiDb(cityId).catch(() => false)) {
    const rich = await queryRichPoiCandidates(normQ, cityId, Math.max(60, limit * 5)).catch(
      () => [] as RichPoiRow[],
    );
    if (rich.length) {
      const matches = fuzzyMatchBatch(
        normQ,
        rich.map((row) => row.name),
      );
      const scored = scoreRichRowsBatch(rich, normQ, matches, hasPos, userLat, userLon);
      scored.sort((a, b) => b.score - a.score || b.row.rank - a.row.rank);
      return scored.slice(0, limit).map(({ row, distM }) => ({
        id: `poi-db-${row.id}`,
        title: row.name,
        address: row.address,
        kind: 'place' as const,
        category: row.category,
        aliases: buildAliases(row),
        weight: Math.round(row.rank * 1.2),
        lat: row.lat,
        lon: row.lon,
        distanceM: distM,
      }));
    }
  }

  const candidates = await findPoiCandidates(normQ).catch(() => [] as PoiRow[]);
  const matches = fuzzyMatchBatch(
    normQ,
    candidates.map((row) => row.name),
  );
  const scored: { row: PoiRow; score: number; distM?: number }[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const row = candidates[i];
    const match = matches[i];
    if (!match?.matches) continue;
    let distM: number | undefined;
    let score = match.score;
    if (hasPos && userLat !== undefined && userLon !== undefined) {
      distM = Math.round(distanceMeters(userLat, userLon, row.lat, row.lon));
      score -= Math.min(40, distM / 250);
    }
    scored.push({ row, score, distM });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ row, distM }) => ({
    id: `poi-osm-${row.osm_id.replace('/', '-')}`,
    title: row.name,
    address: row.address,
    kind: 'place' as const,
    category: row.category,
    lat: row.lat,
    lon: row.lon,
    distanceM: distM,
  }));
}
