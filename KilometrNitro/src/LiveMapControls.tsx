import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { SharedElement } from 'nitro-ui-navigation';
import { ScrollView, ScrollViewContent, Text, TextInput, View } from 'nitro-ui-renderer';
import { normalizePolish } from '../../src/gtfs/geo';
import type { LiveMapStopItem } from '../../src/map/liveVehiclesMapDocument';
import type { TrackedVehicle } from '../../src/services/liveTracker';
import type { LegMode } from '../../src/types/models';
import { shape, type } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { RouteLineBadge } from './ConnectionVisuals';
import { liveStopTitle } from './LiveMapBoards';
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

export function LiveMapControls({ cityId, vehicles, visibleCount, stops, mode, line, waiting, offline, layers, onBack, onMode, onLine, onStop, sharedId }: {
  cityId: string;
  vehicles: TrackedVehicle[];
  visibleCount: number;
  stops: LiveMapStopItem[];
  mode: LiveModeFilter;
  line: string | null;
  waiting: boolean;
  offline: boolean;
  sharedId?: string;
  layers: { title: string; icon: IconName; active: boolean; count?: number; toggle: () => void }[];
  onBack: () => void;
  onMode: (mode: LiveModeFilter) => void;
  onLine: (line: string) => void;
  onStop: (id: string) => void;
}) {
  const { liveMap: s, map } = useStrings();
  const [layersOpen, setLayersOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const filtersEntrance = useEntrance(0, 0, 1, 0.34, Boolean(sharedId), true);
  useEffect(() => {
    if (searchOpen) input.current?.focus();
  }, [searchOpen]);
  const q = normalizeMapSearch(query);
  const lineResults = useMemo(() => {
    if (!q) return [];
    const matches = new Map<string, { line: string; mode: TrackedVehicle['type']; count: number }>();
    for (const vehicle of vehicles) {
      for (const name of new Set([vehicle.line, ...(vehicle.aliases ?? [])])) {
        const key = normalizeMapSearch(name);
        if (!key.includes(q)) continue;
        const found = matches.get(key);
        if (found) found.count++;
        else matches.set(key, { line: name, mode: vehicle.type, count: 1 });
      }
    }
    return [...matches.values()]
      .sort((a, b) => Number(normalizeMapSearch(b.line) === q) - Number(normalizeMapSearch(a.line) === q) || b.count - a.count)
      .slice(0, 8);
  }, [q, vehicles]);
  const stopResults = useMemo(() => q ? stops.filter((stop) => normalizeMapSearch(liveStopTitle(stop)).includes(q))
    .sort((a, b) => Number(normalizeMapSearch(b.name).startsWith(q)) - Number(normalizeMapSearch(a.name).startsWith(q)))
    .slice(0, 16) : [], [q, stops]);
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
              onPress={() => { setLayersOpen(false); setSearchOpen(true); }}>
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
              onPress={() => setLayersOpen(!layersOpen)} />
          </>
        )}
      </View>
  );

  const filters = !searchOpen && (
    <View ref={filtersEntrance} layout={{ height: plannerFieldLayout.height, flexDirection: 'row',
      alignItems: 'center', gap: 6, paddingHorizontal: 4 }}>
      {line ? (
        <>
          <Pressable label={`${line}, ${s.resetFilterCta}`} selected haptic="selection" onPress={() => onMode('all')}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14 }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
            <Icon name="close" size={16} color={scheme.onPrimaryContainer} />
            <Text fontSize={13.5} fontWeight="bold" color={scheme.onPrimaryContainer}>{line}</Text>
          </Pressable>
          <Text fontSize={12.5} fontWeight="medium" color={scheme.onSurfaceVariant} numberOfLines={1}
            layout={{ flex: 1, paddingHorizontal: 4 }}>
            {s.vehiclesCount(visibleCount)}
          </Text>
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
      {searchOpen && q ? (
        <View layout={{ overflow: 'hidden' }}
          style={{
            background: scheme.surfaceContainer,
            cornerRadius: 22,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 20, color: '#00000055' }],
          }}>
          <ScrollView layout={{ height: Math.min(256, Math.max(54, (lineResults.length + stopResults.length) * 46 + 48)), flexGrow: 0 }}>
            <ScrollViewContent layout={{ paddingHorizontal: 12, paddingVertical: 8, gap: 2 }}>
              {!!lineResults.length && (
                <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
                  layout={{ paddingVertical: 4 }}>{s.searchLinesHeader}</Text>
              )}
              {lineResults.map((item, idx) => (
                <View key={item.line}>
                  {idx > 0 && <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />}
                  <Pressable label={item.line} onPress={() => { closeSearch(); onLine(item.line); }}
                    layout={{ minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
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
                  layout={{ paddingTop: lineResults.length ? 8 : 4, paddingBottom: 4 }}>{s.searchStopsHeader}</Text>
              )}
              {stopResults.map((stop, idx) => {
                const title = formatStopTitle(liveStopTitle(stop));
                return (
                  <View key={stop.id}>
                    {idx > 0 && <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />}
                    <Pressable label={title} onPress={() => { closeSearch(); onStop(stop.id); }}
                      layout={{ minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <RouteLineBadge leg={{ mode: stop.mode }} cityId={cityId} compact />
                      <Text color={scheme.onSurface} fontSize={14} fontWeight="medium" numberOfLines={1} layout={{ flex: 1 }}>{title}</Text>
                      <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
                    </Pressable>
                  </View>
                );
              })}
              {!lineResults.length && !stopResults.length && (
                <Text color={scheme.onSurfaceVariant} layout={{ paddingVertical: 8 }}>{s.searchNoResults}</Text>
              )}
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
