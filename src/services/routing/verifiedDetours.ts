import { distanceMeters, normalizePolish } from '../../gtfs/geo';
import type { LegDetourInfo } from '../../types/models';
import type {
  VerifiedDetour,
  VerifiedDetourHours,
  VerifiedDetourStopRef,
  VerifiedTemporaryLine,
} from '../delayTelemetry';
import type { LocalGtfsStore } from './store';
import type { TransitKind } from './network';

const STOP_MATCH_RADIUS_M = 280;

/** Metadane zweryfikowanego objazdu zapisane na skompilowanym wzorcu RAPTOR. */
export interface PatternDetourMeta {
  info: LegDetourInfo;
  /** Pierwsza pozycja (włącznie) w `stops` wzorca zmieniona przez objazd. */
  changeStartPos: number;
  /** Ostatnia pozycja (włącznie) w `stops` wzorca zmieniona przez objazd. */
  changeEndPos: number;
  /** Pozycja, od której czasy w `dep`/`arr` są szacowane przez objazd. */
  estimatedFromPos: number;
  /** 1 = przystanek objazdowy (spoza stałej trasy), 0 = stały przystanek linii. */
  temporaryMask: Uint8Array;
}

interface ResolvedDetour {
  detour: VerifiedDetour;
  lineNorm: string;
  mode: string;
  fromStopIdx: number | null;
  toStopIdx: number | null;
  detourStopIndices: number[];
  detourOffsetsSec: number[];
  detourTemporary: boolean[];
  omittedStopIndices: Set<number>;
  hoursSec: Array<[number, number]>;
}

function normalizeLine(raw: string | undefined): string {
  return (raw ?? '').trim().toUpperCase();
}

function normalizeStopKey(raw: string): string {
  return normalizePolish(raw)
    .replace(/^(?:ul|ulica|al|aleja|pl|plac|os|osiedle)\s+/i, '')
    .replace(/\s+\d{1,2}[a-z]?$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseClockToSec(raw: string): number | null {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 29 || min > 59) return null;
  return h * 3600 + min * 60;
}

function parseHoursWindows(hours: VerifiedDetourHours[] | undefined): Array<[number, number]> {
  if (!hours || hours.length === 0) return [];
  const out: Array<[number, number]> = [];
  for (const h of hours) {
    const from = parseClockToSec(h.from);
    const to = parseClockToSec(h.to);
    if (from == null || to == null) continue;
    out.push([from, to]);
  }
  return out;
}

function isSecInWindows(secOfDay: number, windows: Array<[number, number]>): boolean {
  if (windows.length === 0) return true;
  const mod = ((secOfDay % 86400) + 86400) % 86400;
  for (const [from, to] of windows) {
    if (from <= to) {
      if (mod >= from && mod <= to) return true;
    } else {
      // Okno przez północ (np. 18:00 do 06:00).
      if (mod >= from || mod <= to) return true;
    }
  }
  return false;
}

function modeMatches(detourMode: string, patternKind: TransitKind): boolean {
  if (detourMode === 'tram') return patternKind === 'tram';
  if (detourMode === 'bus' || detourMode === 'trolleybus') {
    return patternKind === 'bus' || patternKind === 'trolleybus';
  }
  if (detourMode === 'train') return patternKind === 'train';
  if (detourMode === 'subway') return patternKind === 'subway';
  return true;
}

/** Uziemia pojedynczy przystanek z RPi w lokalnym indeksie przystanków RAPTOR. */
function resolveStopIdx(
  ref: VerifiedDetourStopRef,
  store: LocalGtfsStore,
  stopIndex: Map<string, number>,
  stopIds: string[],
): number | null {
  const exact = stopIndex.get(ref.stopId);
  if (exact !== undefined) return exact;

  // Fallback gdy baza GTFS na telefonie ma inne stop_id (np. o dobę starsza niż na RPi).
  const targetNorm = normalizeStopKey(ref.name);
  let bestIdx: number | null = null;
  let bestDist = Infinity;

  for (let i = 0; i < stopIds.length; i++) {
    const s = store.stops.get(stopIds[i]);
    if (!s) continue;
    const dist = distanceMeters(ref.lat, ref.lon, s.stop_lat, s.stop_lon);
    if (dist > STOP_MATCH_RADIUS_M) continue;
    const norm = normalizeStopKey(s.stop_name);
    const nameMatch =
      targetNorm.length >= 3 &&
      (norm === targetNorm || norm.includes(targetNorm) || targetNorm.includes(norm));
    const score = nameMatch ? dist : dist + 140;
    if (score < bestDist) {
      bestDist = score;
      bestIdx = i;
    }
  }

  return bestIdx;
}

/** Przygotowuje mapę uziemionych objazdów po numerze linii dla pojedynczej kompilacji sieci. */
export function resolveVerifiedDetoursForStore(
  detours: VerifiedDetour[],
  store: LocalGtfsStore,
  stopIndex: Map<string, number>,
  stopIds: string[],
): Map<string, ResolvedDetour[]> {
  const byLine = new Map<string, ResolvedDetour[]>();
  if (detours.length === 0) return byLine;

  for (const d of detours) {
    const lineNorm = normalizeLine(d.line);
    if (!lineNorm) continue;

    const fromStopIdx = d.fromStop
      ? resolveStopIdx(d.fromStop, store, stopIndex, stopIds)
      : null;
    const toStopIdx = d.toStop
      ? resolveStopIdx(d.toStop, store, stopIndex, stopIds)
      : null;

    const detourStopIndices: number[] = [];
    const detourOffsetsSec: number[] = [];
    const detourTemporary: boolean[] = [];

    if (d.change === 'detour') {
      if (fromStopIdx == null || toStopIdx == null || !d.stops || d.stops.length < 3) {
        continue;
      }
      let allResolved = true;
      for (const st of d.stops) {
        const sidx = resolveStopIdx(st, store, stopIndex, stopIds);
        if (sidx == null) {
          allResolved = false;
          break;
        }
        // Pomijamy zdublowany ten sam stop_idx pod rząd.
        if (
          detourStopIndices.length > 0 &&
          detourStopIndices[detourStopIndices.length - 1] === sidx
        ) {
          continue;
        }
        detourStopIndices.push(sidx);
        detourOffsetsSec.push(Math.max(0, Math.round(st.offsetSec)));
        detourTemporary.push(Boolean(st.isTemporary));
      }
      if (!allResolved || detourStopIndices.length < 3) continue;
    }

    const omittedStopIndices = new Set<number>();
    for (const os of d.omittedStops ?? []) {
      const sidx = resolveStopIdx(os, store, stopIndex, stopIds);
      if (sidx != null) omittedStopIndices.add(sidx);
    }

    if (d.change === 'shortened' && toStopIdx == null) continue;
    if (d.change === 'stops_skipped' && omittedStopIndices.size === 0) continue;

    const resolved: ResolvedDetour = {
      detour: d,
      lineNorm,
      mode: d.mode,
      fromStopIdx,
      toStopIdx,
      detourStopIndices,
      detourOffsetsSec,
      detourTemporary,
      omittedStopIndices,
      hoursSec: parseHoursWindows(d.hours),
    };
    const arr = byLine.get(lineNorm);
    if (arr) arr.push(resolved);
    else byLine.set(lineNorm, [resolved]);
  }

  return byLine;
}

export interface CompiledPatternLike {
  id: string;
  routeId: string;
  routeKey: number;
  kind: TransitKind;
  n: number;
  stops: Int32Array;
  nTrips: number;
  tripIds: string[];
  dep: Int32Array;
  arr: Int32Array;
  offset: number;
  detour?: PatternDetourMeta;
  syntheticLine?: string;
  syntheticDirection?: string;
}

/** Zwraca pozycję przystanku o tym samym stopIdx lub tej samej nazwie (inny słupek węzła) na wzorcu. */
function findAnchorPosOnPattern(
  stops: Int32Array,
  targetIdx: number,
  store: LocalGtfsStore,
  stopIds: string[],
): number {
  for (let i = 0; i < stops.length; i++) {
    if (stops[i] === targetIdx) return i;
  }
  const targetStop = store.stops.get(stopIds[targetIdx]);
  if (!targetStop) return -1;
  const targetNorm = normalizeStopKey(targetStop.stop_name);
  if (targetNorm.length < 3) return -1;

  let bestPos = -1;
  let bestDist = Infinity;
  for (let i = 0; i < stops.length; i++) {
    const s = store.stops.get(stopIds[stops[i]]);
    if (!s) continue;
    if (normalizeStopKey(s.stop_name) !== targetNorm) continue;
    const dist = distanceMeters(targetStop.stop_lat, targetStop.stop_lon, s.stop_lat, s.stop_lon);
    if (dist <= 220 && dist < bestDist) {
      bestDist = dist;
      bestPos = i;
    }
  }
  return bestPos;
}

/**
 * Aplikuje zweryfikowane objazdy do pojedynczego skompilowanego wzorca RAPTOR.
 * Zwraca listę wzorców wynikowych (0 przy zawieszeniu, 1 przy pełnym objeździe,
 * 2 gdy objazd obowiązuje tylko w wybranych godzinach doby).
 */
export function applyVerifiedDetoursToPattern<T extends CompiledPatternLike>(
  pat: T,
  lineShortName: string | undefined,
  byLine: Map<string, ResolvedDetour[]>,
  store: LocalGtfsStore,
  stopIds: string[],
): T[] {
  const lineNorm = normalizeLine(lineShortName);
  const candidates = byLine.get(lineNorm);
  if (!candidates || candidates.length === 0) return [pat];

  for (const cand of candidates) {
    if (!modeMatches(cand.mode, pat.kind)) continue;

    if (cand.detour.change === 'cancelled') {
      return splitAndApplyByHours(pat, cand.hoursSec, 0, () => null);
    }

    if (cand.detour.change === 'detour') {
      if (cand.fromStopIdx == null || cand.toStopIdx == null) continue;
      const fromPos = findAnchorPosOnPattern(pat.stops, cand.fromStopIdx, store, stopIds);
      const toPos = findAnchorPosOnPattern(pat.stops, cand.toStopIdx, store, stopIds);
      if (fromPos < 0 || toPos <= fromPos + 1) continue;

      return splitAndApplyByHours(pat, cand.hoursSec, fromPos, (subPat) =>
        rewriteDetourSegment(subPat, cand, fromPos, toPos),
      );
    }

    if (cand.detour.change === 'shortened') {
      if (cand.toStopIdx == null) continue;
      const toPos = findAnchorPosOnPattern(pat.stops, cand.toStopIdx, store, stopIds);
      if (toPos <= 0 || toPos >= pat.n - 1) continue;

      return splitAndApplyByHours(pat, cand.hoursSec, 0, (subPat) =>
        truncatePatternAt(subPat, cand, toPos),
      );
    }

    if (cand.detour.change === 'stops_skipped') {
      const keepPos: number[] = [];
      for (let i = 0; i < pat.n; i++) {
        if (!cand.omittedStopIndices.has(pat.stops[i])) keepPos.push(i);
      }
      if (keepPos.length === pat.n || keepPos.length < 2) continue;

      return splitAndApplyByHours(pat, cand.hoursSec, 0, (subPat) =>
        dropSkippedStops(subPat, cand, keepPos),
      );
    }
  }

  return [pat];
}

function splitAndApplyByHours<T extends CompiledPatternLike>(
  pat: T,
  hoursSec: Array<[number, number]>,
  anchorPos: number,
  transform: (subPat: T) => T | null,
): T[] {
  if (hoursSec.length === 0) {
    const res = transform(pat);
    return res ? [res] : [];
  }

  const affectedTrips: number[] = [];
  const unaffectedTrips: number[] = [];
  for (let j = 0; j < pat.nTrips; j++) {
    const depSec = pat.dep[j * pat.n + anchorPos] - pat.offset;
    if (isSecInWindows(depSec, hoursSec)) affectedTrips.push(j);
    else unaffectedTrips.push(j);
  }

  if (affectedTrips.length === 0) return [pat];
  if (unaffectedTrips.length === 0) {
    const res = transform(pat);
    return res ? [res] : [];
  }

  const out: T[] = [];
  const unSub = slicePatternTrips(pat, unaffectedTrips, `${pat.id}~norm`);
  out.push(unSub);
  const affSub = slicePatternTrips(pat, affectedTrips, `${pat.id}~det`);
  const transformed = transform(affSub);
  if (transformed) out.push(transformed);
  return out;
}

function slicePatternTrips<T extends CompiledPatternLike>(
  pat: T,
  tripIndices: number[],
  nextId: string,
): T {
  const k = tripIndices.length;
  const n = pat.n;
  const dep = new Int32Array(k * n);
  const arr = new Int32Array(k * n);
  const tripIds = new Array<string>(k);
  for (let i = 0; i < k; i++) {
    const src = tripIndices[i];
    tripIds[i] = pat.tripIds[src];
    const srcOff = src * n;
    const dstOff = i * n;
    for (let s = 0; s < n; s++) {
      dep[dstOff + s] = pat.dep[srcOff + s];
      arr[dstOff + s] = pat.arr[srcOff + s];
    }
  }
  return {
    ...pat,
    id: nextId,
    nTrips: k,
    tripIds,
    dep,
    arr,
  };
}

function rewriteDetourSegment<T extends CompiledPatternLike>(
  pat: T,
  cand: ResolvedDetour,
  fromPos: number,
  toPos: number,
): T {
  const innerStops = cand.detourStopIndices.slice(1, -1);
  const innerOffsets = cand.detourOffsetsSec.slice(1, -1);
  const innerTemp = cand.detourTemporary.slice(1, -1);
  const detourTotalSec =
    cand.detourOffsetsSec[cand.detourOffsetsSec.length - 1] || cand.detour.detourDurationSec;

  const prefixLen = fromPos + 1;
  const suffixLen = pat.n - toPos;
  const newN = prefixLen + innerStops.length + suffixLen;

  const newStops = new Int32Array(newN);
  const temporaryMask = new Uint8Array(newN);

  for (let i = 0; i < prefixLen; i++) {
    newStops[i] = pat.stops[i];
  }
  for (let i = 0; i < innerStops.length; i++) {
    newStops[prefixLen + i] = innerStops[i];
    temporaryMask[prefixLen + i] = innerTemp[i] ? 1 : 0;
  }
  const newToPos = prefixLen + innerStops.length;
  for (let i = 0; i < suffixLen; i++) {
    newStops[newToPos + i] = pat.stops[toPos + i];
  }

  const newDep = new Int32Array(pat.nTrips * newN);
  const newArr = new Int32Array(pat.nTrips * newN);

  for (let j = 0; j < pat.nTrips; j++) {
    const oldOff = j * pat.n;
    const newOff = j * newN;

    for (let i = 0; i < prefixLen; i++) {
      newArr[newOff + i] = pat.arr[oldOff + i];
      newDep[newOff + i] = pat.dep[oldOff + i];
    }

    const fromDep = pat.dep[oldOff + fromPos];
    const origToArr = pat.arr[oldOff + toPos];
    const origSpan = Math.max(30, origToArr - fromDep);
    const deltaSec = detourTotalSec - origSpan;

    let prevT = fromDep;
    for (let i = 0; i < innerStops.length; i++) {
      const t = Math.max(prevT + 15, fromDep + innerOffsets[i]);
      newArr[newOff + prefixLen + i] = t;
      newDep[newOff + prefixLen + i] = t;
      prevT = t;
    }

    for (let i = 0; i < suffixLen; i++) {
      const shiftedArr = pat.arr[oldOff + toPos + i] + deltaSec;
      const shiftedDep = pat.dep[oldOff + toPos + i] + deltaSec;
      const safeArr = i === 0 ? Math.max(prevT + 15, shiftedArr) : shiftedArr;
      const safeDep = Math.max(safeArr, shiftedDep);
      newArr[newOff + newToPos + i] = safeArr;
      newDep[newOff + newToPos + i] = safeDep;
    }
  }

  // Chronimy FIFO między kolejnymi kursami po ewentualnych korektach per-kurs.
  enforceFifoMonotonicity(newArr, newDep, pat.nTrips, newN);

  const detourMeta: PatternDetourMeta = {
    info: {
      ...buildBaseDetourInfo(cand.detour),
      change: 'detour',
      deltaSec: cand.detour.deltaSec,
      estimatedTimes: true,
    },
    changeStartPos: fromPos,
    changeEndPos: newToPos,
    estimatedFromPos: fromPos + 1,
    temporaryMask,
  };

  return {
    ...pat,
    n: newN,
    stops: newStops,
    dep: newDep,
    arr: newArr,
    detour: detourMeta,
  };
}

function truncatePatternAt<T extends CompiledPatternLike>(
  pat: T,
  cand: ResolvedDetour,
  toPos: number,
): T {
  const newN = toPos + 1;
  const newStops = pat.stops.slice(0, newN);
  const newDep = new Int32Array(pat.nTrips * newN);
  const newArr = new Int32Array(pat.nTrips * newN);
  for (let j = 0; j < pat.nTrips; j++) {
    const oldOff = j * pat.n;
    const newOff = j * newN;
    for (let i = 0; i < newN; i++) {
      newArr[newOff + i] = pat.arr[oldOff + i];
      newDep[newOff + i] = pat.dep[oldOff + i];
    }
  }
  const detourMeta: PatternDetourMeta = {
    info: {
      ...buildBaseDetourInfo(cand.detour),
      change: 'shortened',
      deltaSec: 0,
      estimatedTimes: false,
    },
    changeStartPos: 0,
    changeEndPos: toPos,
    estimatedFromPos: newN,
    temporaryMask: new Uint8Array(newN),
  };
  return {
    ...pat,
    n: newN,
    stops: newStops,
    dep: newDep,
    arr: newArr,
    detour: detourMeta,
  };
}

function dropSkippedStops<T extends CompiledPatternLike>(
  pat: T,
  cand: ResolvedDetour,
  keepPos: number[],
): T {
  const newN = keepPos.length;
  const newStops = new Int32Array(newN);
  for (let i = 0; i < newN; i++) newStops[i] = pat.stops[keepPos[i]];
  const newDep = new Int32Array(pat.nTrips * newN);
  const newArr = new Int32Array(pat.nTrips * newN);
  for (let j = 0; j < pat.nTrips; j++) {
    const oldOff = j * pat.n;
    const newOff = j * newN;
    for (let i = 0; i < newN; i++) {
      const src = keepPos[i];
      newArr[newOff + i] = pat.arr[oldOff + src];
      newDep[newOff + i] = pat.dep[oldOff + src];
    }
  }
  const detourMeta: PatternDetourMeta = {
    info: {
      ...buildBaseDetourInfo(cand.detour),
      change: 'stops_skipped',
      deltaSec: 0,
      estimatedTimes: false,
    },
    changeStartPos: 0,
    changeEndPos: newN - 1,
    estimatedFromPos: newN,
    temporaryMask: new Uint8Array(newN),
  };
  return {
    ...pat,
    n: newN,
    stops: newStops,
    dep: newDep,
    arr: newArr,
    detour: detourMeta,
  };
}

function sanitizeGeometry(raw: [number, number][] | undefined): [number, number][] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  const out: [number, number][] = [];
  for (const pt of raw) {
    if (
      Array.isArray(pt) &&
      pt.length >= 2 &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1])
    ) {
      out.push([pt[0], pt[1]]);
    }
  }
  return out.length >= 2 ? out : undefined;
}

function buildBaseDetourInfo(
  d: VerifiedDetour,
): Pick<
  LegDetourInfo,
  'id' | 'alertId' | 'headline' | 'confirmations' | 'source' | 'maeSec' | 'confidence' | 'geometry'
> {
  const geometry = sanitizeGeometry(d.geometry);
  return {
    id: d.id,
    alertId: d.alertId,
    headline: d.headline || undefined,
    confirmations: d.confirmations,
    ...(d.source ? { source: d.source } : {}),
    ...(typeof d.maeSec === 'number' && Number.isFinite(d.maeSec) ? { maeSec: d.maeSec } : {}),
    ...(typeof d.confidence === 'number' && Number.isFinite(d.confidence)
      ? { confidence: d.confidence }
      : {}),
    ...(geometry ? { geometry } : {}),
  };
}

function modeToTransitKind(mode: string): TransitKind {
  switch (mode) {
    case 'tram':
      return 'tram';
    case 'train':
      return 'train';
    case 'subway':
      return 'subway';
    case 'trolleybus':
      return 'trolleybus';
    case 'cable':
      return 'cable';
    default:
      return 'bus';
  }
}

const DEFAULT_TEMP_START_SEC = 5 * 3600;
const DEFAULT_TEMP_END_SEC = 23 * 3600 + 30 * 60;

/**
 * Buduje syntetyczne wzorce RAPTOR dla zweryfikowanych linii zastępczych spoza GTFS.
 * Kursy są równomiernie rozłożone co `headwaySec` w oknie godzinowym doby.
 */
export function buildTemporaryLinePatterns(
  tempLines: VerifiedTemporaryLine[],
  store: LocalGtfsStore,
  base: { stopIndex: Map<string, number>; stopIds: string[] },
  nextRouteKeyStart: number,
  nowSecOfDay?: number,
): CompiledPatternLike[] {
  if (tempLines.length === 0) return [];
  const out: CompiledPatternLike[] = [];
  const routeKeyByLine = new Map<string, number>();
  let nextRouteKey = nextRouteKeyStart;

  for (const tl of tempLines) {
    if (!tl.stops || tl.stops.length < 2) continue;
    const headway = Math.round(tl.headwaySec);
    if (!Number.isFinite(headway) || headway < 120 || headway > 7200) continue;

    const stopIndices: number[] = [];
    const offsetsSec: number[] = [];
    let prevOffset = -1;
    for (const st of tl.stops) {
      const sidx = resolveStopIdx(st, store, base.stopIndex, base.stopIds);
      if (sidx == null) continue;
      if (stopIndices.length > 0 && stopIndices[stopIndices.length - 1] === sidx) continue;
      const rawOff = Math.max(0, Math.round(st.offsetSec));
      const off = prevOffset < 0 ? rawOff : Math.max(prevOffset + 15, rawOff);
      stopIndices.push(sidx);
      offsetsSec.push(off);
      prevOffset = off;
    }
    if (stopIndices.length < 2) continue;

    const baseOff = offsetsSec[0];
    if (baseOff > 0) {
      for (let i = 0; i < offsetsSec.length; i++) offsetsSec[i] -= baseOff;
    }

    const rawWindows = parseHoursWindows(tl.hours);
    const effectiveWindows: Array<[number, number]> =
      rawWindows.length > 0
        ? rawWindows.map(([from, to]) => (from <= to ? [from, to] : [from, to + 86400]))
        : [[DEFAULT_TEMP_START_SEC, DEFAULT_TEMP_END_SEC]];

    // Zakotwiczenie fazy siatki odjazdów na ostatnio zaobserwowanym kursie z GPS.
    const anchor =
      typeof tl.lastObservedDepartureSec === 'number' && Number.isFinite(tl.lastObservedDepartureSec)
        ? Math.round(tl.lastObservedDepartureSec)
        : null;

    const depSet = new Set<number>();
    for (const [winStart, winEnd] of effectiveWindows) {
      let first = winStart;
      if (anchor !== null) {
        const phase = ((anchor % headway) + headway) % headway;
        const rem = ((first % headway) + headway) % headway;
        const delta = (phase - rem + headway) % headway;
        first += delta;
      }
      for (let t = first; t <= winEnd; t += headway) {
        depSet.add(t);
      }
    }

    // Gdy linia jest aktywna poza standardowym oknem 05:00..23:30 bez jawnego `hours`,
    // utrzymujemy bieżącą siatkę wokół `nowSecOfDay` dla kursów nocnych.
    if (depSet.size === 0 && typeof nowSecOfDay === 'number' && Number.isFinite(nowSecOfDay)) {
      const safeNow = Math.max(0, Math.round(nowSecOfDay));
      depSet.add(safeNow);
    }

    const dep0s = Array.from(depSet).sort((a, b) => a - b);
    if (dep0s.length === 0) continue;

    const n = stopIndices.length;
    const nTrips = dep0s.length;
    const stops = Int32Array.from(stopIndices);
    const dep = new Int32Array(nTrips * n);
    const arr = new Int32Array(nTrips * n);
    const tripIds = new Array<string>(nTrips);

    for (let j = 0; j < nTrips; j++) {
      const dep0 = dep0s[j];
      tripIds[j] = `temp:${tl.id}:${dep0}`;
      const rowOff = j * n;
      for (let i = 0; i < n; i++) {
        const t = dep0 + offsetsSec[i];
        arr[rowOff + i] = t;
        dep[rowOff + i] = t;
      }
    }

    const kind = modeToTransitKind(tl.mode);
    const lineNorm = normalizeLine(tl.line) || tl.id;
    const rkLabel = `${kind}:${lineNorm}`;
    let routeKey = routeKeyByLine.get(rkLabel);
    if (routeKey === undefined) {
      routeKey = nextRouteKey++;
      routeKeyByLine.set(rkLabel, routeKey);
    }

    const geometry = sanitizeGeometry(tl.geometry);
    const temporaryMask = new Uint8Array(n);
    temporaryMask.fill(1);

    const detourMeta: PatternDetourMeta = {
      info: {
        id: tl.id,
        alertId: tl.alertId,
        headline: tl.headline || undefined,
        change: 'temporary_line',
        deltaSec: 0,
        confirmations: tl.confirmations,
        estimatedTimes: true,
        headwaySec: headway,
        ...(geometry ? { geometry } : {}),
      },
      changeStartPos: 0,
      changeEndPos: n - 1,
      estimatedFromPos: 0,
      temporaryMask,
    };

    out.push({
      id: `temp:${tl.id}`,
      routeId: `temp:${tl.id}`,
      routeKey,
      kind,
      n,
      stops,
      nTrips,
      tripIds,
      dep,
      arr,
      offset: 0,
      detour: detourMeta,
      syntheticLine: tl.line,
      syntheticDirection: tl.direction || tl.headline || '',
    });
  }

  return out;
}

function enforceFifoMonotonicity(
  arr: Int32Array,
  dep: Int32Array,
  nTrips: number,
  n: number,
): void {
  for (let j = 1; j < nTrips; j++) {
    const prevOff = (j - 1) * n;
    const curOff = j * n;
    for (let i = 0; i < n; i++) {
      if (arr[curOff + i] < arr[prevOff + i]) arr[curOff + i] = arr[prevOff + i];
      if (dep[curOff + i] < dep[prevOff + i]) dep[curOff + i] = dep[prevOff + i];
      if (dep[curOff + i] < arr[curOff + i]) dep[curOff + i] = arr[curOff + i];
    }
  }
}
