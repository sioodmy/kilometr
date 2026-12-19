import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import {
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
                {s.lineTimetable.stopsCount(selected.stops.length)}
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
          <View style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }} layout={{ paddingHorizontal: 14 }}>
            {selected.stops.map((stop, index) => {
              const first = index === 0;
              const last = index === selected.stops.length - 1;
              return (
                <Pressable key={`${stop.id}:${index}`} label={`${s.lineTimetable.selectStop(stop.name)}${stop.code ? `, ${s.lineTimetable.stopCode(stop.code)}` : ''}`}
                  onPress={() => navigation.push('Departures', {
                    line: { name: line?.shortName ?? params.line, mode: line?.mode ?? params.leg?.mode },
                    stop: stop.name, direction: selected.headsign, code: stop.code, departures: stop.departures,
                  })}
                  layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 58, paddingVertical: 8 }}>
                  <View layout={{ width: 22, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' }}>
                    {!first && <View layout={{ position: 'absolute', top: 0, height: '50%', width: 3 }} style={{ background: railColor }} />}
                    {!last && <View layout={{ position: 'absolute', bottom: 0, height: '50%', width: 3 }} style={{ background: railColor }} />}
                    {last || first ? (
                      <View layout={{ width: 14, height: 14 }} style={{ background: railColor, cornerRadius: 7 }} />
                    ) : (
                      <View layout={{ width: 12, height: 12, borderWidth: 3 }}
                        style={{ background: scheme.surfaceContainer, borderColor: railColor, cornerRadius: 6 }} />
                    )}
                  </View>
                  <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text fontSize={type.bodyLarge.fontSize} fontWeight="semibold" numberOfLines={1}
                      color={last || first ? scheme.onSurface : scheme.onSurfaceVariant}>{stop.name}</Text>
                    {stop.code && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                      {s.lineTimetable.stopCode(stop.code)}
                    </Text>}
                  </View>
                  {stop.departures.length > 0 && <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>
                    {s.lineTimetable.departuresCount(stop.departures.length)}
                  </Text>}
                  <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
                </Pressable>
              );
            })}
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
