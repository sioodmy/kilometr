import { isFareBoundary, parseFareBoundary } from '../../src/gtfs/fareBoundary';
import { reliabilityNotice } from '../../src/components/reliabilityNotice';
import { resolveRailStrokeColor } from '../../src/theme/colorContrast';
import { DisclosureIcon, LivePulse, SkeletonPulse, useEntrance, useValuePop } from './Motion';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { SharedElement } from 'nitro-ui-navigation';
import { Image, Text, View, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { secondsToTimeString } from '../../src/gtfs/geo';
import { analyzeConnection, type ConnectionInsights } from '../../src/components/connectionInsights';
import { interchangeStops, journeyStripModel } from '../../src/components/journeyStripModel';
import { formatDistance, formatWalkTime, useTransferThresholds, useWalkSpeedMps } from '../../src/services/settings';
import { RoutingService } from '../../src/services/api';
import { waitForUiScrollIdle } from '../../src/services/routing/yieldFrame';
import { useActiveCityId } from '../../src/services/cityStore';
import { useCurrentLocation } from '../../src/services/currentLocation';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { departureClock, subscribeDepartureClock, type DeparturePreview } from './departurePreview';
import { isRailAgency } from '../../src/services/railIconPaths';
import { railLogos } from './assets/rail';
import { StationAmenities, TrainAmenities, TrainArrival } from './RailInfo';
import { shouldShowStationAmenities } from '../../src/components/stationAmenitiesGate';
import { inferRailAgency, railAgencyFullName, railDirectionLabel, isTrainLeg, railBadgeLine } from '../../src/services/railIdentity';
import { formatPlatformLabel } from '../../src/services/platformLabel';
import { liveTracker } from '../../src/services/liveTracker';
import { getOnboardEstimate } from '../../src/services/onboardGps';
import { ensureTrainTrack, type TrainTrack } from '../../src/services/trainTrack';
import { classifyVehicleModel } from '../../src/services/vehicleInfo';
import { useStopHint } from '../../src/services/stopHints';
import type { ConnectionGroupOption } from '../../src/services/routing/connectionGroups';
import { normalizeConnectionId } from '../../src/services/routing/connectionIdentity';
import { boardingDepartureMs, boardingDepartureSec, legDurationMin, scheduledLegTimes } from '../../src/services/routing/connectionTimes';
import {
  findUserSegment,
  locateLiveStopPosition,
  positionToRank,
  type LiveStopPosition,
} from '../../src/services/vehiclePosition';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { Connection, Leg, LegStop, RouteQuery, VehiclePosition } from '../../src/types/models';
import routeArrow from './assets/route-arrow.svg';
import { Icon, modeIcons, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';

export function ScreenHeader({ title, subtitle, back, children, plain = false }: {
  title: string;
  subtitle?: string;
  back?: () => void;
  children?: ReactNode;
  plain?: boolean;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: plain ? 12 : 10, paddingVertical: 8,
      paddingTop: insets.top + 8, paddingLeft: insets.left + (plain ? 16 : 14), paddingRight: insets.right + (plain ? 16 : 14) }}
      style={{ background: scheme.surface }}>
      {back && (plain ? (
        <Pressable label={s.map.backA11y} onPress={back}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: -4 }}>
          <Icon name="chevron-left" size={24} color={scheme.onSurface} />
        </Pressable>
      ) : (
        <IconButton icon="chevron-left" label={s.map.backA11y} onPress={back} />
      ))}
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
  const swapIcon = useRef<ViewRef>(null);
  const fromRow = useRef<ViewRef>(null);
  const toRow = useRef<ViewRef>(null);
  const swapTurns = useRef(0);
  const timeSec = query.arriveBySec ?? query.departureTimeSec;
  const time = timeSec === undefined ? s.routes.now : query.arriveBySec !== undefined
    ? s.routesBar.arrivalShort(secondsToTimeString(timeSec)) : secondsToTimeString(timeSec);

  function triggerReverse() {
    if (SystemPreferences.motionEnabled()) {
      swapTurns.current += 180;
      const icon = swapIcon.current;
      if (icon) {
        icon.setScale(0.84, 0.84, 1);
        icon.animateSpring(0.32, 0.68, () => {
          icon.setRotation(swapTurns.current);
          icon.setScale(1, 1, 1);
        }).startAnimation();
      }
      const top = fromRow.current;
      const bottom = toRow.current;
      if (top) {
        top.setTranslation(0, 7, 0);
        top.animateSpring(0.24, 0.78, () => top.setTranslation(0, 0, 0)).startAnimation();
      }
      if (bottom) {
        bottom.setTranslation(0, -7, 0);
        bottom.animateSpring(0.24, 0.78, () => bottom.setTranslation(0, 0, 0)).startAnimation();
      }
    }
    onReverse();
  }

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
          <View ref={fromRow}>
            <Pressable label={s.routes.changeFromA11y(query.fromTitle)} onPress={() => onEdit('from')}
              layout={{ minHeight: 46, justifyContent: 'center', paddingHorizontal: 4, paddingVertical: 3, gap: 2 }}>
              <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.routeDetails.origin}</Text>
              {query.boardedTrip ? <View layout={{ flexDirection: 'row' }}>
                <RouteLineBadge leg={{ line: query.boardedTrip.line, mode: query.boardedTrip.mode ?? 'bus' }} compact />
              </View> : <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" numberOfLines={1}
                color={scheme.onSurface}>{query.fromTitle}</Text>}
            </Pressable>
          </View>
          <View layout={{ height: 0.5, marginHorizontal: 4 }} style={{ background: scheme.outlineVariant }} />
          <View ref={toRow}>
            <Pressable label={s.routes.changeToA11y(query.toTitle)} onPress={() => onEdit('to')}
              layout={{ minHeight: 46, justifyContent: 'center', paddingHorizontal: 4, paddingVertical: 3, gap: 2 }}>
              <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.routeDetails.destination}</Text>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{query.toTitle}</Text>
            </Pressable>
          </View>
        </View>
        <Pressable label={s.routes.swapA11y} haptic="medium" onPress={triggerReverse}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderWidth: 0.5 }}
          style={{ background: scheme.secondaryContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
          <View ref={swapIcon}>
            <Icon name="swap-vert" color={scheme.onSecondaryContainer} />
          </View>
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
  const background = active ? count ? scheme.secondaryContainer : scheme.primaryContainer : scheme.surfaceContainer;
  const foreground = active ? count ? scheme.onSecondaryContainer : scheme.onPrimaryContainer : scheme.onSurfaceVariant;
  return (
    <Pressable label={label} onPress={onPress} selected={active} haptic="selection"
      layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', minHeight: 46, paddingHorizontal: 12, gap: 8, borderWidth: 0.5 }}
      style={{ background, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
      <Icon name={icon} size={17} color={foreground} />
      <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" numberOfLines={1} layout={{ flexShrink: 1 }} color={foreground}>{title}</Text>
      {count === undefined ? <Icon name="expand-more" size={16} color={foreground} /> : count > 0 &&
        <View layout={{ minWidth: 22, height: 22, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full }}>
          <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurface}>{String(count)}</Text>
        </View>}
    </Pressable>
  );
}

function Pill({ text, tone = 'neutral', icon, pulse = false }: {
  text: string;
  tone?: 'neutral' | 'primary' | 'secondary' | 'tertiary' | 'warning' | 'error' | 'success';
  icon?: IconName;
  pulse?: boolean;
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
      {icon && (pulse ? <LivePulse><Icon name={icon} size={14} color={foreground} /></LivePulse>
        : <Icon name={icon} size={14} color={foreground} />)}
      <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" numberOfLines={1}
        color={foreground}>{text}</Text>
    </View>
  );
}

export function ConnectionSkeletonList({ count = 3 }: { count?: number }) {
  return (
    <View layout={{ gap: 10 }}>
      {Array.from({ length: count }, (_, index) => (
        <SkeletonPulse key={index} delay={index * 110}
          layout={{ paddingHorizontal: 16, paddingVertical: 14, gap: 12, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <View layout={{ width: 112, height: 28 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: 10 }} />
            <View layout={{ width: 64, height: 28 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }} />
          </View>
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <View layout={{ width: 124, height: 16 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: 8 }} />
            <View layout={{ width: 108, height: 14 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: 7 }} />
          </View>
          <View layout={{ padding: 10, gap: 9, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: 18 }}>
            <View layout={{ flexDirection: 'row', gap: 6 }}>
              <View layout={{ width: 52, height: 26 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: 8 }} />
              <View layout={{ width: 34, height: 26 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }} />
              <View layout={{ width: 46, height: 26 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: 8 }} />
            </View>
            <View layout={{ flexDirection: 'row', gap: 3, height: 5 }}>
              <View layout={{ flex: 3 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }} />
              <View layout={{ flex: 1 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }} />
              <View layout={{ flex: 2 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }} />
            </View>
          </View>
        </SkeletonPulse>
      ))}
    </View>
  );
}

export function RouteLineBadge({ leg, compact = false, cityId, large = false }: {
  large?: boolean;
  cityId?: string;
  leg: Pick<Leg, 'mode' | 'line' | 'routeId' | 'railAgency' | 'railLine' | 'trainNumber' | 'railColor'>;
  compact?: boolean;
}) {
  const { bg, fg, normalizedLine, resolvedMode, railAgency } = resolveLineBadgeIdentity({
    mode: leg.mode, line: railBadgeLine(leg), compact, cityId, railColorOverride: leg.railColor,
    railAgencyOverride: inferRailAgency(leg, cityId),
  });
  const iconSize = large ? 23 : compact ? 16 : 20;
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: large ? 13 : compact ? 7 : 9,
      minHeight: large ? 40 : compact ? 26 : 34, gap: 5, flexShrink: 0 }}
      style={{ background: bg, cornerRadius: compact ? 8 : 10 }}>
      {railAgency && isRailAgency(railAgency)
        ? <Image image={railLogos[railAgency]} layout={{ width: iconSize, height: iconSize }} style={{ tintColor: fg }} />
        : <Icon name={modeIcons[resolvedMode]} size={large ? 21 : compact ? 14 : 18} color={fg} />}
      {normalizedLine && <Text fontSize={large ? 20 : compact ? 12 : 14} fontWeight="bold" numberOfLines={1}
        color={fg}>{normalizedLine}</Text>}
    </View>
  );
}

function useInsights(connection: Connection) {
  const walkMps = useWalkSpeedMps();
  const thresholds = useTransferThresholds();
  return analyzeConnection(connection, walkMps, thresholds);
}

function JourneyStrip({ insights, connection }: { insights: ConnectionInsights; connection: Connection }) {
  const s = useStrings();
  const cityId = useActiveCityId();
  const { steps, segments, pinFinalWalk } = journeyStripModel(insights, false, (leg) => resolveLineBadgeIdentity({
    mode: leg.mode, line: railBadgeLine(leg), railColorOverride: leg.railColor, railAgencyOverride: inferRailAgency(leg, cityId), compact: true, cityId,
  }).bg);
  if (!steps.length) {
    const meters = connection.legs[0]?.walkM;
    const color = insights.hasLongDestinationWalk ? scheme.onWarningContainer : scheme.onSurfaceVariant;
    return (
      <View layout={{ flexDirection: 'row', alignItems: 'center', padding: 14, gap: 8 }}
        style={{ background: insights.hasLongDestinationWalk ? scheme.warningContainer : scheme.surfaceContainerLow, cornerRadius: 18 }}>
        <Icon name="directions-walk" size={18} color={color} />
        <Text fontSize={14} color={color}>{s.connection.walkAll}{meters ? ' · ' + formatDistance(meters) : ''}</Text>
      </View>
    );
  }
  return (
    <View layout={{ gap: 9, padding: 10, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: 18 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        {steps.map((step) => {
          if (step.kind === 'leg') return <RouteLineBadge key={step.key} leg={step.leg} compact />;
          const risk = step.kind === 'risk' ? step.risk : undefined;
          const critical = risk?.level === 'critical';
          const color = risk ? critical ? scheme.onErrorContainer : scheme.onWarningContainer : scheme.onSurfaceVariant;
          const text = risk ? risk.slackMin <= 0 ? '<1' : String(risk.slackMin) : String(step.walkMin);
          return (
            <View key={step.key} layout={{ flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 8, minHeight: 26 }}
              style={{ background: risk ? critical ? scheme.errorContainer : scheme.warningContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
              {risk && <Icon name="warning" size={12} color={color} />}
              {step.walkMin > 0 && <Icon name="directions-walk" size={13} color={color} />}
              <Text fontSize={12} lineHeight={14} fontWeight="bold" color={color}>{text + "'"}</Text>
            </View>
          );
        })}
        {pinFinalWalk && <View layout={{ marginLeft: 'auto' }}>
          <Pill text={s.connection.finalWalkPill(insights.finalWalkMin)} tone="warning" icon="directions-walk" />
        </View>}
      </View>
      <View layout={{ flexDirection: 'row', gap: 3, height: 5 }}>
        {segments.map((seg) => {
          const color = seg.kind === 'leg' ? seg.color : seg.kind === 'riskCritical' ? scheme.error
            : seg.kind === 'riskTight' ? scheme.warning : scheme.outlineVariant;
          return seg.kind === 'longWalk' ? (
            <View key={seg.key} layout={{ flex: seg.min, flexDirection: 'row', overflow: 'hidden', gap: 3 }}>
              {Array.from({ length: 20 }, (_, i) => <View key={i} layout={{ width: 5, height: 5 }}
                style={{ background: scheme.warning, cornerRadius: 3 }} />)}
            </View>
          ) : <View key={seg.key} layout={{ flex: seg.min, minWidth: 4 }} style={{ background: color, cornerRadius: shape.full }} />;
        })}
      </View>
    </View>
  );
}

const subscribeWhenHidden = () => () => undefined;

export function DeparturePill({ previews, active, fallback = null }: {
  previews: readonly DeparturePreview[]; active: boolean; fallback?: ReactNode;
}) {
  const s = useStrings();
  const now = useSyncExternalStore(active ? subscribeDepartureClock : subscribeWhenHidden, departureClock);
  const next = previews.find(({ boardingAt, leaveBy }) => boardingAt + 30_000 >= now &&
    leaveBy + 30_000 >= now && boardingAt - now <= 3 * 3600_000);
  if (!next) return fallback;
  const minutes = Math.max(0, Math.ceil((next.boardingAt - now) / 60_000));
  const label = minutes === 0 ? s.common.departNow
    : minutes > 59 ? secondsToTimeString(next.departureSec) : s.common.departIn(minutes);
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 6,
      paddingHorizontal: 5, paddingVertical: 2, maxWidth: '100%' }}
      style={{ background: minutes <= 5 ? scheme.primaryContainer : scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
      <RouteLineBadge leg={next.leg} compact />
      <Text fontSize={type.labelSmall.fontSize} fontWeight="bold" numberOfLines={1} layout={{ flexShrink: 1 }}
        color={minutes <= 5 ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
    </View>
  );
}

export function ConnectionCard({ connection, onPress, alternatives, onSelect, onPreview, departurePill, sharedId }: {
  onPreview?: (phase: string) => void;
  departurePill?: { previews: readonly DeparturePreview[]; active: boolean };
  sharedId?: string;
  connection: Connection; onPress: () => void; alternatives?: ConnectionGroupOption[]; onSelect?: (value: Connection) => void;
}) {
  const insights = useInsights(connection);
  const transfers = interchangeStops(connection.interchange);
  const risk = insights.worstTransferRisk;
  const longWalk = insights.hasLongDestinationWalk && !connection.boarded;
  const s = useStrings();
  const departure = secondsToTimeString(boardingDepartureSec(connection));
  const walkOnly = connection.legs.every((leg) => leg.mode === 'walk');
  const transit = connection.legs.filter((leg) => leg.mode !== 'walk');
  const notice = reliabilityNotice(transit, s);
  const first = transit[0];
  const scheduled = first?.live && !connection.boarded && Math.round((first.delaySec ?? 0) / 60) === connection.delayMin
    ? scheduledLegTimes(first, boardingDepartureSec(connection)).departure : undefined;
  const minutes = connection.departureSec > 0
    ? Math.ceil((boardingDepartureMs(connection) - Date.now()) / 60_000) : connection.departInMin;
  const departureLabel = connection.boarded ? s.connection.inVehicleNow : minutes < -1 ? s.common.departAgo(-minutes)
    : minutes === -1 ? s.common.departJustAgo : walkOnly ? formatWalkTime(connection.durationMin)
      : minutes <= 0 ? s.common.departNow : minutes > 59 ? departure : s.common.departIn(minutes);
  const showLive = connection.live && !connection.boarded && !walkOnly && minutes >= 0;
  const liveOnTime = showLive && connection.delayMin === 0;
  const delay = !notice && showLive && connection.delayMin !== 0 ? connection.delayMin : undefined;
  const firstStop = transit[0]?.fromStop;
  const lastStop = transit.at(-1)?.toStop;
  const transferSummary = walkOnly ? s.connection.walkLeg : s.connection.transfers(connection.transfers);
  const contextRight = !walkOnly && transfers.length ? [transferSummary, ...transfers].join(' · ')
    : connection.boarded && lastStop
    ? `${transferSummary} · ${s.connection.exitStopLabel(lastStop)}`
    : firstStop ? `${transferSummary} · ${s.connection.fromStopLabel(firstStop)}` : transferSummary;
  const card = (
    <View layout={{ borderWidth: longWalk ? 1 : 0.5, overflow: 'hidden' }}
      style={{ background: scheme.surfaceContainer, borderColor: longWalk ? scheme.warning : scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <Pressable label={[departure, connection.arriveAt, s.common.durMin(connection.durationMin), contextRight,
        risk && s.connection.riskyTransferA11y(risk.stopName, risk.slackMin),
        longWalk && s.connection.longWalkA11y(insights.destinationWalkMin)].filter(Boolean).join(', ')}
        haptic="light" onPress={onPress} onPreview={onPreview} layout={{ paddingHorizontal: 16, paddingVertical: 14, gap: 10 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, flexShrink: 1 }}>
            {departurePill ? <DeparturePill {...departurePill} fallback={
              <Text fontSize={25} lineHeight={29} fontWeight="bold" color={scheme.onSurface}>{departureLabel}</Text>
            } /> : (
              <Text fontSize={25} lineHeight={29} fontWeight="bold" color={connection.boarded || liveOnTime ? scheme.primary : scheme.onSurface}>
                {departureLabel}
              </Text>
            )}
            {liveOnTime && <Pill text={s.connection.onTimeBadge} tone="success" icon="sensors" pulse />}
            {delay !== undefined && (
              <Pill text={delay > 0 ? `+${delay} min` : `${delay} min`} tone={delay > 0 ? 'error' : 'warning'} />
            )}
          </View>
          {risk && <View layout={{ width: 27, height: 27, marginLeft: 'auto', alignItems: 'center', justifyContent: 'center' }}
            style={{ background: risk.level === 'critical' ? scheme.errorContainer : scheme.warningContainer, cornerRadius: 14 }}>
            <Icon name="warning" size={15} color={risk.level === 'critical' ? scheme.onErrorContainer : scheme.onWarningContainer} />
          </View>}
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
            {scheduled != null && connection.delayMin !== 0 && (
              <Text fontSize={13} color={scheme.onSurfaceVariant}>
                {s.connection.plannedShort(secondsToTimeString(scheduled))}
              </Text>
            )}
          </View>
          <Text fontSize={13} lineHeight={18} numberOfLines={1} layout={{ flexShrink: 1 }} color={scheme.onSurfaceVariant}>
            {contextRight}
          </Text>
        </View>
        <JourneyStrip connection={connection} insights={insights} />
        {notice && <Text fontSize={11.5} fontWeight="semibold" color={scheme.error}>{notice}</Text>}
      </Pressable>
      {alternatives && alternatives.length > 0 && onSelect && (
        <View layout={{ paddingHorizontal: 16, paddingBottom: 14, gap: 8 }}>
          <View layout={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <Text fontSize={11} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.connection.variantAlternativeHeading}</Text>
            <View layout={{ flex: 1, height: 0.5 }} style={{ background: scheme.outlineVariant }} />
          </View>
          <ConnectionVariants options={alternatives} onSelect={onSelect} />
        </View>
      )}
    </View>
  );
  return sharedId ? <SharedElement id={sharedId}>{card}</SharedElement> : card;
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
          <Pressable key={connection.id} onPress={() => onSelect(connection)} selected={selected} haptic="selection"
            label={s.connection.variantOptionSelectedA11y(label, connection.arriveAt, s.common.durMin(connection.durationMin))}
            layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, minHeight: 52, gap: 8 }}
            style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: 16 }}>
            {selectedId !== undefined && <Icon name={selected ? 'check-circle' : 'radio-button-unchecked'}
              color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />}
            <View layout={{ flex: 1, gap: 4 }}>
              {savedMin > 0 && <Text fontSize={12} fontWeight="bold" color={scheme.primary}>{s.connection.variantFasterBy(savedMin)}</Text>}
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                {transitSteps.map(({ leg }) => <RouteLineBadge key={leg.id} leg={leg} compact />)}
              </View>
              {selectedId !== undefined && <Text fontSize={type.labelMedium.fontSize}
                color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>}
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

export function ConnectionSummary({ connection, compact = false, sharedId }: {
  connection: Connection;
  compact?: boolean;
  sharedId?: string;
}) {
  const insights = useInsights(connection);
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
  const bodyPop = useValuePop(`${connection.id}:${departure}:${connection.arriveAt}`, 'y', 1);
  const summary = (
    <View layout={{ padding: 16, gap: 14, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <Pill text={countdown ?? transfers} tone={connection.boarded ? 'tertiary' : countdown ? 'primary' : 'neutral'}
          icon={countdown && connection.live ? 'sensors' : undefined} pulse={Boolean(countdown && connection.live)} />
        <Pill text={s.common.durMin(connection.durationMin)} tone="secondary" icon="schedule" />
      </View>
      <View ref={bodyPop} layout={{ gap: 14 }}>
        <View layout={{ gap: 8 }}>
          <View layout={{ flexDirection: 'row', alignItems: 'flex-end', gap: 10 }}>
            <SummaryTime label={departureLabel} time={departure} />
            <View layout={{ flex: 1, minWidth: 44, alignItems: 'center', paddingBottom: 4, gap: 4 }}>
              <Image image={routeArrow} layout={{ width: 36, height: 24 }} style={{ tintColor: scheme.primary }} />
              {countdown && <View layout={{ paddingHorizontal: 9, paddingVertical: 4 }} style={{ background: scheme.surfaceContainerLow, cornerRadius: 16 }}>
                <Text fontSize={type.labelSmall.fontSize} fontWeight="bold"
                  color={scheme.onSurfaceVariant} numberOfLines={1}>{transfers}</Text>
              </View>}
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
        {!compact && <JourneyStrip connection={connection} insights={insights} />}
      </View>
    </View>
  );
  return sharedId ? <SharedElement id={sharedId}>{summary}</SharedElement> : summary;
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

export function LegCard({ leg, legs, index, children, onHeaderPress, swapPulseKey, swapDirection = 1 }: {
  leg: Leg; legs: Leg[]; index: number; children?: ReactNode; onHeaderPress?: () => void;
  swapPulseKey?: string; swapDirection?: -1 | 1;
}) {
  const s = useStrings();
  const city = useActiveCityId();
  const walking = leg.mode === 'walk';
  const swapPop = useValuePop(swapPulseKey ?? '', 'x', swapDirection);
  const speed = useWalkSpeedMps();
  const agency = inferRailAgency(leg, city);
  const line = walking ? scheme.outline : resolveRailStrokeColor(
    resolveLineBadgeIdentity({ mode: leg.mode, line: railBadgeLine(leg), railColorOverride: leg.railColor, railAgencyOverride: agency }).bg,
    scheme.surfaceContainer,
  );
  const delayMin = leg.live || leg.delayConfidence === 'estimated' ? Math.round((leg.delaySec ?? 0) / 60) : 0;
  const scheduledDepart = delayMin !== 0 && leg.scheduledDepartureSec !== undefined
    ? secondsToTimeString(leg.scheduledDepartureSec) : undefined;
  const [vehicle, setVehicle] = useState<ReturnType<typeof liveTracker.findVehicleByTripId>>();
  const [liveModel, setLiveModel] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState<LegStop[]>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const stops = useMemo(() => loaded ?? leg.intermediateStops ?? [], [loaded, leg.intermediateStops]);
  const { start, end, count, hasIntermediate } = useMemo(() => {
    const { start, end } = findUserSegment(stops, leg);
    return {
      start, end, hasIntermediate: end > start + 1,
      count: stops.length > 2 ? stops.slice(start + 1, end).filter((stop) => !isFareBoundary(stop.name)).length
        : Math.max(0, leg.stopsCount - 1),
    };
  }, [stops, leg]);
  const train = isTrainLeg(leg);
  const label = train ? s.leg.intermediateStationsCount(count) : s.leg.intermediateStopsCount(count);
  const expandable = hasIntermediate || (count > 0 && Boolean(leg.tripId));
  function fetchStops() {
    if (!leg.tripId || loading) return;
    setFailed(false);
    setLoading(true);
    void RoutingService.getTripStops(leg.tripId).then((fetched) => {
      if (fetched.length > 2) setLoaded(fetched);
      else setFailed(true);
    }, () => setFailed(true)).finally(() => setLoading(false));
  }
  const [liveDetail, setLiveDetail] = useState<string>();
  const stopHint = useStopHint(city, leg.platformCode, leg.fromStopId, leg.fromStop, leg.mode);
  useEffect(() => {
    if (walking) return;
    const refresh = () => {
      const vehicle = leg.tripId ? liveTracker.findVehicleByTripId(leg.tripId, leg.line, 120_000) : undefined;
      setLiveModel(vehicle?.model);
      setVehicle(expanded ? vehicle : undefined);
      if (leg.live || vehicle) {
        const delay = Math.round(((vehicle?.delaySec ?? leg.delaySec) ?? 0) / 60);
        const place = vehicle?.currentStopName ?? vehicle?.nextStopName ?? leg.liveNextStop;
        const age = vehicle ? Math.max(0, Math.round((Date.now() - vehicle.updatedAt) / 1000)) : undefined;
        setLiveDetail([
          delay > 0 ? s.routeDetails.late(delay) : delay < 0 ? s.routeDetails.early(-delay) : leg.live ? s.routeDetails.onTime : undefined,
          place,
          age !== undefined ? s.leg.liveAgeShort(age) : undefined,
        ].filter(Boolean).join(' · '));
      } else setLiveDetail(undefined);
    };
    refresh();
    return liveTracker.subscribe(refresh);
  }, [expanded, leg, s, walking]);
  if (walking) {
    const sameStop = leg.fromStop.trim().toLowerCase() === leg.toStop.trim().toLowerCase();
    const headline = leg.walkM && leg.walkM > 0 ? `${s.leg.walkStep} · ${Math.round(leg.walkM)} m` : s.leg.walkStep;
    return (
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, minHeight: 52 }}>
        <View layout={{ width: 54, alignItems: 'flex-end' }}>
          <Text fontSize={12} fontWeight="semibold" numberOfLines={1} color={scheme.onSurfaceVariant}>{s.common.durMin(legDurationMin(leg))}</Text>
        </View>
        <View layout={{ width: 28, alignItems: 'center', gap: 2 }}>
          <View layout={{ width: 2, height: 8 }} style={{ background: scheme.outlineVariant, cornerRadius: 1 }} />
          <View layout={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
            <Icon name="directions-walk" size={14} color={scheme.onSecondaryContainer} />
          </View>
          <View layout={{ width: 2, height: 8 }} style={{ background: scheme.outlineVariant, cornerRadius: 1 }} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={13.5} fontWeight="bold" color={scheme.onSurface}>{headline}</Text>
          <Text fontSize={12} lineHeight={18} numberOfLines={2} color={scheme.onSurfaceVariant}>
            {sameStop ? leg.fromStop : `${leg.fromStop} → ${leg.toStop}`}
          </Text>
        </View>
      </View>
    );
  }
  const platform = formatPlatformLabel(s, leg.platformCode, leg.mode, leg.fromStop, leg.trackCode) ?? undefined;
  const specs = classifyVehicleModel(liveModel ?? leg.vehicleModel, leg.mode);
  const chips = [
    specs?.floor === 'low' ? s.vehicleInfo.lowFloor : specs?.floor === 'partial' ? s.vehicleInfo.partialLowFloor
      : specs?.floor === 'high' ? s.vehicleInfo.highFloor : undefined,
    specs?.ac === 'yes' ? s.vehicleInfo.ac : specs?.ac === 'no' ? s.vehicleInfo.noAc : undefined,
  ].filter(Boolean) as string[];
  const displayDirection = train ? railDirectionLabel(leg) || leg.toStop : leg.direction || leg.toStop;
  const carrier = train ? railAgencyFullName(agency) : undefined;
  const lineHeader = (
    <>
      <RouteLineBadge leg={leg} />
      <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text fontSize={14.5} lineHeight={19} fontWeight="bold" numberOfLines={train ? 3 : 1}
          color={scheme.onSurface}>{displayDirection}</Text>
        {carrier && <Text fontSize={12} numberOfLines={2} color={scheme.onSurfaceVariant}>{carrier}</Text>}
      </View>
      {onHeaderPress && <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />}
    </>
  );
  return (
    <View ref={swapPop} layout={{ overflow: 'hidden', borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ paddingHorizontal: 14, paddingTop: 16, paddingBottom: children ? 12 : 16, gap: 0 }}>
        <View layout={{ flexDirection: 'row', gap: 8 }}>
          <View layout={{ width: 54, alignItems: 'flex-end', gap: 2 }}>
            <Text fontSize={17.5} lineHeight={22} fontWeight="bold" color={scheme.onSurface}>{leg.departAt}</Text>
            {scheduledDepart && scheduledDepart !== leg.departAt && (
              <Text fontSize={11} color={scheme.onSurfaceVariant}>{scheduledDepart}</Text>
            )}
          </View>
          <View layout={{ width: 28, alignItems: 'center' }}>
            <View layout={{ width: 12, height: 12, borderWidth: 2.5, marginTop: 5 }}
              style={{ borderColor: line, cornerRadius: shape.full, background: scheme.surfaceContainer }} />
            <View layout={{ flex: 1, width: 3, minHeight: 18 }} style={{ background: line }} />
          </View>
          <View layout={{ flex: 1, minWidth: 0, gap: 6, paddingBottom: 12 }}>
            <Text fontSize={18} lineHeight={22} fontWeight="bold" color={scheme.onSurface}>{leg.fromStop}</Text>
            {platform && (
              <View layout={{ alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 3 }}
                style={{ background: scheme.secondaryContainer, cornerRadius: shape.small }}>
                <Text fontSize={11.5} lineHeight={15} fontWeight="bold" color={scheme.onSecondaryContainer}>{platform}</Text>
              </View>
            )}
            {stopHint && (
              <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 7, paddingHorizontal: 10, paddingVertical: 8 }}
                style={{ background: scheme.surfaceContainerLow, cornerRadius: 14 }}>
                <Icon name="place" size={14} color={scheme.primary} />
                <Text fontSize={12.5} lineHeight={17.5} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>{stopHint}</Text>
              </View>
            )}
          </View>
        </View>
        <View layout={{ flexDirection: 'row', gap: 8 }}>
          <View layout={{ width: 54, alignItems: 'flex-end', paddingTop: 16 }}>
            <Text fontSize={11.5} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.common.durMin(legDurationMin(leg))}</Text>
          </View>
          <View layout={{ width: 28, alignItems: 'center' }}>
            <View layout={{ flex: 1, width: 3 }} style={{ background: line }} />
          </View>
          <View layout={{ flex: 1, minWidth: 0, gap: 8, paddingBottom: 10 }}>
            <View layout={{ paddingBottom: specs ? 8 : 0 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.large }}>
            {onHeaderPress ? (
              <Pressable label={`${s.lineTimetable.line(leg.line ?? '')}, ${leg.direction ?? leg.toStop}`}
                onPress={onHeaderPress} layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48,
                  paddingHorizontal: 10, paddingVertical: 8 }}
                style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.large }}>
                {lineHeader}
              </Pressable>
            ) : (
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingHorizontal: 10, paddingVertical: 8 }}
                style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.large }}>
                {lineHeader}
              </View>
            )}
            {specs && (
              <View layout={{ gap: 7, marginHorizontal: 9, padding: 9 }} style={{ background: scheme.surfaceContainer, cornerRadius: 12 }}>
                <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Icon name={modeIcons[leg.mode]} size={16} color={scheme.onSurfaceVariant} />
                  <Text fontSize={12.5} fontWeight="semibold" numberOfLines={1} layout={{ flex: 1 }} color={scheme.onSurface}>{specs.model}</Text>
                </View>
                {chips.length > 0 && (
                  <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {chips.map((chip) => (
                      <View key={chip} layout={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, paddingVertical: 5 }}
                        style={{ background: chip === s.vehicleInfo.ac ? scheme.tertiaryContainer : scheme.secondaryContainer, cornerRadius: 8 }}>
                        <Icon name={chip === s.vehicleInfo.ac || chip === s.vehicleInfo.noAc ? 'ac-unit' : 'accessible'} size={14}
                          color={scheme.onSecondaryContainer} />
                        <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSecondaryContainer}>{chip}</Text>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            )}
            </View>
            {train && <TrainAmenities leg={leg} agency={agency} specs={specs} />}
            {liveDetail && (
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 9 }}
                style={{ background: scheme.surfaceContainerLow, cornerRadius: 14 }}>
                <LivePulse><Icon name="sensors" size={15} color={scheme.primary} /></LivePulse>
                <Text fontSize={12.5} lineHeight={17.5} color={scheme.onSurfaceVariant} layout={{ flex: 1 }}>{liveDetail}</Text>
              </View>
            )}
            {expandable ? <Pressable label={label} selected={expanded} haptic="selection" onPress={() => {
              if (!expanded && !hasIntermediate) fetchStops();
              setExpanded(!expanded);
            }} layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: 14 }}
              style={{ background: expanded ? scheme.secondaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
              <Text fontSize={13} fontWeight="bold" layout={{ flex: 1 }} color={expanded ? scheme.onSecondaryContainer : scheme.onSurface}>{label}</Text>
              <DisclosureIcon expanded={expanded} />
            </Pressable> : <Text fontSize={13} layout={{ paddingVertical: 9 }} color={scheme.onSurfaceVariant}>
              {count ? label : train ? s.leg.noIntermediateStations : s.leg.noIntermediateStops}
            </Text>}
          </View>
        </View>
        {expanded && <StopTray leg={leg} line={line} stops={stops} start={start} end={end}
          vehicle={vehicle} failed={failed} loading={loading} retry={fetchStops} />}
        <View layout={{ flexDirection: 'row', gap: 8 }}>
          <View layout={{ width: 54, alignItems: 'flex-end' }}>
            <Text fontSize={17.5} lineHeight={22} fontWeight="bold" color={scheme.onSurface}>{leg.arriveAt}</Text>
          </View>
          <View layout={{ width: 28, alignItems: 'center' }}>
            <View layout={{ width: 3, height: 11 }} style={{ background: line }} />
            <View layout={{ width: 12, height: 12 }} style={{ background: line, cornerRadius: shape.full }} />
          </View>
          <View layout={{ flex: 1, gap: 7 }}>
            <Text fontSize={18} lineHeight={22} fontWeight="bold" color={scheme.onSurface}>{leg.toStop}</Text>
            {train && <TrainArrival leg={leg} stops={stops} />}
            {shouldShowStationAmenities(legs, index, speed) && <StationAmenities leg={leg} />}
          </View>
        </View>
      </View>
      {children}
    </View>
  );
}

function StopTray({ leg, line, stops, start, end, vehicle, failed, loading, retry }: {
  leg: Leg; line: string; stops: LegStop[]; start: number; end: number;
  vehicle: ReturnType<typeof liveTracker.findVehicleByTripId>; failed: boolean; loading: boolean; retry: () => void;
}) {
  const s = useStrings();
  const tray = useEntrance(0, -8, 0.985, 0, true, true);
  const { location: userLocation } = useCurrentLocation(true, false);
  const [now, setNow] = useState(Date.now);
  const [track, setTrack] = useState<TrainTrack | null>(null);
  const train = isTrainLeg(leg);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!train || stops.length < 2) {
      setTrack(null);
      return;
    }
    let mounted = true;
    void ensureTrainTrack(leg, stops, { start, end }).then((nextTrack) => {
      if (mounted) setTrack(nextTrack);
    }).catch(() => undefined);
    return () => { mounted = false; };
  }, [train, leg, stops, start, end]);

  const effectiveVehicle = useMemo<VehiclePosition | null>(() => {
    const onboard = getOnboardEstimate();
    if (onboard && onboard.legId === leg.id && now - onboard.fix.timestamp <= 60_000) {
      return {
        vehicleId: 'onboard',
        line: leg.line ?? '',
        lat: onboard.fix.lat,
        lon: onboard.fix.lon,
        delaySec: onboard.delaySec,
        matchedTripId: leg.tripId,
        updatedAt: onboard.fix.timestamp,
      };
    }
    return vehicle ?? null;
  }, [leg.id, leg.line, leg.tripId, now, vehicle]);

  const lastLegIdRef = useRef(leg.id);
  const rankRef = useRef(-1);
  const rankSourceRef = useRef<LiveStopPosition['source']>('vehicle');
  if (lastLegIdRef.current !== leg.id) {
    lastLegIdRef.current = leg.id;
    rankRef.current = -1;
    rankSourceRef.current = 'vehicle';
  }

  const shift = leg.live || leg.delayConfidence === 'estimated' ? leg.delaySec ?? 0 : 0;
  const position = useMemo(() => {
    const pos = locateLiveStopPosition(
      stops,
      leg,
      effectiveVehicle,
      userLocation,
      now,
      rankRef.current,
      rankSourceRef.current,
      track,
    );
    if (pos) {
      rankRef.current = pos.source === 'estimate'
        ? Math.max(rankRef.current, positionToRank(pos))
        : positionToRank(pos);
      rankSourceRef.current = pos.source;
    }
    return pos;
  }, [stops, leg, effectiveVehicle, userLocation, now, track]);
  const [limit, setLimit] = useState(18);
  useEffect(() => {
    if (limit >= end - start - 1) return;
    let active = true;
    const timer = setTimeout(() => {
      void waitForUiScrollIdle().then(() => {
        if (active) setLimit((value) => value + 8);
      });
    }, 32);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [limit, start, end]);
  return (
    <View ref={tray} layout={{ marginHorizontal: -6, paddingHorizontal: 5, borderWidth: 1 }}
      style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: 18 }}>
      {loading && <Text layout={{ padding: 16 }} color={scheme.onSurfaceVariant}>{s.share.loading}</Text>}
      {failed && <Pressable label={s.common.retry} onPress={retry} layout={{ minHeight: 44, justifyContent: 'center' }}>
        <Text textAlign="center" color={scheme.primary}>{s.common.retry}</Text>
      </Pressable>}
      {stops.slice(start + 1, Math.min(end, start + 1 + limit)).map((stop, offset) => {
        const index = start + 1 + offset;
        const passed = position != null && index <= position.passedStopIndex;
        const here = position?.marker?.placement === 'at_stop' && position.marker.index === index;
        const approaching = position?.marker?.placement === 'between' && position.marker.index === index - 1;
        const arrival = stop.arriveSec != null ? secondsToTimeString(stop.arriveSec + shift) : undefined;
        const departure = stop.departSec != null ? secondsToTimeString(stop.departSec + shift) : arrival;
        const dwell = Math.floor(((stop.departSec ?? 0) - (stop.arriveSec ?? 0)) / 60);
        const dual = arrival && arrival !== departure && (isTrainLeg(leg) || dwell >= 2);
        const platform = formatPlatformLabel(s, stop.platform, leg.mode, stop.name, stop.track);
        const meta = [platform, dwell >= 2 && s.leg.dwellMin(dwell)].filter(Boolean).join(' · ');
        const boundary = parseFareBoundary(stop.name);
        const color = passed ? scheme.outlineVariant : line;
        return (
          <View key={stop.seq} layout={{ flexDirection: 'row', gap: 8, minHeight: 44 }}>
            <View layout={{ width: 54, justifyContent: 'center', alignItems: 'flex-end', gap: 2 }}>
              {!boundary && dual && <Text fontSize={11} color={scheme.onSurfaceVariant}>{arrival}</Text>}
              {!boundary && <Text fontSize={12.5} fontWeight="bold" color={passed ? scheme.outline : scheme.onSurface}>{departure}</Text>}
            </View>
            <View layout={{ width: 28, alignItems: 'center' }}>
              <View layout={{ flex: 1, width: 3 }} style={{ background: color }} />
              {approaching && <Icon name={modeIcons[leg.mode]} size={16} color={line} />}
              {here ? <Icon name={modeIcons[leg.mode]} size={18} color={line} /> : !boundary &&
                <View layout={{ width: 9, height: 9, borderWidth: 2.5 }}
                  style={{ borderColor: color, background: scheme.surfaceContainerLow, cornerRadius: 5 }} />}
              <View layout={{ flex: 1, width: 3 }} style={{ background: here ? line : color }} />
            </View>
            <View layout={{ flex: 1, justifyContent: 'center', paddingRight: 8, gap: 2, paddingVertical: 8 }}>
              <Text fontSize={14} lineHeight={18} fontWeight="semibold" color={passed ? scheme.onSurfaceVariant : scheme.onSurface}>
                {boundary ? s.leg.fareBoundary : stop.name}
              </Text>
              {(boundary || meta) && <Text fontSize={12} color={scheme.onSurfaceVariant}>
                {boundary ? s.leg.fareBoundaryDetail(boundary.areas, boundary.point) : meta}
              </Text>}
            </View>
          </View>
        );
      })}
    </View>
  );
}
