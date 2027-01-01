import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { SharedElement } from 'nitro-ui-navigation';
import { ScrollView, ScrollViewContent, Text, TextInput, View } from 'nitro-ui-renderer';
import { normalizePolish } from '../../src/gtfs/geo';
import type { LiveMapStopItem } from '../../src/map/liveVehiclesMapDocument';
import type { TrackedVehicle } from '../../src/services/liveTracker';
import {
  filterAndSortLiveVehicles,
  matchesLiveVehicleMode,
  matchVehicleLine,
  parseLiveSearchQuery,
  type LiveVehicleSummary,
} from '../../src/services/liveVehicleStatus';
import { gtfsStore } from '../../src/services/routing/store';
import type { LegMode } from '../../src/types/models';
import { shape, type } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { RouteLineBadge } from './ConnectionVisuals';
import { liveStopTitle, useVehicleStatusLabel } from './LiveMapBoards';
import { Icon, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { useEntrance } from './Motion';
import { PLANNER_CARD_PADDING, PLANNER_FIELD_GAP, plannerCardLayout, plannerCardShape, plannerFieldLayout } from './plannerLayout';
import { formatStopTitle } from './textFormat';

export type LiveModeFilter = 'all' | 'tram' | 'bus' | 'train';

export function normalizeMapSearch(value: string) {
  return normalizePolish(value);
}

export function matchesLiveMode(mode: LegMode, filter: LiveModeFilter) {
  return filter === 'all' || mode === filter || (filter === 'bus' && mode === 'trolleybus') ||
    (filter === 'train' && (mode === 'subway' || mode === 'cable'));
}

function LayerTile({ title, icon, active, count, onPress }: {
  title: string;
  icon: IconName;
  active: boolean;
  count?: number;
  onPress: () => void;
}) {
  const color = active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
  return (
    <Pressable label={count ? `${title}, ${count}` : title} selected={active} haptic="selection" onPress={onPress}
      layout={{ width: '46%', flexGrow: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 46, paddingHorizontal: 12, borderWidth: 1 }}
      style={{
        background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
        borderColor: active ? scheme.primary : 'transparent',
        cornerRadius: 16,
        cornerCurve: 'continuous',
      }}>
      <Icon name={icon} size={17} color={color} />
      <Text fontSize={13} color={color} fontWeight={active ? 'bold' : 'medium'} numberOfLines={1} layout={{ flex: 1 }}>
        {title}
      </Text>
      {typeof count === 'number' && count > 0 && (
        <View layout={{ paddingHorizontal: 6, paddingVertical: 2, minWidth: 22, alignItems: 'center' }}
          style={{ background: active ? scheme.surface : scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
          <Text fontSize={11} fontWeight="bold" color={active ? scheme.primary : scheme.onSurfaceVariant}>
            {String(count)}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

function VehicleResultRow({ summary, cityId, selected, onPress }: {
  summary: LiveVehicleSummary;
  cityId: string;
  selected: boolean;
  onPress: () => void;
}) {
  const { liveMap: s } = useStrings();
  const statusLabel = useVehicleStatusLabel();
  const { vehicle, direction, currentStop, nextStop, standing, delayMin } = summary;
  const status = statusLabel(delayMin, standing);
  const title = direction ? s.vehicleTowards(formatStopTitle(direction)) : vehicle.line;
  const where = standing.kind === 'depot' && standing.stopName
    ? formatStopTitle(standing.stopName)
    : (standing.kind === 'terminus_waiting' || standing.kind === 'terminus_arrived') && standing.stopName
      ? formatStopTitle(standing.stopName)
      : currentStop && nextStop && currentStop !== nextStop
        ? s.vehicleBetweenStops(formatStopTitle(currentStop), formatStopTitle(nextStop))
        : currentStop
          ? s.vehicleAtStop(formatStopTitle(currentStop))
          : nextStop
            ? s.nextStop(formatStopTitle(nextStop))
            : s.vehiclePositionUnknown;
  const a11y = [vehicle.line, title, where, status.text].filter(Boolean).join('. ');

  return (
    <Pressable label={a11y} selected={selected} onPress={onPress}
      layout={{
        minHeight: 68,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 8,
        paddingVertical: 8,
      }}
      style={selected ? { background: scheme.secondaryContainer, cornerRadius: 14, cornerCurve: 'continuous' } : undefined}>
      <RouteLineBadge leg={{ mode: vehicle.type, line: vehicle.line }} cityId={cityId} compact />
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text fontSize={14} fontWeight="semibold" color={selected ? scheme.onSecondaryContainer : scheme.onSurface}
          numberOfLines={1}>
          {title}
        </Text>
        <Text fontSize={type.bodySmall.fontSize} color={selected ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}
          numberOfLines={1}>
          {where}
        </Text>
        <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={status.color} numberOfLines={1}>
          {status.text}
        </Text>
      </View>
      <Icon name="chevron-right" size={18} color={selected ? scheme.onSecondaryContainer : scheme.onSurfaceVariant} />
    </Pressable>
  );
}

export function LiveMapControls({ cityId, vehicles, visibleCount, stops, mode, line, waiting, offline, layers, onBack, onMode, onLine, onStop, onVehicle, selectedVehicleId, now, scheduleLoaded, windowHeight, sharedId }: {
  cityId: string;
  vehicles: TrackedVehicle[];
  visibleCount: number;
  stops: LiveMapStopItem[];
  mode: LiveModeFilter;
  line: string | null;
  waiting: boolean;
  offline: boolean;
  sharedId?: string;
  selectedVehicleId?: string | null;
  now: number;
  scheduleLoaded: boolean;
  windowHeight?: number;
  layers: { title: string; icon: IconName; active: boolean; count?: number; toggle: () => void }[];
  onBack: () => void;
  onMode: (mode: LiveModeFilter) => void;
  onLine: (line: string) => void;
  onStop: (id: string) => void;
  onVehicle: (id: string) => void;
}) {
  const { liveMap: s, map } = useStrings();
  const [layersOpen, setLayersOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [lineListOpen, setLineListOpen] = useState(false);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const filtersEntrance = useEntrance(0, 0, 1, 0.34, Boolean(sharedId), true);
  const storeRef = scheduleLoaded ? gtfsStore : null;

  useEffect(() => {
    if (searchOpen) input.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (!line) setLineListOpen(false);
  }, [line]);

  const parsed = useMemo(() => parseLiveSearchQuery(query), [query]);
  const hasQuery = query.trim().length > 0;
  const q = normalizeMapSearch(query);

  const lineResults = useMemo(() => {
    if (!hasQuery) return [];
    const matches = new Map<string, { line: string; mode: TrackedVehicle['type']; count: number; matchRank: number }>();
    for (const vehicle of vehicles) {
      if (!matchesLiveVehicleMode(vehicle.type, parsed.mode)) continue;
      for (const name of new Set([vehicle.line, ...(vehicle.aliases ?? [])])) {
        const key = normalizeMapSearch(name);
        if (!key) continue;
        let matchRank = -1;
        if (!parsed.term) matchRank = 1;
        else if (key === parsed.term) matchRank = 0;
        else if (key.startsWith(parsed.term)) matchRank = 1;
        else if (key.includes(parsed.term)) matchRank = 2;
        if (matchRank < 0) continue;
        const groupKey = `${vehicle.type}:${key}`;
        const found = matches.get(groupKey);
        if (found) {
          found.count++;
          if (matchRank < found.matchRank) found.matchRank = matchRank;
        } else {
          matches.set(groupKey, { line: name, mode: vehicle.type, count: 1, matchRank });
        }
      }
    }
    return [...matches.values()]
      .sort((a, b) =>
        a.matchRank - b.matchRank ||
        a.line.localeCompare(b.line, 'pl', { numeric: true }) ||
        b.count - a.count,
      )
      .slice(0, 10);
  }, [hasQuery, parsed, vehicles]);

  const vehicleResults = useMemo(() => {
    if (!hasQuery || !parsed.term) return [];
    const allMatched = filterAndSortLiveVehicles(vehicles, parsed, storeRef, now);
    const exact = allMatched.filter((item) => matchVehicleLine(item.vehicle, parsed.term) === 'exact');
    if (exact.length > 0) return exact;
    if (parsed.mode !== null) return allMatched;
    return allMatched.length <= 12 ? allMatched : [];
  }, [hasQuery, now, parsed, storeRef, vehicles]);

  const activeLineVehicles = useMemo(() => {
    if (!line || !lineListOpen) return [];
    return filterAndSortLiveVehicles(
      vehicles,
      { mode: null, term: normalizeMapSearch(line) },
      storeRef,
      now,
    ).filter((item) => matchVehicleLine(item.vehicle, normalizeMapSearch(line)) === 'exact');
  }, [line, lineListOpen, now, storeRef, vehicles]);

  const stopResults = useMemo(() => {
    if (!hasQuery || parsed.mode !== null || !q) return [];
    return stops
      .filter((stop) => normalizeMapSearch(liveStopTitle(stop)).includes(q))
      .sort((a, b) => Number(normalizeMapSearch(b.name).startsWith(q)) - Number(normalizeMapSearch(a.name).startsWith(q)))
      .slice(0, 12);
  }, [hasQuery, parsed.mode, q, stops]);

  const modeFilters: { mode: LiveModeFilter; title: string; icon: IconName }[] = [
    { mode: 'all', title: s.filterAll, icon: 'directions' },
    { mode: 'tram', title: s.filterTram, icon: 'tram' },
    { mode: 'bus', title: s.filterBus, icon: 'directions-bus' },
    { mode: 'train', title: s.filterTrain, icon: 'train' },
  ];

  function closeSearch() {
    input.current?.blur();
    setQuery('');
    setSearchOpen(false);
  }

  function pickLine(selectedLine: string) {
    closeSearch();
    onLine(selectedLine);
    setLineListOpen(true);
  }

  function pickVehicle(id: string) {
    closeSearch();
    setLineListOpen(false);
    onVehicle(id);
  }

  const maxListHeight = Math.round(Math.min((windowHeight ?? 800) * 0.52, 420));
  const searchContentEstimate =
    (vehicleResults.length ? vehicleResults.length * 70 + 28 : 0) +
    (lineResults.length ? lineResults.length * 48 + 28 : 0) +
    (stopResults.length ? stopResults.length * 48 + 28 : 0) +
    16;
  const lineListHeight = Math.min(maxListHeight, Math.max(76, activeLineVehicles.length * 70 + 20));

  const header = (
      <View layout={{ flexDirection: 'row', alignItems: 'center', height: plannerFieldLayout.height,
        paddingHorizontal: 3, gap: 2, borderWidth: 1 }}
        style={{ background: scheme.surface, cornerRadius: 17, cornerCurve: 'continuous',
          borderColor: searchOpen ? scheme.primary : 'transparent' }}>
        <IconButton grouped icon="arrow-back" label={s.backA11y} onPress={searchOpen ? closeSearch : onBack} />
        {searchOpen ? (
          <>
            <TextInput ref={input} placeholder={s.searchPlaceholder} onTextChanged={({ text }) => setQuery(text)}
              layout={{ flex: 1, minHeight: 46 }} />
            <IconButton grouped icon="close" label={s.clearSearchA11y}
              onPress={() => { input.current?.setText(''); setQuery(''); }} />
          </>
        ) : (
          <>
            <Pressable layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 46, paddingHorizontal: 6, gap: 8 }}
              label={s.searchA11y}
              onPress={() => { setLayersOpen(false); setLineListOpen(false); setSearchOpen(true); }}>
              <Icon name="search" size={18} color={scheme.onSurfaceVariant} />
              <Text fontSize={14} fontWeight="medium" color={scheme.onSurface} numberOfLines={1} layout={{ flex: 1 }}>
                {s.title}
              </Text>
              <Text fontSize={12} fontWeight="semibold" color={scheme.onSurfaceVariant} numberOfLines={1}
                layout={{ maxWidth: '50%', flexShrink: 1 }}>
                {waiting ? s.loadingVehicles : String(visibleCount)}
              </Text>
            </Pressable>
            <IconButton grouped icon="layers" selected={layersOpen} label={map.layers}
              onPress={() => { setLineListOpen(false); setLayersOpen(!layersOpen); }} />
          </>
        )}
      </View>
  );

  const filters = !searchOpen && (
    <View ref={filtersEntrance} layout={{ height: plannerFieldLayout.height, flexDirection: 'row',
      alignItems: 'center', gap: 6, paddingHorizontal: 4 }}>
      {line ? (
        <>
          <Pressable label={`${line}, ${s.resetFilterCta}`} selected haptic="selection"
            onPress={() => { setLineListOpen(false); onMode('all'); }}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14 }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
            <Icon name="close" size={16} color={scheme.onPrimaryContainer} />
            <Text fontSize={13.5} fontWeight="bold" color={scheme.onPrimaryContainer}>{line}</Text>
          </Pressable>
          <Pressable label={`${s.searchVehiclesHeader}, ${s.vehicleLineListToggle(visibleCount)}`}
            selected={lineListOpen} haptic="selection"
            onPress={() => setLineListOpen((prev) => !prev)}
            layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44, paddingHorizontal: 12, gap: 6 }}
            style={{ background: lineListOpen ? scheme.secondaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Text fontSize={12.5} fontWeight="semibold"
              color={lineListOpen ? scheme.onSecondaryContainer : scheme.onSurface} numberOfLines={1}>
              {s.vehicleLineListToggle(visibleCount)}
            </Text>
            <Icon name={lineListOpen ? 'expand-less' : 'expand-more'} size={18}
              color={lineListOpen ? scheme.onSecondaryContainer : scheme.onSurfaceVariant} />
          </Pressable>
        </>
      ) : modeFilters.map((entry) => {
        const count = vehicles.filter((vehicle) => matchesLiveMode(vehicle.type, entry.mode)).length;
        if (!count && entry.mode !== 'all' && entry.mode !== mode) return null;
        const active = mode === entry.mode;
        const color = active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
        return (
          <Pressable key={entry.mode} label={entry.title + ', ' + s.vehiclesCount(count)}
            selected={active} haptic="selection" onPress={() => onMode(entry.mode)}
            layout={{ flex: entry.mode === 'all' ? 1.25 : 1, flexDirection: 'row', minHeight: 44,
              alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 6 }}
            style={{ background: active ? scheme.primaryContainer : undefined, cornerRadius: 15 }}>
            {entry.mode !== 'all' && <Icon name={entry.icon} size={17} color={color} />}
            <Text fontSize={12.5} numberOfLines={1} color={color} fontWeight="bold">
              {entry.mode === 'all' ? entry.title : String(count)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
  const panelLayout = searchOpen ? { ...plannerCardLayout, height: plannerFieldLayout.height + 2 * PLANNER_CARD_PADDING }
    : plannerCardLayout;
  const panel = (
    <View layout={{ ...panelLayout, padding: PLANNER_CARD_PADDING, gap: PLANNER_FIELD_GAP }}
      style={{ ...plannerCardShape, background: scheme.surfaceContainer }}>
      {header}
      {filters}
    </View>
  );

  return (
    <View layout={{ gap: 8 }}>
      <View style={{ ...plannerCardShape, boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 18, color: '#00000055' }] }}>
        {sharedId ? <SharedElement id={sharedId} layout={panelLayout}>{panel}</SharedElement> : panel}
      </View>
      {searchOpen && hasQuery ? (
        <View layout={{ overflow: 'hidden' }}
          style={{
            background: scheme.surfaceContainer,
            cornerRadius: 22,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 20, color: '#00000055' }],
          }}>
          <ScrollView layout={{ height: Math.min(maxListHeight, Math.max(54, searchContentEstimate)), flexGrow: 0 }}>
            <ScrollViewContent layout={{ paddingHorizontal: 10, paddingVertical: 8, gap: 2 }}>
              {!!vehicleResults.length && (
                <>
                  <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 6, paddingVertical: 4 }}>
                    <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                      {s.searchVehiclesHeader}
                    </Text>
                    <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                      {String(vehicleResults.length)}
                    </Text>
                  </View>
                  {vehicleResults.map((summary, idx) => (
                    <View key={summary.vehicle.vehicleId}>
                      {idx > 0 && <View layout={{ height: 0.5, marginHorizontal: 6 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />}
                      <VehicleResultRow
                        summary={summary}
                        cityId={cityId}
                        selected={selectedVehicleId === summary.vehicle.vehicleId}
                        onPress={() => pickVehicle(summary.vehicle.vehicleId)}
                      />
                    </View>
                  ))}
                </>
              )}
              {!!lineResults.length && (
                <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
                  layout={{ paddingHorizontal: 6, paddingTop: vehicleResults.length ? 8 : 4, paddingBottom: 4 }}>
                  {s.searchLinesHeader}
                </Text>
              )}
              {lineResults.map((item, idx) => (
                <View key={`${item.mode}:${item.line}`}>
                  {idx > 0 && <View layout={{ height: 0.5, marginHorizontal: 6 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />}
                  <Pressable label={`${item.line}, ${s.vehiclesCount(item.count)}`} onPress={() => pickLine(item.line)}
                    layout={{ minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 8 }}>
                    <RouteLineBadge leg={item} cityId={cityId} compact />
                    <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant} layout={{ flex: 1 }}>
                      {s.vehiclesCount(item.count)}
                    </Text>
                    <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
                  </Pressable>
                </View>
              ))}
              {!!stopResults.length && (
                <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
                  layout={{ paddingHorizontal: 6, paddingTop: vehicleResults.length || lineResults.length ? 8 : 4, paddingBottom: 4 }}>
                  {s.searchStopsHeader}
                </Text>
              )}
              {stopResults.map((stop, idx) => {
                const title = formatStopTitle(liveStopTitle(stop));
                return (
                  <View key={stop.id}>
                    {idx > 0 && <View layout={{ height: 0.5, marginHorizontal: 6 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />}
                    <Pressable label={title} onPress={() => { closeSearch(); onStop(stop.id); }}
                      layout={{ minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 8 }}>
                      <RouteLineBadge leg={{ mode: stop.mode }} cityId={cityId} compact />
                      <Text color={scheme.onSurface} fontSize={14} fontWeight="medium" numberOfLines={1} layout={{ flex: 1 }}>{title}</Text>
                      <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
                    </Pressable>
                  </View>
                );
              })}
              {!vehicleResults.length && !lineResults.length && !stopResults.length && (
                <Text color={scheme.onSurfaceVariant} layout={{ paddingHorizontal: 6, paddingVertical: 8 }}>{s.searchNoResults}</Text>
              )}
            </ScrollViewContent>
          </ScrollView>
        </View>
      ) : !searchOpen && line && lineListOpen && activeLineVehicles.length > 0 ? (
        <View layout={{ overflow: 'hidden' }}
          style={{
            background: scheme.surfaceContainer,
            cornerRadius: 22,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 20, color: '#00000055' }],
          }}>
          <ScrollView layout={{ height: lineListHeight, flexGrow: 0 }}>
            <ScrollViewContent layout={{ paddingHorizontal: 10, paddingVertical: 8, gap: 2 }}>
              {activeLineVehicles.map((summary, idx) => (
                <View key={summary.vehicle.vehicleId}>
                  {idx > 0 && <View layout={{ height: 0.5, marginHorizontal: 6 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />}
                  <VehicleResultRow
                    summary={summary}
                    cityId={cityId}
                    selected={selectedVehicleId === summary.vehicle.vehicleId}
                    onPress={() => pickVehicle(summary.vehicle.vehicleId)}
                  />
                </View>
              ))}
            </ScrollViewContent>
          </ScrollView>
        </View>
      ) : !searchOpen && layersOpen && (
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7, padding: 10 }}
          style={{
            background: scheme.surfaceContainer,
            cornerRadius: 22,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 20, color: '#00000055' }],
          }}>
          {layers.map(({ title, icon, active, count, toggle }) => (
            <LayerTile key={title} title={title} icon={icon} active={active} count={count} onPress={toggle} />
          ))}
        </View>
      )}
      {offline && (
        <View layout={{ paddingHorizontal: 12, paddingVertical: 8 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: 16 }}>
          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.offlineTilesNote}</Text>
        </View>
      )}
    </View>
  );
}
