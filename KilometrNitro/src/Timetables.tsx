import { parseFareBoundary } from '../../src/gtfs/fareBoundary';
import { warsawNow } from '../../src/gtfs/geo';
import { useFocusEffect } from './platform/focus';
import { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import {
  countPhysicalLineStops, findNextDeparture, findTripSegment, firstPhysicalStopIndex, lastPhysicalStopIndex, timetableClock,
  formatTimetableDate, groupDeparturesByHour, loadLineTimetable, searchTransitLines, selectInitialPattern,
  shiftTimetableDate, timetableToday, type LinePattern, type TransitLine,
} from '../../src/services/lineTimetable';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, IconWell } from './Controls';
import { Icon } from './icons';
import { IconButton, Page, Pressable } from './layout';
import { RouteLineBadge, ScreenHeader } from './ConnectionVisuals';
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

export function LineTimetable() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const { params } = useKilometrRoute<'Line'>();
  const [date, setDate] = useState(timetableToday);
  const [patterns, setPatterns] = useState<LinePattern[]>([]);
  const [line, setLine] = useState<TransitLine>();
  const [patternId, setPatternId] = useState<string>();
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const today = date === timetableToday();

  useEffect(() => {
    let current = true;
    setStatus('loading');
    void loadLineTimetable(params.routeId, date, {
      line: params.line,
      mode: params.leg?.mode,
      tripId: params.leg?.tripId,
      dbTarget: params.leg?.tripId?.startsWith('pl:') ? 'national' : undefined,
    }).then(({ patterns: next, line }) => {
      if (!current) return;
      setPatterns(next);
      setLine(line ?? undefined);
      setPatternId((chosen) => {
        if (next.some((pattern) => pattern.id === chosen)) return chosen;
        return selectInitialPattern(next, params.leg ?? {})?.id ?? next[0]?.id;
      });
      setStatus('ready');
    }, () => { if (current) setStatus('error'); });
    return () => { current = false; };
  }, [date, params]);

  const selected = patterns.find((pattern) => pattern.id === patternId);
  const [now, setNow] = useState(() => warsawNow().sec);
  useFocusEffect(useCallback(() => {
    if (!today) return;
    const update = () => setNow(warsawNow().sec);
    update();
    const timer = setInterval(update, 30_000);
    return () => clearInterval(timer);
  }, [today]));
  const segment = selected && params.leg ? findTripSegment(selected.stops, params.leg) : null;
  const firstIndex = selected ? firstPhysicalStopIndex(selected.stops) : -1;
  const lastIndex = selected ? lastPhysicalStopIndex(selected.stops) : -1;
  const badgeMode = line?.mode ?? params.leg?.mode ?? 'bus';
  const railColor = resolveLineBadgeIdentity({ mode: badgeMode, line: params.line }).bg;

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={s.lineTimetable.title} back={navigation.goBack} />
      <Page horizontal={14} gap={12}>
        <Card gap={14} padding={16}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <RouteLineBadge leg={{ mode: badgeMode, line: params.line }} />
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>
                {s.lineTimetable.line(params.line)}
              </Text>
              {line?.longName && <Text fontSize={type.bodyMedium.fontSize} numberOfLines={2} color={scheme.onSurfaceVariant}>
                {line.longName}
              </Text>}
            </View>
          </View>
          {selected && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 }}
              style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
              <View layout={{ width: 10, height: 10 }} style={{ background: railColor, cornerRadius: 5 }} />
              <View layout={{ flex: 1, gap: 1 }}>
                <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.lineTimetable.direction}</Text>
                <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>
                  {selected.headsign || s.lineTimetable.variant(1)}
                </Text>
              </View>
              <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>
                {s.lineTimetable.stopsCount(countPhysicalLineStops(selected.stops))}
              </Text>
            </View>
          )}
        </Card>

        <View layout={{ flexDirection: 'row', alignItems: 'center', padding: 5, gap: 8, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
          <IconButton icon="chevron-left" label={s.lineTimetable.previousDay} onPress={() => setDate(shiftTimetableDate(date, -1))} />
          <View layout={{ flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 44, gap: 2 }}>
            <Text fontSize={type.bodyMedium.fontSize} fontWeight="bold" textAlign="center" color={scheme.onSurface}>
              {formatTimetableDate(date, getLocaleSync())}
            </Text>
          </View>
          <IconButton icon="chevron-right" label={s.lineTimetable.nextDay} onPress={() => setDate(shiftTimetableDate(date, 1))} />
        </View>
        {!today && (
          <Button variant="tonal" title={s.common.today} onPress={() => setDate(timetableToday())} />
        )}

        {status === 'ready' && patterns.length > 1 && (
          <View layout={{ gap: 8 }}>
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {patterns.map((pattern, index) => {
                const active = pattern.id === patternId;
                return (
                  <Pressable key={pattern.id} label={pattern.headsign || s.lineTimetable.variant(index + 1)}
                    selected={active} onPress={() => setPatternId(pattern.id)}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14 }}
                    style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
                    <Text fontSize={type.labelMedium.fontSize} fontWeight={active ? 'bold' : 'medium'} numberOfLines={1}
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                      {pattern.headsign || s.lineTimetable.variant(index + 1)}
                    </Text>
                    {active && <Icon name="check" size={14} color={scheme.onPrimaryContainer} />}
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}

        {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.loading}</Text>}
        {status === 'error' && <Text color={scheme.error}>{s.lineTimetable.error}</Text>}
        {status === 'ready' && !patterns.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.empty}</Text>}

        {status === 'ready' && selected && (
          <View layout={{ gap: 10 }}>
            <View layout={{ gap: 4, paddingHorizontal: 4 }}>
              <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{s.lineTimetable.stops}</Text>
              <Text fontSize={12} color={scheme.onSurfaceVariant}>{s.lineTimetable.stopsHint}</Text>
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
                    onPress={() => navigation.push('Departures', {
                      line: { name: line?.shortName ?? params.line, mode: badgeMode },
                      stop: stop.name, direction: selected.headsign, code: stop.code, departures: stop.departures,
                    })}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 62, paddingHorizontal: 14 }}
                    style={{ background: boarding || alighting ? scheme.surfaceContainerHigh : undefined }}>
                    {rail}
                    <View layout={{ flex: 1, minWidth: 0, gap: 3, paddingVertical: 10 }}>
                      <Text fontSize={15} fontWeight="semibold" numberOfLines={2}
                        color={active ? scheme.onSurface : scheme.onSurfaceVariant}>{stop.name}</Text>
                      {hint && <Text fontSize={12} color={boarding || alighting ? scheme.primary : scheme.onSurfaceVariant}>{hint}</Text>}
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

export function Departures() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const { params } = useKilometrRoute<'Departures'>();
  const groups = groupDeparturesByHour(params.departures);
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={s.lineTimetable.departures} back={navigation.goBack} />
      <Page horizontal={14} gap={12}>
        <Card gap={12} padding={16}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {params.line.mode
              ? <RouteLineBadge leg={{ line: params.line.name, mode: params.line.mode }} />
              : <IconWell icon="directions-bus" size={44} />}
            <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{params.stop}</Text>
              {params.code && (
                <View layout={{ alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 2 }}
                  style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                  <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.lineTimetable.stopCode(params.code)}</Text>
                </View>
              )}
            </View>
          </View>
          {params.direction && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 }}
              style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
              <View layout={{ width: 10, height: 10 }} style={{ background: scheme.primary, cornerRadius: 5 }} />
              <View layout={{ flex: 1, gap: 1 }}>
                <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.lineTimetable.direction}</Text>
                <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>{params.direction}</Text>
              </View>
            </View>
          )}
        </Card>
        <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.lineTimetable.scheduled}</Text>
        {!groups.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.noMoreToday}</Text>}
        {groups.map((group) => (
          <View key={`${group.dayOffset}:${group.hour}`} layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, padding: 12, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
            <View layout={{ width: 48, minHeight: 36, alignItems: 'center', justifyContent: 'center', padding: 4 }}
              style={{ background: scheme.surfaceContainerHigh, cornerRadius: 12 }}>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.primary}>{String(group.hour).padStart(2, '0')}</Text>
              {group.dayOffset > 0 && <Text textAlign="center" fontSize={type.labelSmall.fontSize}
                color={scheme.onSurfaceVariant}>{s.lineTimetable.dayOffset(group.dayOffset)}</Text>}
            </View>
            <View layout={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {group.minutes.map(({ minute, seconds }, index) => (
                <View key={`${seconds}:${index}`} layout={{ minWidth: 38, height: 34, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: scheme.surfaceContainerHigh, cornerRadius: 10 }}>
                  <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{minute}</Text>
                </View>
              ))}
            </View>
          </View>
        ))}
      </Page>
    </View>
  );
}
