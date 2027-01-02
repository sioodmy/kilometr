import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InteractionManager, Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { AltRoute, BusFront, ChevronRight, CircleCheck, Clock3, MapPin, RouteOff, Ticket, TriangleAlert } from './icons';
import { SkeletonBone, SkeletonPulse } from './SkeletonPulse';
import { elev, scheme, shape, type } from '../theme/tokens';
import { useStrings } from '../i18n';
import { LineBadge } from './LineBadge';
import type { Connection, Leg } from '../types/models';
import { useActiveCity } from '../services/cityStore';
import { normalizePolish } from '../gtfs/geo';
import {
  fetchCityNews,
  getCachedNews,
  isCachedNewsFresh,
  loadNewsCache,
  rememberNewsItemForDetail,
  type DisruptionAlert,
  type MpkNewsItem,
} from '../services/mpkNews';
import { groundDisruption, type GroundedDisruption } from '../services/disruptionGrounding';
import {
  inferDisruptionScope,
  matchDisruptionsToConnection,
  type MatchedConnectionDisruption,
} from '../services/disruptionMatching';
import { boardingDepartureMs } from '../services/routing/connectionTimes';
import { gtfsStore } from '../services/routing/store';
import { waitForUiScrollIdle, yieldToUiFrame } from '../services/routing/yieldFrame';
import { linesFromConnections, newsTouchesLines } from '../services/recentRouteLines';
import {
  alertsForConnection,
  getCachedAlertsForConnection,
  type TrainAlertItem,
  type TrainAlerts,
} from '../services/railTripAlerts';

const MAX_ROWS = 4;

/** Jak długo karta utrudnień na szczegółach wierzy cache'owi komunikatów. */
const NEWS_FRESH_MS = 10 * 60_000;

/** Tyle najpóźniej rusza praca odroczona po animacji otwarcia ekranu. */
const OPEN_DEFER_MS = 600;

type Status = 'loading' | 'error' | 'ready';

/** Zbiera surowe nazwy przystanków wspomniane w alercie do szybkiego pre-filtra przed fuzzy groundingiem. */
function collectRawDisruptionStops(d: DisruptionAlert): string[] {
  const out: string[] = [];
  if (d.corridor) {
    if (d.corridor.from_stop) out.push(d.corridor.from_stop);
    if (d.corridor.to_stop) out.push(d.corridor.to_stop);
    for (const n of d.corridor.stops ?? []) if (n) out.push(n);
  }
  for (const st of d.stops ?? []) {
    if (st.name) out.push(st.name);
    if (st.replaced_by) out.push(st.replaced_by);
  }
  for (const lc of d.line_changes ?? []) {
    if (lc.from_stop) out.push(lc.from_stop);
    if (lc.to_stop) out.push(lc.to_stop);
    for (const n of lc.via ?? []) if (n) out.push(n);
    for (const n of lc.omitted_stops ?? []) if (n) out.push(n);
    for (const n of lc.temporary_stops ?? []) if (n) out.push(n);
    for (const n of lc.transfer_stops ?? []) if (n) out.push(n);
  }
  for (const imp of d.impacted_lines ?? []) {
    for (const n of imp.omitted_stops ?? []) if (n) out.push(n);
    for (const n of imp.temporary_stops ?? []) if (n) out.push(n);
  }
  for (const tl of d.temporary_lines ?? []) {
    for (const n of tl.via ?? []) if (n) out.push(n);
  }
  return out;
}

/**
 * Szybki filtr (bez fuzzy po całym mieście): czy alert wspomina przystanek
 * z naszego połączenia. Pozwala uziemiać tylko 0-4 trafione alerty zamiast 50.
 */
function alertCouldTouchRouteStops(
  item: MpkNewsItem,
  routeStopNorms: readonly string[],
): boolean {
  if (!item.disruption || routeStopNorms.length === 0) return false;
  const rawStops = collectRawDisruptionStops(item.disruption);
  if (rawStops.length === 0) return false;
  for (let i = 0; i < rawStops.length; i++) {
    const norm = normalizePolish(rawStops[i]);
    if (!norm || norm.length < 3) continue;
    for (let j = 0; j < routeStopNorms.length; j++) {
      const routeStop = routeStopNorms[j];
      if (norm === routeStop || norm.includes(routeStop) || routeStop.includes(norm)) {
        return true;
      }
    }
  }
  return false;
}

/** Makieta karty utrudnień wyświetlana podczas wczytywania komunikatów MPK. */
const AlertsCardSkeleton = memo(function AlertsCardSkeleton({
  accessibilityLabel,
}: {
  accessibilityLabel: string;
}) {
  return (
    <View style={styles.container}>
      <SkeletonPulse style={styles.skeletonInner} accessibilityLabel={accessibilityLabel}>
        <View style={styles.sectionHeader}>
          <View style={styles.headerTitleGroup}>
            <SkeletonBone width={36} height={36} radius={12} />
            <SkeletonBone width="52%" height={16} radius={6} />
          </View>
          <SkeletonBone width={56} height={22} radius={shape.full} tone="subtle" />
        </View>
        <View style={styles.skeletonSubCard}>
          <View style={styles.alertHeaderRow}>
            <SkeletonBone width={78} height={20} radius={shape.full} />
            <SkeletonBone width={84} height={12} radius={5} tone="subtle" />
          </View>
          <View style={styles.linesRow}>
            <SkeletonBone width={34} height={22} radius={7} />
            <SkeletonBone width={38} height={22} radius={7} />
          </View>
          <SkeletonBone width="86%" height={15} radius={6} />
          <SkeletonBone width="64%" height={13} radius={5} tone="subtle" />
        </View>
      </SkeletonPulse>
    </View>
  );
});

function getTransitActionLabel(solutionText: string, s: ReturnType<typeof useStrings>): string {
  const lower = solutionText.toLowerCase();
  const hasReplacement =
    lower.includes('zastępcz') ||
    lower.includes('za tramwaj') ||
    lower.includes('za autobus') ||
    lower.includes('za pociąg') ||
    lower.includes('zka') ||
    lower.includes('replacement') ||
    lower.includes('ersatz');
  const hasDetour =
    lower.includes('objazd') ||
    lower.includes('objazdem') ||
    lower.includes('objazdy') ||
    lower.includes('zmienion') ||
    lower.includes('okrężn') ||
    lower.includes('detour') ||
    lower.includes('umleitung');

  if (hasReplacement && hasDetour) {
    return s.news.detourAndReplacement;
  }
  if (hasReplacement) {
    return s.news.replacementBus;
  }
  return s.news.detourLabel;
}

/**
 * Ujednolicona lista linii, których dotyczy dana zmiana / komunikat.
 */
function getDisruptionLines(item: MpkNewsItem): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const add = (raw?: string | number | null) => {
    if (raw == null) return;
    const clean = String(raw).trim().toUpperCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    result.push(clean);
  };

  if (item.disruption?.all_lines) {
    for (const l of item.disruption.all_lines) add(l);
  }
  if (item.disruption?.line_changes) {
    for (const lc of item.disruption.line_changes) add(lc.line);
  }
  if (item.disruption?.temporary_lines) {
    for (const tl of item.disruption.temporary_lines) add(tl.line);
  }
  if (item.disruption?.impacted_lines) {
    for (const imp of item.disruption.impacted_lines) add(imp.line);
  }
  if (item.lines) {
    for (const l of item.lines) add(l);
  }

  return result;
}

function stopActionLabel(action: string, news: ReturnType<typeof useStrings>['news']): string {
  switch (action) {
    case 'omitted': return news.stopActionOmitted;
    case 'relocated': return news.stopActionRelocated;
    case 'temporary': return news.stopActionTemporary;
    case 'board_opposite': return news.stopActionOpposite;
    case 'restored': return news.detail.stopRestored;
    case 'transfer': return news.detail.transferAtLabel;
    default: return news.stopActionOmitted;
  }
}

/**
 * Sprawdza, czy utrudnienie dotyczy linii z bieżącego połączenia.
 */
export function alertTouchesRoute(item: MpkNewsItem, lineSet: Set<string>): boolean {
  if (lineSet.size === 0) return false;
  if (inferDisruptionScope(item.disruption, item.lines.length) === 'citywide') return false;
  const alertLines = getDisruptionLines(item);
  if (alertLines.length > 0) {
    return alertLines.some((l) => lineSet.has(l));
  }
  return newsTouchesLines({ lines: [], title: item.title, description: item.description }, lineSet);
}

/**
 * Czyści powtarzające się statusy z timeframe w nagłówku,
 * np. "Od godz. 12:30 (ruch przywrócony)" -> "Od godz. 12:30".
 */
function cleanHeaderTimeframe(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  const withoutParentheses = trimmed.replace(/\s*\([^)]*\)\s*$/, '').trim();
  return withoutParentheses || trimmed;
}

/**
 * Karta pojedynczego utrudnienia miejskiego (autobus/tramwaj) w stylu Material 3 Expressive.
 */
const AlertSubCard = memo(function AlertSubCard({
  item,
  lineSet,
  grounded,
  match,
  appliedInRoute,
  onPress,
}: {
  item: MpkNewsItem;
  lineSet: Set<string>;
  grounded?: GroundedDisruption;
  match?: MatchedConnectionDisruption;
  appliedInRoute?: boolean;
  onPress: () => void;
}) {
  const s = useStrings();
  const isResolved = Boolean(item.disruption?.is_resolved);
  const isUrgent = Boolean(
    (item.disruption?.is_emergency || item.urgent) && !isResolved && !appliedInRoute,
  );
  const headline = item.disruption?.headline || item.title;
  const problem = item.disruption?.glance?.problem;
  const solution = item.disruption?.glance?.solution;
  const timeframe = cleanHeaderTimeframe(item.disruption?.glance?.timeframe || item.dateLabel);
  const freeTransit = item.disruption?.free_transit?.active ? item.disruption.free_transit : null;
  const directStopAction = match?.directStopAction;
  const isCorridorMatch = match?.level === 'corridor' && !directStopAction;

  const displayLines = useMemo(() => {
    const all = getDisruptionLines(item);
    if (all.length === 0) return [];
    const matched: string[] = [];
    const others: string[] = [];
    for (const l of all) {
      if (lineSet.has(l)) {
        matched.push(l);
      } else {
        others.push(l);
      }
    }
    return [...matched, ...others];
  }, [item, lineSet]);

  const changes = useMemo(() => {
    const d = item.disruption;
    if (d?.line_changes) return d.line_changes;
    return (d?.impacted_lines ?? []).map((imp) => ({
      line: imp.line,
      omitted_stops: imp.omitted_stops ?? [],
      replacement_line: imp.replacement_line ?? null,
    }));
  }, [item.disruption]);

  const replacementLine = useMemo(() => {
    if (match?.replacementLine) return match.replacementLine;
    if (changes.length === 0) return null;
    for (const imp of changes) {
      if ((!imp.line || lineSet.has(imp.line)) && imp.replacement_line) {
        return imp.replacement_line;
      }
    }
    for (const imp of changes) {
      if (imp.replacement_line) return imp.replacement_line;
    }
    return null;
  }, [changes, lineSet, match?.replacementLine]);

  const omittedStops = useMemo(() => {
    if (changes.length === 0) return [];
    const canonical = new Map((grounded?.stops ?? []).map((st) => [st.raw, st.name]));
    const set = new Set<string>();
    for (const imp of changes) {
      if ((!imp.line || lineSet.has(imp.line)) && Array.isArray(imp.omitted_stops)) {
        for (const st of imp.omitted_stops) set.add(canonical.get(st) ?? st);
      }
    }
    if (set.size === 0) {
      for (const imp of changes) {
        if (Array.isArray(imp.omitted_stops)) {
          for (const st of imp.omitted_stops) set.add(canonical.get(st) ?? st);
        }
      }
    }
    return [...set];
  }, [changes, lineSet, grounded]);

  const lineChangeRows = useMemo(() => {
    const d = item.disruption;
    const canonical = new Map((grounded?.stops ?? []).map((st) => [st.raw, st.name]));
    const rows: Array<{ key: string; kind: 'cancelled' | 'detour' | 'special'; text: string }> = [];
    const touched = (line: string) => lineSet.size === 0 || lineSet.has(line.trim().toUpperCase());
    for (const lc of d?.line_changes ?? []) {
      if (!touched(lc.line)) continue;
      const hours =
        lc.hours && lc.hours.length > 0
          ? ` (${lc.hours.map((h) => `${h.from}-${h.to}`).join(', ')})`
          : '';
      if (lc.change === 'cancelled') {
        rows.push({
          key: `c:${lc.line}`,
          kind: 'cancelled',
          text: `${s.news.lineSuspended(lc.line)}${hours}`,
        });
      } else if (lc.change === 'detour' && lc.via && lc.via.length > 0) {
        const via = lc.via.map((v) => canonical.get(v) ?? v).join(' \u2192 ');
        rows.push({
          key: `d:${lc.line}`,
          kind: 'detour',
          text: `${s.news.lineDetour(lc.line)}: ${via}${hours}`,
        });
      }
    }
    for (const tl of d?.temporary_lines ?? []) {
      if (tl.via && tl.via.length > 0) {
        const via = tl.via.map((v) => canonical.get(v) ?? v).join(' \u2192 ');
        const freq = tl.frequency_min ? `, ${s.news.everyNMin(tl.frequency_min)}` : '';
        rows.push({
          key: `t:${tl.line}`,
          kind: 'special',
          text: `${s.news.specialLine(tl.line)}: ${via}${freq}`,
        });
      }
    }
    return rows;
  }, [item.disruption, lineSet, grounded, s]);

  const canOpen = Boolean(item.link || item.disruption);

  return (
    <Pressable
      onPress={canOpen ? onPress : undefined}
      accessibilityRole={canOpen ? 'button' : 'alert'}
      accessibilityLabel={`${headline}. ${solution ?? ''}`}
      android_ripple={canOpen ? { color: scheme.outlineVariant } : undefined}
      style={({ pressed }) => [
        styles.alertCard,
        isUrgent
          ? styles.alertCardUrgent
          : isResolved
            ? styles.alertCardResolved
            : styles.alertCardNormal,
        canOpen && pressed && styles.alertCardPressed,
      ]}
    >
      <View style={styles.alertHeaderRow}>
        <View style={styles.statusChip}>
          {isResolved ? (
            <View style={styles.resolvedBadge}>
              <CircleCheck size={12} color={scheme.onPrimaryContainer} />
              <Text style={styles.resolvedBadgeText}>{s.news.resolved}</Text>
            </View>
          ) : appliedInRoute ? (
            <View style={styles.resolvedBadge}>
              <AltRoute size={12} color={scheme.onPrimaryContainer} />
              <Text style={styles.resolvedBadgeText}>{s.news.appliedInRoute}</Text>
            </View>
          ) : isUrgent ? (
            <View style={styles.urgentBadge}>
              <TriangleAlert size={12} color={scheme.onWarningContainer} />
              <Text style={styles.urgentBadgeText}>{s.news.urgentChip}</Text>
            </View>
          ) : (
            <View style={styles.infoBadge}>
              <Clock3 size={12} color={scheme.onSecondaryContainer} />
              <Text style={styles.infoBadgeText}>{s.news.plannedChip}</Text>
            </View>
          )}
        </View>

        <View style={styles.alertHeaderRight}>
          {timeframe ? (
            <Text style={styles.timeframeText} numberOfLines={1} ellipsizeMode="tail">
              {timeframe}
            </Text>
          ) : null}
          {canOpen && <ChevronRight size={16} color={scheme.onSurfaceVariant} />}
        </View>
      </View>

      {displayLines.length > 0 && (
        <View style={styles.linesRow}>
          {displayLines.map((line) => (
            <LineBadge key={line} line={line} compact active={lineSet.has(line)} />
          ))}
        </View>
      )}

      <Text style={styles.headlineText} numberOfLines={2}>
        {headline}
      </Text>

      {directStopAction ? (
        <View style={styles.directStopBox}>
          <View style={styles.directStopHeader}>
            <MapPin size={14} color={isUrgent ? scheme.onWarningContainer : scheme.onSecondaryContainer} />
            <Text
              style={[
                styles.directStopTitle,
                { color: isUrgent ? scheme.onWarningContainer : scheme.onSecondaryContainer },
              ]}
              numberOfLines={2}
            >
              {[
                s.news.directStopImpact,
                directStopAction.platformCode
                  ? s.news.stopPlatformBadge(directStopAction.platformCode)
                  : undefined,
              ].filter(Boolean).join(' · ')}
            </Text>
          </View>
          <Text style={styles.directStopBody}>
            {[
              directStopAction.stopName,
              directStopAction.action === 'replaced_by' && directStopAction.replacedBy
                ? s.news.stopActionReplacedBy(directStopAction.replacedBy)
                : stopActionLabel(directStopAction.action, s.news),
            ].join(' · ')}
          </Text>
          {directStopAction.details ? (
            <Text style={styles.directStopDetails}>{directStopAction.details}</Text>
          ) : null}
          {directStopAction.replacedBy && directStopAction.action !== 'replaced_by' ? (
            <Text style={styles.directStopReplaced}>
              {s.news.stopActionReplacedBy(directStopAction.replacedBy)}
            </Text>
          ) : null}
        </View>
      ) : isCorridorMatch ? (
        <View style={styles.corridorRow}>
          <MapPin size={13} color={scheme.primary} />
          <Text style={styles.corridorText}>{s.news.corridorImpact}</Text>
        </View>
      ) : null}

      {freeTransit ? (
        <View style={styles.freeTransitBox}>
          <Ticket size={14} color={scheme.onPrimaryContainer} />
          <View style={styles.freeTransitContent}>
            <Text style={styles.freeTransitTitle}>{s.news.freeTransitTitle}</Text>
            {freeTransit.summary ? (
              <Text style={styles.freeTransitSummary}>{freeTransit.summary}</Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {problem && (!headline || problem.trim() !== headline.trim()) ? (
        <Text style={styles.problemText}>{problem}</Text>
      ) : null}

      {solution ? (
        <View style={styles.solutionBox}>
          <View style={styles.solutionHeader}>
            <BusFront size={14} color={isUrgent ? scheme.warning : scheme.primary} />
            <Text
              style={[styles.solutionLabel, { color: isUrgent ? scheme.warning : scheme.primary }]}
            >
              {getTransitActionLabel(solution, s)}
            </Text>
          </View>
          <Text style={styles.solutionText}>{solution}</Text>
        </View>
      ) : null}

      {replacementLine ? (
        <View style={styles.replacementRow}>
          <BusFront size={13} color={scheme.primary} />
          <Text style={styles.replacementText} numberOfLines={1}>
            {replacementLine}
          </Text>
        </View>
      ) : null}

      {omittedStops.length > 0 ? (
        <View style={styles.omittedRow}>
          <RouteOff size={13} color={scheme.onSurfaceVariant} />
          <Text style={styles.omittedText} numberOfLines={1}>
            {s.news.omittedStopsPrefix} {omittedStops.join(', ')}
          </Text>
        </View>
      ) : null}

      {lineChangeRows.map((row) => (
        <View key={row.key} style={styles.changeRow}>
          {row.kind === 'cancelled' ? (
            <RouteOff size={13} color={scheme.error} />
          ) : (
            <BusFront size={13} color={scheme.primary} />
          )}
          <Text style={styles.changeText}>{row.text}</Text>
        </View>
      ))}
    </Pressable>
  );
});

/**
 * Karta pojedynczego utrudnienia kolejowego (PKP PLK / PKP Intercity / zbiorkom).
 */
const TrainAlertSubCard = memo(function TrainAlertSubCard({
  leg,
  alert,
  onPress,
}: {
  leg: Leg;
  alert: TrainAlertItem;
  onPress?: () => void;
}) {
  const s = useStrings();
  const isResolved = Boolean(alert.isResolved);
  const isUrgent = Boolean((alert.isUrgent ?? true) && !isResolved);
  const headline = alert.title;
  const problem = alert.description;
  const solution = alert.solution;
  const timeframe = alert.timeframe;

  const trainDetail = useMemo(() => {
    const parts: string[] = [];
    if (leg.trainName) {
      parts.push(`"${leg.trainName}"`);
    }
    const route = leg.direction || (leg.toStop ? `kier. ${leg.toStop}` : null);
    if (route) {
      parts.push(route);
    }
    return parts.join(' \u00b7 ');
  }, [leg.trainName, leg.direction, leg.toStop]);

  const canOpen = Boolean(alert.link && onPress);

  return (
    <Pressable
      onPress={canOpen ? onPress : undefined}
      accessibilityRole={canOpen ? 'button' : 'alert'}
      accessibilityLabel={`${s.railAlerts.cardA11y(leg.line ?? leg.trainNumber ?? s.railAlerts.fallbackLine)}. ${headline}. ${problem ?? ''}`}
      android_ripple={canOpen ? { color: scheme.outlineVariant } : undefined}
      style={({ pressed }) => [
        styles.alertCard,
        isUrgent
          ? styles.alertCardUrgent
          : isResolved
            ? styles.alertCardResolved
            : styles.alertCardNormal,
        canOpen && pressed && styles.alertCardPressed,
      ]}
    >
      <View style={styles.alertHeaderRow}>
        <View style={styles.statusChip}>
          {isResolved ? (
            <View style={styles.resolvedBadge}>
              <CircleCheck size={12} color={scheme.onPrimaryContainer} />
              <Text style={styles.resolvedBadgeText}>{s.news.resolved}</Text>
            </View>
          ) : isUrgent ? (
            <View style={styles.urgentBadge}>
              <TriangleAlert size={12} color={scheme.onWarningContainer} />
              <Text style={styles.urgentBadgeText}>{s.news.urgentChip}</Text>
            </View>
          ) : (
            <View style={styles.infoBadge}>
              <Clock3 size={12} color={scheme.onSecondaryContainer} />
              <Text style={styles.infoBadgeText}>{s.news.plannedChip}</Text>
            </View>
          )}
        </View>

        <View style={styles.alertHeaderRight}>
          {timeframe ? (
            <Text style={styles.timeframeText} numberOfLines={1} ellipsizeMode="tail">
              {timeframe}
            </Text>
          ) : null}
          {canOpen && <ChevronRight size={16} color={scheme.onSurfaceVariant} />}
        </View>
      </View>

      <View style={styles.linesRow}>
        <LineBadge mode="train" leg={leg} line={leg.line ?? leg.trainNumber} compact active />
        {trainDetail ? (
          <View style={styles.trainNameChip}>
            <Text style={styles.trainNameText} numberOfLines={1} ellipsizeMode="tail">
              {trainDetail}
            </Text>
          </View>
        ) : null}
      </View>

      <Text style={styles.headlineText} numberOfLines={2}>
        {headline}
      </Text>

      {problem && (!headline || problem.trim() !== headline.trim()) ? (
        <Text style={styles.problemText}>{problem}</Text>
      ) : null}

      {solution ? (
        <View style={styles.solutionBox}>
          <View style={styles.solutionHeader}>
            <BusFront size={14} color={isUrgent ? scheme.warning : scheme.primary} />
            <Text
              style={[styles.solutionLabel, { color: isUrgent ? scheme.warning : scheme.primary }]}
            >
              {getTransitActionLabel(solution, s)}
            </Text>
          </View>
          <Text style={styles.solutionText}>{solution}</Text>
        </View>
      ) : null}
    </Pressable>
  );
});

export const ConnectionLineAlerts = memo(function ConnectionLineAlerts({
  connection,
  lines: propLines,
}: {
  connection?: Connection | null;
  lines?: string[];
}) {
  const s = useStrings();
  const router = useRouter();
  const { cityId } = useActiveCity();
  const [news, setNews] = useState<MpkNewsItem[]>(() => getCachedNews() ?? []);
  const [trainAlerts, setTrainAlerts] = useState<TrainAlerts[]>(
    () => getCachedAlertsForConnection(connection) ?? [],
  );
  const [status, setStatus] = useState<Status>(() => (getCachedNews() ? 'ready' : 'loading'));
  const [attempt, setAttempt] = useState(0);
  const [grounded, setGrounded] = useState<Map<string, GroundedDisruption>>(new Map());

  const routeLines = useMemo(() => {
    if (propLines && propLines.length > 0) {
      return propLines;
    }
    if (!connection) return [];
    return linesFromConnections([connection]);
  }, [connection, propLines]);

  const lineSet = useMemo(() => {
    return new Set(routeLines.map((l) => l.trim().toUpperCase()));
  }, [routeLines]);
  const lineKey = [...lineSet].sort().join(',');

  const routeStopIds = useMemo(() => {
    const set = new Set<string>();
    if (!connection) return set;
    for (const leg of connection.legs ?? []) {
      if (leg.fromStopId && leg.fromStopId !== 'origin' && leg.fromStopId !== 'destination') {
        set.add(leg.fromStopId);
      }
      if (leg.toStopId && leg.toStopId !== 'origin' && leg.toStopId !== 'destination') {
        set.add(leg.toStopId);
      }
      for (const st of leg.intermediateStops ?? []) if (st.stopId) set.add(st.stopId);
    }
    return set;
  }, [connection]);

  const routeStopNorms = useMemo(() => {
    const set = new Set<string>();
    if (!connection) return [] as string[];
    const addName = (raw?: string) => {
      if (!raw) return;
      const norm = normalizePolish(raw);
      if (norm.length >= 3) set.add(norm);
    };
    for (const leg of connection.legs ?? []) {
      addName(leg.fromStop);
      addName(leg.toStop);
      for (const st of leg.intermediateStops ?? []) addName(st.name);
    }
    return Array.from(set);
  }, [connection]);

  const routeIdSet = useMemo(() => {
    const set = new Set<string>();
    if (!connection) return set;
    for (const leg of connection.legs ?? []) {
      if (leg.routeId) set.add(leg.routeId);
    }
    return set;
  }, [connection]);

  const connectionRef = useRef(connection);
  connectionRef.current = connection;

  const runAfterOpen = useCallback((fn: () => void) => {
    let done = false;
    const task = () => {
      if (done) return;
      done = true;
      fn();
    };
    const handle = InteractionManager.runAfterInteractions(task);
    const timer = setTimeout(task, OPEN_DEFER_MS);
    return () => {
      handle.cancel();
      clearTimeout(timer);
    };
  }, []);

  // Uziemiamy wyłącznie kandydatów mogących dotyczyć tej trasy (0-4 alerty
  // zamiast 50 alertów całego miasta), żeby fuzzy grounding nie dusił scrolla.
  const groundingCandidates = useMemo(() => {
    if (lineSet.size === 0 && routeStopNorms.length === 0) return [];
    return news.filter((item) => {
      if (!item.disruption) return false;
      if (inferDisruptionScope(item.disruption, item.lines.length) === 'citywide') return false;
      if (lineSet.size > 0 && alertTouchesRoute(item, lineSet)) return true;
      return alertCouldTouchRouteStops(item, routeStopNorms);
    });
  }, [news, lineSet, routeStopNorms]);

  useEffect(() => {
    if (groundingCandidates.length === 0) {
      setGrounded((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    let cancelled = false;
    const cancelScheduled = runAfterOpen(() => {
      void (async () => {
        await waitForUiScrollIdle(500);
        if (cancelled) return;
        const map = new Map<string, GroundedDisruption>();
        for (const item of groundingCandidates) {
          const g = await groundDisruption(item.disruption!);
          if (cancelled) return;
          map.set(item.id, g);
          await yieldToUiFrame();
        }
        await waitForUiScrollIdle(450);
        if (cancelled) return;
        startTransition(() => {
          setGrounded(map);
        });
      })();
    });
    return () => {
      cancelled = true;
      cancelScheduled();
    };
  }, [groundingCandidates, runAfterOpen]);

  useEffect(() => {
    if (lineKey === '') {
      setStatus('ready');
      return;
    }

    let cancelled = false;
    let cancelScheduled: (() => void) | undefined;
    const controller = new AbortController();

    async function load() {
      const mem = getCachedNews();
      if (mem && mem.length > 0) {
        setNews(mem);
        setStatus('ready');
      } else {
        setNews([]);
      }

      const disk = await loadNewsCache(cityId);
      if (cancelled) return;
      if (disk && disk.length > 0) {
        await waitForUiScrollIdle(450);
        if (cancelled) return;
        startTransition(() => {
          setNews(disk);
          setStatus('ready');
        });
      }

      if (attempt === 0 && isCachedNewsFresh(NEWS_FRESH_MS)) return;
      if (cancelled) return;

      cancelScheduled = runAfterOpen(() => {
        void (async () => {
          try {
            const fresh = await fetchCityNews(controller.signal);
            if (cancelled) return;
            await waitForUiScrollIdle(450);
            if (cancelled) return;
            startTransition(() => {
              setNews(fresh);
              setStatus('ready');
            });
          } catch {
            if (cancelled) return;
            if (!disk && !mem) setStatus('error');
          }
        })();
      });
    }

    void load();
    return () => {
      cancelled = true;
      controller.abort();
      cancelScheduled?.();
    };
  }, [cityId, lineKey, attempt, runAfterOpen]);

  const trainAlertKey = useMemo(
    () =>
      connection?.legs
        ?.filter((leg) => leg.mode === 'train' || leg.tripId?.startsWith('pl:') || leg.trainNumber)
        .map((leg) => `${leg.tripId ?? ''}:${leg.trainNumber ?? ''}:${leg.line ?? ''}`)
        .join(';') ?? '',
    [connection?.legs],
  );

  useEffect(() => {
    const currentConnection = connectionRef.current;
    if (!currentConnection || !trainAlertKey) {
      setTrainAlerts((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const cached = getCachedAlertsForConnection(currentConnection);
    if (cached) {
      setTrainAlerts(cached);
      return;
    }

    let alive = true;
    const cancelScheduled = runAfterOpen(() => {
      void alertsForConnection(currentConnection).then(async (res) => {
        await waitForUiScrollIdle(450);
        if (!alive) return;
        startTransition(() => {
          setTrainAlerts(res);
        });
      });
    });

    return () => {
      alive = false;
      cancelScheduled();
    };
  }, [connection?.id, trainAlertKey, runAfterOpen]);

  const queryTimeMs = useMemo(() => {
    if (!connection) return undefined;
    return boardingDepartureMs(connection);
  }, [connection]);

  const connectionMatches = useMemo(() => {
    if (!connection) return [] as MatchedConnectionDisruption[];
    return matchDisruptionsToConnection(
      news,
      connection,
      queryTimeMs,
      gtfsStore.cityId === cityId ? gtfsStore : null,
    );
  }, [cityId, connection, news, queryTimeMs]);

  const matchById = useMemo(() => {
    const map = new Map<string, MatchedConnectionDisruption>();
    for (const m of connectionMatches) {
      map.set(m.item.id, m);
    }
    return map;
  }, [connectionMatches]);

  const matchedMpk = useMemo(() => {
    if (lineSet.size === 0 && routeStopIds.size === 0 && routeIdSet.size === 0) return [];
    if (connection) {
      const seen = new Set<string>();
      const out: MpkNewsItem[] = [];
      for (const m of connectionMatches) {
        if (seen.has(m.item.id)) continue;
        seen.add(m.item.id);
        out.push(m.item);
      }
      for (const item of news) {
        if (seen.has(item.id) || item.disruption) continue;
        if (lineSet.size > 0 && alertTouchesRoute(item, lineSet)) {
          seen.add(item.id);
          out.push(item);
        }
      }
      return out;
    }
    return news.filter((item) => {
      if (inferDisruptionScope(item.disruption, item.lines.length) === 'citywide') return false;
      if (lineSet.size > 0 && alertTouchesRoute(item, lineSet)) return true;
      const g = grounded.get(item.id);
      if (g) {
        if (routeStopIds.size > 0 && g.stopIds.some((id) => routeStopIds.has(id))) return true;
        if (routeIdSet.size > 0 && g.routeIds.some((id) => routeIdSet.has(id))) return true;
      }
      return false;
    });
  }, [connection, connectionMatches, news, lineSet, grounded, routeStopIds, routeIdSet]);

  const flatTrainAlerts = useMemo(() => {
    return trainAlerts.flatMap(({ leg, alerts }) => alerts.map((alert) => ({ leg, alert })));
  }, [trainAlerts]);

  const totalCount = matchedMpk.length + flatTrainAlerts.length;

  if (totalCount === 0) {
    if (status === 'loading' && lineSet.size > 0) {
      return <AlertsCardSkeleton accessibilityLabel={s.routeDetails.lineAlertsLoading} />;
    }
    if (status === 'error' && lineSet.size > 0) {
      return (
        <View style={styles.stateContainer}>
          <Text style={styles.stateText}>{s.routeDetails.lineAlertsError}</Text>
          <Pressable
            onPress={() => {
              setStatus('loading');
              setAttempt((n) => n + 1);
            }}
            accessibilityRole="button"
            style={({ pressed }) => [styles.retryBtn, pressed && { opacity: 0.85 }]}
          >
            <Text style={styles.retryBtnText}>{s.common.retry}</Text>
          </Pressable>
        </View>
      );
    }
    return null;
  }

  const hasUrgent =
    matchedMpk.some(
      (item) => (item.disruption?.is_emergency || item.urgent) && !item.disruption?.is_resolved,
    ) || flatTrainAlerts.some(({ alert }) => alert.isUrgent && !alert.isResolved);

  const openMpkItem = (item: MpkNewsItem) => {
    if (!item.link && !item.disruption) return;
    rememberNewsItemForDetail(item);
    const alertLines = getDisruptionLines(item);
    router.push({
      pathname: '/article',
      params: {
        id: item.id,
        url: item.link,
        title: item.disruption?.headline || item.title,
        source: item.source,
        meta: item.dateLabel,
        lines: alertLines.join(','),
      },
    });
  };

  const openTrainAlert = (leg: Leg, alert: TrainAlertItem) => {
    if (!alert.link) return;
    router.push({
      pathname: '/article',
      params: {
        url: alert.link,
        title: alert.title,
        source: alert.source || leg.railAgency || 'Kolej',
        meta: alert.timeframe || leg.departAt || '',
        lines: leg.line || leg.trainNumber || '',
      },
    });
  };

  const shownTrain = flatTrainAlerts.slice(0, MAX_ROWS);
  const remainingSlots = Math.max(0, MAX_ROWS - shownTrain.length);
  const shownMpk = matchedMpk.slice(0, remainingSlots);
  const appliedDetourAlertIds = useMemo(() => {
    const ids = new Set<string>();
    for (const leg of connection?.legs ?? []) {
      if (leg.detour?.alertId && leg.detour.source !== 'gps_detected') {
        ids.add(leg.detour.alertId);
      }
    }
    return ids;
  }, [connection?.legs]);

  return (
    <View style={styles.container}>
      <View style={styles.sectionHeader}>
        <View style={styles.headerTitleGroup}>
          <View
            style={[
              styles.headerIconBadge,
              hasUrgent ? styles.headerIconBadgeUrgent : styles.headerIconBadgeNormal,
            ]}
          >
            <TriangleAlert
              size={17}
              color={hasUrgent ? scheme.onWarningContainer : scheme.onSecondaryContainer}
            />
          </View>
          <Text style={styles.sectionTitle}>{s.routeDetails.lineAlertsTitle}</Text>
        </View>

        <View style={styles.counterPill}>
          <Text style={styles.counterText}>{s.routeDetails.lineAlertsCount(totalCount)}</Text>
        </View>
      </View>

      <View style={styles.cardsList}>
        {shownTrain.map(({ leg, alert }, idx) => (
          <TrainAlertSubCard
            key={`${leg.tripId ?? leg.id}-${alert.id ?? idx}-${alert.title}`}
            leg={leg}
            alert={alert}
            onPress={alert.link ? () => openTrainAlert(leg, alert) : undefined}
          />
        ))}
        {shownMpk.map((item) => (
          <AlertSubCard
            key={item.id}
            item={item}
            lineSet={lineSet}
            grounded={grounded.get(item.id)}
            appliedInRoute={
              appliedDetourAlertIds.has(item.id) ||
              (item.disruption?.id != null && appliedDetourAlertIds.has(item.disruption.id))
            }
            match={matchById.get(item.id)}
            onPress={() => openMpkItem(item)}
          />
        ))}
      </View>

      <Pressable
        onPress={() => router.push('/news')}
        accessibilityRole="button"
        accessibilityLabel={s.routeDetails.lineAlertsAll}
        android_ripple={{ color: scheme.outlineVariant }}
        style={({ pressed }) => [styles.allNewsBtn, pressed && { opacity: 0.84 }]}
      >
        <Text style={styles.allNewsBtnText}>{s.routeDetails.lineAlertsAll}</Text>
        <ChevronRight size={17} color={scheme.primary} />
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    backgroundColor: scheme.surfaceContainer,
    borderRadius: shape.extraLarge,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    padding: 16,
    gap: 14,
    ...elev.level1,
  },
  skeletonInner: {
    gap: 14,
  },
  skeletonSubCard: {
    backgroundColor: scheme.surfaceContainerLow,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    borderRadius: 20,
    padding: 14,
    gap: 10,
  },
  stateContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    backgroundColor: scheme.surfaceContainer,
    borderRadius: shape.extraLarge,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    padding: 16,
    ...elev.level1,
  },
  stateText: {
    ...type.bodyMedium,
    color: scheme.onSurfaceVariant,
    flexShrink: 1,
  },
  retryBtn: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 18,
    borderRadius: shape.full,
    backgroundColor: scheme.secondaryContainer,
  },
  retryBtnText: {
    ...type.labelLarge,
    fontWeight: '700',
    color: scheme.onSecondaryContainer,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerTitleGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
  },
  headerIconBadge: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerIconBadgeUrgent: {
    backgroundColor: scheme.warningContainer,
  },
  headerIconBadgeNormal: {
    backgroundColor: scheme.secondaryContainer,
  },
  sectionTitle: {
    fontSize: 16,
    lineHeight: 20,
    fontWeight: '800',
    letterSpacing: -0.2,
    color: scheme.onSurface,
    flex: 1,
  },
  counterPill: {
    backgroundColor: scheme.surfaceContainerHigh,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    borderRadius: shape.full,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  counterText: {
    ...type.labelSmall,
    fontWeight: '700',
    color: scheme.onSurfaceVariant,
    fontVariant: ['tabular-nums'],
  },
  cardsList: {
    gap: 10,
  },
  alertCard: {
    borderRadius: 20,
    padding: 14,
    gap: 10,
  },
  alertCardPressed: {
    opacity: 0.88,
  },
  alertCardUrgent: {
    backgroundColor: scheme.surfaceContainerLow,
    borderWidth: 1.5,
    borderColor: scheme.warning + '70',
  },
  alertCardResolved: {
    backgroundColor: scheme.surfaceContainerLow,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
  },
  alertCardNormal: {
    backgroundColor: scheme.surfaceContainerLow,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
  },
  alertHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  statusChip: {
    flexShrink: 0,
  },
  alertHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
    justifyContent: 'flex-end',
  },
  urgentBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: scheme.warningContainer,
    borderRadius: shape.full,
    paddingHorizontal: 9,
    paddingVertical: 3.5,
  },
  urgentBadgeText: {
    ...type.labelSmall,
    fontWeight: '700',
    color: scheme.onWarningContainer,
  },
  resolvedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: scheme.primaryContainer,
    borderRadius: shape.full,
    paddingHorizontal: 9,
    paddingVertical: 3.5,
  },
  resolvedBadgeText: {
    ...type.labelSmall,
    fontWeight: '700',
    color: scheme.onPrimaryContainer,
  },
  infoBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: scheme.secondaryContainer,
    borderRadius: shape.full,
    paddingHorizontal: 9,
    paddingVertical: 3.5,
  },
  infoBadgeText: {
    ...type.labelSmall,
    fontWeight: '700',
    color: scheme.onSecondaryContainer,
  },
  timeframeText: {
    ...type.labelSmall,
    fontWeight: '600',
    color: scheme.onSurfaceVariant,
    flexShrink: 1,
  },
  linesRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  trainNameChip: {
    backgroundColor: scheme.surfaceContainerHigh,
    borderRadius: shape.full,
    paddingHorizontal: 9,
    paddingVertical: 3,
    maxWidth: '80%',
  },
  trainNameText: {
    ...type.labelSmall,
    fontWeight: '600',
    color: scheme.onSurfaceVariant,
  },
  headlineText: {
    fontSize: 14.5,
    lineHeight: 20,
    fontWeight: '700',
    color: scheme.onSurface,
  },
  directStopBox: {
    backgroundColor: scheme.surfaceContainerHigh,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    borderRadius: 14,
    padding: 11,
    gap: 3,
  },
  directStopHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  directStopTitle: {
    ...type.labelSmall,
    fontWeight: '700',
    flex: 1,
  },
  directStopBody: {
    ...type.labelMedium,
    fontWeight: '700',
    color: scheme.onSurface,
  },
  directStopDetails: {
    ...type.bodySmall,
    color: scheme.onSurfaceVariant,
    lineHeight: 17,
  },
  directStopReplaced: {
    ...type.labelSmall,
    fontWeight: '700',
    color: scheme.primary,
  },
  corridorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  corridorText: {
    ...type.labelSmall,
    fontWeight: '600',
    color: scheme.primary,
    flex: 1,
  },
  freeTransitBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: scheme.primaryContainer,
    borderRadius: 14,
    padding: 11,
  },
  freeTransitContent: {
    flex: 1,
    gap: 2,
  },
  freeTransitTitle: {
    ...type.labelSmall,
    fontWeight: '700',
    color: scheme.onPrimaryContainer,
  },
  freeTransitSummary: {
    ...type.bodySmall,
    color: scheme.onPrimaryContainer,
    lineHeight: 17,
  },
  problemText: {
    ...type.bodyMedium,
    color: scheme.onSurfaceVariant,
    lineHeight: 19,
  },
  solutionBox: {
    backgroundColor: scheme.surfaceContainerHigh,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    borderRadius: 14,
    padding: 12,
    gap: 5,
  },
  solutionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  solutionLabel: {
    ...type.labelSmall,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  solutionText: {
    ...type.bodyMedium,
    color: scheme.onSurface,
    lineHeight: 19,
  },
  replacementRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: scheme.surfaceContainerHigh,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    paddingVertical: 8,
    paddingHorizontal: 11,
    borderRadius: 12,
  },
  replacementText: {
    ...type.labelSmall,
    fontWeight: '700',
    color: scheme.onSurface,
    flex: 1,
  },
  omittedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 2,
  },
  omittedText: {
    ...type.bodySmall,
    color: scheme.onSurfaceVariant,
    flex: 1,
  },
  changeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    paddingVertical: 2,
  },
  changeText: {
    ...type.bodySmall,
    color: scheme.onSurface,
    flex: 1,
    lineHeight: 17,
  },
  allNewsBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 46,
    borderRadius: shape.full,
    backgroundColor: scheme.surfaceContainerHigh,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  allNewsBtnText: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: '700',
    color: scheme.onSurface,
  },
});
