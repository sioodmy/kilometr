import type { ReactNode } from 'react';
import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { secondsToTimeString } from '../../src/gtfs/geo';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { railBadgeLine } from '../../src/services/railIdentity';
import { boardingDepartureSec, legDurationMin } from '../../src/services/routing/connectionTimes';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { Connection, Leg } from '../../src/types/models';
import { Icon, modeIcons } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';

export function ScreenHeader({ title, back, children }: { title: string; back: () => void; children?: ReactNode }) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8,
      paddingTop: insets.top + 8, paddingLeft: insets.left + 14, paddingRight: insets.right + 14 }}
      style={{ background: scheme.surface }}>
      <IconButton icon="chevron-left" label={s.map.backA11y} onPress={back} />
      <Text fontSize={17} lineHeight={22} fontWeight="bold" numberOfLines={1}
        layout={{ flex: 1, minWidth: 0 }} color={scheme.onSurface}>{title}</Text>
      {children && <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 2, padding: 3, borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
        {children}
      </View>}
    </View>
  );
}

function Pill({ text, secondary = false }: { text: string; secondary?: boolean }) {
  return (
    <View layout={{ paddingHorizontal: 12, paddingVertical: 7 }}
      style={{ background: secondary ? scheme.secondaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
      <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" numberOfLines={1}
        color={secondary ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>{text}</Text>
    </View>
  );
}

export function RouteLineBadge({ leg, compact = false }: { leg: Leg; compact?: boolean }) {
  const { bg, fg, normalizedLine, resolvedMode } = resolveLineBadgeIdentity({
    mode: leg.mode, line: railBadgeLine(leg), compact, railColorOverride: leg.railColor,
  });
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: compact ? 7 : 9,
      minHeight: compact ? 26 : 34, gap: 5, flexShrink: 0 }}
      style={{ background: bg, cornerRadius: compact ? 8 : 10 }}>
      <Icon name={modeIcons[resolvedMode]} size={compact ? 14 : 18} color={fg} />
      {normalizedLine && <Text fontSize={compact ? 12 : 14} fontWeight="bold" numberOfLines={1}
        color={fg}>{normalizedLine}</Text>}
    </View>
  );
}

function JourneyStrip({ connection }: { connection: Connection }) {
  return (
    <View layout={{ gap: 7, padding: 9 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: 16 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        {connection.legs.map((leg) => leg.mode === 'walk'
          ? <View key={leg.id} layout={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
            <Icon name="directions-walk" size={14} />
            <Text fontSize={11} color={scheme.onSurfaceVariant}>{String(legDurationMin(leg))}</Text>
          </View>
          : <RouteLineBadge key={leg.id} leg={leg} compact />)}
      </View>
      <View layout={{ flexDirection: 'row', gap: 3, height: 5 }}>
        {connection.legs.map((leg) => {
          const color = leg.mode === 'walk' ? scheme.outlineVariant : resolveLineBadgeIdentity({
            mode: leg.mode, line: railBadgeLine(leg), railColorOverride: leg.railColor,
          }).bg;
          return <View key={leg.id} layout={{ flex: legDurationMin(leg), minWidth: 4 }}
            style={{ background: color, cornerRadius: shape.full }} />;
        })}
      </View>
    </View>
  );
}

export function ConnectionCard({ connection, onPress }: { connection: Connection; onPress: () => void }) {
  const s = useStrings();
  const departure = secondsToTimeString(boardingDepartureSec(connection));
  const departureLabel = connection.legs.every((leg) => leg.mode === 'walk') ? s.connection.walkRoute
    : s.common.departIn(connection.departInMin);
  return (
    <Pressable label={`${departure}, ${connection.arriveAt}, ${s.common.durMin(connection.durationMin)}`}
      onPress={onPress} layout={{ paddingHorizontal: 16, paddingVertical: 14, gap: 10, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <Text fontSize={20} fontWeight="bold" color={scheme.primary} layout={{ flexShrink: 1 }}>{departureLabel}</Text>
        <Pill text={s.common.durMin(connection.durationMin)} secondary />
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{departure}</Text>
          <Icon name="arrow-forward" size={15} color={scheme.primary} />
          <Text fontSize={15} fontWeight="semibold" color={scheme.onSurfaceVariant}>{connection.arriveAt}</Text>
        </View>
        <Text fontSize={type.labelMedium.fontSize} numberOfLines={1}
          layout={{ flexShrink: 1 }} color={scheme.onSurfaceVariant}>{s.connection.transfers(connection.transfers)}</Text>
      </View>
      <JourneyStrip connection={connection} />
    </Pressable>
  );
}

export function ConnectionSummary({ connection }: { connection: Connection }) {
  const s = useStrings();
  return (
    <View layout={{ padding: 16, gap: 14, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <Pill text={s.connection.transfers(connection.transfers)} />
        <Pill text={s.common.durMin(connection.durationMin)} secondary />
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'flex-end', gap: 10 }}>
        <SummaryEndpoint label={s.routeDetails.departure} time={connection.departAt} name={connection.fromTitle} />
        <View layout={{ width: 36, paddingBottom: 21, alignItems: 'center' }}>
          <Icon name="arrow-forward" size={24} color={scheme.primary} />
        </View>
        <SummaryEndpoint label={s.routeDetails.arrival} time={connection.arriveAt} name={connection.toTitle} end />
      </View>
      <JourneyStrip connection={connection} />
    </View>
  );
}

function SummaryEndpoint({ label, time, name, end }: { label: string; time: string; name: string; end?: boolean }) {
  const align = end ? 'end' : 'start';
  return (
    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" numberOfLines={1} textAlign={align}
        color={scheme.onSurfaceVariant}>{label}</Text>
      <Text fontSize={34} lineHeight={42} fontWeight="bold" textAlign={align} color={scheme.onSurface}>{time}</Text>
      <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" numberOfLines={2} textAlign={align}
        color={scheme.onSurface}>{name}</Text>
    </View>
  );
}

export function LegCard({ leg, children }: { leg: Leg; children?: ReactNode }) {
  const s = useStrings();
  const walking = leg.mode === 'walk';
  const line = walking ? scheme.outline : resolveLineBadgeIdentity({ mode: leg.mode, line: railBadgeLine(leg) }).bg;
  return (
    <View layout={{ padding: 14, gap: 12, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        {walking
          ? <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: 12 }}>
            <Icon name="directions-walk" size={20} />
          </View>
          : <RouteLineBadge leg={leg} />}
        <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" layout={{ flex: 1, minWidth: 0 }}
          numberOfLines={2} color={scheme.onSurface}>
          {walking ? s.leg.walkStep : leg.direction || leg.toStop}
        </Text>
        <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.common.durMin(legDurationMin(leg))}</Text>
      </View>
      <View layout={{ flexDirection: 'row', gap: 10 }}>
        <View layout={{ width: 20, alignItems: 'center', paddingVertical: 5 }}>
          <View layout={{ width: 10, height: 10, borderWidth: 2 }}
            style={{ borderColor: line, cornerRadius: shape.full, background: scheme.surfaceContainer }} />
          <View layout={{ flex: 1, width: 2 }} style={{ background: line }} />
          <View layout={{ width: 10, height: 10 }} style={{ background: line, cornerRadius: shape.full }} />
        </View>
        <View layout={{ flex: 1, gap: 13 }}>
          <Stop name={leg.fromStop} time={leg.departAt} />
          <Stop name={leg.toStop} time={leg.arriveAt} />
        </View>
      </View>
      {children}
    </View>
  );
}

function Stop({ name, time }: { name: string; time: string }) {
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" layout={{ flex: 1, minWidth: 0 }}
        color={scheme.onSurface}>{name}</Text>
      <Text fontSize={type.bodyMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{time}</Text>
    </View>
  );
}
