import { isFareBoundary, parseFareBoundary } from '../../src/gtfs/fareBoundary';
import { describeRequestStop } from '../../src/gtfs/requestStop';
import { reliabilityNoticeDetail } from '../../src/components/reliabilityNotice';
import { resolveRailStrokeColor } from '../../src/theme/colorContrast';
import { DisclosureIcon, KineticRail, SkeletonPulse, useEntrance, useValuePop } from './Motion';
import { formatStopTitle } from './textFormat';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { SharedElement } from 'nitro-ui-navigation';
import { Image, Text, View, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { secondsToTimeString, timeStringToSeconds } from '../../src/gtfs/geo';
import { analyzeConnection, type ConnectionInsights } from '../../src/components/connectionInsights';
import { interchangeStops, journeyStripModel } from '../../src/components/journeyStripModel';
import { formatDistance, useTransferThresholds, useWalkSpeedMps } from '../../src/services/settings';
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
import { formatMetroEntranceLabel, formatPlatformLabel, parseRailPlatformTrack } from '../../src/services/platformLabel';
import { RailPlatformSign } from './RailPlatformSign';
import { liveTracker } from '../../src/services/liveTracker';
import { getOnboardEstimate } from '../../src/services/onboardGps';
import { ensureTrainTrack, type TrainTrack } from '../../src/services/trainTrack';
import { classifyVehicleModel } from '../../src/services/vehicleInfo';
import { useStopHint } from '../../src/services/stopHints';
import { findHub3DForStop, resolveStopDepartureDir } from '../../src/services/hub3d';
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
import type { Connection, Leg, LegStop, MetroEntranceRef, RouteQuery, VehiclePosition } from '../../src/types/models';
import { Icon, modeIcons, type IconName } from './icons';
import { IconButton, Pressable, RequestStopBadge } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation } from './navigation';
import {
  PLANNER_CARD_PADDING, PLANNER_FIELD_GAP,
  PLANNER_TOOLBAR_GAP, PLANNER_TOOLBAR_HEIGHT, plannerCardLayout, plannerCardShape, plannerFieldLayout,
} from './plannerLayout';

export function ScreenHeader({ title, subtitle, back, children, plain = false, loading = false, sharedId }: {
  title: string;
  subtitle?: string;
  back?: () => void;
  children?: ReactNode;
  plain?: boolean;
  loading?: boolean;
  sharedId?: string;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const bar = (
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: plain ? 10 : 8, paddingVertical: 6,
        paddingTop: (sharedId ? 0 : insets.top) + 6, paddingLeft: insets.left + (plain ? 14 : 12),
        paddingRight: insets.right + (plain ? 14 : 12) }}>
        {back && (plain ? (
          <Pressable label={s.map.backA11y} onPress={back}
            layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: -4 }}>
            <Icon name="chevron-left" size={24} color={scheme.onSurface} />
          </Pressable>
        ) : (
          <IconButton icon="chevron-left" label={s.map.backA11y} onPress={back} />
        ))}
        <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text fontSize={plain ? type.titleLarge.fontSize : 17} lineHeight={plain ? 26 : 22}
            fontWeight={plain ? 'semibold' : 'bold'} numberOfLines={1}
            color={scheme.onSurface}>{title}</Text>
          {subtitle && <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{subtitle}</Text>}
        </View>
        {children && <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 2, padding: 2 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
          {children}
        </View>}
      </View>
  );
  return (
    <View layout={sharedId ? { paddingTop: insets.top } : undefined} style={{ background: scheme.surface }}>
      {sharedId ? <SharedElement id={sharedId} layout={{ minHeight: 60, flexShrink: 0 }}>{bar}</SharedElement> : bar}
      {loading && <KineticRail active height={2.5} />}
    </View>
  );
}

export function RouteControls({ query, filterCount, onEdit, onReverse, onTime, onFilters, onBack, loading = false, directOnly = false, onToggleDirect, bikeMode = false, bikeLoading = false, onToggleBike, lowFloorOnly = false, onToggleLowFloor, sharedHeaderId }: {
  query: RouteQuery;
  filterCount: number;
  onEdit: (field: 'from' | 'to') => void;
  onReverse: () => void;
  onTime: () => void;
  onFilters: () => void;
  onBack?: () => void;
  loading?: boolean;
  directOnly?: boolean;
  onToggleDirect?: () => void;
  lowFloorOnly?: boolean;
  onToggleLowFloor?: () => void;
  bikeMode?: boolean;
  bikeLoading?: boolean;
  onToggleBike?: () => void;
  sharedHeaderId?: string;
}) {
  const s = useStrings();
  const swapIcon = useRef<ViewRef>(null);
  const fromRow = useRef<ViewRef>(null);
  const toRow = useRef<ViewRef>(null);
  const swapTurns = useRef(0);
  const start = describeRequestStop(query.fromTitle);
  const startTitle = formatStopTitle(start.name);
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
        top.setTranslation(0, 6, 0);
        top.animateSpring(0.24, 0.78, () => top.setTranslation(0, 0, 0)).startAnimation();
      }
      if (bottom) {
        bottom.setTranslation(0, -6, 0);
        bottom.animateSpring(0.24, 0.78, () => bottom.setTranslation(0, 0, 0)).startAnimation();
      }
    }
    onReverse();
  }

  const header = (
    <View layout={{ ...plannerCardLayout, padding: PLANNER_CARD_PADDING, gap: PLANNER_FIELD_GAP }}
      style={{ ...plannerCardShape, background: scheme.surfaceContainer }}>
      <View ref={fromRow}>
        <Pressable label={[s.routes.changeFromA11y(startTitle), start.onRequest && s.suggestion.requestStop].filter(Boolean).join(' ')}
          onPress={() => onEdit('from')}
          layout={{ ...plannerFieldLayout, paddingRight: 14 }} style={{ cornerRadius: 17 }}>
          <View layout={{ width: 10, height: 10, borderWidth: 2 }}
            style={{ borderColor: query.boardedTrip ? scheme.tertiary : scheme.onSurfaceVariant, cornerRadius: 5 }} />
          <View layout={{ flex: 1, minWidth: 0, alignItems: 'flex-start' }}>
            {query.boardedTrip
              ? <RouteLineBadge leg={{ line: query.boardedTrip.line, mode: query.boardedTrip.mode ?? 'bus' }} compact />
              : <Text fontSize={15} fontWeight="medium" numberOfLines={1} layout={{ alignSelf: 'stretch' }}
                color={scheme.onSurface}>{startTitle}</Text>}
          </View>
          {start.onRequest && <RequestStopBadge />}
          <Icon name="chevron-right" size={20} color={scheme.primary} />
        </Pressable>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingRight: 6 }}
        style={{ background: scheme.surface, cornerRadius: 17, cornerCurve: 'continuous' }}>
        <View ref={toRow} layout={{ flex: 1, minWidth: 0 }}>
          <Pressable label={s.routes.changeToA11y(formatStopTitle(query.toTitle))} onPress={() => onEdit('to')}
            layout={{ ...plannerFieldLayout, paddingLeft: 15 }} style={{ cornerRadius: 17 }}>
            <View layout={{ width: 10, height: 10 }} style={{ background: scheme.primary, cornerRadius: 5 }} />
            <Text fontSize={17} fontWeight="semibold" numberOfLines={1} layout={{ flex: 1, minWidth: 0 }}
              color={scheme.onSurface}>{formatStopTitle(query.toTitle)}</Text>
          </Pressable>
        </View>
        <Pressable label={s.routes.swapA11y} haptic="medium" onPress={triggerReverse}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
          <View ref={swapIcon}>
            <Icon name="swap-vert" size={20} color={scheme.onPrimaryContainer} />
          </View>
        </Pressable>
        <View layout={{ position: 'absolute', left: 36, right: 56, bottom: 1 }}>
          <KineticRail active={loading} height={2} />
        </View>
      </View>
    </View>
  );
  return (
    <View layout={{ gap: PLANNER_TOOLBAR_GAP }}>
      <View layout={{ height: PLANNER_TOOLBAR_HEIGHT, flexShrink: 0, flexDirection: 'row', gap: 5 }}>
          {onBack && (
            <Pressable label={s.map.backA11y} onPress={onBack}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
              style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
              <Icon name="arrow-back" size={21} color={scheme.onSurface} />
            </Pressable>
          )}
          <RouteChip icon={query.arriveBySec === undefined ? 'schedule' : 'flag'}
            title={timeSec === undefined ? time : secondsToTimeString(timeSec)}
            label={s.routesBar.timeA11y(time)} onPress={onTime} active={timeSec !== undefined} weight={1.2} />
          {onToggleDirect && (
            <RouteChip title={s.routesFilters.transfersDirect}
              label={s.routesFilters.transfersDirect} onPress={onToggleDirect} active={directOnly} weight={1.6} />
          )}
          <RouteChip icon="tune" title={s.routesFilters.filterButton} label={s.routesFilters.filterA11y}
            onPress={onFilters} active={filterCount > 0} count={filterCount} />
          {onToggleLowFloor ? (
            <RouteChip title={s.routesBar.lowFloor} label={s.routesBar.lowFloorA11y}
              onPress={onToggleLowFloor} active={lowFloorOnly} tone="tertiary" weight={1.45} />
          ) : onToggleBike && (
            <RouteChip icon="directions-bike" title={s.routesBar.bikePill}
              label={s.routesBar.bikeA11y} onPress={onToggleBike} active={bikeMode} tone="tertiary" loading={bikeLoading} />
          )}
      </View>
      {sharedHeaderId ? <SharedElement id={sharedHeaderId} layout={plannerCardLayout}>{header}</SharedElement> : header}
    </View>
  );
}

function RouteChip({ icon, title, label, onPress, active, count, tone = 'primary', loading = false, weight = 1 }: {
  icon?: IconName;
  title: string;
  label: string;
  onPress: () => void;
  active: boolean;
  count?: number;
  tone?: 'primary' | 'tertiary';
  loading?: boolean;
  weight?: number;
}) {
  const background = active
    ? tone === 'tertiary' ? scheme.tertiaryContainer : scheme.primaryContainer
    : scheme.surfaceContainer;
  const foreground = active
    ? tone === 'tertiary' ? scheme.onTertiaryContainer : scheme.onPrimaryContainer
    : scheme.onSurfaceVariant;
  return (
    <Pressable label={label} onPress={onPress} selected={active} haptic="selection"
      layout={{ flex: weight, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
        minWidth: PLANNER_TOOLBAR_HEIGHT, paddingHorizontal: 6, gap: 4, overflow: 'hidden' }}
      style={{ background, cornerRadius: shape.full, opacity: loading ? 0.72 : 1 }}>
      {icon && <Icon name={icon} size={14} color={foreground} />}
      <Text fontSize={type.labelMedium.fontSize} fontWeight={active ? 'bold' : 'semibold'}
        lineHeight={14} numberOfLines={1} layout={{ minWidth: 0, flexShrink: 1 }} color={foreground}>{title}</Text>
      {count !== undefined && count > 0 && (
        <View layout={{ minWidth: 18, height: 18, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full }}>
          <Text fontSize={11} fontWeight="bold" color={scheme.onSurface}>{String(count)}</Text>
        </View>
      )}
    </Pressable>
  );
}

export function ConnectionSkeletonList({ count = 3 }: { count?: number }) {
  return (
    <View layout={{ gap: 10 }}>
      {Array.from({ length: count }, (_, index) => (
        <SkeletonPulse key={index} delay={index * 110}
          layout={{ padding: 16, gap: 10 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <View layout={{ width: 108, height: 26 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: 8 }} />
            <View layout={{ width: 62, height: 26 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }} />
          </View>
          <View layout={{ width: 196, height: 16 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: 7 }} />
          <View layout={{ gap: 8, paddingTop: 2 }}>
            <View layout={{ flexDirection: 'row', gap: 6 }}>
              <View layout={{ width: 54, height: 26 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }} />
              <View layout={{ width: 34, height: 26 }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }} />
              <View layout={{ width: 48, height: 26 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }} />
            </View>
            <View layout={{ flexDirection: 'row', gap: 4, height: 5 }}>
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
  leg: Pick<Leg, 'mode' | 'line' | 'routeId' | 'railAgency' | 'railLine' | 'trainNumber' | 'railColor' | 'bikeSystemColor'>;
  compact?: boolean;
}) {
  const { bg, fg, normalizedLine, resolvedMode, railAgency } = resolveLineBadgeIdentity({
    mode: leg.mode, line: railBadgeLine(leg), compact, cityId, railColorOverride: leg.railColor,
    bikeColorOverride: leg.bikeSystemColor,
    railAgencyOverride: inferRailAgency(leg, cityId),
  });
  const railLogoSize = large ? 22 : compact ? 15 : 19;
  const iconSize = large ? 20 : compact ? 14 : 17;
  const paddingHorizontal = normalizedLine ? (large ? 16 : compact ? 10 : 12) : (large ? 11 : compact ? 7 : 9);
  const paddingVertical = large ? 8 : compact ? 4 : 6;
  const minHeight = large ? 42 : compact ? 26 : 34;
  const minWidth = normalizedLine ? (large ? 72 : compact ? 48 : 58) : minHeight;
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
      paddingHorizontal, paddingVertical, minHeight, minWidth, maxWidth: '100%',
      gap: large ? 7 : compact ? 5 : 6, flexShrink: 0 }}
      style={{ background: bg, cornerRadius: shape.full, cornerCurve: 'continuous' }}>
      {railAgency && isRailAgency(railAgency)
        ? <Image image={railLogos[railAgency]} layout={{ width: railLogoSize, height: railLogoSize }} style={{ tintColor: fg }} />
        : <Icon name={modeIcons[resolvedMode]} size={iconSize} color={fg} />}
      {normalizedLine && <Text fontSize={large ? 19 : compact ? 12.5 : 14} lineHeight={large ? 23 : compact ? 16 : 18}
        fontWeight="bold" numberOfLines={1} layout={{ minWidth: 0, flexShrink: 1 }} color={fg}>{normalizedLine}</Text>}
    </View>
  );
}

function useInsights(connection: Connection) {
  const walkMps = useWalkSpeedMps();
  const thresholds = useTransferThresholds();
  return analyzeConnection(connection, walkMps, thresholds);
}

export function JourneyStripPreview({ connection }: { connection: Connection }) {
  const insights = useInsights(connection);
  return <JourneyStrip connection={connection} insights={insights} />;
}

function JourneyStrip({ insights, connection, compact = false }: {
  insights: ConnectionInsights; connection: Connection; compact?: boolean;
}) {
  const s = useStrings();
  const cityId = useActiveCityId();
  const { steps, segments, pinFinalWalk } = journeyStripModel(insights, false, (leg) => resolveLineBadgeIdentity({
    mode: leg.mode, line: railBadgeLine(leg), railColorOverride: leg.railColor,
    bikeColorOverride: leg.bikeSystemColor,
    railAgencyOverride: inferRailAgency(leg, cityId), compact: true, cityId,
  }).bg);
  if (!steps.length) {
    const meters = connection.legs[0]?.walkM;
    const color = insights.hasLongDestinationWalk ? scheme.warning : scheme.onSurfaceVariant;
    return (
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 2 }}>
        <Icon name="directions-walk" size={16} color={color} />
        <Text fontSize={13.5} fontWeight="medium" color={color}>{s.connection.walkAll}{meters ? ' · ' + formatDistance(meters) : ''}</Text>
      </View>
    );
  }
  const transitSteps = steps.filter((step) => step.kind === 'leg');
  const limit = transitSteps.length > 3 ? 2 : 3;
  const visibleSteps = compact ? transitSteps.slice(0, limit) : steps;
  const hiddenLines = compact ? transitSteps.length - visibleSteps.length : 0;
  return (
    <View layout={{ gap: 8, paddingTop: 2 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        {visibleSteps.map((step) => {
          if (step.kind === 'leg') return <RouteLineBadge key={step.key} leg={step.leg} compact cityId={step.leg.cityId ?? cityId} />;
          const risk = step.kind === 'risk' ? step.risk : undefined;
          const critical = risk?.level === 'critical';
          const color = risk ? critical ? scheme.error : scheme.warning : scheme.onSurfaceVariant;
          const text = risk ? risk.slackMin <= 0 ? '<1' : String(risk.slackMin) : String(step.walkMin);
          return (
            <View key={step.key} layout={{ flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 4, minHeight: 24 }}>
              {risk && <Icon name="warning" size={13} color={color} />}
              {step.walkMin > 0 && <Icon name="directions-walk" size={13} color={color} />}
              <Text fontSize={12} lineHeight={14} fontWeight="semibold" color={color}>{text + "'"}</Text>
            </View>
          );
        })}
        {hiddenLines > 0 && (
          <Text fontSize={12} fontWeight="semibold" color={scheme.onSurfaceVariant}>{`+${hiddenLines}`}</Text>
        )}
        {!compact && pinFinalWalk && (
          <View layout={{ marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Icon name="directions-walk" size={14} color={scheme.warning} />
            <Text fontSize={12} fontWeight="semibold" color={scheme.warning}>
              {s.connection.finalWalkPill(insights.finalWalkMin)}
            </Text>
          </View>
        )}
      </View>
      <View layout={{ flexDirection: 'row', gap: 4, height: 5 }}>
        {segments.map((seg) => {
          const color = seg.kind === 'leg' ? seg.color : seg.kind === 'riskCritical' ? scheme.error
            : seg.kind === 'riskTight' ? scheme.warning : scheme.outlineVariant;
          return seg.kind === 'longWalk' ? (
            <View key={seg.key} layout={{ flex: seg.min, flexDirection: 'row', overflow: 'hidden', gap: 3 }}>
              {Array.from({ length: 20 }, (_, i) => <View key={i} layout={{ width: 5, height: 5 }}
                style={{ background: scheme.warning, cornerRadius: 2.5 }} />)}
            </View>
          ) : <View key={seg.key} layout={{ flex: seg.min }} style={{ background: color, cornerRadius: shape.full }} />;
        })}
      </View>
    </View>
  );
}

const subscribeWhenHidden = () => () => undefined;

export function useNextDeparture(previews: readonly DeparturePreview[] | undefined, active: boolean) {
  const s = useStrings();
  const now = useSyncExternalStore(active ? subscribeDepartureClock : subscribeWhenHidden, departureClock);
  const departure = previews?.find(({ boardingAt, leaveBy }) => boardingAt + 30_000 >= now &&
    leaveBy + 30_000 >= now && boardingAt - now <= 3 * 3600_000);
  if (!departure) return undefined;
  const minutes = Math.max(0, Math.ceil((departure.boardingAt - now) / 60_000));
  const label = minutes === 0 ? s.common.departNow
    : minutes > 59 ? secondsToTimeString(departure.departureSec) : s.common.departIn(minutes);
  return { departure, label, minutes };
}

export function DepartureCountdownPill({ leg, label, urgent, compact = false }: {
  leg: DeparturePreview['leg'];
  label: string;
  urgent: boolean;
  compact?: boolean;
}) {
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start',
      paddingLeft: 3, paddingRight: compact ? 11 : 12, paddingVertical: 3, gap: 7, maxWidth: '100%' }}
      style={{
        background: urgent ? scheme.primaryContainer : scheme.surfaceContainerHigh,
        cornerRadius: shape.full,
        cornerCurve: 'continuous',
      }}>
      <RouteLineBadge leg={leg} compact />
      <Text fontSize={compact ? 12.5 : type.labelSmall.fontSize} lineHeight={16} fontWeight="bold"
        numberOfLines={1} layout={{ flexShrink: 1 }}
        color={urgent ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
    </View>
  );
}

function DeparturePill({ previews, active, fallback = null, compact = false }: {
  previews: readonly DeparturePreview[]; active: boolean; fallback?: ReactNode; compact?: boolean;
}) {
  const next = useNextDeparture(previews, active);
  if (!next) return fallback;
  return (
    <DepartureCountdownPill
      leg={next.departure.leg}
      label={next.label}
      urgent={next.minutes <= 5}
      compact={compact}
    />
  );
}

function DelayPill({ minutes, estimated = false }: { minutes: number; estimated?: boolean }) {
  const s = useStrings();
  const late = minutes > 0;
  const useErrorTone = late && !estimated;
  const foreground = useErrorTone ? scheme.onErrorContainer : scheme.onWarningContainer;
  const text = estimated
    ? (late ? s.routeDetails.estimatedLate(minutes) : s.routeDetails.estimatedEarly(-minutes))
    : (late ? s.widgets.late(String(minutes)) : s.widgets.early(String(-minutes)));
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 3,
      minHeight: 18, maxWidth: '100%', paddingHorizontal: estimated ? 5 : 4,
      ...(estimated ? { borderWidth: 1 } : {}) }}
      style={{
        background: useErrorTone ? scheme.errorContainer : scheme.warningContainer,
        ...(estimated ? { borderColor: scheme.warning } : {}),
        cornerRadius: shape.full,
      }}>
      <Icon name={estimated ? 'radar' : late ? 'more-time' : 'history'} size={12} color={foreground} />
      <Text fontSize={10.5} lineHeight={14} numberOfLines={1} fontWeight="bold"
        layout={{ flexShrink: 1, minWidth: 0 }} color={foreground}>
        {text}
      </Text>
    </View>
  );
}

type LegDelayState = { minutes: number; estimated: boolean };

function JourneyTimes({ departure, arrival, duration, departureDelay, arrivalDelay, departureLabel, large }: {
  departure: string; arrival: string; duration: number;
  departureDelay?: LegDelayState; arrivalDelay?: LegDelayState; departureLabel?: string; large?: boolean;
}) {
  const s = useStrings();
  const size = large ? 30 : 27;
  const time = (value: string, label?: string, delay?: LegDelayState) => {
    const showPill = Boolean(delay && delay.minutes !== 0);
    const displayValue = delay?.estimated && showPill && !value.startsWith('~') ? `~${value}` : value;
    return (
      <View layout={{ gap: 1, alignItems: 'flex-start' }}>
        <Text fontSize={size} lineHeight={size + 5} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{displayValue}</Text>
        {showPill && delay ? <DelayPill minutes={delay.minutes} estimated={delay.estimated} /> : label && (
          <Text fontSize={11.5} lineHeight={15} numberOfLines={1} color={scheme.onSurfaceVariant}>{label}</Text>
        )}
      </View>
    );
  };
  return (
    <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 9 }}>
        {time(departure, departureLabel ?? (large ? s.routeDetails.vehicleDeparture : undefined), departureDelay)}
        <View layout={{ marginTop: 6 }}><Icon name="arrow-forward" size={20} color={scheme.primary} /></View>
        {time(arrival, large ? s.routeDetails.arrival : undefined, arrivalDelay)}
      </View>
      <View layout={{ paddingHorizontal: 10, paddingVertical: 6, marginTop: 2 }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
        <Text fontSize={13.5} fontWeight="bold" color={scheme.onSurface}>{s.common.durMin(duration)}</Text>
      </View>
    </View>
  );
}

function legDelayState(leg: Leg | undefined, arrival = false): LegDelayState | undefined {
  const value = arrival ? leg?.arrivalDelaySec : leg?.delaySec;
  if (value == null || !Number.isFinite(value)) return undefined;
  const minutes = Math.round(value / 60);
  if (leg?.live) return { minutes, estimated: false };
  if (leg?.delayConfidence === 'estimated' && minutes !== 0) {
    return { minutes, estimated: true };
  }
  return undefined;
}

function liveDelay(leg: Leg | undefined, arrival = false) {
  const value = arrival ? leg?.arrivalDelaySec : leg?.delaySec;
  return leg?.live && value != null && Number.isFinite(value) ? Math.round(value / 60) : undefined;
}

function delayDescription(s: ReturnType<typeof useStrings>, delay?: LegDelayState) {
  if (!delay) return undefined;
  if (delay.minutes === 0) return delay.estimated ? undefined : s.connection.onTimeBadge;
  if (delay.estimated) {
    return delay.minutes > 0
      ? s.routeDetails.estimatedLateA11y(delay.minutes)
      : s.routeDetails.estimatedEarlyA11y(-delay.minutes);
  }
  return delay.minutes > 0 ? s.routeDetails.late(delay.minutes) : s.routeDetails.early(-delay.minutes);
}

function departureCountdownState(
  connection: Connection,
  nowMs: number,
  maxMinutes: number,
  s: ReturnType<typeof useStrings>,
) {
  const hasDeparture = !connection.boarded &&
    connection.legs.some((leg) => leg.mode !== 'walk' && leg.mode !== 'bike');
  const milliseconds = connection.departureSec >= 0
    ? boardingDepartureMs(connection) - nowMs
    : connection.departInMin * 60_000;
  const minutes = Math.ceil(milliseconds / 60_000);
  const departing = hasDeparture && milliseconds > 0 && milliseconds < 60_000;
  const countdown = !hasDeparture ? undefined
    : departing ? s.common.departNow
      : milliseconds > 0 && minutes <= maxMinutes ? s.common.departIn(minutes) : undefined;
  const departedLabel = hasDeparture && milliseconds <= 0
    ? minutes < -1 ? s.common.departAgo(-minutes) : s.common.departJustAgo
    : undefined;
  return { minutes, departing, countdown, departedLabel };
}

function DepartureCountdown({ label, departing }: { label: string; departing: boolean }) {
  const pulse = useEntrance(0, 0, 0.92, 0, departing);
  const ink = departing ? scheme.onPrimary : scheme.onPrimaryContainer;
  return (
    <View ref={pulse} layout={{ flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 25, paddingHorizontal: 8 }}
      style={{ background: departing ? scheme.primary : scheme.primaryContainer, cornerRadius: shape.full }}>
      <Icon name={departing ? 'directions' : 'schedule'} size={14} color={ink} />
      <Text fontSize={13} fontWeight="bold" numberOfLines={1} color={ink}>{label}</Text>
    </View>
  );
}

export function ConnectionCard({
  connection, onPress, alternatives, onSelect, onPreview, departurePill, sharedId, tracked = false, now,
}: {
  onPreview?: (phase: string) => void;
  departurePill?: { previews: readonly DeparturePreview[]; active: boolean };
  sharedId?: string;
  tracked?: boolean;
  now?: number;
  connection: Connection; onPress: () => void; alternatives?: ConnectionGroupOption[]; onSelect?: (value: Connection) => void;
}) {
  const [variantsOpen, setVariantsOpen] = useState(false);
  const insights = useInsights(connection);
  const transfers = interchangeStops(connection.interchange).map(formatStopTitle);
  const risk = insights.worstTransferRisk;
  const longWalk = insights.hasLongDestinationWalk && !connection.boarded;
  const s = useStrings();
  const departure = secondsToTimeString(boardingDepartureSec(connection));
  const walkOnly = connection.legs.every((leg) => leg.mode === 'walk');
  const transit = connection.legs.filter((leg) => leg.mode !== 'walk');
  const notice = reliabilityNoticeDetail(transit, s);
  const noticeColor = notice
    ? notice.tone === 'error'
      ? scheme.error
      : notice.tone === 'warning'
        ? scheme.warning
        : scheme.onSurfaceVariant
    : undefined;
  const first = transit[0];
  const last = transit.at(-1);
  const { minutes, departing, countdown, departedLabel } = departureCountdownState(
    connection,
    now ?? Date.now(),
    60,
    s,
  );
  const departureStatus = countdown
    ? <DepartureCountdown key={String(departing)} label={countdown} departing={departing} />
    : departedLabel && <Text fontSize={12} color={scheme.onSurfaceVariant}>{departedLabel}</Text>;
  const departureDelay = !connection.boarded && minutes >= 0 ? legDelayState(first) : undefined;
  const delayAtArrival = legDelayState(last, true);
  const arrivalDelay =
    delayAtArrival &&
    departureDelay &&
    delayAtArrival.minutes === departureDelay.minutes &&
    delayAtArrival.estimated === departureDelay.estimated
      ? undefined
      : delayAtArrival;
  const planned =
    first && departureDelay && departureDelay.minutes !== 0
      ? scheduledLegTimes(first, boardingDepartureSec(connection)).departure
      : undefined;
  const floor = first && !isTrainLeg(first) ? classifyVehicleModel(first.vehicleModel, first.mode)?.floor : undefined;
  const boardingAccess = floor === 'low' ? s.vehicleInfo.lowFloor : floor === 'partial' ? s.vehicleInfo.partialLowFloor : undefined;
  const firstStop = transit[0]?.fromStop ? formatStopTitle(transit[0].fromStop) : undefined;
  const lastStop = last?.toStop ? formatStopTitle(last.toStop) : undefined;
  const transferSummary = walkOnly ? s.connection.walkLeg : s.connection.transfers(connection.transfers);
  const contextRight = !walkOnly && transfers.length ? [transferSummary, ...transfers].join(' · ')
    : connection.boarded && lastStop
      ? `${transferSummary} · ${s.connection.exitStopLabel(lastStop)}`
      : firstStop ? `${transferSummary} · ${s.connection.fromStopLabel(firstStop)}` : transferSummary;
  const card = (
    <View layout={{ borderWidth: tracked ? 1.5 : 0, overflow: 'hidden' }}
      style={{
        background: scheme.surfaceContainer,
        borderColor: tracked ? scheme.primary : undefined,
        cornerRadius: 24,
        cornerCurve: 'continuous',
      }}>
      <View layout={{ padding: 14, gap: 8 }}>
        <JourneyTimes departure={departure} arrival={connection.arriveAt} duration={connection.durationMin}
          departureDelay={departureDelay} arrivalDelay={arrivalDelay}
          departureLabel={connection.boarded ? s.connection.boardedBadge : walkOnly ? s.leg.walkStep : undefined} />
        {!walkOnly && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 7 }}>
            {departurePill ? <DeparturePill {...departurePill} fallback={departureStatus} /> : departureStatus}
            {risk && <Icon name="warning" size={14} color={risk.level === 'critical' ? scheme.error : scheme.warning} />}
            {longWalk && <Icon name="directions-walk" size={14} color={scheme.warning} />}
            <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>{transferSummary}</Text>
          </View>
        )}
        <JourneyStrip connection={connection} insights={insights} compact />
        {notice && <Text fontSize={12} fontWeight="semibold" color={noticeColor}>{notice.text}</Text>}
        <Pressable label={[departure, connection.arriveAt, s.common.durMin(connection.durationMin), contextRight,
          countdown ?? departedLabel, boardingAccess, delayDescription(s, departureDelay), delayDescription(s, arrivalDelay),
          planned != null && s.connection.plannedShort(secondsToTimeString(planned)),
          risk && s.connection.riskyTransferA11y(risk.stopName, risk.slackMin),
          longWalk && s.connection.longWalkA11y(insights.destinationWalkMin),
          notice?.text].filter(Boolean).join(', ')}
          haptic="light" onPress={onPress} onPreview={onPreview}
          layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }} />
      </View>
      {alternatives && alternatives.length > 0 && onSelect && (
        <View layout={{ paddingHorizontal: 12, paddingBottom: 10, gap: 6 }}>
          <Pressable label={`${s.connection.variantAlternativeHeading}, ${alternatives.length}`}
            onPress={() => setVariantsOpen((open) => !open)} selected={variantsOpen} haptic="selection"
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, minHeight: 44 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: 13 }}>
            <Icon name="route" size={18} color={scheme.primary} />
            <Text fontSize={13.5} fontWeight="semibold" layout={{ flex: 1, minWidth: 0 }}
              color={scheme.onSurface}>{s.connection.variantAlternativeHeading}</Text>
            <Text fontSize={13} fontWeight="semibold" color={scheme.onSurfaceVariant}>{String(alternatives.length)}</Text>
            <DisclosureIcon expanded={variantsOpen} color={scheme.onSurfaceVariant} />
          </Pressable>
          {variantsOpen && <ConnectionVariants options={alternatives} onSelect={onSelect} compact />}
        </View>
      )}
    </View>
  );
  return sharedId ? <SharedElement id={sharedId}>{card}</SharedElement> : card;
}

export function ConnectionVariants({ options, selectedId, onSelect, compact = false }: {
  options: ConnectionGroupOption[];
  selectedId?: string;
  onSelect: (connection: Connection) => void;
  compact?: boolean;
}) {
  const s = useStrings();
  return (
    <View layout={{ gap: 6 }}>
      {!compact && (
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingBottom: 2 }}>
          <Text fontSize={15} fontWeight="semibold" layout={{ flex: 1, minWidth: 0 }}
            color={scheme.onSurface}>{s.connection.variantSwitcherA11y}</Text>
          <Text fontSize={12} fontWeight="medium" color={scheme.onSurfaceVariant}>{s.ios.arrival}</Text>
        </View>
      )}
      {options.map(({ connection, continuationLegs, firstTransferStop, minSlackSec, safety, savedMin }) => {
        const selected = selectedId !== undefined && normalizeConnectionId(connection.id) === normalizeConnectionId(selectedId);
        const transfers = connection.transfers === 0 ? s.connection.variantDirect : s.connection.transfers(connection.transfers);
        const via = firstTransferStop ? formatStopTitle(firstTransferStop) : undefined;
        const slack = minSlackSec == null ? undefined : s.connection.variantSlackShort(Math.floor(minSlackSec / 60));
        const faster = savedMin > 0 ? s.connection.variantFasterBy(savedMin) : undefined;
        const risky = safety === 'critical' || safety === 'tight';
        const riskColor = safety === 'critical' ? scheme.error : scheme.warning;
        const meta = [transfers, via, slack, faster].filter(Boolean).join(', ');
        const visibleLegs = compact ? continuationLegs.slice(0, 2) : continuationLegs;
        const hiddenLines = continuationLegs.length - visibleLegs.length;
        return (
          <Pressable key={connection.id} onPress={() => onSelect(connection)} selected={selected} haptic="selection"
            label={s.connection.variantOptionSelectedA11y(meta, connection.arriveAt, s.common.durMin(connection.durationMin))}
            layout={{ flexDirection: 'row', alignItems: 'flex-start', borderWidth: 1, paddingHorizontal: 11,
              paddingVertical: compact ? 9 : 11, minHeight: 54, gap: 10 }}
            style={{ background: selected || compact ? scheme.surfaceContainerHigh : scheme.surfaceContainer,
              borderColor: selected ? scheme.primary : 'transparent', cornerRadius: 16, cornerCurve: 'continuous' }}>
            {!compact && (
              <View layout={{ width: 20, height: 20, alignItems: 'center', justifyContent: 'center', marginTop: 1,
                borderWidth: selected ? 0 : 1, flexShrink: 0 }}
                style={{ background: selected ? scheme.primary : undefined, borderColor: scheme.outline, cornerRadius: shape.full }}>
                {selected && <Icon name="check" size={15} color={scheme.onPrimary} />}
              </View>
            )}
            <View layout={{ flex: 1, minWidth: 0, gap: 5 }}>
              <Text fontSize={14} numberOfLines={2} fontWeight="semibold" color={scheme.onSurface}>{via ?? transfers}</Text>
              {visibleLegs.length > 0 && (
                <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
                  {visibleLegs.map((leg) => <RouteLineBadge key={leg.id} leg={leg} compact />)}
                  {hiddenLines > 0 && (
                    <Text fontSize={12} fontWeight="semibold" color={scheme.onSurfaceVariant}>{`+${hiddenLines}`}</Text>
                  )}
                </View>
              )}
              {slack && (
                <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                  {risky && <Icon name="warning" size={14} color={riskColor} />}
                  <Text fontSize={12} color={risky ? riskColor : scheme.onSurfaceVariant}
                    layout={{ flexShrink: 1 }}>{slack}</Text>
                </View>
              )}
            </View>
            <View layout={{ alignItems: 'flex-end', gap: 2, maxWidth: '40%' }}>
              <Text fontSize={19} fontWeight="bold" numberOfLines={1}
                color={selected ? scheme.primary : scheme.onSurface}>{connection.arriveAt}</Text>
              <Text fontSize={12} color={scheme.onSurfaceVariant}>{s.common.durMin(connection.durationMin)}</Text>
              {faster && <Text fontSize={11.5} fontWeight="medium" textAlign="end"
                color={risky ? scheme.onSurfaceVariant : scheme.success}>{faster}</Text>}
            </View>
            {compact && <Icon name="chevron-right" color={scheme.onSurfaceVariant} size={17} />}
          </Pressable>
        );
      })}
    </View>
  );
}

function normalizeHexForAlpha(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return undefined;
}

export function primaryLineAmbientColor(connection: Connection, cityId?: string): string | undefined {
  const firstTransit = connection.legs.find((leg) => leg.mode !== 'walk' && leg.mode !== 'bike')
    ?? connection.legs.find((leg) => leg.mode !== 'walk');
  if (!firstTransit) return undefined;
  const legCity = firstTransit.cityId ?? cityId;
  const identity = resolveLineBadgeIdentity({
    mode: firstTransit.mode,
    line: railBadgeLine(firstTransit),
    railColorOverride: firstTransit.railColor,
    bikeColorOverride: firstTransit.bikeSystemColor,
    railAgencyOverride: inferRailAgency(firstTransit, legCity),
    compact: true,
    cityId: legCity,
  });
  return normalizeHexForAlpha(identity.bg);
}

export type ConnectionSummaryParallaxRefs = {
  header?: RefObject<ViewRef | null>;
  meta?: RefObject<ViewRef | null>;
  strip?: RefObject<ViewRef | null>;
};

export function ConnectionSummary({
  connection,
  compact = false,
  sharedId,
  now,
  ambientColor,
  suppressPop = false,
  parallaxRefs,
}: {
  connection: Connection;
  compact?: boolean;
  sharedId?: string;
  now?: number;
  ambientColor?: string;
  suppressPop?: boolean;
  parallaxRefs?: ConnectionSummaryParallaxRefs;
}) {
  const insights = useInsights(connection);
  const s = useStrings();
  const clockNow = useSyncExternalStore(
    now === undefined ? subscribeDepartureClock : subscribeWhenHidden,
    departureClock,
  );
  const vehicles = connection.legs.filter((leg) => leg.mode !== 'walk');
  const first = vehicles[0];
  const last = vehicles.at(-1);
  const departure = connection.boarded || !first ? connection.departAt : secondsToTimeString(boardingDepartureSec(connection));
  const { departing, countdown, departedLabel } = departureCountdownState(
    connection,
    now ?? clockNow,
    180,
    s,
  );
  const transfers = vehicles.length ? s.connection.transfers(connection.transfers) : s.connection.walkAll;
  const departureDelay = connection.boarded ? undefined : legDelayState(first);
  const delayAtArrival = legDelayState(last, true);
  const arrivalDelay =
    delayAtArrival &&
    departureDelay &&
    delayAtArrival.minutes === departureDelay.minutes &&
    delayAtArrival.estimated === departureDelay.estimated
      ? undefined
      : delayAtArrival;
  const fromLabel = formatStopTitle(connection.boarded ? connection.fromTitle : first?.fromStop ?? connection.fromTitle);
  const toLabel = formatStopTitle(connection.toTitle);
  const bodyPop = useValuePop(suppressPop ? 'static' : `${connection.id}:${departure}:${connection.arriveAt}`, 'y', 1);
  const washBase = normalizeHexForAlpha(ambientColor);
  const summary = (
    <View
      layout={{ overflow: 'hidden' }}
      style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
      {washBase && (
        <View isUserInteractionEnabled={false}
          layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: 112 }}
          style={{
            background: {
              type: 'linear-gradient',
              colors: [`${washBase}28`, `${washBase}0D`, '#00000000'],
              start: { x: 0.08, y: 0 },
              end: { x: 0.55, y: 1 },
            },
          }} />
      )}
      <View ref={bodyPop} layout={{ padding: 16, gap: 8 }}>
        <View ref={parallaxRefs?.header}>
          <JourneyTimes large departure={departure} arrival={connection.arriveAt} duration={connection.durationMin}
            departureDelay={departureDelay} arrivalDelay={arrivalDelay}
            departureLabel={connection.boarded ? s.connection.boardedBadge : undefined} />
        </View>
        <View ref={parallaxRefs?.meta} layout={{ gap: 8 }}>
          <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
            {countdown ? (
              <DepartureCountdown key={String(departing)} label={countdown} departing={departing} />
            ) : departedLabel ? (
              <Text fontSize={12.5} color={scheme.onSurfaceVariant}>{departedLabel}</Text>
            ) : null}
            <Text fontSize={13} color={scheme.onSurfaceVariant}>{transfers}</Text>
          </View>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Text fontSize={13} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurfaceVariant}>
              {fromLabel}
            </Text>
            <Icon name="arrow-forward" size={14} color={scheme.onSurfaceVariant} />
            <Text fontSize={13} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurfaceVariant}>
              {toLabel}
            </Text>
          </View>
        </View>
        {!compact && (
          <View ref={parallaxRefs?.strip}>
            <JourneyStrip connection={connection} insights={insights} />
          </View>
        )}
      </View>
    </View>
  );
  return sharedId ? <SharedElement id={sharedId}>{summary}</SharedElement> : summary;
}

const LEG_TIME_WIDTH = 64;
const LEG_AXIS_WIDTH = 26;
const LEG_COLUMN_GAP = 10;
const LEG_INSET = 12;
// Parzysta szerokość osi i linii daje całkowity offset X bez przesunięcia o 1 px w Yoga.
const LEG_STEM_WIDTH = 4;
const LEG_STEM_LEFT = (LEG_AXIS_WIDTH - LEG_STEM_WIDTH) / 2;
const LEG_STEM_OVERLAP = 1;

function StageNavigationButton({ label, onPress }: { label: string; onPress: () => void }) {
  const s = useStrings();
  return (
    <Pressable label={label} haptic="medium" onPress={onPress}
      layout={{ minHeight: 44, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center',
        justifyContent: 'center', gap: 8 }}
      style={{ background: scheme.primaryContainer, cornerRadius: 13, cornerCurve: 'continuous' }}>
      <Icon name="navigation" size={16} color={scheme.onPrimaryContainer} />
      <Text fontSize={13.5} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.bike.navButton}</Text>
    </Pressable>
  );
}

function MetroEntranceCard({
  kind,
  entrance,
  metroLeg,
  cityId,
}: {
  kind: 'entrance' | 'exit';
  entrance: MetroEntranceRef;
  metroLeg?: Pick<Leg, 'mode' | 'line' | 'routeId' | 'railAgency' | 'railLine' | 'trainNumber' | 'railColor' | 'bikeSystemColor'>;
  cityId?: string;
}) {
  const s = useStrings();
  const badgeLeg = metroLeg ?? { mode: 'subway' as const };
  const identity = resolveLineBadgeIdentity({
    mode: badgeLeg.mode,
    line: badgeLeg.line,
    compact: true,
    cityId,
  });
  const stroke = resolveRailStrokeColor(identity.bg, scheme.surfaceContainer);
  const label = formatMetroEntranceLabel(s, kind, entrance);

  if (!entrance.hint) {
    return (
      <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        <View layout={{ paddingHorizontal: 8, paddingVertical: 3 }}
          style={{ background: identity.bg, cornerRadius: 8 }}>
          <Text fontSize={11.5} lineHeight={15} fontWeight="bold" color={identity.fg}>{label}</Text>
        </View>
      </View>
    );
  }

  return (
    <View layout={{ flexDirection: 'row', gap: 10, padding: 12 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: 18, cornerCurve: 'continuous' }}>
      <View layout={{ width: 3, alignSelf: 'stretch' }}
        style={{ background: stroke, cornerRadius: 2 }} />
      <View layout={{ flex: 1, minWidth: 0, gap: 6 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {badgeLeg.line ? (
            <RouteLineBadge leg={badgeLeg} compact cityId={cityId} />
          ) : (
            <Icon name="subway" size={16} color={stroke} />
          )}
          <Text fontSize={13.5} lineHeight={18} fontWeight="bold" color={scheme.onSurface}
            layout={{ flex: 1, minWidth: 0 }}>
            {label}
          </Text>
        </View>
        <Text fontSize={13} lineHeight={19} color={scheme.onSurfaceVariant}>{entrance.hint}</Text>
      </View>
    </View>
  );
}

export function LegCard({ leg, legs, index, children, onHeaderPress, onStartBikeNav, onStartWalkNav }: {
  leg: Leg; legs: Leg[]; index: number; children?: ReactNode; onHeaderPress?: () => void; onStartBikeNav?: () => void; onStartWalkNav?: () => void;
}) {
  const s = useStrings();
  const city = useActiveCityId();
  const walking = leg.mode === 'walk';
  const bike = leg.mode === 'bike';
  const subway = leg.mode === 'subway';
  const hasPrevious = index > 0;
  const hasNext = index + 1 < legs.length;
  const prevLeg = hasPrevious ? legs[index - 1] : undefined;
  const nextLeg = hasNext ? legs[index + 1] : undefined;
  const connector = scheme.outline;
  const speed = useWalkSpeedMps();
  const legCity = leg.cityId ?? city;
  const agency = inferRailAgency(leg, legCity);
  const badgeIdentity = resolveLineBadgeIdentity({
    mode: leg.mode,
    line: railBadgeLine(leg),
    cityId: legCity,
    railColorOverride: leg.railColor,
    bikeColorOverride: leg.bikeSystemColor,
    railAgencyOverride: agency,
  });
  const line = walking ? scheme.outline : resolveRailStrokeColor(badgeIdentity.bg, scheme.surfaceContainer);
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
  const firstTrain = train && !legs.slice(0, index).some(isTrainLeg);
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
  const navigation = useKilometrNavigation();
  const [liveDetail, setLiveDetail] = useState<{ text: string; minutes?: number }>();
  const hintCity = walking || bike ? '' : leg.cityId ?? city;
  const stopHint = useStopHint(hintCity, leg.platformCode, leg.fromStopId, leg.fromStop, leg.mode);
  const hub3d = useMemo(
    () =>
      walking || bike
        ? null
        : findHub3DForStop(hintCity, {
            stopCode: leg.platformCode,
            stopId: leg.fromStopId,
            stopName: leg.fromStop,
            lat: leg.fromLat,
            lon: leg.fromLon,
            mode: leg.mode,
          }),
    [bike, hintCity, leg.fromLat, leg.fromLon, leg.fromStop, leg.fromStopId, leg.mode, leg.platformCode, walking],
  );
  useEffect(() => {
    if (walking || bike) return;
    const refresh = () => {
      const matched = leg.tripId ? liveTracker.findVehicleByTripId(leg.tripId, leg.line, 120_000) : undefined;
      setLiveModel(matched?.model);
      setVehicle(matched);
      if (leg.live || matched) {
        const delay = matched?.delaySec ?? leg.delaySec;
        const minutes = delay != null && Number.isFinite(delay) ? Math.round(delay / 60) : undefined;
        const place = matched?.currentStopName ?? matched?.nextStopName ?? leg.liveNextStop;
        const age = matched ? Math.max(0, Math.round((Date.now() - matched.updatedAt) / 1000)) : undefined;
        const text = [
          minutes === 0 ? s.routeDetails.onTime : undefined,
          place ? formatStopTitle(place) : undefined,
          age !== undefined ? s.leg.liveAgeShort(age) : undefined,
        ].filter(Boolean).join(' · ');
        setLiveDetail({ text, minutes });
      } else setLiveDetail(undefined);
    };
    refresh();
    return liveTracker.subscribe(refresh);
  }, [bike, leg, s, walking]);
  const onboardActive = !walking && !bike && getOnboardEstimate()?.legId === leg.id;
  const livePositionActive = !walking && !bike && (expanded || leg.live || vehicle != null || onboardActive);
  const position = useLegLivePosition({
    leg,
    stops,
    start,
    end,
    vehicle,
    active: livePositionActive,
    useGps: expanded || onboardActive,
  });
  const departurePassed = position != null && start <= position.passedStopIndex;
  const legCompleted = position != null && (position.passedStopIndex >= end || position.atStopIndex === end);
  const isInTransitOnLeg = position != null && departurePassed && !legCompleted && position.marker != null;
  const departureSpineColor = departurePassed ? scheme.outlineVariant : line;
  const arrivalTopSpineColor = legCompleted || isEdgePassed(position, end - 1) ? scheme.outlineVariant : line;
  const estimatedDelay = leg.delayConfidence === 'estimated' && !leg.live && liveDetail?.minutes === undefined;
  const delayMin = liveDetail?.minutes ?? (estimatedDelay && leg.delaySec != null && Number.isFinite(leg.delaySec)
    ? Math.round(leg.delaySec / 60) : liveDelay(leg));
  const arrivalDelayState = legDelayState(leg, true);
  const arrivalDelayMin = arrivalDelayState?.minutes;
  const arrivalDelayEstimated = Boolean(arrivalDelayState?.estimated);
  const scheduledDepart = delayMin && leg.scheduledDepartureSec !== undefined
    ? secondsToTimeString(leg.scheduledDepartureSec) : undefined;
  const hasLiveOrEstimated = Boolean(leg.live || liveDetail?.minutes !== undefined || estimatedDelay);
  const rawTypicalMin =
    !hasLiveOrEstimated && leg.typicalDelaySec != null && Number.isFinite(leg.typicalDelaySec)
      ? Math.round(leg.typicalDelaySec / 60)
      : 0;
  const typicalDelayMin =
    (leg.delayConfidence === 'historical' && rawTypicalMin >= 2) ||
    (train && (leg.typicalDelaySec ?? 0) >= 120 && rawTypicalMin >= 2)
      ? rawTypicalMin
      : undefined;
  const nextTransit = !walking && !bike
    ? legs.slice(index + 1).find((next) => next.mode !== 'walk' && next.mode !== 'bike')
    : undefined;
  let transferGap = nextTransit
    ? timeStringToSeconds(nextTransit.departAt) - timeStringToSeconds(leg.arriveAt)
    : Infinity;
  if (transferGap < -43200) transferGap += 86400;
  const p90DelaySec = leg.p90DelaySec != null && Number.isFinite(leg.p90DelaySec) ? leg.p90DelaySec : 0;
  const recommendedBufferSec =
    leg.recommendedTransferBufferSec != null && leg.recommendedTransferBufferSec >= 240
      ? leg.recommendedTransferBufferSec
      : p90DelaySec >= 180
        ? p90DelaySec + 60
        : 0;
  const tightTransferText =
    nextTransit && leg.line && recommendedBufferSec > 0 && transferGap >= 0 && transferGap < recommendedBufferSec
      ? s.routeDetails.tightTransferByHistory(
          leg.line,
          Math.max(1, Math.round((p90DelaySec || recommendedBufferSec) / 60)),
        )
      : undefined;
  if (walking) {
    const sameStop = leg.fromStop.trim().toLowerCase() === leg.toStop.trim().toLowerCase();
    const headline = leg.walkM && leg.walkM > 0 ? `${s.leg.walkStep} · ${Math.round(leg.walkM)} m` : s.leg.walkStep;
    const targetStop = formatStopTitle(sameStop ? leg.fromStop : leg.toStop);
    const hasWalkEntrance = Boolean(leg.fromEntrance || leg.toEntrance);
    const exitMetroLeg = prevLeg?.mode === 'subway' ? prevLeg : undefined;
    const entryMetroLeg = nextLeg?.mode === 'subway' ? nextLeg : undefined;
    const alignWalkTop = Boolean(onStartWalkNav);
    return (
      <View layout={{ paddingHorizontal: LEG_INSET }}>
        <View layout={{ flexDirection: 'row', gap: LEG_COLUMN_GAP, minHeight: 56 }}>
          <View layout={{
            width: LEG_TIME_WIDTH,
            justifyContent: alignWalkTop ? 'flex-start' : 'center',
            alignItems: 'flex-end',
            paddingTop: alignWalkTop ? 11 : 0,
          }}>
            <Text fontSize={12} fontWeight="semibold" numberOfLines={1} color={scheme.onSurfaceVariant}>{s.common.durMin(legDurationMin(leg))}</Text>
          </View>
          <View layout={{
            width: LEG_AXIS_WIDTH,
            alignItems: 'center',
            justifyContent: alignWalkTop ? 'flex-start' : 'center',
          }}>
            {hasPrevious && (
              <View layout={alignWalkTop
                ? { position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, height: 19 + LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }
                : { position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, bottom: '50%', width: LEG_STEM_WIDTH }}
                style={{ background: connector }} />
            )}
            {hasNext && (
              <View layout={alignWalkTop
                ? { position: 'absolute', left: LEG_STEM_LEFT, top: 19, bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }
                : { position: 'absolute', left: LEG_STEM_LEFT, top: '50%', bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
                style={{ background: connector }} />
            )}
            <View layout={{ width: 26, height: 26, alignItems: 'center', justifyContent: 'center', marginTop: alignWalkTop ? 6 : 0 }}
              style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
              <Icon name="directions-walk" size={14} color={scheme.onSurfaceVariant} />
            </View>
          </View>
          <View layout={{ flex: 1, minWidth: 0, paddingVertical: 6, justifyContent: 'center', gap: hasWalkEntrance ? 8 : 0 }}>
            <View layout={onStartWalkNav ? { gap: 10, padding: 12 } : { gap: 2 }}
              style={onStartWalkNav ? { background: scheme.surfaceContainer, cornerRadius: 18, cornerCurve: 'continuous' } : undefined}>
              <View layout={{ gap: 2 }}>
                <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{headline}</Text>
                <Text fontSize={13} color={scheme.onSurfaceVariant}>{targetStop}</Text>
              </View>
              {onStartWalkNav && (
                <StageNavigationButton label={s.bike.navWalkButtonA11y(targetStop)} onPress={onStartWalkNav} />
              )}
            </View>
            {leg.fromEntrance && (
              <MetroEntranceCard
                kind="exit"
                entrance={leg.fromEntrance}
                metroLeg={exitMetroLeg}
                cityId={exitMetroLeg?.cityId ?? legCity}
              />
            )}
            {leg.toEntrance && (
              <MetroEntranceCard
                kind="entrance"
                entrance={leg.toEntrance}
                metroLeg={entryMetroLeg}
                cityId={entryMetroLeg?.cityId ?? legCity}
              />
            )}
          </View>
        </View>
      </View>
    );
  }
  const railDepartureSign = !bike && train
    ? parseRailPlatformTrack(leg.platformCode, leg.trackCode)
    : null;
  const boardingStop = stops[start];
  const departureStop = describeRequestStop(leg.fromStop,
    boardingStop?.stopId === leg.fromStopId ? boardingStop?.requestStop : undefined);
  const platform = bike
    ? (leg.bikeAvailable != null ? s.bike.bikesAvailable(leg.bikeAvailable) : undefined)
    : railDepartureSign
      ? undefined
      : (formatPlatformLabel(s, leg.platformCode, leg.mode, leg.fromStop, leg.trackCode) ?? undefined);
  const hasStopLocation = Boolean(stopHint || hub3d);
  const showFromEntrance = Boolean(
    leg.fromEntrance && (!prevLeg || prevLeg.mode !== 'walk' || !prevLeg.toEntrance),
  );
  const showToEntrance = Boolean(
    leg.toEntrance && (!nextLeg || nextLeg.mode !== 'walk' || !nextLeg.fromEntrance),
  );
  const specs = bike ? null : classifyVehicleModel(liveModel ?? leg.vehicleModel, leg.mode);
  const specParts = [
    specs?.model,
    specs?.floor === 'low' ? s.vehicleInfo.lowFloor : specs?.floor === 'partial' ? s.vehicleInfo.partialLowFloor
      : specs?.floor === 'high' ? s.vehicleInfo.highFloor : undefined,
    specs?.ac === 'yes' ? s.vehicleInfo.ac : specs?.ac === 'no' ? s.vehicleInfo.noAc : undefined,
  ].filter(Boolean).join(' · ');
  const displayDirection = formatStopTitle(train ? railDirectionLabel(leg) || leg.toStop : leg.direction || leg.toStop);
  const carrier = train ? railAgencyFullName(agency) : undefined;
  const bikeDetails = [
    leg.walkM && leg.walkM > 0 ? formatDistance(leg.walkM) : undefined,
    bike ? platform : undefined,
  ].filter(Boolean).join(' · ');
  const bikeDropoffBadge = bike
    ? (leg.bikeFreeRacks != null && leg.bikeFreeRacks > 0
      ? s.bike.freeRacks(leg.bikeFreeRacks)
      : s.bike.returnZone)
    : undefined;
  const lineHeader = (
    <>
      <RouteLineBadge leg={leg} compact cityId={legCity} />
      <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text fontSize={15} lineHeight={20} fontWeight="bold" numberOfLines={train ? 2 : 1}
          color={scheme.onSurface}>{displayDirection}</Text>
        {carrier && <Text fontSize={12} numberOfLines={1} color={scheme.onSurfaceVariant}>{carrier}</Text>}
      </View>
      {onHeaderPress && <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />}
    </>
  );
  return (
    <View layout={{ paddingHorizontal: LEG_INSET }}>
      <View layout={{ flexDirection: 'row', gap: LEG_COLUMN_GAP }}>
        <View layout={{ width: LEG_TIME_WIDTH, alignItems: 'flex-end', gap: 2, paddingTop: 14 }}>
          <Text fontSize={15.5} lineHeight={20} fontWeight="bold" color={scheme.onSurface}>
            {estimatedDelay && delayMin ? `~${leg.departAt}` : leg.departAt}
          </Text>
          {delayMin ? <DelayPill minutes={delayMin} estimated={estimatedDelay} /> : null}
          {scheduledDepart && scheduledDepart !== leg.departAt && (
            <Text fontSize={11} color={scheme.onSurfaceVariant}>{scheduledDepart}</Text>
          )}
        </View>
        <View layout={{ width: LEG_AXIS_WIDTH, alignItems: 'center' }}>
          {hasPrevious && (
            <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, height: 24 + LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
              style={{ background: connector }} />
          )}
          <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: 24, bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
            style={{ background: departureSpineColor }} />
          <View layout={{ width: 12, height: 12, borderWidth: 2.5, marginTop: 18, marginBottom: 16 }}
            style={{ borderColor: departurePassed ? scheme.outline : line, cornerRadius: shape.full, background: scheme.surface }} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 6, paddingTop: 14, paddingBottom: 12 }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <Text fontSize={16.5} lineHeight={21} fontWeight="bold" color={scheme.onSurface} layout={{ flexShrink: 1 }}>
              {formatStopTitle(departureStop.name)}
            </Text>
            {departureStop.onRequest && <RequestStopBadge />}
            {platform && !bike && !hasStopLocation && (
              <View layout={{ paddingHorizontal: 7, paddingVertical: 2 }}
                style={{ background: subway ? badgeIdentity.bg : scheme.secondaryContainer, cornerRadius: 8 }}>
                <Text fontSize={11.5} lineHeight={15} fontWeight="bold" color={subway ? badgeIdentity.fg : scheme.onSecondaryContainer}>{platform}</Text>
              </View>
            )}
          </View>
          {railDepartureSign && (
            <RailPlatformSign
              platform={railDepartureSign.platform}
              track={railDepartureSign.track}
            />
          )}
          {showFromEntrance && leg.fromEntrance && (
            <MetroEntranceCard
              kind="entrance"
              entrance={leg.fromEntrance}
              metroLeg={subway ? leg : undefined}
              cityId={legCity}
            />
          )}
          {hasStopLocation && (
            <View layout={{ gap: 8, padding: 12 }}
              style={{ background: scheme.surfaceContainer, cornerRadius: 18, cornerCurve: 'continuous' }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Icon name="location-on" size={18} color={subway ? line : scheme.primary} />
                <Text fontSize={13.5} lineHeight={18} fontWeight="bold" color={scheme.onSurface}
                  layout={{ flex: 1, minWidth: 0 }}>
                  {platform || s.hub3d.stopLocation}
                </Text>
              </View>
              {(stopHint || hub3d?.t) && (
                <Text fontSize={13} lineHeight={19} color={scheme.onSurfaceVariant}>{stopHint || hub3d?.t}</Text>
              )}
              {hub3d && (
                <Pressable
                  label={s.hub3d.openA11y(formatStopTitle(departureStop.name))}
                  haptic="light"
                  onPress={() =>
                    navigation.push('StopHub3D', {
                      cityId: hintCity,
                      hubKey: hub3d.k,
                      stopCode: leg.platformCode,
                      stopId: leg.fromStopId,
                      stopName: leg.fromStop,
                      stopLat: leg.fromLat,
                      stopLon: leg.fromLon,
                      stopHint: stopHint ?? undefined,
                      platformLabel: platform,
                      line: leg.line,
                      mode: leg.mode,
                      tripId: leg.tripId,
                      departureDir:
                        resolveStopDepartureDir(leg.geometry, leg.fromLat, leg.fromLon) ?? undefined,
                    })
                  }
                  layout={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10 }}
                  style={{ background: scheme.surfaceContainerHighest, cornerRadius: 12, cornerCurve: 'continuous' }}
                >
                  <Icon name="view-in-ar" size={17} color={scheme.primary} />
                  <Text fontSize={13} fontWeight="bold" color={scheme.onSurface} layout={{ flex: 1, minWidth: 0 }}>
                    {s.hub3d.button}
                  </Text>
                  <Icon name="chevron-right" size={17} color={scheme.onSurfaceVariant} />
                </Pressable>
              )}
            </View>
          )}
          {firstTrain && <StationAmenities leg={leg} boarding />}
        </View>
      </View>
      <View layout={{ flexDirection: 'row', gap: LEG_COLUMN_GAP }}>
        <View layout={{ width: LEG_TIME_WIDTH, alignItems: 'flex-end', paddingTop: 6 }}>
          <Text fontSize={11.5} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.common.durMin(legDurationMin(leg))}</Text>
        </View>
        <View layout={{ width: LEG_AXIS_WIDTH, alignItems: 'center', justifyContent: 'center' }}>
          {!expanded && isInTransitOnLeg ? (
            <>
              <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, bottom: '50%', width: LEG_STEM_WIDTH }}
                style={{ background: scheme.outlineVariant }} />
              <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: '50%', bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
                style={{ background: line }} />
              <View layout={{ width: 22, height: 22, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: badgeIdentity.bg, cornerRadius: 7 }}>
                <Icon name={modeIcons[leg.mode]} size={13} color={badgeIdentity.fg} />
              </View>
            </>
          ) : (
            <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
              style={{ background: legCompleted || (expanded && departurePassed) ? scheme.outlineVariant : line }} />
          )}
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 6, paddingBottom: 10 }}>
          {bike ? (
            <View layout={{ gap: 10, padding: 12 }}
              style={{ background: scheme.surfaceContainer, cornerRadius: 18, cornerCurve: 'continuous' }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <RouteLineBadge leg={{ ...leg, line: undefined }} compact />
                <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text fontSize={15} lineHeight={20} fontWeight="bold" color={scheme.onSurface}>
                    {leg.bikeSystemName || leg.line || s.bike.modeLabel}
                  </Text>
                  {!!bikeDetails && <Text fontSize={12.5} color={scheme.onSurfaceVariant}>{bikeDetails}</Text>}
                </View>
              </View>
              {onStartBikeNav && (
                <StageNavigationButton label={s.bike.navButtonA11y(formatStopTitle(leg.toStop))} onPress={onStartBikeNav} />
              )}
            </View>
          ) : onHeaderPress ? (
            <Pressable label={`${s.lineTimetable.line(leg.line ?? '')}, ${displayDirection}`}
              onPress={onHeaderPress} layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingVertical: 4 }}>
              {lineHeader}
            </Pressable>
          ) : (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36 }}>
              {lineHeader}
            </View>
          )}
          {typicalDelayMin !== undefined && (
            <Text fontSize={12.5} lineHeight={17} fontWeight="medium"
              color={typicalDelayMin >= 4 ? scheme.warning : scheme.onSurfaceVariant}>
              {s.routeDetails.typicalDelay(typicalDelayMin)}
            </Text>
          )}
          {specParts ? (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Icon name={modeIcons[leg.mode]} size={14} color={scheme.onSurfaceVariant} />
              <Text fontSize={12.5} lineHeight={17} numberOfLines={2} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>
                {specParts}
              </Text>
            </View>
          ) : null}
          {train && <TrainAmenities leg={leg} agency={agency} specs={specs} />}
          {children}
          {!!liveDetail?.text && (
            <Text fontSize={12.5} lineHeight={17} fontWeight="medium" color={scheme.onSurfaceVariant}>
              {liveDetail.text}
            </Text>
          )}
          {expandable ? (
            <Pressable label={label} selected={expanded} haptic="selection" onPress={() => {
              if (!expanded && !hasIntermediate) fetchStops();
              setExpanded(!expanded);
            }} layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 }}>
              <Text fontSize={13} fontWeight="semibold" color={scheme.onSurfaceVariant}>{label}</Text>
              <DisclosureIcon expanded={expanded} size={18} color={scheme.onSurfaceVariant} />
            </Pressable>
          ) : bike ? null : (
            <Text fontSize={12.5} layout={{ paddingVertical: 4 }} color={scheme.onSurfaceVariant}>
              {count ? label : train ? s.leg.noIntermediateStations : s.leg.noIntermediateStops}
            </Text>
          )}
        </View>
      </View>
      {expanded && <StopTray leg={leg} line={line} badgeBg={badgeIdentity.bg} badgeFg={badgeIdentity.fg}
        stops={stops} start={start} end={end} position={position}
        entryColor={departureSpineColor} failed={failed} loading={loading} retry={fetchStops} />}
      <View layout={{ flexDirection: 'row', gap: LEG_COLUMN_GAP }}>
        <View layout={{ width: LEG_TIME_WIDTH, alignItems: 'flex-end', gap: 2 }}>
          <Text fontSize={15.5} lineHeight={20} fontWeight="bold" color={scheme.onSurface}>
            {arrivalDelayEstimated && arrivalDelayMin ? `~${leg.arriveAt}` : leg.arriveAt}
          </Text>
          {arrivalDelayMin && (arrivalDelayMin !== delayMin || arrivalDelayEstimated !== estimatedDelay)
            ? <DelayPill minutes={arrivalDelayMin} estimated={arrivalDelayEstimated} />
            : null}
        </View>
        <View layout={{ width: LEG_AXIS_WIDTH, alignItems: 'center' }}>
          <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, height: 10 + LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
            style={{ background: arrivalTopSpineColor }} />
          {hasNext && (
            <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: 10, bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
              style={{ background: connector }} />
          )}
          <View layout={{ width: 12, height: 12, marginTop: 4, marginBottom: hasNext ? 12 : 0 }}
            style={{ background: legCompleted ? scheme.outline : line, cornerRadius: shape.full }} />
        </View>
        <View layout={{ flex: 1, gap: 6, paddingBottom: 12 }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <Text fontSize={16.5} lineHeight={21} fontWeight="bold" color={scheme.onSurface} layout={{ flexShrink: 1 }}>
              {formatStopTitle(leg.toStop)}
            </Text>
            {bikeDropoffBadge && (
              <View layout={{ paddingHorizontal: 7, paddingVertical: 2 }}
                style={{ background: scheme.secondaryContainer, cornerRadius: 8 }}>
                <Text fontSize={11.5} lineHeight={15} fontWeight="bold" color={scheme.onSecondaryContainer}>
                  {bikeDropoffBadge}
                </Text>
              </View>
            )}
          </View>
          {showToEntrance && leg.toEntrance && (
            <MetroEntranceCard
              kind="exit"
              entrance={leg.toEntrance}
              metroLeg={subway ? leg : undefined}
              cityId={legCity}
            />
          )}
          {train && <TrainArrival leg={leg} stops={stops} />}
          {tightTransferText && (
            <Text fontSize={12.5} lineHeight={17} fontWeight="semibold" color={scheme.warning}>
              {tightTransferText}
            </Text>
          )}
          {!bike && shouldShowStationAmenities(legs, index, speed) && <StationAmenities leg={leg} />}
        </View>
      </View>
    </View>
  );
}

function isEdgePassed(position: LiveStopPosition | null, fromIdx: number): boolean {
  if (!position) return false;
  if (position.atStopIndex != null) return fromIdx < position.atStopIndex;
  return fromIdx < position.passedStopIndex;
}

function useLegLivePosition({
  leg,
  stops,
  start,
  end,
  vehicle,
  active,
  useGps,
}: {
  leg: Leg;
  stops: LegStop[];
  start: number;
  end: number;
  vehicle: ReturnType<typeof liveTracker.findVehicleByTripId>;
  active: boolean;
  useGps: boolean;
}): LiveStopPosition | null {
  const { location: userLocation } = useCurrentLocation(useGps, false);
  const [now, setNow] = useState(Date.now);
  const [track, setTrack] = useState<TrainTrack | null>(null);
  const train = isTrainLeg(leg);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [active]);

  useEffect(() => {
    if (!active || !train || stops.length < 2) {
      setTrack(null);
      return;
    }
    let mounted = true;
    void ensureTrainTrack(leg, stops, { start, end }).then((nextTrack) => {
      if (mounted) setTrack(nextTrack);
    }).catch(() => undefined);
    return () => { mounted = false; };
  }, [active, train, leg, stops, start, end]);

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

  return useMemo(() => {
    if (!active) return null;
    const pos = locateLiveStopPosition(
      stops,
      leg,
      effectiveVehicle,
      useGps ? userLocation : null,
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
  }, [active, stops, leg, effectiveVehicle, useGps, userLocation, now, track]);
}

function InTransitStopRow({ mode, badgeBg, badgeFg, line }: {
  mode: Leg['mode']; badgeBg: string; badgeFg: string; line: string;
}) {
  return (
    <View layout={{ flexDirection: 'row', gap: LEG_COLUMN_GAP, minHeight: 28 }}>
      <View layout={{ width: LEG_TIME_WIDTH }} />
      <View layout={{ width: LEG_AXIS_WIDTH, alignItems: 'center', justifyContent: 'center' }}>
        <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, bottom: '50%', width: LEG_STEM_WIDTH }}
          style={{ background: scheme.outlineVariant }} />
        <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: '50%', bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
          style={{ background: line }} />
        <View layout={{ width: 22, height: 22, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: badgeBg, cornerRadius: 7 }}>
          <Icon name={modeIcons[mode]} size={13} color={badgeFg} />
        </View>
      </View>
      <View layout={{ flex: 1 }} />
    </View>
  );
}

function StopTray({ leg, line, badgeBg, badgeFg, stops, start, end, position, entryColor, failed, loading, retry }: {
  leg: Leg; line: string; badgeBg: string; badgeFg: string; stops: LegStop[]; start: number; end: number;
  position: LiveStopPosition | null; entryColor: string; failed: boolean; loading: boolean; retry: () => void;
}) {
  const s = useStrings();
  const shift = leg.live || leg.delayConfidence === 'estimated' ? leg.delaySec ?? 0 : 0;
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
  const visibleStops = stops.slice(start + 1, Math.min(end, start + 1 + limit));
  const showTrailingInTransit =
    !loading &&
    limit >= end - start - 1 &&
    position?.marker?.placement === 'between' &&
    position.marker.index === end - 1 &&
    end > start;
  return (
    <View>
      {(loading || failed) && (
        <View layout={{ flexDirection: 'row', gap: LEG_COLUMN_GAP }}>
          <View layout={{ width: LEG_TIME_WIDTH }} />
          <View layout={{ width: LEG_AXIS_WIDTH }}>
            <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
              style={{ background: entryColor }} />
          </View>
          {loading && <Text layout={{ flex: 1, paddingVertical: 10 }} color={scheme.onSurfaceVariant}>{s.share.loading}</Text>}
          {failed && <Pressable label={s.common.retry} onPress={retry} layout={{ flex: 1, minHeight: 44, justifyContent: 'center' }}>
            <Text color={scheme.primary}>{s.common.retry}</Text>
          </Pressable>}
        </View>
      )}
      {visibleStops.map((stop, offset) => {
        const index = start + 1 + offset;
        const passed = position != null && index <= position.passedStopIndex;
        const here = position?.marker?.placement === 'at_stop' && position.marker.index === index;
        const showInTransitBefore = position?.marker?.placement === 'between' && position.marker.index === index - 1;
        const topPassed = showInTransitBefore ? false : isEdgePassed(position, index - 1);
        const bottomPassed = position?.marker?.placement === 'between' && position.marker.index === index
          ? true
          : isEdgePassed(position, index);
        const topColor = topPassed ? scheme.outlineVariant : line;
        const bottomColor = bottomPassed ? scheme.outlineVariant : line;
        const arrival = stop.arriveSec != null ? secondsToTimeString(stop.arriveSec + shift) : undefined;
        const departure = stop.departSec != null ? secondsToTimeString(stop.departSec + shift) : arrival;
        const dwell = Math.floor(((stop.departSec ?? 0) - (stop.arriveSec ?? 0)) / 60);
        const dual = arrival && arrival !== departure && (isTrainLeg(leg) || dwell >= 2);
        const platform = isTrainLeg(leg) ? null : formatPlatformLabel(s, stop.platform, leg.mode, stop.name, stop.track);
        const meta = [platform, dwell >= 2 && s.leg.dwellMin(dwell)].filter(Boolean).join(' · ');
        const boundary = parseFareBoundary(stop.name);
        const stopDescription = describeRequestStop(stop.name, stop.requestStop);
        return (
          <View key={stop.seq}>
            {showInTransitBefore && (
              <InTransitStopRow mode={leg.mode} badgeBg={badgeBg} badgeFg={badgeFg} line={line} />
            )}
            <View layout={{ flexDirection: 'row', gap: LEG_COLUMN_GAP, minHeight: 38 }}>
              <View layout={{ width: LEG_TIME_WIDTH, justifyContent: 'center', alignItems: 'flex-end', gap: 1 }}>
                {!boundary && dual && <Text fontSize={10.5} color={scheme.onSurfaceVariant}>{arrival}</Text>}
                {!boundary && <Text fontSize={12} fontWeight="semibold" color={passed && !here ? scheme.outline : scheme.onSurface}>{departure}</Text>}
              </View>
              <View layout={{ width: LEG_AXIS_WIDTH, alignItems: 'center', justifyContent: 'center' }}>
                {/* Zakładka 1 dp domyka szczeliny subpikselowe między wierszami przystanków. */}
                {boundary ? (
                  <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
                    style={{ background: topColor }} />
                ) : (
                  <>
                    <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: -LEG_STEM_OVERLAP, bottom: '50%', width: LEG_STEM_WIDTH }}
                      style={{ background: topColor }} />
                    <View layout={{ position: 'absolute', left: LEG_STEM_LEFT, top: '50%', bottom: -LEG_STEM_OVERLAP, width: LEG_STEM_WIDTH }}
                      style={{ background: bottomColor }} />
                  </>
                )}
                {here ? (
                  <View layout={{ width: 22, height: 22, alignItems: 'center', justifyContent: 'center' }}
                    style={{ background: badgeBg, cornerRadius: 7 }}>
                    <Icon name={modeIcons[leg.mode]} size={13} color={badgeFg} />
                  </View>
                ) : passed && !boundary ? (
                  <View layout={{ width: 7, height: 7 }}
                    style={{ background: scheme.outline, cornerRadius: shape.full }} />
                ) : !boundary && (
                  <View layout={{ width: 9, height: 9, borderWidth: 2 }}
                    style={{ borderColor: line, background: scheme.surfaceContainerLow, cornerRadius: 4.5 }} />
                )}
              </View>
              <View layout={{ flex: 1, justifyContent: 'center', gap: 1, paddingVertical: 5 }}>
                <Text fontSize={13.5} lineHeight={18} fontWeight={here ? 'bold' : 'medium'}
                  color={passed && !here ? scheme.onSurfaceVariant : scheme.onSurface}>
                  {boundary ? s.leg.fareBoundary : formatStopTitle(stopDescription.name)}
                </Text>
                {!boundary && stopDescription.onRequest && <RequestStopBadge />}
                {(boundary || meta) && <Text fontSize={11.5} color={scheme.onSurfaceVariant}>
                  {boundary ? s.leg.fareBoundaryDetail(boundary.areas, boundary.point) : meta}
                </Text>}
              </View>
            </View>
          </View>
        );
      })}
      {showTrailingInTransit && (
        <InTransitStopRow mode={leg.mode} badgeBg={badgeBg} badgeFg={badgeFg} line={line} />
      )}
    </View>
  );
}
