import { useLayoutEffect, useRef } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { AnimationCurve, Text, View, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { formatPlatformLabel, parseRailPlatformTrack } from '../../src/services/platformLabel';
import { isTrainLeg } from '../../src/services/railIdentity';
import { RailPlatformSign } from './RailPlatformSign';
import { legDurationMin } from '../../src/services/routing/connectionTimes';
import { formatWalkTime } from '../../src/services/settings';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import type { Connection } from '../../src/types/models';
import { ConnectionSummary, RouteLineBadge } from './ConnectionVisuals';
import { Icon } from './icons';
import { useStrings } from './locale';
import { useEntrance } from './Motion';

export function ConnectionPeek({ connection, armed }: { connection: Connection; armed: boolean }) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const backdrop = useRef<ViewRef>(null);
  const card = useEntrance(0, 14, 0.93, 0, true, true);
  const lift = useRef<ViewRef>(null);
  const hint = useRef<ViewRef>(null);
  const previousArmed = useRef(armed);
  const color = armed ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;

  useLayoutEffect(() => {
    const view = backdrop.current;
    if (!view || !SystemPreferences.motionEnabled()) return;
    view.opacity = 0;
    const animation = view.animate(0.15, AnimationCurve.EaseOut, () => { view.opacity = 0.62; });
    animation.startAnimation();
    return () => animation.stopAnimation(false);
  }, []);

  useLayoutEffect(() => {
    const changed = previousArmed.current !== armed;
    previousArmed.current = armed;
    const cardView = lift.current;
    const hintView = hint.current;
    if (!changed || !cardView || !SystemPreferences.motionEnabled()) return;
    const animCard = cardView.animateSpring(0.24, 0.72, () => {
      cardView.setTranslation(0, armed ? -8 : 0, 0);
      const scale = armed ? 1.02 : 1;
      cardView.setScale(scale, scale, 1);
    });
    animCard.startAnimation();
    let animHint: ReturnType<ViewRef['animateSpring']> | undefined;
    if (hintView) {
      hintView.setScale(0.95, 0.95, 1);
      animHint = hintView.animateSpring(0.22, 0.7, () => {
        hintView.setScale(1, 1, 1);
      });
      animHint.startAnimation();
    }
    return () => {
      animCard.stopAnimation(false);
      animHint?.stopAnimation(false);
    };
  }, [armed]);

  return (
    <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, justifyContent: 'center',
      paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24, paddingHorizontal: 24 }}>
      <View ref={backdrop} layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 }} style={{ background: '#000000', opacity: 0.62 }} />
      <View ref={lift} layout={{ maxWidth: 464, width: '100%', alignSelf: 'center', flexShrink: 1 }}>
        <View ref={card} layout={{ gap: 12, padding: 14, flexShrink: 1 }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }}>
          <Text fontSize={17} fontWeight="bold" layout={{ paddingHorizontal: 6 }} color={scheme.onSurface}>{s.connection.previewTitle}</Text>
          <ConnectionSummary connection={connection} compact />
          <View layout={{ gap: 12, flexShrink: 1, overflow: 'hidden', paddingHorizontal: 6 }}>
            {connection.legs.map((leg, index) => {
              const boarded = index === 0 && connection.boarded && leg.mode !== 'walk';
              const railSign = !boarded && isTrainLeg(leg)
                ? parseRailPlatformTrack(leg.platformCode, leg.trackCode) : null;
              const platform = !boarded && leg.mode !== 'walk' && !railSign
                ? formatPlatformLabel(s, leg.platformCode, leg.mode, leg.fromStop, leg.trackCode) : undefined;
              return (
                <View key={leg.id} layout={{ gap: 4 }}>
                  <View layout={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                    {leg.mode === 'walk' ? <Icon name="directions-walk" size={18} /> : <RouteLineBadge leg={leg} compact />}
                    <Text fontSize={13} fontWeight="bold" layout={{ flex: 1 }} numberOfLines={1} color={scheme.onSurfaceVariant}>
                      {leg.mode === 'walk' ? formatWalkTime(legDurationMin(leg))
                        : leg.direction ? s.notification.directionTo(leg.direction) : s.notification.stops(leg.stopsCount)}
                    </Text>
                  </View>
                  <View layout={{ flexDirection: 'row', gap: 8 }}>
                    <Text fontSize={14} fontWeight="bold" layout={{ width: 46 }} color={scheme.onSurface}>{boarded ? connection.departAt : leg.departAt}</Text>
                    <Text fontSize={14} layout={{ flex: 1 }} numberOfLines={1} color={scheme.onSurface}>{boarded ? s.home.boardedInVehicle : leg.fromStop}</Text>
                  </View>
                  <View layout={{ flexDirection: 'row', gap: 8 }}>
                    <Text fontSize={14} layout={{ width: 46 }} color={scheme.onSurfaceVariant}>{leg.arriveAt}</Text>
                    <Text fontSize={14} layout={{ flex: 1 }} numberOfLines={1} color={scheme.onSurfaceVariant}>{leg.toStop}</Text>
                  </View>
                  {railSign ? (
                    <View layout={{ paddingLeft: 54, paddingTop: 2 }}>
                      <RailPlatformSign
                        platform={railSign.platform}
                        track={railSign.track}
                        size="compact"
                      />
                    </View>
                  ) : platform ? (
                    <Text fontSize={12} color={scheme.primary} layout={{ paddingLeft: 54 }}>{platform}</Text>
                  ) : null}
                </View>
              );
            })}
          </View>
          <View ref={hint} layout={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}
            style={{ background: armed ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
            <Icon name={armed ? 'check' : 'arrow-upward'} color={color} />
            <Text fontSize={13} fontWeight="bold" layout={{ flexShrink: 1 }} color={color}>{armed ? s.connection.previewRelease : s.connection.previewSwipe}</Text>
          </View>
        </View>
      </View>
    </View>
  );
}
