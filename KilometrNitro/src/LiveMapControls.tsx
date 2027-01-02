import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { ScrollView, ScrollViewContent, Text, TextInput, View, type SharedViewProps } from 'nitro-ui-renderer';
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

export function LiveMapBottomDock({
  cityId,
  vehicles,
  visibleCount,
  stops,
  mode,
  line,
  waiting,
  offline,
  layers,
  onMode,
  onLine,
  onStop,
  onVehicle,
  selectedVehicleId,
  now,
  scheduleLoaded,
  windowHeight,
  showGrabber = false,
  grabberGestures,
  onOverlayChange,
}: {
  cityId: string;
  vehicles: TrackedVehicle[];
  visibleCount: number;
  stops: LiveMapStopItem[];
  mode: LiveModeFilter;
  line: string | null;
  waiting: boolean;
  offline: boolean;
  selectedVehicleId?: string | null;
  now: number;
  scheduleLoaded: boolean;
  windowHeight?: number;
  showGrabber?: boolean;
  grabberGestures?: SharedViewProps['gestureRecognizers'];
  onOverlayChange?: (open: boolean) => void;
  layers: { title: string; icon: IconName; active: boolean; count?: number; toggle: () => void }[];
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
  const storeRef = scheduleLoaded ? gtfsStore : null;

  useEffect(() => {
    if (searchOpen) input.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (!line) setLineListOpen(false);
  }, [line]);

  useEffect(() => {
    onOverlayChange?.(searchOpen || layersOpen || lineListOpen);
  }, [layersOpen, lineListOpen, onOverlayChange, searchOpen]);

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

  const maxListHeight = Math.round(Math.min((windowHeight ?? 800) * 0.44, 340));
  const searchContentEstimate =
    (vehicleResults.length ? vehicleResults.length * 70 + 28 : 0) +
    (lineResults.length ? lineResults.length * 48 + 28 : 0) +
    (stopResults.length ? stopResults.length * 48 + 28 : 0) +
    16;
  const lineListHeight = Math.min(maxListHeight, Math.max(76, activeLineVehicles.length * 70 + 20));
  const activeLayerCount = layers.filter((layer) => layer.active).length;

  return (
    <View layout={{ gap: 8 }}>
      {/* Panele wyników, listy pojazdów linii i warstw wysuwają się ponad dolny dock w zasięgu kciuka. */}
      {searchOpen && hasQuery ? (
        <View layout={{ overflow: 'hidden', borderWidth: 0.75 }}
          style={{
            background: scheme.surfaceContainer,
            borderColor: scheme.outlineVariant,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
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
        <View layout={{ overflow: 'hidden', borderWidth: 0.75 }}
          style={{
            background: scheme.surfaceContainer,
            borderColor: scheme.outlineVariant,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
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
      ) : !searchOpen && layersOpen ? (
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7, padding: 10, borderWidth: 0.75 }}
          style={{
            background: scheme.surfaceContainer,
            borderColor: scheme.outlineVariant,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
          }}>
          {layers.map(({ title, icon, active, count, toggle }) => (
            <LayerTile key={title} title={title} icon={icon} active={active} count={count} onPress={toggle} />
          ))}
        </View>
      ) : null}

      {offline && (
        <View layout={{ paddingHorizontal: 12, paddingVertical: 7, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: 16 }}>
          <Text fontSize={12} color={scheme.onSurfaceVariant}>{s.offlineTilesNote}</Text>
        </View>
      )}

      <View
        layout={{ paddingHorizontal: 10, paddingBottom: 10, paddingTop: showGrabber ? 0 : 10, gap: 8, borderWidth: 0.75 }}
        style={{
          background: scheme.surfaceContainer,
          borderColor: scheme.outlineVariant,
          cornerRadius: 26,
          cornerCurve: 'continuous',
          boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 24, color: '#00000066' }],
        }}>
        {showGrabber && (
          <View gestureRecognizers={grabberGestures}
            layout={{ height: 22, alignItems: 'center', justifyContent: 'center' }}>
            <View layout={{ width: 38, height: 4 }}
              style={{ background: scheme.outlineVariant, cornerRadius: 2, opacity: 0.85 }} />
          </View>
        )}

        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {searchOpen ? (
            <View layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', height: 46,
              paddingHorizontal: 4, gap: 4, borderWidth: 1 }}
              style={{ background: scheme.surface, cornerRadius: 18, cornerCurve: 'continuous', borderColor: scheme.primary }}>
              <IconButton grouped icon="arrow-back" label={s.backA11y} onPress={closeSearch} />
              <TextInput ref={input} placeholder={s.searchPlaceholder} onTextChanged={({ text }) => setQuery(text)}
                layout={{ flex: 1, minHeight: 44 }} />
              {hasQuery && (
                <IconButton grouped icon="close" label={s.clearSearchA11y}
                  onPress={() => { input.current?.setText(''); setQuery(''); }} />
              )}
            </View>
          ) : (
            <>
              <Pressable label={s.searchA11y} haptic="selection"
                onPress={() => { setLayersOpen(false); setLineListOpen(false); setSearchOpen(true); }}
                layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', height: 46, paddingHorizontal: 14, gap: 9 }}
                style={{ background: scheme.surfaceContainerHigh, cornerRadius: 18, cornerCurve: 'continuous' }}>
                <Icon name="search" size={18} color={scheme.onSurfaceVariant} />
                <Text fontSize={14} fontWeight="medium" color={scheme.onSurfaceVariant} numberOfLines={1}
                  layout={{ flex: 1, minWidth: 0 }}>
                  {s.dockSearchHint}
                </Text>
                {(waiting || visibleCount > 0) && (
                  <Text fontSize={12} fontWeight="semibold" color={scheme.onSurfaceVariant} numberOfLines={1}>
                    {waiting ? s.loadingVehicles : String(visibleCount)}
                  </Text>
                )}
              </Pressable>
              <Pressable label={`${map.layers}${activeLayerCount > 0 ? `, ${activeLayerCount}` : ''}`}
                selected={layersOpen} haptic="selection"
                onPress={() => { setLineListOpen(false); setLayersOpen((prev) => !prev); }}
                layout={{ width: 46, height: 46, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                style={{
                  background: layersOpen ? scheme.primaryContainer : scheme.surfaceContainerHigh,
                  cornerRadius: 18,
                  cornerCurve: 'continuous',
                }}>
                <Icon name="layers" size={19}
                  color={layersOpen ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
              </Pressable>
            </>
          )}
        </View>

        {!searchOpen && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            {line ? (
              <>
                <Pressable label={`${line}, ${s.resetFilterCta}`} selected haptic="selection"
                  onPress={() => { setLineListOpen(false); onMode('all'); }}
                  layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 13 }}
                  style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                  <Icon name="close" size={15} color={scheme.onPrimaryContainer} />
                  <Text fontSize={13} fontWeight="bold" color={scheme.onPrimaryContainer}>{line}</Text>
                </Pressable>
                <Pressable label={`${s.searchVehiclesHeader}, ${s.vehicleLineListToggle(visibleCount)}`}
                  selected={lineListOpen} haptic="selection"
                  onPress={() => setLineListOpen((prev) => !prev)}
                  layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                    minHeight: 40, paddingHorizontal: 12, gap: 6 }}
                  style={{ background: lineListOpen ? scheme.secondaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                  <Text fontSize={12.5} fontWeight="semibold" numberOfLines={1}
                    color={lineListOpen ? scheme.onSecondaryContainer : scheme.onSurface}>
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
                <Pressable key={entry.mode} label={`${entry.title}, ${s.vehiclesCount(count)}`}
                  selected={active} haptic="selection" onPress={() => onMode(entry.mode)}
                  layout={{ flex: entry.mode === 'all' ? 1.25 : 1, flexDirection: 'row', minHeight: 44,
                    alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 6 }}
                  style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                  {entry.mode !== 'all' && <Icon name={entry.icon} size={16} color={color} />}
                  <Text fontSize={12.5} numberOfLines={1} color={color} fontWeight="bold">
                    {entry.mode === 'all' ? entry.title : String(count)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>
    </View>
  );
}
