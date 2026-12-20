import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { formatPlatformLabel } from '../../src/services/platformLabel';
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
  const card = useEntrance(0, 12, 0.94);
  const hint = useEntrance(0, armed ? 6 : -6);
  const color = armed ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
  return (
    <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, justifyContent: 'center',
      paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24, paddingHorizontal: 24 }}>
      <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 }} style={{ background: '#000000', opacity: 0.62 }} />
      <View ref={card} layout={{ gap: 12, padding: 14, maxWidth: 464, width: '100%', alignSelf: 'center', flexShrink: 1 }}
        style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }}>
        <Text fontSize={17} fontWeight="bold" layout={{ paddingHorizontal: 6 }} color={scheme.onSurface}>{s.connection.previewTitle}</Text>
        <ConnectionSummary connection={connection} compact />
        <View layout={{ gap: 12, flexShrink: 1, overflow: 'hidden', paddingHorizontal: 6 }}>
          {connection.legs.map((leg, index) => {
            const boarded = index === 0 && connection.boarded && leg.mode !== 'walk';
            const platform = !boarded && leg.mode !== 'walk'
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
                {platform && <Text fontSize={12} color={scheme.primary} layout={{ paddingLeft: 54 }}>{platform}</Text>}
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
  );
}
