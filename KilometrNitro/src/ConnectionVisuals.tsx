import { useState, type ReactNode } from 'react';
import { Image, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { secondsToTimeString } from '../../src/gtfs/geo';
import { formatDistance, formatWalkTime } from '../../src/services/settings';
import { RoutingService } from '../../src/services/api';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { isTrainLeg, railBadgeLine } from '../../src/services/railIdentity';
import type { ConnectionGroupOption } from '../../src/services/routing/connectionGroups';
import { normalizeConnectionId } from '../../src/services/routing/connectionIdentity';
import { boardingDepartureMs, boardingDepartureSec, legDurationMin } from '../../src/services/routing/connectionTimes';
import { findUserSegment } from '../../src/services/vehiclePosition';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { Connection, Leg, LegStop, RouteQuery } from '../../src/types/models';
import routeArrow from './assets/route-arrow.svg';
import { Icon, modeIcons, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';

export function ScreenHeader({ title, subtitle, back, children, plain = false }: {
  title: string;
  subtitle?: string;
  back: () => void;
  children?: ReactNode;
  plain?: boolean;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: plain ? 12 : 10, paddingVertical: 8,
      paddingTop: insets.top + 8, paddingLeft: insets.left + (plain ? 16 : 14), paddingRight: insets.right + (plain ? 16 : 14) }}
      style={{ background: scheme.surface }}>
      {plain ? (
        <Pressable label={s.map.backA11y} onPress={back}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: -4 }}>
          <Icon name="chevron-left" size={24} color={scheme.onSurface} />
        </Pressable>
      ) : (
        <IconButton icon="chevron-left" label={s.map.backA11y} onPress={back} />
      )}
      <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text fontSize={plain ? type.titleLarge.fontSize : 17} lineHeight={plain ? 28 : 22}
          fontWeight={plain ? 'medium' : 'bold'} numberOfLines={1}
          color={scheme.onSurface}>{title}</Text>
        {subtitle && <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{subtitle}</Text>}
      </View>
      {children && <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 2, padding: 3, borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
        {children}
      </View>}
    </View>
  );
}

export function RouteControls({ query, filterCount, onEdit, onReverse, onTime, onFilters }: {
  query: RouteQuery;
  filterCount: number;
  onEdit: (field: 'from' | 'to') => void;
  onReverse: () => void;
  onTime: () => void;
  onFilters: () => void;
}) {
  const s = useStrings();
  const timeSec = query.arriveBySec ?? query.departureTimeSec;
  const time = timeSec === undefined ? s.routes.now : query.arriveBySec !== undefined
    ? s.routesBar.arrivalShort(secondsToTimeString(timeSec)) : secondsToTimeString(timeSec);
  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 10, borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
        <View layout={{ width: 14, alignItems: 'center', justifyContent: 'center', gap: 5 }}>
          <View layout={{ width: 10, height: 10, borderWidth: 2.5 }}
            style={{ borderColor: query.boardedTrip ? scheme.tertiary : scheme.primary, cornerRadius: 5 }} />
          {[0, 1, 2].map((dot) => <View key={dot} layout={{ width: 3, height: 3 }}
            style={{ background: scheme.outline, cornerRadius: 1.5 }} />)}
          <View layout={{ width: 10, height: 10 }} style={{ background: scheme.primary, cornerRadius: 5 }} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Pressable label={s.routes.changeFromA11y(query.fromTitle)} onPress={() => onEdit('from')}
            layout={{ minHeight: 46, justifyContent: 'center', paddingHorizontal: 4, paddingVertical: 3, gap: 2 }}>
            <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.routeDetails.origin}</Text>
            {query.boardedTrip ? <View layout={{ flexDirection: 'row' }}>
              <RouteLineBadge leg={{ line: query.boardedTrip.line, mode: query.boardedTrip.mode ?? 'bus' }} compact />
            </View> : <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" numberOfLines={1}
              color={scheme.onSurface}>{query.fromTitle}</Text>}
          </Pressable>
          <View layout={{ height: 0.5, marginHorizontal: 4 }} style={{ background: scheme.outlineVariant }} />
          <Pressable label={s.routes.changeToA11y(query.toTitle)} onPress={() => onEdit('to')}
            layout={{ minHeight: 46, justifyContent: 'center', paddingHorizontal: 4, paddingVertical: 3, gap: 2 }}>
            <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.routeDetails.destination}</Text>
            <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{query.toTitle}</Text>
          </Pressable>
        </View>
        <Pressable label={s.routes.swapA11y} onPress={onReverse}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderWidth: 0.5 }}
          style={{ background: scheme.secondaryContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
          <Icon name="swap-vert" color={scheme.onSecondaryContainer} />
        </Pressable>
      </View>
      <View layout={{ flexDirection: 'row', gap: 8 }}>
        <RouteControl icon={query.arriveBySec === undefined ? 'schedule' : 'flag'} title={time}
          label={s.routesBar.timeA11y(time)} onPress={onTime} active={timeSec !== undefined} />
        <RouteControl icon="filter-list" title={s.routesFilters.filterButton} label={s.routesFilters.filterA11y}
          onPress={onFilters} active={filterCount > 0} count={filterCount} />
      </View>
    </View>
  );
}

function RouteControl({ icon, title, label, onPress, active, count }: {
  icon: IconName;
  title: string;
  label: string;
  onPress: () => void;
  active: boolean;
  count?: number;
}) {
  const background = active ? count ? scheme.secondaryContainer : scheme.primaryContainer : scheme.surfaceContainerLow;
  const foreground = active ? count ? scheme.onSecondaryContainer : scheme.onPrimaryContainer : scheme.onSurfaceVariant;
  return (
    <Pressable label={label} onPress={onPress} selected={active}
      layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingHorizontal: 12, gap: 8, borderWidth: 0.5 }}
      style={{ background, borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
      <Icon name={icon} size={17} color={foreground} />
      <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" numberOfLines={1} layout={{ flex: 1 }} color={foreground}>{title}</Text>
      {count === undefined ? <Icon name="expand-more" size={16} color={foreground} /> : count > 0 &&
        <View layout={{ minWidth: 22, height: 22, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full }}>
          <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurface}>{String(count)}</Text>
        </View>}
    </Pressable>
  );
}

function Pill({ text, tone = 'neutral', icon }: {
  text: string;
  tone?: 'neutral' | 'primary' | 'secondary' | 'tertiary' | 'warning' | 'error' | 'success';
  icon?: IconName;
}) {
  const [background, foreground] = {
    neutral: [scheme.surfaceContainerLow, scheme.onSurfaceVariant],
    primary: [scheme.primaryContainer, scheme.onPrimaryContainer],
    secondary: [scheme.secondaryContainer, scheme.onSecondaryContainer],
    tertiary: [scheme.tertiaryContainer, scheme.onTertiaryContainer],
    warning: [scheme.warningContainer, scheme.onWarningContainer],
    error: [scheme.errorContainer, scheme.onErrorContainer],
    success: [scheme.successContainer, scheme.onSuccessContainer],
  }[tone];
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 7, gap: 5 }}
      style={{ background, cornerRadius: shape.full }}>
      {icon && <Icon name={icon} size={14} color={foreground} />}
      <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" numberOfLines={1}
        color={foreground}>{text}</Text>
    </View>
  );
}

export function RouteLineBadge({ leg, compact = false }: {
  leg: Pick<Leg, 'mode' | 'line' | 'railAgency' | 'railLine' | 'trainNumber' | 'railColor'>;
  compact?: boolean;
}) {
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
    <View layout={{ gap: 9, padding: 10, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: 18 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        {connection.legs.map((leg) => leg.mode === 'walk'
          ? <View key={leg.id} layout={{ flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 8, minHeight: 26 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Icon name="directions-walk" size={13} color={scheme.onSurfaceVariant} />
            <Text fontSize={12} lineHeight={14} fontWeight="bold" color={scheme.onSurfaceVariant}>{`${legDurationMin(leg)}'`}</Text>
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
  const walkOnly = connection.legs.every((leg) => leg.mode === 'walk');
  let departureLabel = departure;
  if (connection.boarded) departureLabel = s.connection.inVehicleNow;
  else if (walkOnly) departureLabel = s.connection.walkRoute;
  else if (connection.departInMin < -1) departureLabel = s.common.departAgo(-connection.departInMin);
  else if (connection.departInMin === -1) departureLabel = s.common.departJustAgo;
  else if (connection.departInMin === 0) departureLabel = s.common.departNow;
  else if (connection.departInMin < 60) departureLabel = s.common.departIn(connection.departInMin);
  const liveOnTime = connection.live && connection.delayMin === 0 && !connection.boarded && !walkOnly;
  const delay = connection.live && connection.delayMin !== 0 && !connection.boarded && !walkOnly ? connection.delayMin : undefined;
  const transit = connection.legs.filter((leg) => leg.mode !== 'walk');
  const firstStop = transit[0]?.fromStop;
  const lastStop = transit.at(-1)?.toStop;
  const transferSummary = walkOnly ? s.connection.walkLeg : s.connection.transfers(connection.transfers);
  const contextRight = connection.boarded && lastStop
    ? `${transferSummary} · ${s.connection.exitStopLabel(lastStop)}`
    : firstStop ? `${transferSummary} · ${s.connection.fromStopLabel(firstStop)}` : transferSummary;
  return (
    <Pressable label={`${departure}, ${connection.arriveAt}, ${s.common.durMin(connection.durationMin)}`}
      onPress={onPress} layout={{ paddingHorizontal: 16, paddingVertical: 14, gap: 10, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, flexShrink: 1 }}>
          <Text fontSize={25} lineHeight={29} fontWeight="bold" color={connection.boarded || liveOnTime ? scheme.primary : scheme.onSurface}>
            {departureLabel}
          </Text>
          {liveOnTime && <Pill text={s.connection.onTimeBadge} tone="success" icon="sensors" />}
          {delay !== undefined && (
            <Pill text={delay > 0 ? `+${delay} min` : `${delay} min`} tone={delay > 0 ? 'error' : 'warning'} />
          )}
        </View>
        <View layout={{ paddingHorizontal: 12, paddingVertical: 7 }} style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
          <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.onSecondaryContainer}>
            {s.common.durMin(connection.durationMin)}
          </Text>
        </View>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{departure}</Text>
          <Image image={routeArrow} layout={{ width: 20, height: 15 }} style={{ tintColor: scheme.primary }} />
          <Text fontSize={15} fontWeight="semibold" color={scheme.onSurfaceVariant}>{connection.arriveAt}</Text>
          {connection.live && connection.delayMin !== 0 && (
            <Text fontSize={13} color={scheme.onSurfaceVariant}>
              {s.connection.plannedShort(connection.legs[0]?.scheduledDepartureSec !== undefined
                ? secondsToTimeString(connection.legs[0].scheduledDepartureSec) : '')}
            </Text>
          )}
        </View>
        <Text fontSize={13} lineHeight={18} numberOfLines={1} layout={{ flexShrink: 1 }} color={scheme.onSurfaceVariant}>
          {contextRight}
        </Text>
      </View>
      <JourneyStrip connection={connection} />
    </Pressable>
  );
}

export function ConnectionVariants({ options, selectedId, onSelect }: {
  options: ConnectionGroupOption[];
  selectedId?: string;
  onSelect: (connection: Connection) => void;
}) {
  const s = useStrings();
  return (
    <View layout={{ gap: 3 }}>
      {options.map(({ connection, transitSteps, savedMin }) => {
        const selected = selectedId !== undefined && normalizeConnectionId(connection.id) === normalizeConnectionId(selectedId);
        const direct = connection.transfers === 0;
        const label = direct ? s.connection.variantDirect : s.connection.transfers(connection.transfers);
        return (
          <Pressable key={connection.id} onPress={() => onSelect(connection)} selected={selected}
            label={s.connection.variantOptionSelectedA11y(label, connection.arriveAt, s.common.durMin(connection.durationMin))}
            layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, minHeight: 52, gap: 8 }}
            style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: 16 }}>
            {selectedId !== undefined && <Icon name={selected ? 'check-circle' : 'radio-button-unchecked'}
              color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />}
            <View layout={{ flex: 1, gap: 4 }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                {transitSteps.map(({ leg }) => <RouteLineBadge key={leg.id} leg={leg} compact />)}
              </View>
              <Text fontSize={type.labelMedium.fontSize} color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                {savedMin > 0 ? s.transferGuard.optionEarlier(savedMin) : label}
              </Text>
            </View>
            <View layout={{ alignItems: 'flex-end' }}>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="bold"
                color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>{connection.arriveAt}</Text>
              <Text fontSize={type.labelMedium.fontSize}
                color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{s.common.durMin(connection.durationMin)}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

export function ConnectionSummary({ connection }: { connection: Connection }) {
  const s = useStrings();
  const vehicles = connection.legs.filter((leg) => leg.mode !== 'walk');
  const first = vehicles[0];
  const last = vehicles.at(-1);
  const departure = connection.boarded || !first ? connection.departAt : secondsToTimeString(boardingDepartureSec(connection));
  const departureLabel = connection.boarded ? s.connection.inVehicleNow
    : first ? s.routeDetails.vehicleDeparture : s.routeDetails.departure;
  const minutesUntil = Math.round((boardingDepartureMs(connection) - Date.now()) / 60_000);
  const countdown = connection.boarded ? s.connection.inVehicleNow
    : minutesUntil >= -2 && minutesUntil <= 180
      ? minutesUntil <= 0 ? s.common.departNow : s.common.departIn(minutesUntil)
      : undefined;
  const transfers = vehicles.length ? s.connection.transfers(connection.transfers) : s.connection.walkAll;
  const earlyOrLate = (minutes: number) => minutes > 0 ? s.routeDetails.late(minutes) : s.routeDetails.early(-minutes);
  const departureDelay = !connection.boarded && first?.live ? Math.round((first.delaySec ?? 0) / 60) : 0;
  const arrivalDelay = last?.live ? Math.round((last.arrivalDelaySec ?? last.delaySec ?? 0) / 60) : 0;
  return (
    <View layout={{ padding: 16, gap: 14, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <Pill text={countdown ?? transfers} tone={connection.boarded ? 'tertiary' : countdown ? 'primary' : 'neutral'}
          icon={countdown && connection.live ? 'sensors' : undefined} />
        <Pill text={s.common.durMin(connection.durationMin)} tone="secondary" icon="schedule" />
      </View>
      <View layout={{ gap: 8 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'flex-end', gap: 10 }}>
          <SummaryTime label={departureLabel} time={departure} />
          <View layout={{ flex: 1, minWidth: 44, alignItems: 'center', paddingBottom: 4, gap: 4 }}>
            <Image image={routeArrow} layout={{ width: 36, height: 24 }} style={{ tintColor: scheme.primary }} />
            {countdown && <Text fontSize={type.labelSmall.fontSize} fontWeight="bold"
              color={scheme.onSurfaceVariant} numberOfLines={1}>{transfers}</Text>}
          </View>
          <SummaryTime label={s.routeDetails.arrival} time={connection.arriveAt} end />
        </View>
        {(departureDelay !== 0 || (arrivalDelay !== 0 && arrivalDelay !== departureDelay)) && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <View>
              {departureDelay !== 0 && <Pill text={earlyOrLate(departureDelay)} tone={departureDelay > 0 ? 'error' : 'warning'} />}
            </View>
            {arrivalDelay !== 0 && arrivalDelay !== departureDelay &&
              <Pill text={earlyOrLate(arrivalDelay)} tone={arrivalDelay > 0 ? 'error' : 'warning'} />}
          </View>
        )}
        <View layout={{ flexDirection: 'row', gap: 12 }}>
          <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" numberOfLines={2} layout={{ flex: 1 }}
            color={scheme.onSurface}>{connection.boarded ? connection.fromTitle : first?.fromStop ?? connection.fromTitle}</Text>
          <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" numberOfLines={2} layout={{ flex: 1 }} textAlign="end"
            color={scheme.onSurface}>{connection.toTitle}</Text>
        </View>
      </View>
      <JourneyStrip connection={connection} />
    </View>
  );
}

function SummaryTime({ label, time, end }: { label: string; time: string; end?: boolean }) {
  const align = end ? 'end' : 'start';
  return (
    <View layout={{ flexShrink: 1, minWidth: 0, gap: 2 }}>
      <Text fontSize={11} lineHeight={14} fontWeight="bold" numberOfLines={1} textAlign={align}
        color={scheme.onSurfaceVariant}>{label.toUpperCase()}</Text>
      <Text fontSize={33} lineHeight={37} fontWeight="bold" textAlign={align} color={scheme.onSurface}>{time}</Text>
    </View>
  );
}

export function LegCard({ leg, children, onHeaderPress }: {
  leg: Leg; children?: ReactNode; onHeaderPress?: () => void;
}) {
  const s = useStrings();
  const walking = leg.mode === 'walk';
  const line = walking ? scheme.outline : resolveLineBadgeIdentity({ mode: leg.mode, line: railBadgeLine(leg) }).bg;
  if (walking) {
    const meta = leg.walkM && leg.walkM > 0 ? `${s.leg.walkStep} · ${formatDistance(leg.walkM)}` : s.leg.walkStep;
    return (
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 }}>
        <Text fontSize={13} fontWeight="semibold" numberOfLines={1} layout={{ width: 54 }} color={scheme.onSurfaceVariant}>
          {formatWalkTime(legDurationMin(leg))}
        </Text>
        <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{ background: scheme.surfaceContainerHigh, cornerRadius: 18 }}>
          <Icon name="directions-walk" size={18} color={scheme.onSurfaceVariant} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{meta}</Text>
          <Text fontSize={type.bodyMedium.fontSize} numberOfLines={2} color={scheme.onSurfaceVariant}>
            {`${leg.fromStop} → ${leg.toStop}`}
          </Text>
        </View>
        {children}
      </View>
    );
  }
  const platform = leg.platformCode && isTrainLeg(leg)
    ? leg.trackCode ? s.leg.platformPeronTrack(leg.platformCode, leg.trackCode) : s.leg.platformPeron(leg.platformCode)
    : undefined;
  const header = (
    <>
      <RouteLineBadge leg={leg} />
      <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" layout={{ flex: 1, minWidth: 0 }}
        numberOfLines={2} color={scheme.onSurface}>
        {leg.direction || leg.toStop}
      </Text>
      <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.common.durMin(legDurationMin(leg))}</Text>
      {onHeaderPress && <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />}
    </>
  );
  return (
    <View layout={{ padding: 14, gap: 12, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      {onHeaderPress ? (
        <Pressable label={`${s.lineTimetable.line(leg.line ?? '')}, ${leg.direction ?? leg.toStop}`}
          onPress={onHeaderPress} layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          {header}
        </Pressable>
      ) : (
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>{header}</View>
      )}
      <View layout={{ flexDirection: 'row', gap: 8 }}>
        <View layout={{ width: 54, justifyContent: 'space-between', paddingVertical: 2 }}>
          <Text fontSize={21} lineHeight={25} fontWeight="bold" color={scheme.onSurface}>{leg.departAt}</Text>
          <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.common.durMin(legDurationMin(leg))}</Text>
          <Text fontSize={21} lineHeight={25} fontWeight="bold" color={scheme.onSurface}>{leg.arriveAt}</Text>
        </View>
        <View layout={{ width: 20, alignItems: 'center', justifyContent: 'space-between', paddingVertical: 7 }}>
          <View layout={{ width: 12, height: 12, borderWidth: 3 }}
            style={{ borderColor: line, cornerRadius: shape.full, background: scheme.surfaceContainer }} />
          <View layout={{ flex: 1, width: 3, minHeight: 18 }} style={{ background: line }} />
          <View layout={{ width: 12, height: 12 }} style={{ background: line, cornerRadius: shape.full }} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 12 }}>
          <View layout={{ gap: 5 }}>
            <Stop name={leg.fromStop} />
            {platform && (
              <View layout={{ alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 5 }}
                style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
                <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSecondaryContainer}>{platform}</Text>
              </View>
            )}
            {leg.vehicleModel && (
              <View layout={{ padding: 12, gap: 4, marginTop: 2 }}
                style={{ background: scheme.surfaceContainerLow, cornerRadius: 14 }}>
                <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>{leg.vehicleModel}</Text>
              </View>
            )}
          </View>
          <IntermediateStops key={leg.tripId ?? leg.id} leg={leg} />
          <Stop name={leg.toStop} />
        </View>
      </View>
      {children}
    </View>
  );
}

function IntermediateStops({ leg }: { leg: Leg }) {
  const s = useStrings();
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState<LegStop[]>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const stops = loaded ?? leg.intermediateStops ?? [];
  const { start, end } = findUserSegment(stops, leg);
  const intermediate = stops.slice(start + 1, end);
  const available = stops.length >= 2;
  const count = available ? intermediate.length : Math.max(0, leg.stopsCount - 1);
  if (!count && !expanded) return null;

  function fetchStops() {
    if (!leg.tripId || loading) return;
    setFailed(false);
    setLoading(true);
    void RoutingService.getTripStops(leg.tripId).then((fetched) => {
      if (fetched.length >= 2) setLoaded(fetched);
      else setFailed(true);
    }, () => setFailed(true))
      .finally(() => setLoading(false));
  }

  const label = s.leg.intermediateStopsCount(count);
  return (
    <View layout={{ gap: 8 }}>
      <Pressable label={label} selected={expanded} onPress={() => {
        setExpanded(!expanded);
        if (!expanded && !available) fetchStops();
      }} layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, minHeight: 44, gap: 6 }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: 12 }}>
        <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant} layout={{ flex: 1 }}>{label}</Text>
        <Icon name={expanded ? 'expand-less' : 'expand-more'} />
      </Pressable>
      {expanded && intermediate.map((stop) => (
        <Stop key={stop.seq} name={stop.name}
          time={stop.arriveSec === undefined ? undefined : secondsToTimeString(stop.arriveSec)} />
      ))}
      {expanded && loading && <Text color={scheme.onSurfaceVariant}>{s.share.loading}</Text>}
      {expanded && failed && <Pressable label={s.common.retry} onPress={fetchStops} layout={{ minHeight: 44 }}>
        <Text color={scheme.primary}>{s.common.retry}</Text>
      </Pressable>}
    </View>
  );
}

function Stop({ name, time }: { name: string; time?: string }) {
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" layout={{ flex: 1, minWidth: 0 }}
        color={scheme.onSurface}>{name}</Text>
      {time && <Text fontSize={type.bodyMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{time}</Text>}
    </View>
  );
}
