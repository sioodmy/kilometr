import { useCallback, useRef, useState, type ReactNode } from 'react';
import { ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import type { MapInMessage } from '../../src/map/types';
import type { MapStage } from '../../src/map/stages';
import { formatWalkDistance } from '../../src/services/settings';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { RouteLineBadge } from './ConnectionVisuals';
import { Icon } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { useFocusEffect } from './platform/focus';
import { getCurrentPositionAsync, requestForegroundPermissionsAsync } from './platform/location';
import { Linking } from './platform/runtime';
import { formatStopTitle } from './textFormat';

type Camera = Extract<MapInMessage, { t: 'center' | 'zoom' | 'user' }>;

export function MapButtons({ bottom, children, send, onPan }: {
  bottom: number; children?: ReactNode; send: (msg: Camera) => void; onPan?: () => void;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const [locating, setLocating] = useState(false);
  const [failed, setFailed] = useState(false);
  const focused = useRef(false);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    return () => { focused.current = false; };
  }, []));
  async function locate() {
    setLocating(true);
    setFailed(false);
    try {
      if (!(await requestForegroundPermissionsAsync()).granted) { setFailed(true); return; }
      const { coords } = await getCurrentPositionAsync();
      if (!focused.current) return;
      const lat = coords.latitude;
      const lon = coords.longitude;
      onPan?.();
      send({ t: 'user', lat, lon });
      send({ t: 'center', lat, lon, zoom: 15.8 });
    } catch {
      setFailed(true);
    } finally {
      setLocating(false);
    }
  }
  return (
    <View layout={{ position: 'absolute', right: insets.right + 12, bottom, alignItems: 'flex-end', gap: 10 }}>
      <View layout={{ overflow: 'hidden', alignItems: 'center' }}
        style={{
          background: scheme.surfaceContainer,
          cornerRadius: 24,
          cornerCurve: 'continuous',
          boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 16, color: '#00000055' }],
        }}>
        {children}
        {children && (
          <View layout={{ height: 0.5, width: 24 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
        )}
        <IconButton grouped icon="add" haptic="selection" label={s.liveMap.zoomInA11y}
          onPress={() => send({ t: 'zoom', delta: 1 })} />
        <IconButton grouped icon="remove" haptic="selection" label={s.liveMap.zoomOutA11y}
          onPress={() => send({ t: 'zoom', delta: -1 })} />
      </View>
      <View style={{
        background: scheme.primaryContainer,
        cornerRadius: 24,
        boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 16, color: '#00000055' }],
      }}>
        <Pressable label={s.map.myLocationA11y} disabled={locating} haptic="selection"
          onPress={() => { void locate(); }}
          layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}
          style={{ cornerRadius: 24, opacity: locating ? 0.65 : 1 }}>
          <Icon name="my-location" size={21} color={scheme.onPrimaryContainer} />
        </Pressable>
      </View>
      {failed && (
        <Pressable label={s.compass.openSettingsA11y} onPress={() => { setFailed(false); void Linking.openSettings(); }}
          layout={{ padding: 12, maxWidth: 240 }}
          style={{ background: scheme.errorContainer, cornerRadius: 18 }}>
          <Text fontSize={12.5} color={scheme.onErrorContainer}>{s.routes.gpsFailTitle} · {s.compass.openSettingsA11y}</Text>
        </Pressable>
      )}
    </View>
  );
}

export function StageDeck({ stages, selected, onSelect, collapsed, onToggle, headerContext }: {
  stages: MapStage[];
  selected: MapStage | null;
  onSelect: (id: string | null) => void;
  collapsed: boolean;
  onToggle: () => void;
  headerContext?: ReactNode;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  function step(delta: number) {
    const index = selected ? selected.stageNumber - 1 + delta : delta > 0 ? 0 : stages.length - 1;
    onSelect(stages[index]?.id ?? null);
  }
  return (
    <View layout={{ position: 'absolute', bottom: 0, left: 0, right: 0, paddingTop: 8, paddingHorizontal: 14,
      gap: 8, paddingBottom: Math.max(insets.bottom, 10) }}
      style={{
        background: scheme.surfaceContainerLow,
        cornerRadius: 28,
        cornerCurve: 'continuous',
        maskedCorners: ['topLeft', 'topRight'],
        boxShadow: [{ offsetX: 0, offsetY: -6, blurRadius: 22, color: '#00000055' }],
      }}>
      <Pressable label={collapsed ? s.map.expandDeckA11y : s.map.collapseDeckA11y} haptic="selection"
        onPress={onToggle} layout={{ alignItems: 'center', justifyContent: 'center', height: 22 }}>
        <View layout={{ width: 36, height: 4 }} style={{ background: scheme.outlineVariant, cornerRadius: 2 }} />
      </Pressable>
      {headerContext}
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Text layout={{ flex: 1 }} fontSize={14.5} color={scheme.onSurface} fontWeight="bold">
          {selected ? s.map.stageCounter(selected.stageNumber, stages.length) : s.map.stagesTitle}
        </Text>
        {selected && (
          <Text fontSize={12} fontWeight="medium" color={scheme.onSurfaceVariant}>
            {selected.departAt} → {selected.arriveAt}
          </Text>
        )}
        {stages.length > 1 && (
          <>
            <IconButton grouped icon="chevron-left" haptic="selection" label={s.map.backA11y} onPress={() => step(-1)} />
            <IconButton grouped icon="chevron-right" haptic="selection" label={s.map.stagesTitle} onPress={() => step(1)} />
          </>
        )}
        <IconButton grouped icon={collapsed ? 'expand-less' : 'expand-more'} haptic="selection"
          label={collapsed ? s.map.expandDeckA11y : s.map.collapseDeckA11y} onPress={onToggle} />
      </View>
      {!collapsed && (
        <ScrollView layout={{ height: 62, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
          <ScrollViewContent layout={{ flexDirection: 'row', gap: 7 }}>
            {stages.map((stage) => {
              const walk = stage.leg.mode === 'walk';
              const active = selected?.id === stage.id;
              const rawLabel = walk ? formatWalkDistance(stage.walkM ?? 0) : stage.toStop;
              const label = walk ? rawLabel : formatStopTitle(rawLabel);
              return (
                <Pressable key={stage.id}
                  label={walk ? s.map.walkStageA11y(label) : s.map.lineStageA11y(stage.leg.line ?? '', label)}
                  selected={active} haptic="selection" onPress={() => onSelect(active ? null : stage.id)}
                  layout={{ height: 58, minWidth: walk ? 86 : 122, maxWidth: 168, gap: 4,
                    justifyContent: 'center', alignItems: 'center', paddingHorizontal: 11 }}
                  style={{
                    background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
                    cornerRadius: shape.large,
                    cornerCurve: 'continuous',
                  }}>
                  <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    {walk ? <Icon name="directions-walk" size={16}
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                      : <RouteLineBadge compact leg={stage.leg} />}
                    <Text fontSize={12} fontWeight="semibold"
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                      {stage.departAt}
                    </Text>
                  </View>
                  <Text fontSize={11.5} fontWeight="bold" numberOfLines={1}
                    color={active ? scheme.onPrimaryContainer : scheme.onSurface}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      )}
    </View>
  );
}
