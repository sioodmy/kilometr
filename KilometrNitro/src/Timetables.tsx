import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import {
  formatTimetableDate, groupDeparturesByHour, loadLineTimetable, searchTransitLines, selectInitialPattern,
  shiftTimetableDate, timetableToday, type LinePattern, type TransitLine,
} from '../../src/services/lineTimetable';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Action, IconButton, Page, Pressable } from './layout';
import { Icon } from './icons';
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
    <Page>
      <SearchField label={s.lineTimetable.searchHint} onChange={setQuery} />
      {failed && <Text color={scheme.error}>{s.lineTimetable.error}</Text>}
      {lines.map((line) => (
        <Pressable key={line.routeId} label={s.lineTimetable.open(line.shortName)}
          onPress={() => navigation.push('Line', { routeId: line.routeId, line: line.shortName })}
          layout={{ minHeight: 52, flexDirection: 'row', alignItems: 'center', padding: 12, gap: 12 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
          <RouteLineBadge leg={{ mode: line.mode, line: line.shortName }} />
          <Text layout={{ flex: 1 }} color={scheme.onSurface}>{line.longName || s.lineTimetable.line(line.shortName)}</Text>
          <Icon name="chevron-right" />
        </Pressable>
      ))}
    </Page>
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
        return selectInitialPattern(next, params.leg ?? {})?.id;
      });
      setStatus('ready');
    }, () => {
      if (current) setStatus('error');
    });
    return () => { current = false; };
  }, [date, params]);

  const selected = patterns.find((pattern) => pattern.id === patternId);
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={s.lineTimetable.title} back={navigation.goBack} />
      <Page horizontal={14}>
        <View layout={{ padding: 16, gap: 12, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {line && <RouteLineBadge leg={{ mode: line.mode, line: line.shortName }} />}
            <View layout={{ flex: 1 }}>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.lineTimetable.line(params.line)}</Text>
              {line?.longName && <Text color={scheme.onSurfaceVariant}>{line.longName}</Text>}
            </View>
          </View>
          {selected && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.stopsCount(selected.stops.length)}</Text>}
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center', padding: 5, gap: 8, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
          <IconButton icon="chevron-left" label={s.lineTimetable.previousDay} onPress={() => setDate(shiftTimetableDate(date, -1))} />
          <Text fontSize={15} fontWeight="bold" textAlign="center" layout={{ flex: 1 }} color={scheme.onSurface}>
            {formatTimetableDate(date, getLocaleSync())}
          </Text>
          <IconButton icon="chevron-right" label={s.lineTimetable.nextDay} onPress={() => setDate(shiftTimetableDate(date, 1))} />
        </View>
        {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.loading}</Text>}
        {status === 'error' && <Text color={scheme.error}>{s.lineTimetable.error}</Text>}
        {status === 'ready' && !patterns.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.empty}</Text>}
        {status === 'ready' && patterns.map((pattern, index) => (
          <Action key={pattern.id} icon="directions" title={pattern.headsign || s.lineTimetable.variant(index + 1)}
            selected={pattern.id === patternId} onPress={() => setPatternId(pattern.id)} />
        ))}
        {status === 'ready' && selected?.stops.map((stop, index) => (
          <Action key={`${stop.id}:${index}`} icon="trip-origin" title={stop.name}
            detail={stop.code ? s.lineTimetable.stopCode(stop.code) : undefined}
            onPress={() => navigation.push('Departures', {
              line: { name: line?.shortName ?? params.line, mode: line?.mode ?? params.leg?.mode }, stop: stop.name,
              direction: selected.headsign, code: stop.code, departures: stop.departures,
            })} />
        ))}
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
      <Page horizontal={14}>
        <View layout={{ padding: 16, gap: 12, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {params.line.mode && <RouteLineBadge leg={{ line: params.line.name, mode: params.line.mode }} />}
            <View layout={{ flex: 1 }}>
              <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{params.stop}</Text>
              {params.code && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.stopCode(params.code)}</Text>}
            </View>
          </View>
          {params.direction && <Text color={scheme.onSurfaceVariant}>{params.direction}</Text>}
        </View>
        <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.scheduled}</Text>
        {!groups.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.noMoreToday}</Text>}
        {groups.map((group) => (
          <View key={`${group.dayOffset}:${group.hour}`} layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, padding: 12 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
            <View layout={{ width: 44, minHeight: 32, alignItems: 'center', padding: 4 }}>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.primary}>{String(group.hour).padStart(2, '0')}</Text>
              {group.dayOffset > 0 && <Text textAlign="center" fontSize={type.labelSmall.fontSize}
                color={scheme.onSurfaceVariant}>{s.lineTimetable.dayOffset(group.dayOffset)}</Text>}
            </View>
            <View layout={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
              {group.minutes.map(({ minute, seconds }, index) => (
                <View key={`${seconds}:${index}`} layout={{ minWidth: 34, height: 32, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: scheme.surfaceContainerHigh, cornerRadius: 9 }}>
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
