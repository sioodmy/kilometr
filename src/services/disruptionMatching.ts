import { normalizePolish } from '../gtfs/geo';
import { normalizePlatformCode, parseStopNameAndPlatform } from './disruptionGrounding';
import type {
  DisruptionAlert,
  DisruptionFreeTransit,
  DisruptionScope,
  LineChange,
  MpkNewsItem,
} from './mpkNews';
import type { LocalGtfsStore } from './routing/store';
import type { Connection, Leg } from './routing/types';

type DisruptionMatchLevel = 'direct_stop' | 'corridor' | 'line' | 'citywide' | 'none';

export interface MatchedConnectionDisruption {
  item: MpkNewsItem;
  level: Exclude<DisruptionMatchLevel, 'none'>;
  affectedLegIndices: number[];
  matchedLines: string[];
  matchedStopNames: string[];
  isEmergency: boolean;
  replacementLine: string | null;
  directStopAction?: {
    stopName: string;
    platformCode?: string | null;
    action: string;
    replacedBy?: string | null;
    details: string;
  };
}

export interface MatchedStopDisruption {
  item: MpkNewsItem;
  stopName: string;
  platformCode: string | null;
  action: string;
  replacedBy: string | null;
  details: string;
  lines: string[];
  isEmergency: boolean;
  severity: DisruptionAlert['severity'];
}

export interface CitywideNotice {
  item: MpkNewsItem;
  headline: string;
  summary: string;
  timeframe: string;
  freeTransit: DisruptionFreeTransit | null;
}

const CITYWIDE_LINES_THRESHOLD = 20;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_RE = /^(\d{1,2}):(\d{2})$/;

const LEVEL_RANK: Record<Exclude<DisruptionMatchLevel, 'none'>, number> = {
  direct_stop: 0,
  corridor: 1,
  line: 2,
  citywide: 3,
};

const SEVERITY_RANK: Record<DisruptionAlert['severity'], number> = {
  blocking: 0,
  major: 1,
  minor: 2,
  info: 3,
};

const DIRECTION_STOPWORDS = new Set([
  'do',
  'na',
  'w',
  'z',
  'ze',
  'kierunku',
  'kierunek',
  'strone',
  'strony',
  'petla',
  'petli',
  'os',
  'osiedle',
  'pl',
  'plac',
  'ul',
  'al',
  'aleja',
  'dw',
  'dworzec',
]);

const DIRECTION_BOTH_RE = /^(?:both|oba\s+kierunki|obustronnie|w\s+obu\s+kierunkach)$/i;

/** Wyznacza zasięg utrudnienia, obsługując też starsze wpisy z cache R2 bez pola scope. */
export function inferDisruptionScope(
  alert: DisruptionAlert | undefined,
  fallbackLinesCount?: number,
): DisruptionScope {
  if (alert?.scope) return alert.scope;
  const linesCount = Math.max(alert?.all_lines?.length ?? 0, fallbackLinesCount ?? 0);
  if (linesCount > CITYWIDE_LINES_THRESHOLD) return 'citywide';
  const hasStops = (alert?.stops?.length ?? 0) > 0;
  const hasLineChanges = Boolean(alert?.line_changes && alert.line_changes.length > 0);
  if (hasStops && !alert?.corridor && !hasLineChanges) return 'stop';
  if (
    alert?.corridor ||
    alert?.line_changes?.some((lc) => lc.change === 'detour' || lc.change === 'shortened')
  ) {
    return 'corridor';
  }
  return 'line';
}

function parseBoundaryMs(raw: string | null | undefined, bound: 'from' | 'to'): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const dateOnly = trimmed.match(DATE_ONLY_RE);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]) - 1;
    const day = Number(dateOnly[3]);
    return bound === 'from'
      ? new Date(year, month, day, 0, 0, 0, 0).getTime()
      : new Date(year, month, day, 23, 59, 59, 999).getTime();
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function parseHhmmToMinutes(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const m = raw.trim().match(HHMM_RE);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function isTimeInHoursWindows(
  atMs: number,
  hours: readonly { from: string; to: string }[],
): boolean {
  if (hours.length === 0) return true;
  const d = new Date(atMs);
  const nowMin = d.getHours() * 60 + d.getMinutes();
  let hasValidWindow = false;
  for (const w of hours) {
    const fromMin = parseHhmmToMinutes(w.from);
    const toMin = parseHhmmToMinutes(w.to);
    if (fromMin === null || toMin === null) continue;
    hasValidWindow = true;
    if (fromMin <= toMin) {
      if (nowMin >= fromMin && nowMin <= toMin) return true;
    } else if (nowMin >= fromMin || nowMin <= toMin) {
      // Okno przechodzi przez północ (np. 22:00..04:00).
      return true;
    }
  }
  return !hasValidWindow;
}

function isWindowActiveAt(
  validFrom: string | null | undefined,
  validTo: string | null | undefined,
  atMs: number,
): boolean {
  const fromMs = parseBoundaryMs(validFrom, 'from');
  if (fromMs !== null && fromMs > atMs) return false;
  const toMs = parseBoundaryMs(validTo, 'to');
  if (toMs !== null && toMs < atMs) return false;
  return true;
}

/** Sprawdza, czy komunikat jest aktywny w podanym momencie (z uwzględnieniem okien godzinowych). */
export function isDisruptionActiveAt(alert: DisruptionAlert | undefined, atMs: number): boolean {
  if (!alert || !Number.isFinite(atMs)) return false;
  if (alert.is_transit_alert === false) return false;
  if (alert.is_resolved === true) return false;
  if (!isWindowActiveAt(alert.valid_from, alert.valid_to, atMs)) return false;

  const lineChanges = alert.line_changes ?? [];
  if (lineChanges.length > 0 && lineChanges.every((lc) => lc.hours && lc.hours.length > 0)) {
    return lineChanges.some((lc) => isTimeInHoursWindows(atMs, lc.hours));
  }
  return true;
}

function collectAlertLinesUpper(alert: DisruptionAlert, fallbackLines: readonly string[]): Set<string> {
  const out = new Set<string>();
  const add = (line?: string | null) => {
    const clean = (line ?? '').trim().toUpperCase();
    if (clean) out.add(clean);
  };
  for (const l of alert.all_lines ?? []) add(l);
  for (const lc of alert.line_changes ?? []) add(lc.line);
  for (const tl of alert.temporary_lines ?? []) add(tl.line);
  for (const imp of alert.impacted_lines ?? []) add(imp.line);
  for (const l of fallbackLines) add(l);
  return out;
}

interface NormalizedStopTarget {
  rawName: string;
  baseNorm: string;
  fullNorm: string;
  platformNorm: string | null;
  isDefinitivePlatform: boolean;
}

function buildStopTarget(stop: {
  stop_id?: string;
  stop_name: string;
  stop_code?: string | null;
  platform_code?: string | null;
}): NormalizedStopTarget {
  const fullNorm = normalizePolish(stop.stop_name);
  const parsedName = parseStopNameAndPlatform(stop.stop_name);
  const baseNorm = normalizePolish(parsedName.baseName) || fullNorm;
  const explicitPlat = stop.platform_code?.trim() || null;
  const stopCode = stop.stop_code?.trim() || null;

  if (explicitPlat) {
    return {
      rawName: stop.stop_name,
      baseNorm,
      fullNorm,
      platformNorm: normalizePlatformCode(explicitPlat),
      isDefinitivePlatform: true,
    };
  }
  if (parsedName.platformCode) {
    return {
      rawName: stop.stop_name,
      baseNorm,
      fullNorm,
      platformNorm: normalizePlatformCode(parsedName.platformCode),
      isDefinitivePlatform: true,
    };
  }
  if (stopCode) {
    // Długie kody (np. 5-cyfrowe we Wrocławiu) to numer przystanku, nie słupek 01..99.
    const looksLikePlatform = stopCode.length <= 3;
    return {
      rawName: stop.stop_name,
      baseNorm,
      fullNorm,
      platformNorm: normalizePlatformCode(stopCode),
      isDefinitivePlatform: looksLikePlatform,
    };
  }
  return {
    rawName: stop.stop_name,
    baseNorm,
    fullNorm,
    platformNorm: null,
    isDefinitivePlatform: false,
  };
}

function stopMatchesAlertRef(
  target: NormalizedStopTarget,
  refName: string,
  refPlatform?: string | null,
): boolean {
  if (!refName) return false;
  const refFullNorm = normalizePolish(refName);
  if (!refFullNorm) return false;
  const parsedRef = parseStopNameAndPlatform(refName, refPlatform);
  const refBaseNorm = normalizePolish(parsedRef.baseName) || refFullNorm;

  if (target.fullNorm !== refFullNorm && target.baseNorm !== refBaseNorm) {
    return false;
  }

  const refPlatNorm = parsedRef.platformCode ? normalizePlatformCode(parsedRef.platformCode) : null;
  if (!refPlatNorm || !target.platformNorm) return true;
  if (target.platformNorm === refPlatNorm) return true;
  // Jeśli stop_code to np. 5-cyfrowy identyfikator miasta, nie odrzucamy trafienia po nazwie.
  return !target.isDefinitivePlatform;
}

function directionTokens(raw: string): string[] {
  const norm = normalizePolish(raw);
  if (!norm) return [];
  return norm
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && !DIRECTION_STOPWORDS.has(tok));
}

function directionsCompatible(legDir: string, alertDir: string): boolean {
  const legNorm = normalizePolish(legDir);
  const alertNorm = normalizePolish(alertDir);
  if (!legNorm || !alertNorm) return true;
  if (legNorm === alertNorm || legNorm.includes(alertNorm) || alertNorm.includes(legNorm)) {
    return true;
  }
  const legToks = directionTokens(legDir);
  const alertToks = directionTokens(alertDir);
  if (legToks.length === 0 || alertToks.length === 0) return true;
  for (const a of alertToks) {
    const aStem = a.length >= 5 ? a.slice(0, 5) : a;
    for (const l of legToks) {
      if (a === l) return true;
      if (a.length >= 5 && l.length >= 5 && l.startsWith(aStem)) return true;
    }
  }
  return false;
}

function isConcreteDirection(dir: string | null | undefined): dir is string {
  const clean = (dir ?? '').trim();
  if (!clean) return false;
  return !DIRECTION_BOTH_RE.test(clean);
}

interface LegStopRef {
  target: NormalizedStopTarget;
  isBoardOrAlight: boolean;
}

function collectLegStops(leg: Leg, store?: LocalGtfsStore | null): LegStopRef[] {
  const out: LegStopRef[] = [];
  const pushStop = (
    name: string,
    stopId: string | undefined,
    explicitPlatform: string | undefined,
    isBoardOrAlight: boolean,
  ) => {
    if (!name) return;
    const storeStop = stopId && store ? store.stops.get(stopId) : undefined;
    const platformCode =
      explicitPlatform ??
      (storeStop ? ((storeStop as { platform_code?: string | null }).platform_code ?? null) : null);
    out.push({
      target: buildStopTarget({
        stop_id: stopId,
        stop_name: storeStop?.stop_name ?? name,
        stop_code: storeStop?.stop_code ?? null,
        platform_code: platformCode,
      }),
      isBoardOrAlight,
    });
  };

  pushStop(leg.fromStop, leg.fromStopId, leg.platformCode, true);
  pushStop(leg.toStop, leg.toStopId, undefined, true);
  for (const mid of leg.intermediateStops ?? []) {
    pushStop(mid.name, mid.stopId, undefined, false);
  }
  return out;
}

function parseLegDepartMs(leg: Leg): number | undefined {
  if (!leg.departAt || !leg.departAt.includes('T')) return undefined;
  const ms = Date.parse(leg.departAt);
  return Number.isFinite(ms) ? ms : undefined;
}

function resolveTravelMs(
  legs: readonly Leg[],
  queryTimeMs?: number,
): number | undefined {
  if (queryTimeMs !== undefined && Number.isFinite(queryTimeMs)) return queryTimeMs;
  for (const leg of legs) {
    if (leg.mode === 'walk' || leg.mode === 'bike') continue;
    const legMs = parseLegDepartMs(leg);
    if (legMs !== undefined) return legMs;
  }
  return undefined;
}

function lineChangesAllowTime(changes: readonly LineChange[], atMs: number | undefined): boolean {
  if (atMs === undefined || changes.length === 0) return true;
  if (!changes.every((lc) => lc.hours && lc.hours.length > 0)) return true;
  return changes.some((lc) => isTimeInHoursWindows(atMs, lc.hours));
}

function lineChangesAllowDirection(changes: readonly LineChange[], leg: Leg): boolean {
  if (changes.length === 0) return true;
  if (!changes.every((lc) => isConcreteDirection(lc.direction))) return true;
  const legDirs = [leg.direction, leg.toStop].filter((v): v is string => Boolean(v && v.trim()));
  if (legDirs.length === 0) return true;
  return changes.some((lc) => legDirs.some((ld) => directionsCompatible(ld, lc.direction!)));
}

function upgradeLevel(
  current: Exclude<DisruptionMatchLevel, 'none'> | null,
  next: Exclude<DisruptionMatchLevel, 'none'>,
): Exclude<DisruptionMatchLevel, 'none'> {
  if (!current) return next;
  return LEVEL_RANK[next] < LEVEL_RANK[current] ? next : current;
}

/**
 * Dopasowuje utrudnienia do odcinków połączenia (4 wymiary: czas, linia, kierunek, słupek).
 * Pomija komunikaty citywide, żeby np. rozkład świąteczny nie zaśmiecał każdej karty.
 */
export function matchDisruptionsToConnection(
  items: readonly MpkNewsItem[],
  connection: Pick<Connection, 'legs'>,
  queryTimeMs?: number,
  store?: LocalGtfsStore | null,
): MatchedConnectionDisruption[] {
  const results: MatchedConnectionDisruption[] = [];
  const baseTravelMs = resolveTravelMs(connection.legs, queryTimeMs);
  const legStopsCache = new Map<number, LegStopRef[]>();
  const getLegStops = (idx: number, leg: Leg): LegStopRef[] => {
    let cached = legStopsCache.get(idx);
    if (!cached) {
      cached = collectLegStops(leg, store);
      legStopsCache.set(idx, cached);
    }
    return cached;
  };

  for (const item of items) {
    const alert = item.disruption;
    if (!alert || alert.is_transit_alert === false || alert.is_resolved === true) continue;

    const scope = inferDisruptionScope(alert, item.lines.length);
    if (scope === 'citywide') continue;

    if (baseTravelMs !== undefined && !isDisruptionActiveAt(alert, baseTravelMs)) {
      continue;
    }

    const alertLines = collectAlertLinesUpper(alert, item.lines);
    let bestLevel: Exclude<DisruptionMatchLevel, 'none'> | null = null;
    const affectedLegIndices: number[] = [];
    const matchedLinesSet = new Set<string>();
    const matchedStopsSet = new Set<string>();
    let directStopAction: MatchedConnectionDisruption['directStopAction'] | undefined;
    let directStopFromBoardAlight = false;

    for (let legIdx = 0; legIdx < connection.legs.length; legIdx++) {
      const leg = connection.legs[legIdx];
      if (leg.mode === 'walk' || leg.mode === 'bike') continue;

      const legLineRaw = (leg.line ?? '').trim();
      const legLineUpper = legLineRaw.toUpperCase();
      const lineMatched =
        alertLines.size > 0 && legLineUpper.length > 0 && alertLines.has(legLineUpper);

      if (alertLines.size > 0 && !lineMatched) {
        continue;
      }

      const matchingChanges = (alert.line_changes ?? []).filter(
        (lc) => legLineUpper && lc.line.trim().toUpperCase() === legLineUpper,
      );
      const legTimeMs = parseLegDepartMs(leg) ?? baseTravelMs;
      if (!lineChangesAllowTime(matchingChanges, legTimeMs)) {
        continue;
      }

      const legStops = getLegStops(legIdx, leg);
      let legLevel: Exclude<DisruptionMatchLevel, 'none'> | null = null;
      let legHasDirectStop = false;

      // 1. Bezpośrednie trafienie w przystanek (alert.stops / omitted / temporary / transfer).
      for (const st of alert.stops ?? []) {
        if (st.lines.length > 0 && legLineUpper && !st.lines.some((l) => l.trim().toUpperCase() === legLineUpper)) {
          continue;
        }
        for (const legStop of legStops) {
          if (!stopMatchesAlertRef(legStop.target, st.name, st.platform_code)) continue;
          legHasDirectStop = true;
          legLevel = upgradeLevel(legLevel, 'direct_stop');
          matchedStopsSet.add(legStop.target.rawName);
          if (!directStopAction || (legStop.isBoardOrAlight && !directStopFromBoardAlight)) {
            directStopAction = {
              stopName: legStop.target.rawName,
              platformCode: st.platform_code ?? null,
              action: st.action,
              replacedBy: st.replaced_by ?? null,
              details: st.details,
            };
            directStopFromBoardAlight = legStop.isBoardOrAlight;
          }
        }
      }

      const changeSources =
        matchingChanges.length > 0
          ? matchingChanges
          : alertLines.size === 0
            ? (alert.line_changes ?? [])
            : [];
      for (const lc of changeSources) {
        const stopLists: { names: readonly string[]; action: string }[] = [
          { names: lc.omitted_stops ?? [], action: 'omitted' },
          { names: lc.temporary_stops ?? [], action: 'temporary' },
          { names: lc.transfer_stops ?? [], action: 'transfer' },
        ];
        for (const { names, action } of stopLists) {
          for (const stopName of names) {
            for (const legStop of legStops) {
              if (!stopMatchesAlertRef(legStop.target, stopName)) continue;
              legHasDirectStop = true;
              legLevel = upgradeLevel(legLevel, 'direct_stop');
              matchedStopsSet.add(legStop.target.rawName);
              if (!directStopAction || (legStop.isBoardOrAlight && !directStopFromBoardAlight)) {
                directStopAction = {
                  stopName: legStop.target.rawName,
                  action,
                  replacedBy: lc.replacement_line ?? null,
                  details: lc.details,
                };
                directStopFromBoardAlight = legStop.isBoardOrAlight;
              }
            }
          }
        }
      }

      for (const imp of alert.impacted_lines ?? []) {
        if (legLineUpper && imp.line.trim().toUpperCase() !== legLineUpper) continue;
        for (const stopName of [...(imp.omitted_stops ?? []), ...(imp.temporary_stops ?? [])]) {
          for (const legStop of legStops) {
            if (!stopMatchesAlertRef(legStop.target, stopName)) continue;
            legHasDirectStop = true;
            legLevel = upgradeLevel(legLevel, 'direct_stop');
            matchedStopsSet.add(legStop.target.rawName);
          }
        }
      }

      // Bez trafienia w konkretny przystanek odrzucamy przeciwny kierunek jazdy.
      if (!legHasDirectStop && !lineChangesAllowDirection(matchingChanges, leg)) {
        continue;
      }

      // 2. Korytarz (corridor.stops, from_stop..to_stop, lc.via).
      if (!legHasDirectStop) {
        const corridorNames: string[] = [];
        if (alert.corridor) {
          if (alert.corridor.from_stop) corridorNames.push(alert.corridor.from_stop);
          if (alert.corridor.to_stop) corridorNames.push(alert.corridor.to_stop);
          for (const n of alert.corridor.stops ?? []) corridorNames.push(n);
        }
        for (const lc of changeSources) {
          for (const n of lc.via ?? []) corridorNames.push(n);
        }
        for (const stopName of corridorNames) {
          for (const legStop of legStops) {
            if (!stopMatchesAlertRef(legStop.target, stopName)) continue;
            legLevel = upgradeLevel(legLevel, 'corridor');
            matchedStopsSet.add(legStop.target.rawName);
          }
        }
      }

      // 3. Poziom całej linii (wyłącznie gdy alert nie ogranicza się do pojedynczych słupków).
      if (!legLevel && lineMatched && scope !== 'stop') {
        legLevel = 'line';
      }

      if (legLevel) {
        affectedLegIndices.push(legIdx);
        if (legLineRaw) matchedLinesSet.add(legLineRaw);
        bestLevel = upgradeLevel(bestLevel, legLevel);
      }
    }

    if (!bestLevel || affectedLegIndices.length === 0) continue;

    const matchedUpper = new Set([...matchedLinesSet].map((l) => l.toUpperCase()));
    const replacementLine =
      alert.line_changes?.find(
        (lc) => Boolean(lc.replacement_line) && matchedUpper.has(lc.line.trim().toUpperCase()),
      )?.replacement_line ??
      alert.line_changes?.find((lc) => Boolean(lc.replacement_line))?.replacement_line ??
      alert.impacted_lines?.find(
        (imp) => Boolean(imp.replacement_line) && matchedUpper.has(imp.line.trim().toUpperCase()),
      )?.replacement_line ??
      alert.temporary_lines?.find((tl) =>
        tl.serves.some((s) => matchedUpper.has(s.trim().toUpperCase())),
      )?.line ??
      null;

    results.push({
      item,
      level: bestLevel,
      affectedLegIndices,
      matchedLines: [...matchedLinesSet],
      matchedStopNames: [...matchedStopsSet],
      isEmergency: alert.is_emergency,
      replacementLine,
      ...(directStopAction ? { directStopAction } : {}),
    });
  }

  results.sort((a, b) => {
    if (a.isEmergency !== b.isEmergency) return a.isEmergency ? -1 : 1;
    const levelDiff = LEVEL_RANK[a.level] - LEVEL_RANK[b.level];
    if (levelDiff !== 0) return levelDiff;
    const sevA = SEVERITY_RANK[a.item.disruption?.severity ?? 'info'];
    const sevB = SEVERITY_RANK[b.item.disruption?.severity ?? 'info'];
    return sevA - sevB;
  });

  return results;
}

/** Znajduje aktywne utrudnienia dotyczące konkretnego przystanku (i opcjonalnie linii/słupka). */
export function matchDisruptionsToStop(
  items: readonly MpkNewsItem[],
  stop: {
    stop_id?: string;
    stop_name: string;
    stop_code?: string | null;
    platform_code?: string | null;
  },
  options?: { line?: string | null; nowMs?: number },
): MatchedStopDisruption[] {
  const nowMs = options?.nowMs ?? Date.now();
  const filterLine = options?.line?.trim().toUpperCase() || null;
  const target = buildStopTarget(stop);
  const results: MatchedStopDisruption[] = [];

  for (const item of items) {
    const alert = item.disruption;
    if (!isDisruptionActiveAt(alert, nowMs) || !alert) continue;

    const alertLines = collectAlertLinesUpper(alert, item.lines);
    const lineAllowed = (entryLines: readonly string[]): boolean => {
      if (!filterLine) return true;
      if (entryLines.length > 0) {
        return entryLines.some((l) => l.trim().toUpperCase() === filterLine);
      }
      if (alertLines.size > 0) {
        return alertLines.has(filterLine);
      }
      return true;
    };

    let matched = false;
    for (const st of alert.stops ?? []) {
      if (!stopMatchesAlertRef(target, st.name, st.platform_code)) continue;
      if (!lineAllowed(st.lines)) continue;
      matched = true;
      results.push({
        item,
        stopName: target.rawName,
        platformCode: st.platform_code ?? parseStopNameAndPlatform(st.name).platformCode ?? null,
        action: st.action,
        replacedBy: st.replaced_by ?? null,
        details: st.details,
        lines: st.lines.length > 0 ? st.lines : [...alert.all_lines],
        isEmergency: alert.is_emergency,
        severity: alert.severity,
      });
      break;
    }
    if (matched) continue;

    for (const lc of alert.line_changes ?? []) {
      if (!lineAllowed([lc.line])) continue;
      if (lc.hours && lc.hours.length > 0 && !isTimeInHoursWindows(nowMs, lc.hours)) continue;
      const lists: { names: readonly string[]; action: string }[] = [
        { names: lc.omitted_stops ?? [], action: 'omitted' },
        { names: lc.temporary_stops ?? [], action: 'temporary' },
        { names: lc.transfer_stops ?? [], action: 'transfer' },
      ];
      for (const { names, action } of lists) {
        const hit = names.find((name) => stopMatchesAlertRef(target, name));
        if (!hit) continue;
        matched = true;
        results.push({
          item,
          stopName: target.rawName,
          platformCode: parseStopNameAndPlatform(hit).platformCode ?? null,
          action,
          replacedBy: lc.replacement_line ?? null,
          details: lc.details,
          lines: [lc.line],
          isEmergency: alert.is_emergency,
          severity: alert.severity,
        });
        break;
      }
      if (matched) break;
    }
    if (matched) continue;

    for (const imp of alert.impacted_lines ?? []) {
      if (!lineAllowed([imp.line])) continue;
      const lists: { names: readonly string[]; action: string }[] = [
        { names: imp.omitted_stops ?? [], action: 'omitted' },
        { names: imp.temporary_stops ?? [], action: 'temporary' },
      ];
      for (const { names, action } of lists) {
        const hit = names.find((name) => stopMatchesAlertRef(target, name));
        if (!hit) continue;
        matched = true;
        results.push({
          item,
          stopName: target.rawName,
          platformCode: parseStopNameAndPlatform(hit).platformCode ?? null,
          action,
          replacedBy: imp.replacement_line ?? null,
          details: imp.details,
          lines: [imp.line],
          isEmergency: alert.is_emergency,
          severity: alert.severity,
        });
        break;
      }
      if (matched) break;
    }
  }

  results.sort((a, b) => {
    if (a.isEmergency !== b.isEmergency) return a.isEmergency ? -1 : 1;
    return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  });

  return results;
}

/** Zwraca aktywne komunikaty ogólnowiejskie (np. kalendarz świąteczny) i darmowe przejazdy. */
export function extractCitywideNotices(
  items: readonly MpkNewsItem[],
  atMs: number = Date.now(),
): CitywideNotice[] {
  const notices: CitywideNotice[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const alert = item.disruption;
    if (!isDisruptionActiveAt(alert, atMs) || !alert) continue;

    const id = alert.id || item.id;
    if (seen.has(id)) continue;

    const isCitywide = inferDisruptionScope(alert, item.lines.length) === 'citywide';
    const hasActiveFreeTransit =
      alert.free_transit?.active === true &&
      isWindowActiveAt(alert.free_transit.valid_from, alert.free_transit.valid_to, atMs);

    if (!isCitywide && !hasActiveFreeTransit) continue;
    seen.add(id);

    const freeTransit = hasActiveFreeTransit ? alert.free_transit! : null;
    notices.push({
      item,
      headline: alert.headline || item.title,
      summary: freeTransit?.summary || alert.glance?.problem || item.description,
      timeframe: alert.glance?.timeframe || item.dateLabel,
      freeTransit,
    });
  }

  return notices;
}
