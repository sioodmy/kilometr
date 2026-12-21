import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { ScrollView, ScrollViewContent, Text, TextInput, View } from 'nitro-ui-renderer';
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

export type LiveModeFilter = 'all' | 'tram' | 'bus' | 'train';

export function normalizeMapSearch(value: string) {
  return value.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l');
}

export function matchesLiveMode(mode: LegMode, filter: LiveModeFilter) {
  return filter === 'all' || mode === filter || (filter === 'bus' && mode === 'trolleybus') ||
    (filter === 'train' && (mode === 'subway' || mode === 'cable'));
}

function MapChip({ title, icon, active, onPress }: { title: string; icon: IconName; active: boolean; onPress: () => void }) {
  const color = active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
  return (
    <Pressable label={title} selected={active} haptic="selection" onPress={onPress}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 12, borderWidth: 0.5 }}
      style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
      <Icon name={icon} size={16} color={color} />
      <Text fontSize={type.labelMedium.fontSize} color={color} fontWeight={active ? 'bold' : 'medium'}>{title}</Text>
    </Pressable>
  );
}

export function LiveMapControls({ vehicles, visibleCount, stops, mode, line, waiting, offline, layers, onBack, onMode, onLine, onStop }: {
  vehicles: TrackedVehicle[];
  visibleCount: number;
  stops: LiveMapStopItem[];
  mode: LiveModeFilter;
  line: string | null;
  waiting: boolean;
  offline: boolean;
  layers: { title: string; icon: IconName; active: boolean; toggle: () => void }[];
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

  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <IconButton icon="arrow-back" label={s.backA11y} onPress={searchOpen ? closeSearch : onBack} />
        {searchOpen ? (
          <View layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, borderWidth: 1 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.primary, cornerRadius: shape.full }}>
            <TextInput ref={input} placeholder={s.searchPlaceholder} onTextChanged={({ text }) => setQuery(text)}
              layout={{ flex: 1, minHeight: 48 }} />
            <IconButton icon="close" label={s.clearSearchA11y} onPress={() => { input.current?.setText(''); setQuery(''); }} />
          </View>
        ) : (
          <Pressable layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 52, paddingHorizontal: 14, gap: 8 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }} label={s.searchA11y}
            onPress={() => { setLayersOpen(false); setSearchOpen(true); }}>
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.title}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                {waiting ? s.loadingVehicles : s.vehiclesCount(visibleCount)}
              </Text>
            </View>
            <Icon name="search" color={scheme.primary} />
          </Pressable>
        )}
        {!searchOpen && <IconButton icon="layers" selected={layersOpen} label={map.layers}
          onPress={() => setLayersOpen(!layersOpen)} />}
      </View>
      {searchOpen && q ? (
        <ScrollView layout={{ height: Math.min(244, Math.max(50, (lineResults.length + stopResults.length) * 44 + 48)), flexGrow: 0 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
          <ScrollViewContent layout={{ paddingHorizontal: 10, paddingVertical: 6 }}>
            {!!lineResults.length && <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.searchLinesHeader}</Text>}
            {lineResults.map((item) => (
              <Pressable key={item.line} label={item.line} onPress={() => { closeSearch(); onLine(item.line); }}
                layout={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <RouteLineBadge leg={item} compact />
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.vehiclesCount(item.count)}</Text>
              </Pressable>
            ))}
            {!!stopResults.length && <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.searchStopsHeader}</Text>}
            {stopResults.map((stop) => (
              <Pressable key={stop.id} label={liveStopTitle(stop)} onPress={() => { closeSearch(); onStop(stop.id); }}
                layout={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <RouteLineBadge leg={{ mode: stop.mode }} compact />
                <Text color={scheme.onSurface} numberOfLines={1}>{liveStopTitle(stop)}</Text>
              </Pressable>
            ))}
            {!lineResults.length && !stopResults.length && <Text color={scheme.onSurfaceVariant}>{s.searchNoResults}</Text>}
          </ScrollViewContent>
        </ScrollView>
      ) : !searchOpen && (
        <View layout={{ gap: 8 }}>
          <View layout={{ flexDirection: 'row', gap: 4, padding: 4, alignSelf: line ? 'flex-start' : 'stretch' }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 24 }}>
            {line ? <MapChip title={line} icon="close" active onPress={() => onMode('all')} /> : null}
            {!line && modeFilters.map((entry) => {
              const count = vehicles.filter((vehicle) => matchesLiveMode(vehicle.type, entry.mode)).length;
              if (!count && entry.mode !== 'all' && entry.mode !== mode) return null;
              const active = mode === entry.mode && !line;
              const color = active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
              return <Pressable key={entry.mode} label={entry.title + ', ' + s.vehiclesCount(count)}
                selected={active} haptic="selection" onPress={() => onMode(entry.mode)}
                layout={{ flex: 1, flexDirection: 'row', minHeight: 44, alignItems: 'center', justifyContent: 'center', gap: 5 }}
                style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: 20 }}>
                {entry.mode !== 'all' && <Icon name={entry.icon} size={18} color={color} />}
                <Text fontSize={12} numberOfLines={1} color={color} fontWeight="bold">
                  {entry.mode === 'all' ? entry.title : String(count)}
                </Text>
              </Pressable>;
            })}
          </View>
          {layersOpen && <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, padding: 8 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 22 }}>
            {layers.map(({ title, icon, active, toggle }) => <MapChip key={title} title={title} icon={icon} active={active} onPress={toggle} />)}
          </View>}
        </View>
      )}
      {offline && <View layout={{ padding: 8 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.offlineTilesNote}</Text>
      </View>}
    </View>
  );
}
