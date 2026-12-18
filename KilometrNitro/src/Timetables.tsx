import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import {
  formatTimetableDate, groupDeparturesByHour, loadLineTimetable, searchTransitLines, selectInitialPattern,
  shiftTimetableDate, timetableToday, type LinePattern, type TransitLine,
} from '../../src/services/lineTimetable';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Action, Page } from './layout';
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
        <Action key={line.routeId} title={s.lineTimetable.line(line.shortName)} detail={line.longName}
          onPress={() => navigation.push('Line', { routeId: line.routeId, line: line.shortName })} />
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
    }).then(({ patterns: next }) => {
      if (!current) return;
      setPatterns(next);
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
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>
        {formatTimetableDate(date, getLocaleSync())}
      </Text>
      <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Action title={s.lineTimetable.previousDay} onPress={() => setDate(shiftTimetableDate(date, -1))} />
        <Action title={s.lineTimetable.nextDay} onPress={() => setDate(shiftTimetableDate(date, 1))} />
      </View>
      {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.loading}</Text>}
      {status === 'error' && <Text color={scheme.error}>{s.lineTimetable.error}</Text>}
      {status === 'ready' && !patterns.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.empty}</Text>}
      {status === 'ready' && patterns.map((pattern, index) => (
        <Action key={pattern.id} title={pattern.headsign || s.lineTimetable.variant(index + 1)}
          selected={pattern.id === patternId}
          onPress={() => setPatternId(pattern.id)} />
      ))}
      {status === 'ready' && selected?.stops.map((stop, index) => (
        <Action key={`${stop.id}:${index}`} title={stop.name}
          detail={stop.code ? s.lineTimetable.stopCode(stop.code) : undefined}
          onPress={() => navigation.push('Departures', {
            line: params.line, stop: stop.name, departures: stop.departures,
          })} />
      ))}
    </Page>
  );
}

export function Departures() {
  const s = useStrings();
  const { params } = useKilometrRoute<'Departures'>();
  const groups = groupDeparturesByHour(params.departures);
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{params.stop}</Text>
      <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.scheduled}</Text>
      {!groups.length && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.noMoreToday}</Text>}
      {groups.map((group) => (
        <View key={`${group.dayOffset}:${group.hour}`} layout={{ flexDirection: 'row', alignItems: 'center', gap: 16, padding: 14 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
          <Text fontSize={type.titleLarge.fontSize} color={scheme.primary}>{String(group.hour).padStart(2, '0')}</Text>
          <Text layout={{ flex: 1 }} color={scheme.onSurface}>{group.minutes.map(({ minute }) => minute).join('  ')}</Text>
        </View>
      ))}
    </Page>
  );
}
