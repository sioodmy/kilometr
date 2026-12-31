import { useCallback, useRef, useState, type ReactNode, type Ref } from 'react';
import { Text, View, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import type { MapInMessage } from '../../src/map/types';
import { scheme } from '../../src/theme/scheme';
import { Icon } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { useFocusEffect } from './platform/focus';
import { getCurrentPositionAsync, requestForegroundPermissionsAsync } from './platform/location';
import { Linking } from './platform/runtime';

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
