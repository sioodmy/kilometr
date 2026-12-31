import { useCallback, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { ScrollView, ScrollViewContent, Text, View, useRootContext, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import type { MapInMessage } from '../../src/map/types';
import type { MapStage } from '../../src/map/stages';
import { formatWalkDistance } from '../../src/services/settings';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { RouteLineBadge } from './ConnectionVisuals';
import { Icon } from './icons';
import { IconButton, Pressable } from './layout';
import { DisclosureIcon } from './Motion';
import { useStrings } from './locale';
import { useFocusEffect } from './platform/focus';
import { getCurrentPositionAsync, requestForegroundPermissionsAsync } from './platform/location';
import { Linking } from './platform/runtime';
import { formatStopTitle } from './textFormat';

type Camera = Extract<MapInMessage, { t: 'center' | 'zoom' | 'user' }>;

export function MapButtons({ bottom, children, send, onPan, containerRef, interactive = true }: {
  bottom: number; children?: ReactNode; send: (msg: Camera) => void; onPan?: () => void;
  containerRef?: Ref<ViewRef>; interactive?: boolean;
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
    <View ref={containerRef} isUserInteractionEnabled={interactive}
      layout={{ position: 'absolute', right: insets.right + 12, bottom, alignItems: 'flex-end', gap: 10 }}>
      <View layout={{ overflow: 'hidden', alignItems: 'center', paddingVertical: 2, borderWidth: 0.5 }}
        style={{
          background: scheme.surfaceContainer,
          borderColor: scheme.outlineVariant,
          cornerRadius: 24,
          cornerCurve: 'continuous',
          boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 16, color: '#00000055' }],
        }}>
        {children}
        {children && (
          <View layout={{ height: 0.5, width: 24, marginVertical: 2 }} style={{ background: scheme.outlineVariant, opacity: 0.55 }} />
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

function StageMode({ stage }: { stage: MapStage | null }) {
  if (stage && stage.leg.mode !== 'walk') return <RouteLineBadge compact leg={stage.leg} />;
  return (
    <View layout={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }}
      style={{ background: scheme.secondaryContainer, cornerRadius: shape.medium }}>
      <Icon name={stage ? 'directions-walk' : 'route'} size={18} color={scheme.onSecondaryContainer} />
    </View>
  );
}

export function RouteStagePicker({ stages, selected, onSelect, action }: {
  stages: readonly MapStage[];
  selected: MapStage | null;
  onSelect: (id: string | null) => void;
  action?: ReactNode;
}) {
  const s = useStrings();
  const [expanded, setExpanded] = useState(false);
  const root = useRootContext();
  const subscribe = useCallback((update: () => void) => root.addOnSizeChangedListener(update).remove, [root]);
  const height = useSyncExternalStore(subscribe, () => root.view.getFrame().height);
  const currentTitle = selected ? formatStopTitle(selected.toStop) : s.map.showWholeRoute;
  const listHeight = Math.min(244, Math.max(70, Math.floor(height * 0.3)), 46 + stages.length * 56);
  const options = [null, ...stages];

  function select(stage: MapStage | null) {
    onSelect(stage?.id ?? null);
    setExpanded(false);
  }

  return (
    <View layout={{ gap: 6 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Pressable label={`${s.map.stagesTitle}. ${currentTitle}`} selected={expanded}
          disabled={!stages.length} haptic="selection" onPress={() => setExpanded(!expanded)}
          layout={{ flex: 1, minWidth: 0, minHeight: 55, flexDirection: 'row', alignItems: 'center',
            gap: 9, paddingHorizontal: 10, paddingVertical: 6 }}
          style={{ background: expanded ? scheme.secondaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.large }}>
          <StageMode stage={selected} />
          <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text fontSize={14} numberOfLines={1} fontWeight="bold"
              color={expanded ? scheme.onSecondaryContainer : scheme.onSurface}>{currentTitle}</Text>
            {selected ? (
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
                <Text fontSize={11.5} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }}
                  color={expanded ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>
                  {`${s.map.stageCounter(selected.stageNumber, stages.length)} · ${selected.departAt}`}
                </Text>
                <Icon name="arrow-forward" size={11} color={expanded ? scheme.onSecondaryContainer : scheme.onSurfaceVariant} />
                <Text fontSize={11.5} numberOfLines={1}
                  color={expanded ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>
                  {selected.arriveAt}
                </Text>
              </View>
            ) : (
              <Text fontSize={11.5} numberOfLines={1}
                color={expanded ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>
                {s.map.stagesTitle}
              </Text>
            )}
          </View>
          {stages.length > 0 && <DisclosureIcon expanded={expanded} size={19} />}
        </Pressable>
        {action}
      </View>
      {expanded && stages.length > 0 && (
        <ScrollView layout={{ height: listHeight, flex: 0 }}
          isNestedScrollingEnabled contentInsetAdjustmentBehavior="never">
          <ScrollViewContent layout={{ gap: 2 }}>
            {options.map((stage) => {
              const active = selected === stage;
              const title = stage ? formatStopTitle(stage.toStop) : s.map.showWholeRoute;
              const walkDetail = stage?.leg.mode === 'walk' && stage.walkM != null
                ? formatWalkDistance(stage.walkM)
                : undefined;
              const timeDetail = stage && !walkDetail ? { from: stage.departAt, to: stage.arriveAt } : undefined;
              const detail = walkDetail ?? (timeDetail ? `${timeDetail.from} ${timeDetail.to}` : undefined);
              const ink = active ? scheme.onPrimaryContainer : scheme.onSurface;
              return (
                <Pressable key={stage?.id ?? 'whole'} label={[title, detail].filter(Boolean).join(', ')}
                  selected={active} haptic="selection" onPress={() => select(stage)}
                  layout={{ flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 10,
                    minHeight: stage ? 54 : 44 }}
                  style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.medium }}>
                  <StageMode stage={stage} />
                  <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text fontSize={13.5} fontWeight="semibold" numberOfLines={1} color={ink}>{title}</Text>
                    {walkDetail && <Text fontSize={11.5} color={active ? ink : scheme.onSurfaceVariant}>{walkDetail}</Text>}
                    {timeDetail && (
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
                        <Text fontSize={11.5} color={active ? ink : scheme.onSurfaceVariant}>{timeDetail.from}</Text>
                        <Icon name="arrow-forward" size={11} color={active ? ink : scheme.onSurfaceVariant} />
                        <Text fontSize={11.5} color={active ? ink : scheme.onSurfaceVariant}>{timeDetail.to}</Text>
                      </View>
                    )}
                  </View>
                  {active && <Icon name="check" size={17} color={ink} />}
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      )}
    </View>
  );
}
