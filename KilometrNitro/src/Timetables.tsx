import { parseFareBoundary } from '../../src/gtfs/fareBoundary';
import { warsawNow } from '../../src/gtfs/geo';
import { useFocusEffect } from './platform/focus';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import { useActiveCityId } from '../../src/services/cityStore';
import { polishDayTypeForDate } from '../../src/services/delayTelemetry';
import { matchDisruptionsToStop } from '../../src/services/disruptionMatching';
import { getCachedNews, loadNewsCache, subscribeNewsCache, type MpkNewsItem } from '../../src/services/mpkNews';
import {
  countPhysicalLineStops, findNextDeparture, findTripSegment, firstPhysicalStopIndex, lastPhysicalStopIndex, timetableClock,
  formatTimetableDateCompact, groupDeparturesByHour, physicalStopOrdinal, stepPhysicalStopIndex, loadLineTimetable, searchTransitLines, selectInitialPattern,
  shiftTimetableDate, timetableToday, type LinePattern, type TransitLine,
} from '../../src/services/lineTimetable';
import { resolveRailStrokeColor } from '../../src/theme/colorContrast';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button } from './Controls';
import { Icon, type IconName } from './icons';
import { SheetHandle, IconButton, Page, Pressable } from './layout';
import { RouteLineBadge, ScreenHeader } from './ConnectionVisuals';
import { LinePulseCard } from './LinePulseCard';
import { matchesLiveMode, type LiveModeFilter } from './LiveMapControls';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { SearchField } from './Planner';
import { formatStopTitle } from './textFormat';

export function Lines() {
  const s = useStrings();
  const city = useActiveCityId();
  const navigation = useKilometrNavigation();
  const [lines, setLines] = useState<TransitLine[]>([]);
  const [query, setQuery] = useState('');
  const [modeFilter, setModeFilter] = useState<LiveModeFilter>('all');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    setFailed(false);
    void searchTransitLines(query).then(
      (list) => { if (current) setLines(list); },
      () => { if (current) { setFailed(true); setLines([]); } },
    );
    return () => { current = false; };
  }, [query]);

  const modeFilters = useMemo(() => {
    const entries: { mode: LiveModeFilter; title: string; icon?: IconName; count: number }[] = [
      { mode: 'all', title: s.liveMap.filterAll, count: lines.length },
      { mode: 'tram', title: s.liveMap.filterTram, icon: 'tram', count: lines.filter((l) => matchesLiveMode(l.mode, 'tram')).length },
      { mode: 'bus', title: s.liveMap.filterBus, icon: 'directions-bus', count: lines.filter((l) => matchesLiveMode(l.mode, 'bus')).length },
      { mode: 'train', title: s.liveMap.filterTrain, icon: 'train', count: lines.filter((l) => matchesLiveMode(l.mode, 'train')).length },
    ];
    const availableModes = entries.filter((e) => e.mode !== 'all' && e.count > 0);
    return availableModes.length >= 2 ? entries.filter((e) => e.mode === 'all' || e.count > 0) : [];
  }, [lines, s.liveMap]);

  const visibleLines = useMemo(
    () => modeFilter === 'all' ? lines : lines.filter((l) => matchesLiveMode(l.mode, modeFilter)),
    [lines, modeFilter],
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.lineTimetable.title} back={navigation.goBack} />
      <Page horizontal={16} gap={10}>
        <SearchField label={s.lineTimetable.searchHint} onChange={setQuery} value={query} />
        {modeFilters.length > 0 && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, padding: 4 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 18, cornerCurve: 'continuous' }}>
            {modeFilters.map((entry) => {
              const active = modeFilter === entry.mode;
              const fg = active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
              return (
                <Pressable key={entry.mode} label={`${entry.title}, ${entry.count}`}
                  selected={active} haptic="selection" onPress={() => setModeFilter(entry.mode)}
                  layout={{ flex: entry.mode === 'all' ? 1.2 : 1, minHeight: 44, flexDirection: 'row',
                    alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 6 }}
                  style={{ background: active ? scheme.primaryContainer : undefined, cornerRadius: 14 }}>
                  {entry.icon && <Icon name={entry.icon} size={16} color={fg} />}
                  <Text fontSize={12.5} fontWeight="bold" color={fg} numberOfLines={1}>
                    {entry.mode === 'all' ? entry.title : String(entry.count)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
        {failed && <Text color={scheme.error}>{s.lineTimetable.error}</Text>}
        {!failed && !visibleLines.length && (
          <View layout={{ padding: 16 }} style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.large }}>
            <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.empty}</Text>
          </View>
        )}
        {visibleLines.length > 0 && (
          <View style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge, cornerCurve: 'continuous' }}
            layout={{ paddingHorizontal: 14 }}>
            {visibleLines.map((line, index) => {
              const cleanedLong = line.longName?.trim() || '';
              const hasDistinctLong = cleanedLong.length > 0 && cleanedLong.toLowerCase() !== line.shortName.trim().toLowerCase();
              const primaryLabel = hasDistinctLong ? cleanedLong : s.lineTimetable.line(line.shortName);
              return (
                <View key={line.routeId}>
                  {index > 0 && <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />}
                  <Pressable label={s.lineTimetable.open(line.shortName)}
                    onPress={() => navigation.push('Line', { routeId: line.routeId, line: line.shortName })}
                    layout={{ minHeight: 60, flexDirection: 'row', alignItems: 'center', paddingVertical: 10, gap: 12 }}>
                    <RouteLineBadge leg={{ mode: line.mode, line: line.shortName }} cityId={city} />
                    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text fontSize={type.bodyLarge.fontSize} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>
                        {primaryLabel}
                      </Text>
                      {hasDistinctLong && (
                        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                          {s.lineTimetable.line(line.shortName)}
                        </Text>
                      )}
                    </View>
                    <Icon name="chevron-right" size={20} color={scheme.onSurfaceVariant} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        )}
      </Page>
    </View>
  );
}

function useTimetableClock(today: boolean) {
  const [now, setNow] = useState(() => warsawNow().sec);
  useFocusEffect(useCallback(() => {
    if (!today) return;
    const update = () => setNow(warsawNow().sec);
    update();
    const timer = setInterval(update, 30_000);
    return () => clearInterval(timer);
  }, [today]));
  return now;
}

function StopCode({ label, primary }: { label: string; primary?: boolean }) {
  return (
    <View layout={{ alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 4 }}
      style={{ background: primary ? scheme.primaryContainer : scheme.secondaryContainer, cornerRadius: 9 }}>
      <Text fontSize={11} fontWeight="bold" color={primary ? scheme.onPrimaryContainer : scheme.onSecondaryContainer}>{label}</Text>
    </View>
  );
}

export function LineTimetable() {
  const s = useStrings();
  const city = useActiveCityId();
  const navigation = useKilometrNavigation();
  const { params } = useKilometrRoute<'Line'>();
  const [date, setDate] = useState(timetableToday);
  const [patterns, setPatterns] = useState<LinePattern[]>([]);
  const [line, setLine] = useState<TransitLine>();
  const [patternId, setPatternId] = useState<string>();
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const today = date === timetableToday();
  const isNationalRail = Boolean(
    params.leg?.tripId?.startsWith('pl:') || params.vehicle?.tripId?.startsWith('pl:'),
  );

  useEffect(() => {
    let current = true;
    const hint = params.leg ?? params.vehicle;
    setStatus('loading');
    void loadLineTimetable(params.routeId, date, {
      line: params.line,
      mode: hint?.mode,
      tripId: hint?.tripId,
      dbTarget: hint?.tripId?.startsWith('pl:') ? 'national' : undefined,
    }).then(({ patterns: next, line }) => {
      if (!current) return;
      setPatterns(next);
      setLine(line ?? undefined);
      setPatternId((chosen) => {
        if (next.some((pattern) => pattern.id === chosen)) return chosen;
        return selectInitialPattern(next, hint ?? {})?.id ?? next[0]?.id;
      });
      setStatus('ready');
    }, () => { if (current) setStatus('error'); });
    return () => { current = false; };
  }, [date, params]);

  const selected = patterns.find((pattern) => pattern.id === patternId);
  const selectedIndex = patterns.findIndex((pattern) => pattern.id === patternId);
  const now = useTimetableClock(today);
  const segment = selected && params.leg ? findTripSegment(selected.stops, params.leg) : null;
  const firstIndex = selected ? firstPhysicalStopIndex(selected.stops) : -1;
  const lastIndex = selected ? lastPhysicalStopIndex(selected.stops) : -1;
  const badgeMode = line?.mode ?? params.leg?.mode ?? params.vehicle?.mode ?? 'bus';
  const railColor = resolveRailStrokeColor(resolveLineBadgeIdentity({ mode: badgeMode, line: params.line, cityId: city }).bg, scheme.surfaceContainer);
  const t = s.lineTimetable;
  const boarding = segment?.fromIndex ?? -1;
  const reference = selected?.stops[boarding >= 0 && boarding < lastIndex ? boarding : firstIndex];
  const next = reference && findNextDeparture(reference.departures, now, today);
  const openStop = (index: number) => {
    if (!selected || index < 0) return;
    navigation.push('Departures', { line: line?.shortName ?? params.line, mode: badgeMode, pattern: selected, index, date,
      boarding, alighting: segment?.toIndex, planned: params.leg?.departAt });
  };

  const renderPatternOption = (pattern: LinePattern, index: number, fixedWidth: boolean) => {
    const active = pattern.id === patternId;
    const origin = pattern.stops[firstPhysicalStopIndex(pattern.stops)];
    const headsign = formatStopTitle(pattern.headsign || t.variant(index + 1));
    return (
      <Pressable key={pattern.id} label={headsign}
        selected={active} haptic="selection" onPress={() => setPatternId(pattern.id)}
        layout={{
          ...(fixedWidth ? { width: 196 } : { flex: 1, minWidth: 0 }),
          minHeight: 64, paddingHorizontal: 13, paddingVertical: 11, gap: 4, borderWidth: 1,
        }}
        style={{
          background: active ? scheme.primaryContainer : scheme.surfaceContainer,
          borderColor: active ? scheme.primary : scheme.outlineVariant,
          cornerRadius: 18,
          cornerCurve: 'continuous',
        }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
          <View layout={{ width: 8, height: 8, flexShrink: 0 }}
            style={{ background: active ? scheme.primary : railColor, cornerRadius: 4 }} />
          <Text layout={{ flex: 1, minWidth: 0 }} fontSize={14} fontWeight="bold" numberOfLines={1}
            color={active ? scheme.onPrimaryContainer : scheme.onSurface}>{headsign}</Text>
          {active && <Icon name="check" size={16} color={scheme.onPrimaryContainer} />}
        </View>
        {origin && (
          <Text layout={{ marginLeft: 15 }} fontSize={12} numberOfLines={1}
            color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
            {formatStopTitle(origin.name)}
          </Text>
        )}
      </Pressable>
    );
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={t.title} back={navigation.goBack}>
        {patterns.length > 1 && <IconButton icon="swap-vert" label={t.reverseDirection} onPress={() => {
          setPatternId(patterns[(selectedIndex + 1) % patterns.length].id);
        }} />}
      </ScreenHeader>
      <Page horizontal={14} gap={12} top={4}>
        <View layout={{ padding: 16, gap: 12 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, cornerCurve: 'continuous' }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <RouteLineBadge leg={{ mode: badgeMode, line: params.line }} cityId={city} large />
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={16} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{t.line(params.line)}</Text>
              {line?.longName && line.longName.trim() !== params.line.trim() && (
                <Text fontSize={13} numberOfLines={1} color={scheme.onSurfaceVariant}>{line.longName}</Text>
              )}
            </View>
            {next && (
              <View layout={{ flexDirection: 'row', gap: 5, alignItems: 'center', paddingHorizontal: 10, paddingVertical: 6, flexShrink: 0 }}
                style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                <Icon name="schedule" size={14} color={scheme.onPrimaryContainer} />
                <Text fontSize={12} fontWeight="bold" color={scheme.onPrimaryContainer}>
                  {timetableClock(next.seconds)} · {next.minutesUntil <= 0 ? s.common.departNow : s.common.departIn(next.minutesUntil)}
                </Text>
              </View>
            )}
          </View>
          {selected && <View layout={{ gap: 6 }}>
            <Text fontSize={21} lineHeight={26} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>
              {formatStopTitle(selected.headsign || t.variant(selectedIndex + 1))}
            </Text>
            <View layout={{ flexDirection: 'row', alignItems: 'center', height: 10 }}>
              <View layout={{ width: 9, height: 9, borderWidth: 2 }} style={{ borderColor: railColor, cornerRadius: 5 }} />
              <View layout={{ flex: 1, height: 3 }} style={{ background: railColor }} />
              <View layout={{ width: 9, height: 9 }} style={{ background: railColor, cornerRadius: 5 }} />
            </View>
            <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
              {[
                firstIndex >= 0 ? t.fromOrigin(formatStopTitle(selected.stops[firstIndex].name)) : null,
                t.stopsCount(countPhysicalLineStops(selected.stops)),
              ].filter(Boolean).join(' · ')}
            </Text>
          </View>}
          {params.leg && <Pressable label={t.yourTrip} onPress={() => openStop(boarding)} disabled={boarding < 0}
            layout={{ paddingHorizontal: 12, paddingVertical: 10, gap: 8 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: 16 }}>
            <View layout={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <StopCode primary label={t.yourTrip} />
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
                <Text fontSize={12} fontWeight="bold" color={scheme.onSurface}>{params.leg.departAt}</Text>
                <Icon name="arrow-forward" size={12} color={scheme.onSurface} />
                <Text fontSize={12} fontWeight="bold" color={scheme.onSurface}>{params.leg.arriveAt}</Text>
              </View>
            </View>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Text fontSize={12.5} fontWeight="semibold" layout={{ flexShrink: 1, minWidth: 0 }} numberOfLines={1} color={scheme.onSurface}>
                {formatStopTitle(params.leg.fromStop)}
              </Text>
              <Icon name="arrow-forward" size={12} color={scheme.onSurface} />
              <Text fontSize={12.5} fontWeight="semibold" layout={{ flexShrink: 1, minWidth: 0 }} numberOfLines={1} color={scheme.onSurface}>
                {formatStopTitle(params.leg.toStop)}
              </Text>
              {boarding >= 0 && <Icon name="chevron-right" size={16} />}
            </View>
          </Pressable>}
        </View>

        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', padding: 4, gap: 4 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
            <IconButton grouped icon="chevron-left" label={t.previousDay} onPress={() => setDate(shiftTimetableDate(date, -1))} />
            <Text layout={{ flex: 1 }} fontSize={14.5} fontWeight="bold" textAlign="center" color={scheme.onSurface}>
              {formatTimetableDateCompact(date, getLocaleSync())}
            </Text>
            <IconButton grouped icon="chevron-right" label={t.nextDay} onPress={() => setDate(shiftTimetableDate(date, 1))} />
          </View>
          {!today && (
            <Button variant="tonal" title={s.common.today} onPress={() => setDate(timetableToday())} />
          )}
        </View>

        {status === 'ready' && patterns.length === 2 && (
          <View layout={{ flexDirection: 'row', gap: 8 }}>
            {patterns.map((pattern, index) => renderPatternOption(pattern, index, false))}
          </View>
        )}

        {status === 'ready' && patterns.length > 2 && (
          <ScrollView layout={{ height: 68, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
            <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, width: patterns.length * 204 - 8 }}>
              {patterns.map((pattern, index) => renderPatternOption(pattern, index, true))}
            </ScrollViewContent>
          </ScrollView>
        )}

        {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.loading}</Text>}
        {status === 'error' && <Text color={scheme.error}>{s.lineTimetable.error}</Text>}
        {status === 'ready' && !patterns.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.empty}</Text>}

        {status === 'ready' && selected && !isNationalRail && (
          <LinePulseCard
            city={city}
            line={line?.shortName ?? params.line}
            dayType={polishDayTypeForDate(date)}
            direction={selected.headsign || undefined}
            isToday={today}
          />
        )}

        {status === 'ready' && selected && (
          <View layout={{ gap: 8 }}>
            <View layout={{ gap: 8, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 6 }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{t.stops}</Text>
              <Text layout={{ flexShrink: 1 }} fontSize={12} color={scheme.onSurfaceVariant}>{t.stopsHint}</Text>
            </View>
            <View style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, cornerCurve: 'continuous' }}
              layout={{ overflow: 'hidden' }}>
              {selected.stops.map((stop, index) => {
                const first = index === firstIndex;
                const last = index === lastIndex;
                const boarding = segment?.fromIndex === index;
                const alighting = segment?.toIndex === index;
                const complete = segment && segment.fromIndex >= 0 && segment.toIndex >= 0;
                const active = !complete || (index >= segment.fromIndex && index <= segment.toIndex);
                const boundary = parseFareBoundary(stop.name);
                const next = last ? null : findNextDeparture(stop.departures, now, today);
                const hint = boarding ? t.boardingStop : alighting ? t.alightingStop : stop.code ? t.stopCode(stop.code) : undefined;
                const time = last ? t.terminal : next ? timetableClock(next.seconds) : t.departuresCount(stop.departures.length);
                const rail = (
                  <View layout={{ width: 22, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' }}>
                    {!first && <View layout={{ position: 'absolute', top: 0, bottom: '50%', width: 3 }}
                      style={{ background: active && !boarding ? railColor : scheme.outlineVariant }} />}
                    {!last && <View layout={{ position: 'absolute', top: '50%', bottom: 0, width: 3 }}
                      style={{ background: active && !alighting ? railColor : scheme.outlineVariant }} />}
                    {!boundary && <View layout={{ width: first || last || boarding || alighting ? 13 : 11,
                      height: first || last || boarding || alighting ? 13 : 11, borderWidth: 2.5 }}
                      style={{ background: first || last || boarding || alighting ? railColor : scheme.surfaceContainer,
                        borderColor: active ? railColor : scheme.outlineVariant, cornerRadius: 7 }} />}
                  </View>
                );
                if (boundary) return (
                  <View key={index} layout={{ flexDirection: 'row', gap: 12, paddingHorizontal: 14 }}>
                    {rail}
                    <View layout={{ flex: 1, paddingVertical: 12, gap: 4 }}>
                      <Text fontSize={13} fontWeight="bold" color={scheme.onSurface}>{s.leg.fareBoundary}</Text>
                      <Text fontSize={12} color={scheme.onSurfaceVariant}>{s.leg.fareBoundaryDetail(boundary.areas, boundary.point)}</Text>
                    </View>
                  </View>
                );
                const stopLabel = formatStopTitle(stop.name);
                return (
                  <View key={stop.id + ':' + index}>
                    {index > 0 && (
                      <View layout={{ height: 0.5, marginLeft: 48, marginRight: 14 }}
                        style={{ background: scheme.outlineVariant, opacity: 0.38 }} />
                    )}
                    <Pressable label={[t.selectStop(stopLabel), hint, time].filter(Boolean).join(', ')}
                      onPress={() => openStop(index)}
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 60, paddingHorizontal: 14 }}
                      style={{ background: boarding || alighting ? scheme.surfaceContainerHigh : undefined }}>
                      {rail}
                      <View layout={{ flex: 1, minWidth: 0, gap: 3, paddingVertical: 10 }}>
                        <Text fontSize={15} fontWeight={first || last || boarding || alighting ? 'bold' : 'semibold'}
                          numberOfLines={2} color={active ? scheme.onSurface : scheme.onSurfaceVariant}>
                          {stopLabel}
                        </Text>
                        {(stop.code || ((boarding || alighting) && hint)) && (
                          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            {stop.code && <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.stopCode(stop.code)}</Text>}
                            {(boarding || alighting) && hint && <StopCode primary label={hint} />}
                          </View>
                        )}
                      </View>
                      <View layout={{ alignItems: 'flex-end', gap: 2, maxWidth: '32%' }}>
                        <Text fontSize={next ? 15 : 12} fontWeight="bold" color={next ? scheme.onSurface : scheme.onSurfaceVariant}>{time}</Text>
                        {next && <Text fontSize={11.5} fontWeight="semibold" color={scheme.primary}>
                          {next.minutesUntil <= 0 ? s.common.departNow : s.common.departIn(next.minutesUntil)}
                        </Text>}
                      </View>
                      <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </View>
        )}
      </Page>
    </View>
  );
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

export function Departures() {
  const s = useStrings();
  const t = s.lineTimetable;
  const city = useActiveCityId();
  const navigation = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const { params } = useKilometrRoute<'Departures'>();
  const { pattern, date, mode, line, fullscreen } = params;
  const [index, setIndex] = useState(params.index);
  const [news, setNews] = useState<MpkNewsItem[]>(() => getCachedNews() ?? []);
  useEffect(() => {
    let active = true;
    const apply = (items: MpkNewsItem[] | null) => {
      if (active && items) setNews(items);
    };
    apply(getCachedNews());
    void loadNewsCache(city).then(apply).catch(() => undefined);
    const unsub = subscribeNewsCache(() => apply(getCachedNews()));
    return () => { active = false; unsub(); };
  }, [city]);
  const stop = pattern.stops[index];
  const today = date === timetableToday();
  const now = useTimetableClock(today);
  const nowMs = useMemo(() => {
    if (today) return Date.now();
    const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return Date.now();
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0).getTime();
  }, [date, today]);
  const stopDisruptions = useMemo(() => matchDisruptionsToStop(
    news,
    { stop_id: stop.id, stop_name: stop.name, stop_code: stop.code },
    { line, nowMs },
  ), [line, news, nowMs, stop.code, stop.id, stop.name]);
  const next = stepPhysicalStopIndex(pattern.stops, index, 1);
  const previous = stepPhysicalStopIndex(pattern.stops, index, -1);
  const terminal = next < 0;
  const upcoming = today && !terminal ? stop.departures.filter((sec) => sec >= now - 30).slice(0, 3) : [];
  const groups = groupDeparturesByHour(stop.departures);
  const color = resolveRailStrokeColor(resolveLineBadgeIdentity({ mode, line, cityId: city }).bg, scheme.surfaceContainer);
  const planned = index === params.boarding ? params.planned : undefined;
  return (
    <View layout={{ flex: 1, paddingTop: fullscreen ? insets.top + 10 : 0, gap: 12 }}
      style={{ background: scheme.surfaceContainerLow }}>
      {!fullscreen && <View layout={{ marginBottom: -8 }}><SheetHandle /></View>}
      <View layout={{ flexDirection: 'row', gap: 10, paddingHorizontal: 16, alignItems: 'center' }}>
        <RouteLineBadge leg={{ line, mode }} cityId={city} compact />
        <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text fontSize={19} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>{formatStopTitle(stop.name)}</Text>
          {(stop.code || index === params.boarding || index === params.alighting) && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {stop.code && <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.stopCode(stop.code)}</Text>}
              {index === params.boarding && <StopCode primary label={t.boardingStop} />}
              {index === params.alighting && <StopCode primary label={t.alightingStop} />}
            </View>
          )}
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {!fullscreen && (
            <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
              <IconButton grouped icon="open-in-full" label={t.openFullScreen}
                onPress={() => navigation.replace('Departures', { ...params, index, fullscreen: true })} />
            </View>
          )}
          <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <IconButton grouped icon="close" label={s.common.close} onPress={navigation.goBack} />
          </View>
        </View>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', marginHorizontal: 14, gap: 4, padding: 4 }}
        style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
        <IconButton grouped icon="chevron-left" label={t.previousStop} disabled={previous < 0} onPress={() => setIndex(previous)} />
        <View layout={{ flex: 1, minWidth: 0, gap: 2, alignItems: 'center' }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <View layout={{ width: 8, height: 8 }} style={{ background: color, cornerRadius: 4 }} />
            <Text layout={{ flexShrink: 1 }} fontSize={13.5} numberOfLines={1} fontWeight="bold" color={scheme.onSurface}>
              {formatStopTitle(pattern.headsign)}
            </Text>
          </View>
          <Text fontSize={11.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
            {String(physicalStopOrdinal(pattern.stops, index))} / {String(countPhysicalLineStops(pattern.stops))} · {formatTimetableDateCompact(date, getLocaleSync())}
          </Text>
        </View>
        <IconButton grouped icon="chevron-right" label={t.nextStop} disabled={terminal} onPress={() => setIndex(next)} />
      </View>
      <ScrollView key={index} layout={{ flex: 1 }} isNestedScrollingEnabled contentInsetAdjustmentBehavior="never">
        <ScrollViewContent layout={{ paddingHorizontal: 14, paddingBottom: insets.bottom + 24, gap: 12 }}>
          {stopDisruptions.length > 0 && (
            <View layout={{ gap: 8 }}>
              {stopDisruptions.slice(0, 3).map((hit, hitIndex) => {
                const urgent = hit.isEmergency || hit.severity === 'blocking' || hit.severity === 'major';
                const bg = urgent ? scheme.warningContainer : scheme.secondaryContainer;
                const fg = urgent ? scheme.onWarningContainer : scheme.onSecondaryContainer;
                const heading = [
                  stopActionLabel(hit.action, s.news),
                  hit.platformCode ? s.news.stopPlatformBadge(hit.platformCode) : undefined,
                ].filter(Boolean).join(' · ');
                const detail = hit.details || hit.item.disruption?.headline || hit.item.title;
                const replaced = hit.replacedBy ? s.news.stopActionReplacedBy(formatStopTitle(hit.replacedBy)) : undefined;
                return (
                  <Pressable key={`${hit.item.id}:${hit.platformCode ?? ''}:${hitIndex}`}
                    label={[heading, detail, replaced].filter(Boolean).join('. ')}
                    onPress={() => navigation.push('Article', { item: hit.item })}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, paddingHorizontal: 14, paddingVertical: 11 }}
                    style={{ background: bg, cornerRadius: shape.large }}>
                    <Icon name={urgent ? 'warning' : 'info'} size={20} color={fg} />
                    <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <Text fontSize={13.5} fontWeight="bold" color={fg} numberOfLines={1}>{heading}</Text>
                      {!!detail && <Text fontSize={13} lineHeight={18} color={fg} numberOfLines={3}>{detail}</Text>}
                      {!!replaced && <Text fontSize={12.5} fontWeight="semibold" color={fg}>{replaced}</Text>}
                    </View>
                    <Icon name="chevron-right" size={18} color={fg} />
                  </Pressable>
                );
              })}
            </View>
          )}
          {terminal ? <View layout={{ padding: 16, gap: 8 }} style={{ background: scheme.surfaceContainer, cornerRadius: 24 }}>
            <Text fontSize={16} fontWeight="bold" color={scheme.onSurface}>{t.terminal}</Text>
            <Text color={scheme.onSurfaceVariant}>{t.terminalHint}</Text>
          </View> : <>
            {today && <View layout={{ padding: 16, gap: 12 }} style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Icon name="schedule" color={scheme.primary} size={16} />
                <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{t.nextDepartures}</Text>
              </View>
              {!upcoming.length && <Text color={scheme.onSurfaceVariant}>{t.noMoreToday}</Text>}
              {upcoming.length > 0 && (
                <View layout={{ flexDirection: 'row', gap: 8 }}>
                  {upcoming.map((time, i) => {
                    const minutes = Math.round((time - now) / 60);
                    return (
                      <View key={time + ':' + i} layout={{ flex: 1, minWidth: 0, paddingHorizontal: 12, paddingVertical: 11, gap: 3 }}
                        style={{ background: i === 0 ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: 16, cornerCurve: 'continuous' }}>
                        <Text fontSize={18} fontWeight="bold" color={i === 0 ? scheme.onPrimaryContainer : scheme.onSurface}>{timetableClock(time)}</Text>
                        <Text fontSize={11.5} fontWeight="semibold" numberOfLines={1}
                          color={i === 0 ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                          {minutes <= 0 ? s.common.departNow : s.common.departIn(minutes)}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              )}
            </View>}
            <View layout={{ padding: 16, gap: 6 }} style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{t.fullSchedule}</Text>
                  <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.scheduled}</Text>
                </View>
                <StopCode label={t.departuresCount(stop.departures.length)} />
              </View>
              {groups.map((group, groupIdx) => {
                const current = today && Math.floor(now / 3600) === group.hour;
                const hourPast = today && group.hour < Math.floor(now / 3600);
                return (
                  <View key={group.hour} layout={{ gap: 6 }}>
                    {groupIdx > 0 && !current && (
                      <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant, opacity: 0.4 }} />
                    )}
                    <View
                      layout={{
                        flexDirection: 'row',
                        gap: 8,
                        alignItems: 'flex-start',
                        paddingVertical: current ? 8 : 5,
                        paddingHorizontal: current ? 8 : 2,
                      }}
                      style={{
                        background: current ? scheme.surfaceContainerHigh : undefined,
                        cornerRadius: current ? 14 : 0,
                      }}
                    >
                      <View layout={{ width: 3, height: 22, marginTop: 4 }}
                        style={{ background: current ? scheme.primary : color, opacity: current ? 1 : hourPast ? 0.2 : 0.45, cornerRadius: 2 }} />
                      <View layout={{ width: 42, gap: 2, paddingTop: 2 }}>
                        <Text fontSize={19} fontWeight="bold"
                          color={current ? scheme.primary : scheme.onSurface}
                          style={{ opacity: hourPast ? 0.42 : 1 }}>
                          {String(group.displayHour).padStart(2, '0')}
                        </Text>
                        {group.dayOffset > 0 && <Text fontSize={10} color={scheme.onSurfaceVariant}>{t.dayOffset(group.dayOffset)}</Text>}
                      </View>
                      <View layout={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {group.minutes.map(({ minute, seconds }) => {
                          const active = seconds === upcoming[0];
                          const passed = today && seconds < now - 30;
                          const marked = planned === timetableClock(seconds);
                          return (
                            <View key={`${group.hour}:${minute}:${seconds}`}
                              layout={{ minWidth: 38, height: 30, alignItems: 'center', justifyContent: 'center', borderWidth: marked ? 1.5 : 0 }}
                              style={{
                                background: active
                                  ? scheme.primaryContainer
                                  : passed
                                    ? scheme.surfaceContainerLow
                                    : scheme.surfaceContainerHigh,
                                borderColor: marked ? scheme.primary : 'transparent',
                                cornerRadius: 10,
                                opacity: passed && !marked ? 0.42 : 1,
                              }}>
                              <Text fontSize={14} fontWeight={active || !passed ? 'bold' : 'medium'}
                                color={active ? scheme.onPrimaryContainer : passed ? scheme.onSurfaceVariant : scheme.onSurface}>
                                {minute}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>
          </>}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
