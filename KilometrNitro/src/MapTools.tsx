import { useCallback, useRef, useState, type ReactNode } from 'react';
import { ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import type { MapInMessage, MapRoute, MapVehicle } from '../../src/map/types';
import type { MapStage } from '../../src/map/stages';
import { getLineColors, inferTransitMode, mapLineColor } from '../../src/services/lineIdentity';
import { liveTracker } from '../../src/services/liveTracker';
import { isLegRunning, matchVehicleToLeg } from '../../src/services/liveVehicle';
import { getOnboardEstimate } from '../../src/services/onboardGps';
import { straightGeometry, type Coord } from '../../src/services/routeGeometry';
import { formatWalkDistance } from '../../src/services/settings';
import { nowSecOfDay } from '../../src/services/vehiclePosition';
import { scheme } from '../../src/theme/scheme';
import { RouteLineBadge } from './ConnectionVisuals';
import { Icon } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { useFocusEffect } from './platform/focus';
import { getCurrentPositionAsync, requestForegroundPermissionsAsync } from './platform/location';
import { Linking } from './platform/runtime';

export function useMapVehicle(
  route: MapRoute,
  geometry: Map<string, Coord[]>,
  enabled: boolean,
  tracked = false,
) {
  const [vehicle, setVehicle] = useState<MapVehicle | null>(null);
  useFocusEffect(useCallback(() => {
    const legs = route.legs.filter((leg) => leg.mode !== 'walk' && leg.line);
    let preferred: string | null = null;
    setVehicle(null);
    if (!enabled || !legs.length) return;
    function update() {
      const onboard = tracked ? getOnboardEstimate() : null;
      if (onboard && Date.now() - onboard.fix.timestamp <= 60_000) {
        const leg = legs.find((item) => item.id === onboard.legId);
        if (leg) {
          const line = leg.line || '';
          const mode = inferTransitMode(leg.mode, line);
          const vehMode = mode === 'walk' ? 'bus' : mode;
          preferred = 'onboard';
          setVehicle({
            vehicleId: 'onboard',
            legId: leg.id,
            line,
            mode: vehMode,
            color: mapLineColor(getLineColors(line, leg.mode).bg),
            lat: onboard.fix.lat,
            lon: onboard.fix.lon,
            heading: onboard.fix.heading ?? 0,
            delaySec: onboard.delaySec ?? 0,
            updatedAt: onboard.fix.timestamp,
          });
          return;
        }
      }
      const nowSec = nowSecOfDay();
      const snapshot = liveTracker.snapshot();
      const ordered = [...legs].sort((a, b) => Number(isLegRunning(b, nowSec)) - Number(isLegRunning(a, nowSec)));
      for (const leg of ordered) {
        const match = matchVehicleToLeg(snapshot, leg, geometry.get(leg.id) ?? straightGeometry(leg),
          { nowSec, preferVehicleId: preferred });
        if (!match) continue;
        const v = match.vehicle;
        const line = leg.line || v.line;
        const mode = inferTransitMode(leg.mode, line);
        if (mode === 'walk') continue;
        preferred = v.vehicleId;
        setVehicle({ vehicleId: preferred, legId: leg.id, line, mode, color: mapLineColor(getLineColors(line, mode).bg),
          lat: match.projectedLat ?? v.lat, lon: match.projectedLon ?? v.lon, heading: match.heading,
          delaySec: match.delaySec, updatedAt: v.updatedAt, nextStopName: v.nextStopName, currentStopName: v.currentStopName });
        return;
      }
      preferred = null;
      setVehicle(null);
    }
    liveTracker.acquire();
    const unsubscribe = liveTracker.subscribe(update);
    const timer = setInterval(update, 5_000);
    update();
    return () => { clearInterval(timer); unsubscribe(); liveTracker.release(); };
  }, [enabled, geometry, route, tracked]));
  return vehicle;
}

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
    <View layout={{ position: 'absolute', right: insets.right + 14, bottom, alignItems: 'flex-end', gap: 8 }}>
      {children}
      <View style={{ background: scheme.surfaceContainer, cornerRadius: 22 }}>
        <IconButton grouped icon="add" haptic="selection" label={s.liveMap.zoomInA11y} onPress={() => send({ t: 'zoom', delta: 1 })} />
        <IconButton grouped icon="remove" haptic="selection" label={s.liveMap.zoomOutA11y} onPress={() => send({ t: 'zoom', delta: -1 })} />
      </View>
      <IconButton icon="my-location" label={s.map.myLocationA11y} selected={locating} disabled={locating} onPress={() => void locate()} />
      {failed && <Pressable label={s.compass.openSettingsA11y} onPress={() => { setFailed(false); void Linking.openSettings(); }}
        layout={{ padding: 14, maxWidth: 250 }} style={{ background: scheme.errorContainer, cornerRadius: 20 }}>
        <Text color={scheme.onErrorContainer}>{s.routes.gpsFailTitle} · {s.compass.openSettingsA11y}</Text>
      </Pressable>}
    </View>
  );
}

export function StageDeck({ stages, selected, onSelect, collapsed, onToggle }: {
  stages: MapStage[]; selected: MapStage | null; onSelect: (id: string | null) => void;
  collapsed: boolean; onToggle: () => void;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  function step(delta: number) {
    const index = selected ? selected.stageNumber - 1 + delta : delta > 0 ? 0 : stages.length - 1;
    onSelect(stages[index]?.id ?? null);
  }
  return (
    <View layout={{ position: 'absolute', bottom: 0, left: 0, right: 0, paddingTop: 10, paddingHorizontal: 16,
      gap: 6, paddingBottom: insets.bottom + 6 }} style={{ background: scheme.surfaceContainer, cornerRadius: 30,
        maskedCorners: ['topLeft', 'topRight'] }}>
      <View layout={{ width: 36, height: 4, alignSelf: 'center' }} style={{ background: scheme.outlineVariant, cornerRadius: 2 }} />
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
        <Text layout={{ flex: 1 }} fontSize={15} color={scheme.onSurface} fontWeight="bold">
          {selected ? s.map.stageCounter(selected.stageNumber, stages.length) : s.map.stagesTitle}
        </Text>
        {!selected && <View layout={{ paddingHorizontal: 8, paddingVertical: 3 }} style={{ background: scheme.primaryContainer, cornerRadius: 12 }}>
          <Text fontWeight="bold" fontSize={12} color={scheme.onPrimaryContainer}>{String(stages.length)}</Text>
        </View>}
        {stages.length > 1 && <>
          <IconButton icon="chevron-left" haptic="selection" label={s.map.backA11y} onPress={() => step(-1)} />
          <IconButton icon="chevron-right" haptic="selection" label={s.map.stagesTitle} onPress={() => step(1)} />
        </>}
        <IconButton icon={collapsed ? 'expand-less' : 'expand-more'} haptic="selection" label={collapsed ? s.map.expandDeckA11y : s.map.collapseDeckA11y}
          onPress={onToggle} />
      </View>
      {!collapsed && <ScrollView layout={{ height: 68, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
        <ScrollViewContent layout={{ flexDirection: 'row', gap: 8 }}>
          {stages.map((stage) => {
            const walk = stage.leg.mode === 'walk';
            const active = selected?.id === stage.id;
            const label = walk ? formatWalkDistance(stage.walkM ?? 0) : stage.toStop;
            return (
              <Pressable key={stage.id} label={walk ? s.map.walkStageA11y(label) : s.map.lineStageA11y(stage.leg.line ?? '', label)}
                selected={active} haptic="selection" onPress={() => onSelect(active ? null : stage.id)}
                layout={{ height: 64, minWidth: 96, maxWidth: 152, gap: 5, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 12 }}
                style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: 18 }}>
                {walk ? <Icon name="directions-walk" size={18} /> : <RouteLineBadge compact leg={stage.leg} />}
                <Text fontSize={11} fontWeight="bold" numberOfLines={1} color={active ? scheme.onPrimaryContainer : scheme.onSurface}>{label}</Text>
              </Pressable>
            );
          })}
        </ScrollViewContent>
      </ScrollView>}
    </View>
  );
}
