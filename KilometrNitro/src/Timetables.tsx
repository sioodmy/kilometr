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
import { Icon } from './icons';
import { SheetHandle, IconButton, Page, Pressable } from './layout';
import { RouteLineBadge, ScreenHeader } from './ConnectionVisuals';
import { LinePulseCard } from './LinePulseCard';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { SearchField } from './Planner';

export function Lines() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const [lines, setLines] = useState<TransitLine[]>([]);
  const [query, setQuery] = useState('');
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

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.lineTimetable.title} back={navigation.goBack} />
    <Page horizontal={16} gap={10}>
      <SearchField label={s.lineTimetable.searchHint} onChange={setQuery} value={query} />
      {failed && <Text color={scheme.error}>{s.lineTimetable.error}</Text>}
      {!failed && !lines.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.empty}</Text>}
      <View style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }} layout={{ paddingHorizontal: 14 }}>
        {lines.map((line, index) => (
          <View key={line.routeId}>
            {index > 0 && <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant }} />}
            <Pressable label={s.lineTimetable.open(line.shortName)}
              onPress={() => navigation.push('Line', { routeId: line.routeId, line: line.shortName })}
              layout={{ minHeight: 64, flexDirection: 'row', alignItems: 'center', paddingVertical: 10, gap: 12 }}>
              <RouteLineBadge leg={{ mode: line.mode, line: line.shortName }} />
              <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text fontSize={type.bodyLarge.fontSize} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>
                  {line.longName || s.lineTimetable.line(line.shortName)}
                </Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                  {s.lineTimetable.line(line.shortName)}
                </Text>
              </View>
              <Icon name="chevron-right" size={20} color={scheme.onSurfaceVariant} />
            </Pressable>
          </View>
        ))}
      </View>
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
  const railColor = resolveRailStrokeColor(resolveLineBadgeIdentity({ mode: badgeMode, line: params.line }).bg, scheme.surfaceContainer);
  const t = s.lineTimetable;
  const boarding = segment?.fromIndex ?? -1;
  const reference = selected?.stops[boarding >= 0 && boarding < lastIndex ? boarding : firstIndex];
  const next = reference && findNextDeparture(reference.departures, now, today);
  const openStop = (index: number) => {
    if (!selected || index < 0) return;
    navigation.push('Departures', { line: line?.shortName ?? params.line, mode: badgeMode, pattern: selected, index, date,
      boarding, alighting: segment?.toIndex, planned: params.leg?.departAt });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={t.title} back={navigation.goBack}>
        {patterns.length > 1 && <IconButton icon="swap-vert" label={t.reverseDirection} onPress={() => {
          setPatternId(patterns[(selectedIndex + 1) % patterns.length].id);
        }} />}
      </ScreenHeader>
      <Page horizontal={14} gap={14} top={4}>
        <View layout={{ padding: 16, gap: 12 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <RouteLineBadge leg={{ mode: badgeMode, line: params.line }} large />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={16} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{t.line(params.line)}</Text>
              {line?.longName && <Text fontSize={13} numberOfLines={1} color={scheme.onSurfaceVariant}>{line.longName}</Text>}
            </View>
          </View>
          {selected && <View layout={{ flexDirection: 'row', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <StopCode label={t.stopsCount(countPhysicalLineStops(selected.stops))} />
            {next && <View layout={{ flexDirection: 'row', gap: 5, alignItems: 'center', paddingHorizontal: 10, paddingVertical: 5 }}
              style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
              <Icon name="schedule" size={13} color={scheme.onPrimaryContainer} />
              <Text fontSize={11.5} fontWeight="bold" color={scheme.onPrimaryContainer}>
                {timetableClock(next.seconds)} · {next.minutesUntil <= 0 ? s.common.departNow : s.common.departIn(next.minutesUntil)}
              </Text>
            </View>}
          </View>}
          {selected && <View layout={{ gap: 7 }}>
            <Text fontSize={11.5} fontWeight="bold" color={scheme.onSurfaceVariant}>{t.direction.toUpperCase()}</Text>
            <Text fontSize={22} lineHeight={26} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>
              {selected.headsign || t.variant(selectedIndex + 1)}
            </Text>
            <View layout={{ flexDirection: 'row', alignItems: 'center', height: 12 }}>
              <View layout={{ width: 10, height: 10, borderWidth: 2 }} style={{ borderColor: railColor, cornerRadius: 5 }} />
              <View layout={{ flex: 1, height: 3 }} style={{ background: railColor }} />
              <View layout={{ width: 10, height: 10 }} style={{ background: railColor, cornerRadius: 5 }} />
            </View>
            {firstIndex >= 0 && <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
              {t.fromOrigin(selected.stops[firstIndex].name)}
            </Text>}
          </View>}
          {params.leg && <Pressable label={t.yourTrip} onPress={() => openStop(boarding)} disabled={boarding < 0}
            layout={{ paddingHorizontal: 12, paddingVertical: 10, gap: 8 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: 18 }}>
            <View layout={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <StopCode primary label={t.yourTrip} />
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
                <Text fontSize={12} fontWeight="bold" color={scheme.onSurface}>{params.leg.departAt}</Text>
                <Icon name="arrow-forward" size={12} color={scheme.onSurface} />
                <Text fontSize={12} fontWeight="bold" color={scheme.onSurface}>{params.leg.arriveAt}</Text>
              </View>
            </View>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Text fontSize={12} fontWeight="semibold" layout={{ flexShrink: 1, minWidth: 0 }} numberOfLines={1} color={scheme.onSurface}>
                {params.leg.fromStop}
              </Text>
              <Icon name="arrow-forward" size={12} color={scheme.onSurface} />
              <Text fontSize={12} fontWeight="semibold" layout={{ flexShrink: 1, minWidth: 0 }} numberOfLines={1} color={scheme.onSurface}>
                {params.leg.toStop}
              </Text>
              {boarding >= 0 && <Icon name="chevron-right" size={16} />}
            </View>
          </Pressable>}
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center', padding: 5, gap: 8 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
          <IconButton icon="chevron-left" label={t.previousDay} onPress={() => setDate(shiftTimetableDate(date, -1))} />
          <Text layout={{ flex: 1 }} fontSize={15} fontWeight="bold" textAlign="center" color={scheme.onSurface}>
            {formatTimetableDateCompact(date, getLocaleSync())}
          </Text>
          <IconButton icon="chevron-right" label={t.nextDay} onPress={() => setDate(shiftTimetableDate(date, 1))} />
        </View>
        {!today && (
          <Button variant="tonal" title={s.common.today} onPress={() => setDate(timetableToday())} />
        )}

        {status === 'ready' && patterns.length > 1 && (
          <View layout={{ gap: 8 }}>
            <Text fontSize={12} fontWeight="bold" layout={{ marginLeft: 6 }} color={scheme.onSurfaceVariant}>{t.direction.toUpperCase()}</Text>
            <ScrollView layout={{ height: 70, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
              <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, width: patterns.length * 204 - 8 }}>
                {patterns.map((pattern, index) => {
                  const active = pattern.id === patternId;
                  const origin = pattern.stops[firstPhysicalStopIndex(pattern.stops)];
                  return (
                    <Pressable key={pattern.id} label={pattern.headsign || t.variant(index + 1)}
                      selected={active} onPress={() => setPatternId(pattern.id)}
                      layout={{ width: 196, minHeight: 68, padding: 13, gap: 6, borderWidth: 1 }}
                      style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer,
                        borderColor: active ? scheme.primary : scheme.outlineVariant, cornerRadius: 20 }}>
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
                        <View layout={{ width: 8, height: 8 }} style={{ background: active ? scheme.primary : railColor, cornerRadius: 4 }} />
                        <Text layout={{ flex: 1 }} fontSize={14} fontWeight="bold" numberOfLines={1}
                          color={active ? scheme.onPrimaryContainer : scheme.onSurface}>{pattern.headsign || t.variant(index + 1)}</Text>
                        {active && <Icon name="check" size={16} color={scheme.onPrimaryContainer} />}
                      </View>
                      <Text layout={{ marginLeft: 15 }} fontSize={12} numberOfLines={1}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {[origin?.name, t.variant(index + 1)].filter(Boolean).join(' · ')}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollViewContent>
            </ScrollView>
          </View>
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
          <View layout={{ gap: 10 }}>
            <View layout={{ gap: 6, flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 6 }}>
              <Text fontSize={12} fontWeight="bold" color={scheme.onSurfaceVariant}>{t.stops.toUpperCase()}</Text>
              <Text layout={{ flexShrink: 1 }} fontSize={12} color={scheme.onSurfaceVariant}>{t.stopsHint}</Text>
            </View>
            <View style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }} layout={{ overflow: 'hidden' }}>
              {selected.stops.map((stop, index) => {
                const first = index === firstIndex;
                const last = index === lastIndex;
                const boarding = segment?.fromIndex === index;
                const alighting = segment?.toIndex === index;
                const complete = segment && segment.fromIndex >= 0 && segment.toIndex >= 0;
                const active = !complete || (index >= segment.fromIndex && index <= segment.toIndex);
                const boundary = parseFareBoundary(stop.name);
                const next = last ? null : findNextDeparture(stop.departures, now, today);
                const t = s.lineTimetable;
                const hint = boarding ? t.boardingStop : alighting ? t.alightingStop : stop.code ? t.stopCode(stop.code) : undefined;
                const time = last ? t.terminal : next ? timetableClock(next.seconds) : t.departuresCount(stop.departures.length);
                const rail = (
                  <View layout={{ width: 22, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' }}>
                    {!first && <View layout={{ position: 'absolute', top: 0, height: '50%', width: 3 }}
                      style={{ background: active && !boarding ? railColor : scheme.outlineVariant }} />}
                    {!last && <View layout={{ position: 'absolute', bottom: 0, height: '50%', width: 3 }}
                      style={{ background: active && !alighting ? railColor : scheme.outlineVariant }} />}
                    {!boundary && <View layout={{ width: 13, height: 13, borderWidth: 3 }}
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
                return (
                  <Pressable key={stop.id + ':' + index} label={[t.selectStop(stop.name), hint, time].filter(Boolean).join(', ')}
                    onPress={() => openStop(index)}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 62, paddingHorizontal: 14 }}
                    style={{ background: boarding || alighting ? scheme.surfaceContainerHigh : undefined }}>
                    {rail}
                    <View layout={{ flex: 1, minWidth: 0, gap: 3, paddingVertical: 10 }}>
                      <Text fontSize={15} fontWeight="semibold" numberOfLines={2}
                        color={active ? scheme.onSurface : scheme.onSurfaceVariant}>{stop.name}</Text>
                      {(stop.code || ((boarding || alighting) && hint)) && (
                        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          {stop.code && <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.stopCode(stop.code)}</Text>}
                          {(boarding || alighting) && hint && <StopCode primary label={hint} />}
                        </View>
                      )}
                    </View>
                    <View layout={{ alignItems: 'flex-end', gap: 2, maxWidth: '32%' }}>
                      <Text fontSize={next ? 15 : 12} fontWeight="bold" color={next ? scheme.onSurface : scheme.onSurfaceVariant}>{time}</Text>
                      {next && <Text fontSize={11} color={scheme.primary}>
                        {next.minutesUntil <= 0 ? s.common.departNow : s.common.departIn(next.minutesUntil)}
                      </Text>}
                    </View>
                    <Icon name="chevron-right" size={18} />
                  </Pressable>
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
  const color = resolveLineBadgeIdentity({ mode, line }).bg;
  const planned = index === params.boarding ? params.planned : undefined;
  return (
    <View layout={{ flex: 1, paddingTop: fullscreen ? insets.top + 10 : 0, gap: 12 }}
      style={{ background: scheme.surfaceContainerLow }}>
      {!fullscreen && <View layout={{ marginBottom: -8 }}><SheetHandle /></View>}
      <View layout={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, alignItems: 'center' }}>
        <RouteLineBadge leg={{ line, mode }} compact />
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={20} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>{stop.name}</Text>
          {(stop.code || index === params.boarding || index === params.alighting) && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {stop.code && <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.stopCode(stop.code)}</Text>}
              {index === params.boarding && <StopCode primary label={t.boardingStop} />}
              {index === params.alighting && <StopCode primary label={t.alightingStop} />}
            </View>
          )}
        </View>
        {!fullscreen && <IconButton icon="open-in-full" label={t.openFullScreen}
          onPress={() => navigation.replace('Departures', { ...params, index, fullscreen: true })} />}
        <IconButton icon="close" label={s.common.close} onPress={navigation.goBack} />
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', marginHorizontal: 14, gap: 6, padding: 4 }}
        style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
        <IconButton icon="chevron-left" label={t.previousStop} disabled={previous < 0} onPress={() => setIndex(previous)} />
        <View layout={{ flex: 1, gap: 3, alignItems: 'center' }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <View layout={{ width: 8, height: 8 }} style={{ background: color, cornerRadius: 4 }} />
            <Text layout={{ flexShrink: 1 }} fontSize={13.5} numberOfLines={1} fontWeight="bold" color={scheme.onSurface}>{pattern.headsign}</Text>
          </View>
          <Text fontSize={11.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
            {String(physicalStopOrdinal(pattern.stops, index))} / {String(countPhysicalLineStops(pattern.stops))} · {formatTimetableDateCompact(date, getLocaleSync())}
          </Text>
        </View>
        <IconButton icon="chevron-right" label={t.nextStop} disabled={terminal} onPress={() => setIndex(next)} />
      </View>
      <ScrollView key={index} layout={{ flex: 1 }} isNestedScrollingEnabled contentInsetAdjustmentBehavior="never">
        <ScrollViewContent layout={{ paddingHorizontal: 14, paddingBottom: insets.bottom + 24, gap: 14 }}>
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
                const replaced = hit.replacedBy ? s.news.stopActionReplacedBy(hit.replacedBy) : undefined;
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
            {today && <View layout={{ padding: 16, gap: 12 }} style={{ background: scheme.surfaceContainer, cornerRadius: 24 }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Icon name="schedule" color={scheme.primary} size={16} />
                <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{t.nextDepartures}</Text>
              </View>
              {!upcoming.length && <Text color={scheme.onSurfaceVariant}>{t.noMoreToday}</Text>}
              <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {upcoming.map((time, i) => {
                  const minutes = Math.round((time - now) / 60);
                  return (
                    <View key={time + ':' + i} layout={{ paddingHorizontal: 14, paddingVertical: 10, gap: 3, minWidth: 90 }}
                      style={{ background: i === 0 ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: 18 }}>
                      <Text fontSize={18} fontWeight="bold" color={i === 0 ? scheme.onPrimaryContainer : scheme.onSurface}>{timetableClock(time)}</Text>
                      <Text fontSize={11} fontWeight="semibold" color={i === 0 ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {minutes <= 0 ? s.common.departNow : s.common.departIn(minutes)}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </View>}
            <View layout={{ padding: 16, gap: 6 }} style={{ background: scheme.surfaceContainer, cornerRadius: 24 }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <View layout={{ flex: 1, gap: 4 }}>
                  <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{t.fullSchedule}</Text>
                  <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.scheduled}</Text>
                </View>
                <StopCode label={t.departuresCount(stop.departures.length)} />
              </View>
              {groups.map((group) => {
                const current = today && Math.floor(now / 3600) === group.hour;
                return (
                  <View key={group.hour} layout={{ gap: 6 }}>
                    <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
                    <View layout={{ flexDirection: 'row', gap: 6, alignItems: 'center', minHeight: 40 }}>
                      <View layout={{ width: 3, height: 18 }} style={{ background: current ? scheme.primary : color, opacity: current ? 1 : 0.4 }} />
                      <View layout={{ width: 48, gap: 2 }}>
                        <Text fontSize={20} fontWeight="bold" color={current ? scheme.primary : scheme.onSurface}>
                          {String(group.displayHour).padStart(2, '0')}
                        </Text>
                        {group.dayOffset > 0 && <Text fontSize={10} color={scheme.onSurfaceVariant}>{t.dayOffset(group.dayOffset)}</Text>}
                      </View>
                      <View layout={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {group.minutes.map(({ minute, seconds }) => {
                          const active = seconds === upcoming[0];
                          const marked = planned === timetableClock(seconds);
                          return (
                            <View key={minute} layout={{ minWidth: 38, height: 30, alignItems: 'center', justifyContent: 'center', borderWidth: 1 }}
                              style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerLow,
                                borderColor: marked ? scheme.primary : 'transparent', cornerRadius: 10 }}>
                              <Text fontSize={14} fontWeight="bold" color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{minute}</Text>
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
