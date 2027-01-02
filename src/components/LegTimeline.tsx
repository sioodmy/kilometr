import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { describeRequestStop } from '../gtfs/requestStop';
import {
  AltRoute,
  ArrowRight,
  BusFront,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  DirectionsBike,
  Footprints,
  MapPin,
  ShieldAlert,
  ShieldCheck,
  Ticket,
  TrainFront,
  TramFront,
  TriangleAlert,
} from './icons';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { elev, scheme, shape, type } from '../theme/tokens';
import type { Leg, LegStop, MetroEntranceRef } from '../types/models';
import { LineBadge, resolveLegBadgeColors } from './LineBadge';
import { SpringPressable } from './SpringPressable';
import { resolveRailStrokeColor } from '../theme/colorContrast';
import { SwipeableLegCard } from './SwipeableLegCard';
import type { LegSwapSlotState, SwapDirection } from '../hooks/useLegAlternatives';
import { isRailOrNationalLeg } from '../services/routing/legAlternatives';
import type { TransferProtectionState } from '../services/notifications/transferTypes';
import { formatSlackLabel, transferTone } from '../services/notifications/transferPresentation';
import { useRailAmenities } from './RailAmenities';
import { StationAmenities } from './StationAmenities';
import { shouldShowStationAmenities } from './stationAmenitiesGate';
import { VehicleSpecsStrip, formatVehicleSpecsA11y } from './VehicleSpecsStrip';
import { LiveSensors } from './LiveDot';
import { SkeletonBone, SkeletonPulse } from './SkeletonPulse';
import { ConnectorSkeleton, LegCardSkeleton } from './RouteDetailsSkeleton';
import { RoutingService } from '../services';
import { formatWalkTime, useWalkSpeedMps, walkMinutesFor } from '../services/settings';
import { liveTracker, type TrackedVehicle } from '../services/liveTracker';
import { waitForUiScrollIdle } from '../services/routing/yieldFrame';
import { useCurrentLocation, type CurrentLocation } from '../services/currentLocation';
import {
  buildFallbackStops,
  findNearestStopOnRoute,
  findUserSegment,
  locateLiveStopPosition,
  normalizeName,
  nowSecOfDay,
  positionToRank,
  type LiveStopPosition,
} from '../services/vehiclePosition';
import { ensureTrainTrack, type TrainTrack } from '../services/trainTrack';
import { loadTrainDoorSide, type DoorSide } from '../services/trainDoorSide';
import { classifyVehicleModel } from '../services/vehicleInfo';
import { useStrings, type Strings } from '../i18n';
import { motion } from '../theme/motion';
import { isFareBoundary, parseFareBoundary } from '../gtfs/fareBoundary';
import { secondsToTimeString, timeStringToSeconds } from '../gtfs/geo';
import { legDurationMin, scheduledLegTimes } from '../services/routing/connectionTimes';
import { reliabilityNoticeDetail } from './reliabilityNotice';
import {
  inferRailAgency,
  isIntercityTrain,
  isTrainLeg,
  railAgencyFullName,
  railDirectionLabel,
} from '../services/railIdentity';
import { useStopHint } from '../services/stopHints';
import { getActiveCityIdSync } from '../services/cityStore';
import { suggestCityForCoords } from '../cities';
import { isFallbackOrigin } from '../config';
import { formatMetroEntranceLabel, formatPlatformLabel, parseRailPlatformTrack } from '../services/platformLabel';
import { RailPlatformSign } from './RailPlatformSign';

// Wspólna geometria 3-kolumnowej osi czasu: lewa kolumna z godzinami (54 px),
// środkowa szyna z węzłami i markerem pojazdu (28 px), prawa kolumna treści.
// Taca rozwijanych przystanków rozszerza się o TRAY_BLEED na boki, ale zachowuje
// dokładnie tę samą oś X szyny co nagłówek odjazdu, wiersz linii i stopka przyjazdu.
const CARD_PAD_H = 14;
const TIME_COL_W = 54;
const RAIL_COL_W = 28;
const COL_GAP = 8;
const SPINE_W = 3;
const TRAY_BLEED = 6;
const TRAY_BORDER_W = 1;

function genericModeNom(t: Strings, mode: Leg['mode']): string {
  if (mode === 'tram') return t.leg.modeTram;
  if (mode === 'train') return t.leg.modeTrain;
  if (mode === 'subway') return t.leg.modeSubway;
  if (mode === 'trolleybus') return t.leg.modeTrolley;
  if (mode === 'cable') return t.leg.modeCable;
  if (mode === 'bike') return t.bike.modeLabel;
  if (mode === 'bus') return t.leg.modeBus;
  return t.leg.modeVehicle;
}

function genericModeGen(t: Strings, mode: Leg['mode']): string {
  if (mode === 'tram') return t.routes.vehicleTramGen;
  if (mode === 'train') return t.routes.vehicleTrainGen;
  if (mode === 'subway') return t.routes.vehicleSubwayGen;
  if (mode === 'trolleybus') return t.routes.vehicleTrolleyGen;
  if (mode === 'cable') return t.routes.vehicleCableGen;
  if (mode === 'bike') return t.bike.modeGen;
  return t.routes.vehicleBusGen;
}

// Modułowy cache: brak flickeru przy zwijaniu/rozwijaniu.
// Limit wpisów, żeby przeglądanie setek kursów w jednej sesji nie zjadało pamięci.
const STOPS_CACHE_MAX = 80;
const stopsCache = new Map<string, LegStop[]>();
const stopsPromise = new Map<string, Promise<LegStop[]>>();

function cacheStops(key: string, stops: LegStop[]) {
  stopsCache.set(key, stops);
  while (stopsCache.size > STOPS_CACHE_MAX) {
    const oldest = stopsCache.keys().next();
    if (oldest.done) break;
    stopsCache.delete(oldest.value);
  }
}

function VehicleGlyph({ mode, color }: { mode: Leg['mode']; color: string }) {
  const Icon =
    mode === 'bike'
      ? DirectionsBike
      : mode === 'tram'
        ? TramFront
        : mode === 'train' || mode === 'subway'
          ? TrainFront
          : BusFront;
  return <Icon size={14} color={color} />;
}

/** Zwraca true, jeśli odcinek między przystankiem k a k+1 został już w całości przejechany. */
function isEdgePassed(livePosition: LiveStopPosition | null, fromIdx: number): boolean {
  if (!livePosition) return false;
  if (livePosition.atStopIndex != null) {
    return fromIdx < livePosition.atStopIndex;
  }
  return fromIdx < livePosition.passedStopIndex;
}

/** Wiersz pozycji pojazdu w trasie między przystankami na pionowej osi czasu. */
const InTransitRow = memo(function InTransitRow({
  nextStopName,
  mode,
  badgeBg,
  badgeFg,
  railStroke,
  vehicleLabel,
}: {
  nextStopName: string;
  mode: Leg['mode'];
  badgeBg: string;
  badgeFg: string;
  railStroke: string;
  vehicleLabel: string;
}) {
  const t = useStrings();

  return (
    <View style={s.inTransitRow}>
      <View style={s.timeCol} />
      <View style={s.railCol}>
        <View style={[s.railHalfTop, { backgroundColor: scheme.outlineVariant }]} />
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={vehicleLabel}
          style={[s.vehicleSquircle, { backgroundColor: badgeBg }]}
        >
          <VehicleGlyph mode={mode} color={badgeFg} />
        </View>
        <View style={[s.railHalfBottom, { backgroundColor: railStroke }]} />
      </View>
      <View style={s.inTransitContent}>
        <View style={s.inTransitPill}>
          <Text style={s.inTransitPillText} numberOfLines={1}>
            {t.leg.inTransitTo(nextStopName)}
          </Text>
        </View>
      </View>
    </View>
  );
});

/** Pojedynczy wiersz przystanku pośredniego wyrównany do wspólnej osi 3-kolumnowej. */
const IntermediateStopRow = memo(function IntermediateStopRow({
  stop,
  vehicleMode,
  isTrain,
  railStroke,
  badgeBg,
  badgeFg,
  passed,
  isAtStop,
  topSpinePassed,
  bottomSpinePassed,
  vehicleLabel,
  showStationArrivals,
  delayShiftSec,
}: {
  stop: LegStop;
  vehicleMode: Leg['mode'];
  isTrain: boolean;
  railStroke: string;
  badgeBg: string;
  badgeFg: string;
  passed: boolean;
  isAtStop: boolean;
  topSpinePassed: boolean;
  bottomSpinePassed: boolean;
  vehicleLabel: string;
  showStationArrivals: boolean;
  delayShiftSec: number;
}) {
  const t = useStrings();
  const boundary = parseFareBoundary(stop.name);
  const stopDescription = describeRequestStop(stop.name, stop.requestStop);

  const formatClock = (raw: string | null) =>
    raw ? (stop.isEstimatedTime ? `~${raw}` : raw) : null;
  const arrClock = formatClock(
    stop.arriveSec != null ? secondsToTimeString(stop.arriveSec + delayShiftSec) : null,
  );
  const depClock = formatClock(
    stop.departSec != null ? secondsToTimeString(stop.departSec + delayShiftSec) : null,
  );
  const dwellMin =
    stop.arriveSec != null && stop.departSec != null
      ? Math.floor((stop.departSec - stop.arriveSec) / 60)
      : 0;
  const stationPlatform =
    !showStationArrivals && (stop.platform || stop.track)
      ? formatPlatformLabel(t, stop.platform, vehicleMode, stop.name, stop.track)
      : null;
  const subMeta = [
    stop.isDetour ? t.leg.detourStopMeta : null,
    stationPlatform,
    dwellMin >= 2 ? t.leg.dwellMin(dwellMin) : null,
  ]
    .filter(Boolean)
    .join(' \u00b7 ');

  const hasDistinctDualTimes = Boolean(arrClock && depClock && arrClock !== depClock);
  const showDualRailTimes = !boundary && hasDistinctDualTimes && (showStationArrivals || dwellMin >= 2);
  const singleClock = depClock ?? arrClock;

  const topColor = topSpinePassed ? scheme.outlineVariant : railStroke;
  const bottomColor = bottomSpinePassed ? scheme.outlineVariant : railStroke;

  if (boundary) {
    return (
      <View style={s.stopGridRow} accessibilityRole="text">
        <View style={s.timeCol} />
        <View style={s.railCol}>
          <View style={[s.railContinuous, { backgroundColor: topColor }]} />
        </View>
        <View style={s.stopContentCol}>
          <View style={s.boundaryChip}>
            <Ticket size={14} color={scheme.onSecondaryContainer} />
            <View style={s.boundaryText}>
              <Text style={s.boundaryTitle}>{t.leg.fareBoundary}</Text>
              <Text style={s.boundaryDetail}>
                {t.leg.fareBoundaryDetail(boundary.areas, boundary.point)}
              </Text>
            </View>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={s.stopGridRow}>
      <View style={s.stopTimeCol}>
        {showDualRailTimes ? (
          <>
            <Text
              style={[s.stopTimePrimary, passed && !isAtStop && s.stopTimePassed]}
              numberOfLines={1}
            >
              {arrClock}
            </Text>
            <Text style={s.stopTimeSecondary} numberOfLines={1}>
              {depClock}
            </Text>
          </>
        ) : singleClock ? (
          <Text
            style={[s.stopTimeSingle, passed && !isAtStop && s.stopTimePassed]}
            numberOfLines={1}
          >
            {singleClock}
          </Text>
        ) : null}
      </View>

      <View style={s.railCol}>
        <View
          style={[
            s.railHalfTop,
            stop.isDetour
              ? { borderLeftWidth: SPINE_W, borderStyle: 'dashed', borderColor: topColor, backgroundColor: 'transparent' }
              : { backgroundColor: topColor },
          ]}
        />
        {isAtStop ? (
          <View
            accessible
            accessibilityRole="image"
            accessibilityLabel={vehicleLabel}
            style={[s.vehicleSquircle, { backgroundColor: badgeBg }]}
          >
            <VehicleGlyph mode={vehicleMode} color={badgeFg} />
          </View>
        ) : passed ? (
          <View style={s.passedStopDot} />
        ) : (
          <View style={[s.upcomingStopRing, { borderColor: railStroke }]} />
        )}
        <View
          style={[
            s.railHalfBottom,
            stop.isDetour
              ? { borderLeftWidth: SPINE_W, borderStyle: 'dashed', borderColor: bottomColor, backgroundColor: 'transparent' }
              : { backgroundColor: bottomColor },
          ]}
        />
      </View>

      <View style={s.stopContentCol}>
        <Text
          style={[
            s.stopName,
            passed && !isAtStop && s.stopNamePassed,
            isAtStop && s.stopNameActive,
          ]}
          numberOfLines={2}
        >
          {stopDescription.name}
        </Text>
        {stopDescription.onRequest ? (
          <Text style={s.stopMeta}>
            <MaterialIcons name="front-hand" size={13} color={scheme.tertiary} /> {t.suggestion.requestStop}
          </Text>
        ) : null}
        {subMeta ? (
          <Text style={s.stopMeta} numberOfLines={1}>
            {subMeta}
          </Text>
        ) : null}
        {isAtStop ? (
          <View style={s.atStopPill}>
            <Text style={s.atStopPillText}>
              {isTrain ? t.leg.atStationNow : t.leg.atStopNow}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
});

/** Ile przystanków pośrednich montujemy w jednej klatce po rozwinięciu długiego odcinka. */
const STOP_BATCH_SIZE = 10;

/** Ile elementów osi czasu montujemy natychmiast; kolejne dochodzą po 1 na klatkę. */
const INITIAL_VISIBLE_LEGS = 2;

/** Rozwijana taca stacji / przystanków pośrednich z ciągłą osią czasu. */
const LegStopsTray = memo(function LegStopsTray({
  leg,
  stops,
  segment,
  isTrain,
  railStroke,
  badgeBg,
  badgeFg,
  livePosition,
  loading,
  delayShiftSec,
  entrySpineColor,
  exitSpineColor,
}: {
  leg: Leg;
  stops: LegStop[];
  segment: { start: number; end: number };
  isTrain: boolean;
  railStroke: string;
  badgeBg: string;
  badgeFg: string;
  livePosition: LiveStopPosition | null;
  loading: boolean;
  delayShiftSec: number;
  entrySpineColor: string;
  exitSpineColor: string;
}) {
  const t = useStrings();
  const showStationArrivals = isIntercityTrain(leg) || isTrain;
  const intermediateIndices = useMemo(() => {
    const out: number[] = [];
    for (let i = segment.start + 1; i < segment.end; i++) {
      out.push(i);
    }
    return out;
  }, [segment.start, segment.end]);

  const [visibleStopCount, setVisibleStopCount] = useState(() =>
    Math.min(intermediateIndices.length, STOP_BATCH_SIZE),
  );

  useEffect(() => {
    if (loading || intermediateIndices.length <= STOP_BATCH_SIZE) {
      setVisibleStopCount(intermediateIndices.length);
      return;
    }
    let cancelled = false;
    let rafId: number | null = null;
    setVisibleStopCount((prev) => Math.max(prev, STOP_BATCH_SIZE));

    const step = () => {
      if (cancelled) return;
      setVisibleStopCount((prev) => {
        const next = Math.min(intermediateIndices.length, prev + STOP_BATCH_SIZE);
        if (next < intermediateIndices.length) {
          rafId = requestAnimationFrame(step);
        }
        return next;
      });
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [loading, intermediateIndices.length]);

  const visibleIndices =
    visibleStopCount < intermediateIndices.length
      ? intermediateIndices.slice(0, visibleStopCount)
      : intermediateIndices;
  const pendingStopMocks = Math.min(3, Math.max(0, intermediateIndices.length - visibleIndices.length));

  const showTrailingInTransit =
    !loading &&
    visibleStopCount >= intermediateIndices.length &&
    livePosition?.marker?.placement === 'between' &&
    livePosition.marker.index === segment.end - 1 &&
    segment.end > segment.start;

  return (
    <View style={s.trayOuter}>
      <View style={s.trayCard}>
        {/* Górny łącznik szyny wchodzący do tacy */}
        <View style={s.trayCapRow}>
          <View style={s.timeCol} />
          <View style={s.railCol}>
            <View style={[s.railContinuous, { backgroundColor: entrySpineColor }]} />
          </View>
          <View style={s.capSpacer} />
        </View>

        {loading ? (
          <SkeletonPulse accessibilityLabel={t.leg.stopsLoading}>
            {[0, 1, 2].map((idx) => (
              <View key={idx} style={s.stopGridRow}>
                <View style={s.stopTimeCol}>
                  <View style={[s.skeletonBar, { width: 34 }]} />
                </View>
                <View style={s.railCol}>
                  <View style={[s.railHalfTop, { backgroundColor: railStroke }]} />
                  <View style={[s.upcomingStopRing, { borderColor: railStroke }]} />
                  <View style={[s.railHalfBottom, { backgroundColor: railStroke }]} />
                </View>
                <View style={s.stopContentCol}>
                  <View style={[s.skeletonBar, { width: `${72 - idx * 14}%` }]} />
                </View>
              </View>
            ))}
          </SkeletonPulse>
        ) : (
          <>
            {visibleIndices.map((i) => {
              const stop = stops[i];
              if (!stop) return null;
              const prevStop = stops[i - 1];
              const passed = livePosition != null && i <= livePosition.passedStopIndex;
              const isAtStop =
                livePosition?.marker?.placement === 'at_stop' && livePosition.marker.index === i;
              const showInTransitBefore =
                livePosition?.marker?.placement === 'between' &&
                livePosition.marker.index === i - 1;
              const topSpinePassed = showInTransitBefore ? false : isEdgePassed(livePosition, i - 1);
              const bottomSpinePassed =
                livePosition?.marker?.placement === 'between' && livePosition.marker.index === i
                  ? true
                  : isEdgePassed(livePosition, i);

              return (
                <View key={`${stop.stopId}-${stop.seq}`}>
                  {showInTransitBefore ? (
                    <InTransitRow
                      nextStopName={stop.name}
                      mode={leg.mode}
                      badgeBg={badgeBg}
                      badgeFg={badgeFg}
                      railStroke={railStroke}
                      vehicleLabel={t.leg.vehicleBetween(
                        genericModeGen(t, leg.mode),
                        prevStop?.name ?? leg.fromStop,
                        stop.name,
                      )}
                    />
                  ) : null}
                  <IntermediateStopRow
                    stop={stop}
                    vehicleMode={leg.mode}
                    isTrain={isTrain}
                    railStroke={railStroke}
                    badgeBg={badgeBg}
                    badgeFg={badgeFg}
                    passed={passed}
                    isAtStop={isAtStop}
                    topSpinePassed={topSpinePassed}
                    bottomSpinePassed={bottomSpinePassed}
                    showStationArrivals={showStationArrivals}
                    delayShiftSec={delayShiftSec}
                    vehicleLabel={t.leg.nearStop(genericModeNom(t, leg.mode), stop.name)}
                  />
                </View>
              );
            })}

            {pendingStopMocks > 0 ? (
              <SkeletonPulse>
                {Array.from({ length: pendingStopMocks }, (_, idx) => (
                  <View key={`pending-stop-${idx}`} style={s.stopGridRow}>
                    <View style={s.stopTimeCol}>
                      <View style={[s.skeletonBar, { width: 34 }]} />
                    </View>
                    <View style={s.railCol}>
                      <View style={[s.railHalfTop, { backgroundColor: railStroke }]} />
                      <View style={[s.upcomingStopRing, { borderColor: railStroke }]} />
                      <View style={[s.railHalfBottom, { backgroundColor: railStroke }]} />
                    </View>
                    <View style={s.stopContentCol}>
                      <View style={[s.skeletonBar, { width: `${68 - idx * 12}%` }]} />
                    </View>
                  </View>
                ))}
              </SkeletonPulse>
            ) : null}

            {showTrailingInTransit ? (
              <InTransitRow
                nextStopName={leg.toStop}
                mode={leg.mode}
                badgeBg={badgeBg}
                badgeFg={badgeFg}
                railStroke={railStroke}
                vehicleLabel={t.leg.vehicleBetween(
                  genericModeGen(t, leg.mode),
                  stops[segment.end - 1]?.name ?? leg.fromStop,
                  leg.toStop,
                )}
              />
            ) : null}
          </>
        )}

        {/* Dolny łącznik szyny wychodzący z tacy */}
        <View style={s.trayCapRow}>
          <View style={s.timeCol} />
          <View style={s.railCol}>
            <View style={[s.railContinuous, { backgroundColor: exitSpineColor }]} />
          </View>
          <View style={s.capSpacer} />
        </View>
      </View>

      {/* Odstęp pod tacą zachowujący ciągłość szyny przed przystankiem końcowym */}
      <View style={s.trayFooterConnector}>
        <View style={s.timeCol} />
        <View style={s.railCol}>
          <View style={[s.railContinuous, { backgroundColor: exitSpineColor }]} />
        </View>
        <View style={s.capSpacer} />
      </View>
    </View>
  );
});

/** Animowany obrót strzałki montowany dopiero po pierwszym rozwinięciu przystanków. */
const AnimatedExpandChevron = memo(function AnimatedExpandChevron({
  expanded,
}: {
  expanded: boolean;
}) {
  const chevron = useSharedValue(0);

  useEffect(() => {
    chevron.value = withSpring(expanded ? 1 : 0, motion.spring.spatialFast);
  }, [expanded, chevron]);

  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${chevron.value * 180}deg` }],
  }));

  return (
    <Animated.View style={chevronStyle}>
      <ChevronDown
        size={18}
        color={expanded ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}
      />
    </Animated.View>
  );
});

/** Animowany kontener tacy przystanków tworzący worklety dopiero po pierwszym otwarciu. */
const ExpandableStopsTray = memo(function ExpandableStopsTray({
  expanded,
  estimatedInitialHeight,
  children,
}: {
  expanded: boolean;
  estimatedInitialHeight: number;
  children: ReactNode;
}) {
  const measuredHeight = useSharedValue(0);
  const stopsHeightAnim = useSharedValue(0);

  useEffect(() => {
    const targetHeight = measuredHeight.value > 0 ? measuredHeight.value : estimatedInitialHeight;
    stopsHeightAnim.value = withSpring(expanded ? targetHeight : 0, motion.spring.spatialDefault);
  }, [expanded, stopsHeightAnim, measuredHeight, estimatedInitialHeight]);

  const stopsAnimStyle = useAnimatedStyle(() => {
    const height = stopsHeightAnim.value;
    const maxH = Math.max(1, measuredHeight.value || estimatedInitialHeight);
    const opacity = Math.min(1, Math.max(0, height / Math.min(40, maxH)));
    return {
      height,
      opacity,
    };
  });

  return (
    <Animated.View
      pointerEvents={expanded ? 'auto' : 'none'}
      style={[s.trayAnimClip, stopsAnimStyle]}
      accessibilityElementsHidden={!expanded}
      importantForAccessibility={expanded ? 'auto' : 'no-hide-descendants'}
    >
      <View
        style={s.trayMeasuredWrap}
        onLayout={(e) => {
          const h = Math.round(e.nativeEvent.layout.height);
          if (h > 0 && Math.abs(h - measuredHeight.value) > 1) {
            measuredHeight.value = h;
            if (expanded) {
              stopsHeightAnim.value = withTiming(h, motion.state);
            }
          }
        }}
      >
        {children}
      </View>
    </Animated.View>
  );
});

const LiveDataAgeInline = memo(function LiveDataAgeInline({ timestamp }: { timestamp: number }) {
  const t = useStrings();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        setNow(Date.now());
      }
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, []);

  const ageSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  return <Text style={s.liveInlineMuted}>{` \u00b7 ${t.leg.liveAgeShort(ageSec)}`}</Text>;
});

/** Karta jednego przejazdu M3 Expressive z ciągłą 3-kolumnową osią czasu. */

function StopLocationBox({
  label,
  hint,
  accentColor,
  leadingBadge,
}: {
  label?: string | null;
  hint: string;
  accentColor?: string;
  leadingBadge?: ReactNode;
}) {
  const accent = accentColor ?? scheme.primary;
  return (
    <View style={s.stopHintBox}>
      {leadingBadge ? (
        <View style={[s.stopHintAccentBar, { backgroundColor: accent }]} />
      ) : (
        <View style={s.stopHintIconWrap}>
          <MapPin size={14} color={accent} />
        </View>
      )}
      <View style={s.stopHintBody}>
        {leadingBadge || label ? (
          <View style={s.stopHintLabelRow}>
            {leadingBadge}
            {label ? <Text style={s.stopHintLabel}>{label}</Text> : null}
          </View>
        ) : null}
        <Text style={s.stopHintText}>{hint}</Text>
      </View>
    </View>
  );
}

function MetroEntranceBlock({
  t,
  kind,
  entrance,
  metroLeg,
}: {
  t: Strings;
  kind: 'entrance' | 'exit';
  entrance: MetroEntranceRef;
  metroLeg?: Leg;
}) {
  const label = formatMetroEntranceLabel(t, kind, entrance);
  const badgeColors = metroLeg ? resolveLegBadgeColors({ leg: metroLeg }) : null;
  const accent = badgeColors
    ? resolveRailStrokeColor(badgeColors.bg, scheme.surfaceContainerLow)
    : undefined;
  return (
    <View style={s.entranceConnectorWrap}>
      {entrance.hint ? (
        <StopLocationBox
          label={label}
          hint={entrance.hint}
          accentColor={accent}
          leadingBadge={metroLeg?.line ? <LineBadge leg={metroLeg} compact /> : undefined}
        />
      ) : (
        <View
          style={[
            s.platformBadge,
            badgeColors ? { backgroundColor: badgeColors.bg } : null,
          ]}
        >
          <Text
            style={[
              s.platformBadgeText,
              badgeColors ? { color: badgeColors.fg } : null,
            ]}
          >
            {label}
          </Text>
        </View>
      )}
    </View>
  );
}

function lookupTrackedVehicle(leg: Leg, allowLive: boolean): TrackedVehicle | null {
  if (
    !allowLive ||
    !leg.tripId ||
    leg.tripId.startsWith('pl:') ||
    (leg.mode !== 'tram' &&
      leg.mode !== 'bus' &&
      leg.mode !== 'subway' &&
      leg.mode !== 'trolleybus' &&
      leg.mode !== 'train')
  ) {
    return null;
  }
  return liveTracker.findVehicleByTripId(leg.tripId, leg.line, 120_000) ?? null;
}

const TransitLegCard = memo(function TransitLegCard({
  leg,
  expanded,
  onToggle,
  userLocation,
  allowLive,
  boardedDepartAt,
  showStationAmenities,
  showFromEntrance,
  showToEntrance,
  deferSecondaryWork = false,
  railLiveLoading = false,
  footer,
}: {
  leg: Leg;
  expanded: boolean;
  onToggle: (id: string) => void;
  userLocation: CurrentLocation | null;
  allowLive: boolean;
  boardedDepartAt?: string;
  showStationAmenities?: boolean;
  showFromEntrance?: boolean;
  showToEntrance?: boolean;
  deferSecondaryWork?: boolean;
  railLiveLoading?: boolean;
  footer?: ReactNode;
}) {
  const legRef = useRef(leg);
  legRef.current = leg;
  const t = useStrings();
  const router = useRouter();
  const [hasExpanded, setHasExpanded] = useState(expanded);
  if (expanded && !hasExpanded) setHasExpanded(true);

  const { bg: badgeBg, fg: badgeFg } = resolveLegBadgeColors({ leg });
  const surfaceBg = scheme.surfaceContainer;
  const railStroke = useMemo(
    () => resolveRailStrokeColor(badgeBg, surfaceBg),
    [badgeBg, surfaceBg],
  );

  const scheduled = scheduledLegTimes(leg, timeStringToSeconds(leg.departAt));
  const scheduledDeparture = scheduled.departure;
  const delayMin =
    leg.live || leg.delayConfidence === 'estimated' ? Math.round((leg.delaySec ?? 0) / 60) : 0;
  const arrivalDelayMin =
    leg.live || leg.delayConfidence === 'estimated'
      ? Math.round((leg.arrivalDelaySec ?? leg.delaySec ?? 0) / 60)
      : 0;
  const delayShiftSec =
    leg.live || leg.delayConfidence === 'estimated' ? (leg.delaySec ?? 0) : 0;
  const notice = reliabilityNoticeDetail([leg], t);

  const isTrain = isTrainLeg(leg);
  const trainTypicalNotice =
    !notice &&
    !leg.live &&
    leg.delayConfidence !== 'estimated' &&
    isTrain &&
    leg.typicalDelaySec != null &&
    Number.isFinite(leg.typicalDelaySec) &&
    leg.typicalDelaySec >= 120
      ? (() => {
          const typicalMin = Math.round(leg.typicalDelaySec / 60);
          return {
            text: t.routeDetails.typicalDelay(typicalMin),
            tone: typicalMin >= 4 ? ('warning' as const) : ('muted' as const),
          };
        })()
      : undefined;
  const effectiveNotice = notice ?? trainTypicalNotice;
  const isBike = leg.mode === 'bike';
  const legCityId = useMemo(() => {
    if (isTrain || isBike) return null;
    if (leg.fromLat != null && leg.fromLon != null) {
      const detected = suggestCityForCoords(leg.fromLat, leg.fromLon);
      if (detected) return detected.id;
    }
    return getActiveCityIdSync();
  }, [isTrain, isBike, leg.fromLat, leg.fromLon]);

  const inferredAgency = useMemo(
    () => (isTrain ? inferRailAgency(leg, legCityId ?? undefined) : undefined),
    [isTrain, leg, legCityId],
  );
  const bikeDistanceLabel = useMemo(() => {
    if (!isBike || leg.walkM == null || leg.walkM <= 0) return undefined;
    return leg.walkM >= 1000
      ? `${(leg.walkM / 1000).toFixed(1).replace('.', ',')} km`
      : `${Math.round(leg.walkM)} m`;
  }, [isBike, leg.walkM]);
  const agencySubtitle = useMemo(
    () => (isBike ? bikeDistanceLabel : isTrain ? railAgencyFullName(inferredAgency) : undefined),
    [isBike, bikeDistanceLabel, isTrain, inferredAgency],
  );

  const isBoardedLeg = Boolean(boardedDepartAt);
  const resolvedHint = useStopHint(
    isTrain || isBike ? '' : (legCityId ?? ''),
    leg.platformCode,
    leg.fromStopId,
    leg.fromStop,
    leg.mode,
    deferSecondaryWork,
  );
  const stopHint = isTrain || isBike || isBoardedLeg ? null : (leg.stopHint?.trim() || resolvedHint);
  const departurePlatform = useMemo(
    () => (isBike ? null : formatPlatformLabel(t, leg.platformCode, leg.mode, leg.fromStop, leg.trackCode)),
    [isBike, t, leg.platformCode, leg.mode, leg.fromStop, leg.trackCode],
  );
  const railDepartureSign = useMemo(
    () => (isTrain ? parseRailPlatformTrack(leg.platformCode, leg.trackCode) : null),
    [isTrain, leg.platformCode, leg.trackCode],
  );

  const cacheKey = leg.detour
    ? `${leg.tripId || leg.id}:detour:${leg.detour.id}`
    : leg.tripId || leg.id;
  const [stops, setStops] = useState<LegStop[]>(
    () => stopsCache.get(cacheKey) ?? buildFallbackStops(leg),
  );
  const [loading, setLoading] = useState(
    () =>
      !leg.detour &&
      !stopsCache.has(cacheKey) &&
      !!leg.tripId &&
      !(leg.intermediateStops && leg.intermediateStops.length >= 2),
  );
  const [vehicle, setVehicle] = useState<TrackedVehicle | null>(() =>
    lookupTrackedVehicle(leg, allowLive),
  );
  const [lastOk, setLastOk] = useState(() => liveTracker.getLastOk());

  const hasInlineStops = Boolean(leg.intermediateStops && leg.intermediateStops.length >= 2);
  useEffect(() => {
    let mounted = true;
    const currentLeg = legRef.current;
    // Odcinek ze zweryfikowanym objazdem ma już przeliczoną sekwencję przystanków
    // z RAPTOR-a: nie nadpisujemy jej statycznym kursem ze SQLite.
    if (currentLeg.detour && hasInlineStops) {
      setStops(buildFallbackStops(currentLeg));
      setLoading(false);
      return;
    }
    const cached = stopsCache.get(cacheKey);
    if (cached) {
      setStops(cached);
      setLoading(false);
      return;
    }
    if (!currentLeg.tripId || (!expanded && hasInlineStops)) {
      setStops(buildFallbackStops(currentLeg));
      setLoading(false);
      return;
    }
    if (deferSecondaryWork && !expanded) {
      return;
    }
    setLoading(!hasInlineStops);
    let promise = stopsPromise.get(currentLeg.tripId);
    if (!promise) {
      const tid = currentLeg.tripId;
      promise = RoutingService.getTripStops(tid)
        .then((fetched) => {
          stopsPromise.delete(tid);
          return fetched;
        })
        .catch((err) => {
          stopsPromise.delete(tid);
          throw err;
        });
      stopsPromise.set(tid, promise);
    }
    promise.then(
      async (fetched) => {
        if (!mounted) return;
        if (fetched.length >= 2) cacheStops(cacheKey, fetched);
        if (!expanded) await waitForUiScrollIdle(450);
        if (!mounted) return;
        startTransition(() => {
          setStops(fetched.length >= 2 ? fetched : buildFallbackStops(legRef.current));
          setLoading(false);
        });
      },
      (err) => {
        console.warn('[TransitLegCard] trip stops failed:', err);
        if (!mounted) return;
        setStops(buildFallbackStops(legRef.current));
        setLoading(false);
      },
    );
    return () => {
      mounted = false;
    };
  }, [cacheKey, deferSecondaryWork, expanded, hasInlineStops, leg.tripId]);

  const segment = useMemo(() => findUserSegment(stops, leg), [stops, leg]);

  const stopsCount = useMemo(() => {
    const segStops = stops.slice(segment.start, segment.end + 1);
    if (segStops.length < 2) return leg.stopsCount;
    const physicalStops = segStops.filter((stop) => !isFareBoundary(stop.name));
    if (physicalStops.length === segStops.length && stops.length <= 2) return leg.stopsCount;
    return Math.max(0, physicalStops.length - 1);
  }, [stops, segment.start, segment.end, leg.stopsCount]);

  const intermediateStats = useMemo(() => {
    const inner = stops.slice(segment.start + 1, segment.end);
    const physicalInner = inner.filter((stop) => !isFareBoundary(stop.name)).length;
    const hasBoundary = inner.length > physicalInner;
    const count =
      stops.length > 2 ? physicalInner : Math.max(0, (leg.stopsCount ?? 0) - 1);
    return {
      count,
      hasExpandable: count > 0 || hasBoundary,
    };
  }, [stops, segment.start, segment.end, leg.stopsCount]);

  const arrivalPlatform = useMemo(() => {
    if (isTrain) return null;
    const lastStop = stops[segment.end];
    if (!lastStop || (!lastStop.platform && !lastStop.track)) return null;
    return formatPlatformLabel(t, lastStop.platform, leg.mode, leg.toStop, lastStop.track);
  }, [isTrain, stops, segment.end, t, leg.mode, leg.toStop]);

  const durationMin = useMemo(
    () =>
      legDurationMin({
        ...leg,
        departAt: boardedDepartAt ?? leg.departAt,
        scheduledDepartureSec: isBoardedLeg ? undefined : leg.scheduledDepartureSec,
        stopsCount,
      }),
    [
      boardedDepartAt,
      isBoardedLeg,
      leg.departAt,
      leg.arriveAt,
      leg.scheduledDepartureSec,
      leg.scheduledArrivalSec,
      stopsCount,
    ],
  );

  const [track, setTrack] = useState<TrainTrack | null>(null);
  useEffect(() => {
    if (!isTrain || deferSecondaryWork) return;
    let mounted = true;
    void ensureTrainTrack(legRef.current, stops, segment).then(
      async (nextTrack) => {
        await waitForUiScrollIdle(450);
        if (!mounted) return;
        startTransition(() => {
          setTrack((prev) => (prev === nextTrack ? prev : nextTrack));
        });
      },
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, [isTrain, deferSecondaryWork, leg.tripId, leg.line, leg.fromStopId, leg.toStopId, stops, segment]);

  const [doorSide, setDoorSide] = useState<DoorSide | null>(null);
  useEffect(() => {
    if (!isTrain) {
      setDoorSide(null);
      return;
    }
    if (deferSecondaryWork) return;
    let mounted = true;
    const lastStop = stops[segment.end];
    void loadTrainDoorSide({
      stopId: lastStop?.stopId ?? leg.toStopId,
      lat: lastStop?.lat ?? leg.toLat,
      lon: lastStop?.lon ?? leg.toLon,
      platform: lastStop?.platform,
      track: lastStop?.track,
      trainTrack: track,
      stops,
      segment,
    }).then(async (side) => {
      await waitForUiScrollIdle(450);
      if (!mounted) return;
      startTransition(() => {
        setDoorSide((prev) => (prev === side ? prev : side));
      });
    });
    return () => {
      mounted = false;
    };
  }, [isTrain, deferSecondaryWork, leg.toStopId, leg.toLat, leg.toLon, stops, segment, track]);

  useEffect(() => {
    if (deferSecondaryWork) return;
    if (leg.tripId?.startsWith('pl:')) {
      setVehicle((prev) => (prev === null ? prev : null));
      return;
    }
    let alive = true;
    const updateVehicle = () => {
      const nowMs = Date.now();
      const nextOk = liveTracker.getLastOk();
      if (
        !allowLive ||
        !leg.tripId ||
        (leg.mode !== 'tram' &&
          leg.mode !== 'bus' &&
          leg.mode !== 'subway' &&
          leg.mode !== 'trolleybus' &&
          leg.mode !== 'train')
      ) {
        startTransition(() => {
          setLastOk((prev) => (prev === nextOk ? prev : nextOk));
          setVehicle((prev) => (prev === null ? prev : null));
        });
        return;
      }
      const match = liveTracker.findVehicleByTripId(leg.tripId, leg.line, 120_000);
      void waitForUiScrollIdle(450).then(() => {
        if (!alive) return;
        startTransition(() => {
          setLastOk((prev) => (prev === nextOk ? prev : nextOk));
          setVehicle((prev) => {
            if (match) return prev === match ? prev : match;
            if (prev && nowMs - prev.updatedAt >= 0 && nowMs - prev.updatedAt <= 120_000) {
              return prev;
            }
            return prev === null ? prev : null;
          });
        });
      });
    };

    updateVehicle();
    const unsub = liveTracker.subscribe(updateVehicle);
    const timer = setInterval(updateVehicle, 5000);
    return () => {
      alive = false;
      unsub();
      clearInterval(timer);
    };
  }, [allowLive, deferSecondaryWork, leg.line, leg.mode, leg.tripId]);

  const liveActive = allowLive && (expanded || leg.live || vehicle != null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!liveActive || deferSecondaryWork) return;
    setNow((prev) => (Date.now() - prev > 4000 ? Date.now() : prev));
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [liveActive, deferSecondaryWork]);

  const lastLegIdRef = useRef(leg.id);
  const rankRef = useRef<number>(-1);
  const rankSourceRef = useRef<LiveStopPosition['source']>('vehicle');
  if (lastLegIdRef.current !== leg.id) {
    lastLegIdRef.current = leg.id;
    rankRef.current = -1;
    rankSourceRef.current = 'vehicle';
  }

  const livePosition = useMemo(() => {
    if (!liveActive) return null;
    const pos = locateLiveStopPosition(
      stops,
      leg,
      vehicle,
      userLocation,
      now,
      rankRef.current,
      rankSourceRef.current,
      track,
    );
    if (pos) {
      rankRef.current =
        pos.source === 'estimate'
          ? Math.max(rankRef.current, positionToRank(pos))
          : positionToRank(pos);
      rankSourceRef.current = pos.source;
    }
    return pos;
  }, [liveActive, stops, leg, vehicle, userLocation, now, track]);

  const nearestStop = useMemo(() => {
    if (!allowLive || (!vehicle && !leg.live)) return null;
    return findNearestStopOnRoute(stops, vehicle);
  }, [stops, vehicle, allowLive, leg.live]);

  const waitingAtTerminus = useMemo(() => {
    if (!nearestStop || leg.mode === 'train') return false;
    if (stops.length < 2) return false;
    const idx = stops.findIndex((stop) => stop.stopId === nearestStop.stopId);
    if (idx !== 0 && idx !== stops.length - 1) return false;
    const departSec = timeStringToSeconds(leg.departAt);
    const secToDeparture = (departSec - nowSecOfDay() + 86400) % 86400;
    return secToDeparture > 0 && secToDeparture <= 20 * 60;
  }, [nearestStop, stops, leg.mode, leg.departAt]);

  const livePositionDetail = useMemo(() => {
    if (!leg.live && !vehicle) return null;
    if (waitingAtTerminus) return t.leg.waitingAtTerminus;
    if (
      livePosition?.marker?.placement === 'between' &&
      stops[livePosition.marker.index] &&
      stops[livePosition.marker.index + 1]
    ) {
      return t.leg.betweenStops(
        stops[livePosition.marker.index].name,
        stops[livePosition.marker.index + 1].name,
      );
    }
    if (livePosition?.marker?.placement === 'at_stop' && stops[livePosition.marker.index]) {
      return `${isTrain ? t.leg.atStationNow : t.leg.atStopNow}: ${stops[livePosition.marker.index].name}`;
    }
    if (nearestStop) return nearestStop.name;
    if (leg.liveNextStop) return t.leg.inTransitTo(leg.liveNextStop);
    return null;
  }, [leg.live, leg.liveNextStop, vehicle, waitingAtTerminus, livePosition, stops, isTrain, nearestStop, t]);

  const pingKey = vehicle?.updatedAt ?? (leg.live ? lastOk : undefined);
  const liveTimestamp = vehicle?.updatedAt ?? (leg.live && lastOk > 0 ? lastOk : undefined);

  const vehicleSpecs = useMemo(
    () => classifyVehicleModel(vehicle?.model ?? leg.vehicleModel, leg.mode),
    [vehicle?.model, leg.vehicleModel, leg.mode],
  );
  const { amenities: railAmenities, loading: railAmenitiesLoading } = useRailAmenities({
    enabled: isTrain,
    deferLoad: deferSecondaryWork,
    tripId: leg.tripId,
    agency: leg.railAgency,
    trainNumber: leg.trainNumber,
    line: leg.line,
    trainName: leg.trainName,
  });
  const hasSpecsTray = Boolean(
    vehicleSpecs ||
      (railAmenities && railAmenities.keys.length > 0) ||
      (isTrain && railAmenitiesLoading),
  );
  const directionLabel = isBike
    ? leg.bikeSystemName || leg.line || t.bike.modeLabel
    : leg.mode === 'train'
      ? railDirectionLabel(leg) || leg.direction
      : leg.direction;
  const isNationalRail =
    Boolean(leg.tripId?.startsWith('pl:')) ||
    Boolean(leg.routeId?.startsWith('pl:')) ||
    Boolean(leg.fromStopId?.startsWith('pl:') || leg.fromStopId?.startsWith('stop-pl:'));
  const canOpenLine =
    !isBike &&
    leg.detour?.change !== 'temporary_line' &&
    Boolean(leg.routeId || leg.line || leg.tripId);
  const lineCardBaseA11y = directionLabel
    ? `${t.lineTimetable.open(leg.line ?? '')}, ${t.lineTimetable.direction}: ${directionLabel}`
    : t.lineTimetable.open(leg.line ?? '');
  const specsA11y = formatVehicleSpecsA11y(vehicleSpecs, t, railAmenities);
  const lineCardA11y = specsA11y ? `${lineCardBaseA11y}. ${specsA11y}` : lineCardBaseA11y;

  const openLineTimetable = useCallback(() => {
    if (!canOpenLine) return;
    router.push({
      pathname: '/line',
      params: {
        ...(leg.routeId ? { routeId: leg.routeId } : {}),
        ...(leg.line ? { line: leg.line } : {}),
        ...(leg.mode ? { mode: leg.mode } : {}),
        ...(leg.tripId ? { tripId: leg.tripId } : {}),
        ...(leg.direction || directionLabel
          ? { direction: leg.direction || directionLabel }
          : {}),
        ...(leg.fromStopId ? { fromStopId: leg.fromStopId } : {}),
        ...(leg.toStopId ? { toStopId: leg.toStopId } : {}),
        ...(leg.fromStop ? { fromStop: leg.fromStop } : {}),
        ...(leg.toStop ? { toStop: leg.toStop } : {}),
        ...(leg.departAt ? { departAt: leg.departAt } : {}),
        ...(leg.arriveAt ? { arriveAt: leg.arriveAt } : {}),
        ...(isNationalRail ? { dbTarget: 'national' } : {}),
      },
    });
  }, [
    canOpenLine,
    router,
    leg.routeId,
    leg.line,
    leg.mode,
    leg.tripId,
    leg.direction,
    directionLabel,
    leg.fromStopId,
    leg.toStopId,
    leg.fromStop,
    leg.toStop,
    leg.departAt,
    leg.arriveAt,
    isNationalRail,
  ]);

  const handleToggleStops = useCallback(() => {
    if (!intermediateStats.hasExpandable) return;
    void Haptics.selectionAsync();
    onToggle(leg.id);
  }, [intermediateStats.hasExpandable, onToggle, leg.id]);

  const showStationArrivals = isIntercityTrain(leg) || isTrain;
  const estimatedInitialHeight =
    Math.max(1, intermediateStats.count) * (showStationArrivals ? 58 : 46) + 28;

  // Stany szyny: przebyty vs nadchodzący odcinek
  const departurePassed = livePosition != null && segment.start <= livePosition.passedStopIndex;
  const legCompleted =
    livePosition != null &&
    (livePosition.passedStopIndex >= segment.end || livePosition.atStopIndex === segment.end);
  const isInTransitOnLeg =
    livePosition != null &&
    departurePassed &&
    !legCompleted &&
    livePosition.marker != null;

  const departureSpineColor = departurePassed ? scheme.outlineVariant : railStroke;
  const trayEntrySpineColor = departurePassed ? scheme.outlineVariant : railStroke;
  const arrivalTopSpineColor =
    legCompleted || isEdgePassed(livePosition, segment.end - 1)
      ? scheme.outlineVariant
      : railStroke;

  const showLiveBanner = Boolean(
    leg.live || effectiveNotice || (delayMin !== 0 && (isBoardedLeg || scheduledDeparture != null)),
  );
  const isHistoricalNotice =
    !leg.live &&
    delayMin === 0 &&
    Boolean(trainTypicalNotice || (leg.delayConfidence === 'historical' && notice));

  const liveStatusColor =
    leg.delayConfidence === 'estimated'
      ? scheme.warning
      : delayMin > 0
        ? scheme.error
        : delayMin < 0
          ? scheme.warning
          : leg.live
            ? effectiveNotice?.tone === 'error'
              ? scheme.error
              : scheme.success
            : effectiveNotice?.tone === 'error'
              ? scheme.error
              : effectiveNotice?.tone === 'warning'
                ? scheme.warning
                : scheme.onSurfaceVariant;

  const liveLeadText =
    delayMin !== 0 && (isBoardedLeg || scheduledDeparture != null)
      ? leg.delayConfidence === 'estimated'
        ? delayMin > 0
          ? t.routeDetails.estimatedLate(delayMin)
          : t.routeDetails.estimatedEarly(-delayMin)
        : delayMin > 0
          ? t.routeDetails.late(delayMin)
          : t.routeDetails.early(-delayMin)
      : leg.live
        ? effectiveNotice?.text || t.routeDetails.onTime
        : effectiveNotice?.text;

  const collapsedVehicleLabel =
    livePosition?.marker?.placement === 'between' &&
    stops[livePosition.marker.index] &&
    stops[livePosition.marker.index + 1]
      ? t.leg.vehicleBetween(
          genericModeGen(t, leg.mode),
          stops[livePosition.marker.index].name,
          stops[livePosition.marker.index + 1].name,
        )
      : t.leg.nearStop(
          genericModeNom(t, leg.mode),
          nearestStop?.name ?? leg.liveNextStop ?? leg.fromStop,
        );

  return (
    <View style={s.card}>
      {/* 1. Wiersz odjazdu: godzina | węzeł startowy | stacja, peron/słupek, podpowiedź */}
      <View style={s.gridRow}>
        <View style={s.endpointTimeCol}>
          <Text style={s.endpointTime} numberOfLines={1}>
            {leg.detour?.boardsOnDetour && !isBoardedLeg
              ? `~${boardedDepartAt ?? leg.departAt}`
              : (boardedDepartAt ?? leg.departAt)}
          </Text>
          {delayMin !== 0 && !isBoardedLeg && scheduledDeparture != null ? (
            <Text style={s.scheduledStrike} numberOfLines={1}>
              {secondsToTimeString(scheduledDeparture)}
            </Text>
          ) : null}
        </View>

        <View style={s.railCol}>
          <View
            style={[
              s.departureNode,
              { borderColor: departurePassed ? scheme.outline : railStroke },
            ]}
          />
          <View style={[s.departureSpine, { backgroundColor: departureSpineColor }]} />
        </View>

        <View style={s.departureContentCol}>
          <Text style={s.endpointTitle}>
            {isBoardedLeg ? t.home.boardedInVehicle : leg.fromStop}
          </Text>

          {(() => {
            const combinedDeparturePlatformLabel =
              !railDepartureSign && departurePlatform && stopHint ? departurePlatform : null;
            const fromEntranceLabel =
              showFromEntrance && leg.fromEntrance
                ? formatMetroEntranceLabel(t, 'entrance', leg.fromEntrance)
                : null;
            const combinedFromEntranceHint =
              !isBoardedLeg && showFromEntrance && leg.fromEntrance?.hint
                ? leg.fromEntrance.hint
                : null;
            const bikePickupBadge =
              isBike && leg.bikeAvailable != null
                ? t.bike.bikesAvailable(leg.bikeAvailable)
                : null;
            const showDepartureMetaRow =
              !isBoardedLeg &&
              Boolean(
                bikePickupBadge ||
                  railDepartureSign ||
                  (departurePlatform && !combinedDeparturePlatformLabel) ||
                  (fromEntranceLabel && !combinedFromEntranceHint),
              );

            return (
              <>
                {showDepartureMetaRow ? (
                  <View style={s.departureMetaRow}>
                    {bikePickupBadge ? (
                      <View style={s.platformBadge}>
                        <Text style={s.platformBadgeText}>{bikePickupBadge}</Text>
                      </View>
                    ) : null}
                    {railDepartureSign ? (
                      <RailPlatformSign
                        platform={railDepartureSign.platform}
                        track={railDepartureSign.track}
                      />
                    ) : departurePlatform && !combinedDeparturePlatformLabel ? (
                      <View style={s.platformBadge}>
                        <Text style={s.platformBadgeText}>{departurePlatform}</Text>
                      </View>
                    ) : null}
                    {fromEntranceLabel && !combinedFromEntranceHint ? (
                      <View
                        style={[
                          s.platformBadge,
                          leg.mode === 'subway' ? { backgroundColor: badgeBg } : null,
                        ]}
                      >
                        <Text
                          style={[
                            s.platformBadgeText,
                            leg.mode === 'subway' ? { color: badgeFg } : null,
                          ]}
                        >
                          {fromEntranceLabel}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {combinedFromEntranceHint && fromEntranceLabel ? (
                  <StopLocationBox
                    label={fromEntranceLabel}
                    hint={combinedFromEntranceHint}
                    accentColor={leg.mode === 'subway' ? railStroke : undefined}
                    leadingBadge={leg.mode === 'subway' && leg.line ? <LineBadge leg={leg} compact /> : undefined}
                  />
                ) : null}

                {stopHint ? (
                  <StopLocationBox label={combinedDeparturePlatformLabel} hint={stopHint} />
                ) : null}
              </>
            );
          })()}
        </View>
      </View>

      {/* 2. Wiersz środka: czas przejazdu | ciągła szyna (lub marker w zwinięciu) | linia, udogodnienia, live, przełącznik */}
      <View style={s.gridRow}>
        <View style={s.durationCol}>
          <Text style={s.durationText} numberOfLines={1}>
            {t.common.durMin(durationMin)}
          </Text>
        </View>

        <View style={s.railCol}>
          {!expanded && isInTransitOnLeg ? (
            <>
              <View style={[s.railHalfTop, { backgroundColor: scheme.outlineVariant }]} />
              <View
                accessible
                accessibilityRole="image"
                accessibilityLabel={collapsedVehicleLabel}
                style={[s.vehicleSquircle, { backgroundColor: badgeBg }]}
              >
                <VehicleGlyph mode={leg.mode} color={badgeFg} />
              </View>
              <View style={[s.railHalfBottom, { backgroundColor: railStroke }]} />
            </>
          ) : (
            <View
              style={[
                s.railContinuous,
                {
                  backgroundColor:
                    expanded && departurePassed
                      ? scheme.outlineVariant
                      : legCompleted
                        ? scheme.outlineVariant
                        : railStroke,
                },
              ]}
            />
          )}
        </View>

        <View style={s.bodyContentCol}>
          {/* Karta linii / pociągu z przejściem do rozkładu i parametrami konkretnego pojazdu */}
          {canOpenLine ? (
            <SpringPressable
              onPress={openLineTimetable}
              haptic="selection"
              scaleDelta={0.02}
              accessibilityRole="button"
              accessibilityLabel={lineCardA11y}
              style={[s.lineCard, hasSpecsTray && s.lineCardWithSpecs]}
            >
              <View style={[s.lineCardHeader, hasSpecsTray && s.lineCardHeaderWithSpecs]}>
                <LineBadge leg={leg} />
                <View style={s.lineTextCol}>
                  {directionLabel ? (
                    <Text style={s.lineDirection} numberOfLines={1}>
                      {directionLabel}
                    </Text>
                  ) : null}
                  {agencySubtitle ? (
                    <Text style={s.lineAgencySub} numberOfLines={1}>
                      {agencySubtitle}
                    </Text>
                  ) : null}
                </View>
                <ChevronRight size={18} color={scheme.onSurfaceVariant} />
              </View>
              {hasSpecsTray ? (
                <VehicleSpecsStrip
                  specs={vehicleSpecs}
                  railAmenities={railAmenities}
                  loading={isTrain && railAmenitiesLoading}
                  deferGraphics={deferSecondaryWork}
                  mode={leg.mode}
                />
              ) : null}
            </SpringPressable>
          ) : (
            <View style={[s.lineCard, hasSpecsTray && s.lineCardWithSpecs]}>
              <View style={[s.lineCardHeader, hasSpecsTray && s.lineCardHeaderWithSpecs]}>
                <LineBadge leg={leg} />
                <View style={s.lineTextCol}>
                  {directionLabel ? (
                    <Text style={s.lineDirection} numberOfLines={1}>
                      {directionLabel}
                    </Text>
                  ) : null}
                  {agencySubtitle ? (
                    <Text style={s.lineAgencySub} numberOfLines={1}>
                      {agencySubtitle}
                    </Text>
                  ) : null}
                </View>
              </View>
              {hasSpecsTray ? (
                <VehicleSpecsStrip
                  specs={vehicleSpecs}
                  railAmenities={railAmenities}
                  loading={isTrain && railAmenitiesLoading}
                  deferGraphics={deferSecondaryWork}
                  mode={leg.mode}
                />
              ) : null}
            </View>
          )}

          {/* Dyskretna informacja o aktywnym objeździe uwzględnionym w trasie */}
          {leg.detour ? (
            <View style={s.detourBanner}>
              <AltRoute size={14} color={scheme.tertiary} />
              <Text style={s.detourBannerText}>
                {leg.detour.change === 'temporary_line'
                  ? leg.detour.headwaySec
                    ? t.leg.temporaryLineHeadway(
                        Math.max(1, Math.round(leg.detour.headwaySec / 60)),
                      )
                    : t.leg.temporaryLine
                  : leg.detour.change === 'shortened'
                    ? t.leg.detourShortened
                    : leg.detour.change === 'stops_skipped'
                      ? t.leg.detourSkippedStops
                      : leg.detour.source === 'gps_detected'
                        ? t.leg.detourGpsDetected
                        : t.leg.detourEstimated}
              </Text>
            </View>
          ) : null}

          {/* Baner statusu na żywo / opóźnienia / wiarygodności lub jego lekki skeleton podczas ładowania live kolei */}
          {showLiveBanner ? (
            <View style={s.liveBanner}>
              <View style={s.liveIconWrap}>
                {leg.live ? (
                  <LiveSensors
                    color={liveStatusColor}
                    size={15}
                    pulse={!deferSecondaryWork}
                    pingKey={pingKey}
                  />
                ) : isHistoricalNotice ? (
                  <Clock3 size={15} color={liveStatusColor} />
                ) : (
                  <TriangleAlert size={15} color={liveStatusColor} />
                )}
              </View>
              <Text style={s.liveBannerText}>
                {liveLeadText ? (
                  <Text style={[s.liveLeadBold, { color: liveStatusColor }]}>{liveLeadText}</Text>
                ) : null}
                {livePositionDetail ? (
                  <Text style={s.liveInlineMuted}>
                    {`${liveLeadText ? ' \u00b7 ' : ''}${livePositionDetail}`}
                  </Text>
                ) : null}
                {leg.live && liveTimestamp ? <LiveDataAgeInline timestamp={liveTimestamp} /> : null}
              </Text>
            </View>
          ) : isTrain && allowLive && railLiveLoading && !deferSecondaryWork ? (
            <View style={s.liveBanner}>
              <SkeletonPulse style={s.liveBannerSkeleton}>
                <SkeletonBone width={16} height={16} radius={shape.full} />
                <SkeletonBone width="62%" height={12} radius={6} />
              </SkeletonPulse>
            </View>
          ) : null}

          {/* Przycisk rozwijania listy stacji / przystanków pośrednich */}
          {intermediateStats.hasExpandable ? (
            <Pressable
              onPress={handleToggleStops}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              accessibilityLabel={[
                isTrain
                  ? t.leg.expandStationsA11y(leg.line ?? '', leg.direction ?? '', expanded)
                  : t.leg.expandA11y(leg.line ?? '', leg.direction ?? '', expanded),
                effectiveNotice?.text,
              ]
                .filter(Boolean)
                .join('. ')}
              style={({ pressed }) => [
                s.stopsToggleBtn,
                expanded && s.stopsToggleBtnExpanded,
                pressed && s.stopsToggleBtnPressed,
              ]}
            >
              <Text
                style={[s.stopsToggleText, expanded && s.stopsToggleTextExpanded]}
                numberOfLines={1}
              >
                {isTrain
                  ? t.leg.intermediateStationsCount(intermediateStats.count)
                  : t.leg.intermediateStopsCount(intermediateStats.count)}
              </Text>
              {hasExpanded ? (
                <AnimatedExpandChevron expanded={expanded} />
              ) : (
                <ChevronDown size={18} color={scheme.onSurfaceVariant} />
              )}
            </Pressable>
          ) : isBike ? null : (
            <View style={s.directRideRow}>
              <Text style={s.directRideText}>
                {isTrain ? t.leg.noIntermediateStations : t.leg.noIntermediateStops}
              </Text>
            </View>
          )}
        </View>
      </View>

      {/* 3. Rozwijana taca stacji / przystanków pośrednich na pełnej szerokości 3 kolumn */}
      {intermediateStats.hasExpandable && (expanded || hasExpanded) ? (
        <ExpandableStopsTray
          expanded={expanded}
          estimatedInitialHeight={estimatedInitialHeight}
        >
          <LegStopsTray
            leg={leg}
            stops={stops}
            segment={segment}
            isTrain={isTrain}
            railStroke={railStroke}
            badgeBg={badgeBg}
            badgeFg={badgeFg}
            livePosition={livePosition}
            loading={loading}
            delayShiftSec={delayShiftSec}
            entrySpineColor={trayEntrySpineColor}
            exitSpineColor={arrivalTopSpineColor}
          />
        </ExpandableStopsTray>
      ) : null}

      {/* 4. Wiersz przyjazdu: godzina | pełny węzeł końcowy | stacja, peron, udogodnienia dworca */}
      <View style={s.gridRow}>
        <View style={s.endpointTimeCol}>
          <Text style={s.endpointTime} numberOfLines={1}>
            {leg.detour?.estimatedTimes ? `~${leg.arriveAt}` : leg.arriveAt}
          </Text>
          {arrivalDelayMin !== 0 && arrivalDelayMin !== delayMin ? (
            <Text
              style={[
                s.arrivalDelayCaption,
                { color: arrivalDelayMin > 0 ? scheme.error : scheme.warning },
              ]}
              numberOfLines={1}
            >
              {arrivalDelayMin > 0 ? `+${arrivalDelayMin} min` : `${arrivalDelayMin} min`}
            </Text>
          ) : null}
        </View>

        <View style={s.railCol}>
          <View style={[s.arrivalSpine, { backgroundColor: arrivalTopSpineColor }]} />
          <View style={[s.arrivalNode, { backgroundColor: railStroke }]} />
        </View>

        <View style={s.arrivalContentCol}>
          <Text style={s.endpointTitle}>{leg.toStop}</Text>
          {(() => {
            const toEntranceLabel =
              showToEntrance && leg.toEntrance
                ? formatMetroEntranceLabel(t, 'exit', leg.toEntrance)
                : null;
            const combinedToEntranceHint =
              showToEntrance && leg.toEntrance?.hint ? leg.toEntrance.hint : null;
            const bikeDropoffBadge = isBike
              ? leg.bikeFreeRacks != null && leg.bikeFreeRacks > 0
                ? t.bike.freeRacks(leg.bikeFreeRacks)
                : t.bike.returnZone
              : null;
            const showArrivalMetaRow = Boolean(
              bikeDropoffBadge ||
                arrivalPlatform ||
                doorSide ||
                (toEntranceLabel && !combinedToEntranceHint),
            );

            return (
              <>
                {showArrivalMetaRow ? (
                  <View style={s.arrivalMetaRow}>
                    {bikeDropoffBadge ? (
                      <View style={s.platformBadge}>
                        <Text style={s.platformBadgeText}>{bikeDropoffBadge}</Text>
                      </View>
                    ) : null}
                    {arrivalPlatform ? (
                      <View style={s.platformBadge}>
                        <Text style={s.platformBadgeText}>{arrivalPlatform}</Text>
                      </View>
                    ) : null}
                    {toEntranceLabel && !combinedToEntranceHint ? (
                      <View
                        style={[
                          s.platformBadge,
                          leg.mode === 'subway' ? { backgroundColor: badgeBg } : null,
                        ]}
                      >
                        <Text
                          style={[
                            s.platformBadgeText,
                            leg.mode === 'subway' ? { color: badgeFg } : null,
                          ]}
                        >
                          {toEntranceLabel}
                        </Text>
                      </View>
                    ) : null}
                    {doorSide ? (
                      <View
                        style={s.doorSideHint}
                        accessible
                        accessibilityLabel={
                          doorSide === 'left' ? t.doorSide.leftA11y : t.doorSide.rightA11y
                        }
                      >
                        {doorSide === 'left' ? (
                          <ChevronLeft size={12} color={scheme.onSurfaceVariant} />
                        ) : null}
                        <Text style={s.doorSideText} numberOfLines={1}>
                          {doorSide === 'left' ? t.doorSide.left : t.doorSide.right}
                        </Text>
                        {doorSide === 'right' ? (
                          <ChevronRight size={12} color={scheme.onSurfaceVariant} />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                ) : null}
                {combinedToEntranceHint && toEntranceLabel ? (
                  <StopLocationBox
                    label={toEntranceLabel}
                    hint={combinedToEntranceHint}
                    accentColor={leg.mode === 'subway' ? railStroke : undefined}
                    leadingBadge={leg.mode === 'subway' && leg.line ? <LineBadge leg={leg} compact /> : undefined}
                  />
                ) : null}
              </>
            );
          })()}
          {showStationAmenities ? (
            <StationAmenities
              stopId={leg.toStopId}
              lat={leg.toLat}
              lon={leg.toLon}
              showLabel
              deferLoad={deferSecondaryWork}
              deferGraphics={deferSecondaryWork}
            />
          ) : null}
        </View>
      </View>
      {footer}
    </View>
  );
});

const DAY = 86400;

/** Czy teraz wypada odcinek pieszy: tylko wtedy GPS ma chodzić na High/1 Hz. */
function isWalkingNow(legs: Leg[], nowSec: number): boolean {
  for (const leg of legs) {
    if (leg.mode !== 'walk') continue;
    const depart = leg.scheduledDepartureSec ?? timeStringToSeconds(leg.departAt);
    let arrive = leg.scheduledArrivalSec ?? timeStringToSeconds(leg.arriveAt);
    if (arrive < depart) arrive += DAY;
    const current = depart >= DAY && nowSec < 43200 ? nowSec + DAY : nowSec;
    if (current >= depart - 120 && current <= arrive + 120) return true;
  }
  return false;
}

/** Interaktywna pigułka stanu ochrony przesiadki na aktywnym łączniku między odcinkami. */
function TransferGuardPill({
  state,
  onPress,
}: {
  state: TransferProtectionState;
  onPress?: () => void;
}) {
  const t = useStrings();
  const tone = transferTone(state);
  const bg =
    tone === 'danger'
      ? scheme.errorContainer
      : tone === 'warning'
        ? scheme.warningContainer
        : tone === 'safe'
          ? scheme.primaryContainer
          : scheme.surfaceContainerHigh;
  const fg =
    tone === 'danger'
      ? scheme.onErrorContainer
      : tone === 'warning'
        ? scheme.onWarningContainer
        : tone === 'safe'
          ? scheme.onPrimaryContainer
          : scheme.onSurfaceVariant;
  const Icon = tone === 'warning' || tone === 'danger' ? ShieldAlert : ShieldCheck;
  const altCount = state.alternatives?.length ?? (state.alternative ? 1 : 0);
  const label =
    state.status === 'alternative' && altCount > 0
      ? `${t.transferGuard.alternativesCount(altCount)} · ${t.transferGuard.dockOpenAction}`
      : state.status === 'conductor'
        ? t.transferGuard.conductorTitle
        : formatSlackLabel(state, t) ?? t.transferGuard.active;

  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={`${t.transferGuard.title}: ${label}`}
      style={({ pressed }) => [
        s.guardPill,
        { backgroundColor: bg },
        pressed && { opacity: 0.85 },
      ]}
    >
      <Icon size={14} color={fg} />
      <Text style={[s.guardPillText, { color: fg }]} numberOfLines={1}>
        {label}
      </Text>
      {onPress && <ChevronRight size={13} color={fg} />}
    </Pressable>
  );
}

/** Pionowa oś podróży M3 Expressive z kartami przejazdu i łącznikami pieszymi / przesiadkami. */
export const LegTimeline = memo(function LegTimeline({
  legs,
  observeOnly = false,
  boardedDepartAt,
  legSwapStates,
  onSwapLeg,
  onRetrySwapLeg,
  transferState,
  onOpenTransferProtection,
  deferSecondaryWork = false,
  railLiveLoading = false,
}: {
  legs: Leg[];
  observeOnly?: boolean;
  boardedDepartAt?: string;
  legSwapStates?: ReadonlyMap<string, LegSwapSlotState>;
  onSwapLeg?: (legId: string, direction: SwapDirection) => void;
  onRetrySwapLeg?: (legId: string) => void;
  transferState?: TransferProtectionState;
  onOpenTransferProtection?: () => void;
  deferSecondaryWork?: boolean;
  railLiveLoading?: boolean;
}) {
  const t = useStrings();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const trackUserLocation = !observeOnly && expandedId !== null;
  const [walking, setWalking] = useState(() =>
    trackUserLocation ? isWalkingNow(legs, nowSecOfDay()) : false,
  );
  const walkMps = useWalkSpeedMps();
  // Pozycję GPS wykorzystuje wyłącznie rozwinięta karta odcinka, więc nie uruchamiamy
  // subskrypcji lokalizacji na etapie otwarcia ekranu ze zwiniętymi odcinkami.
  const { location } = useCurrentLocation(trackUserLocation, trackUserLocation && walking);

  useEffect(() => {
    if (!trackUserLocation) {
      setWalking(false);
      return;
    }
    const update = () => setWalking(isWalkingNow(legs, nowSecOfDay()));
    update();
    const timer = setInterval(update, 15000);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') update();
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [legs, trackUserLocation]);

  const toggleLeg = useCallback(
    (id: string) => setExpandedId((prev) => (prev === id ? null : id)),
    [],
  );

  const displayLegs = useMemo(
    () =>
      legs.length > 1
        ? legs.filter(
            (leg) =>
              !(
                leg.mode === 'walk' &&
                (leg.walkM ?? 0) <= 0 &&
                (leg.departAt === leg.arriveAt || leg.fromStop === leg.toStop)
              ),
          )
        : legs,
    [legs],
  );

  const firstTransitId = boardedDepartAt
    ? displayLegs.find((l) => l.mode !== 'walk')?.id
    : undefined;

  const legsKey = useMemo(() => displayLegs.map((l) => l.id).join('|'), [displayLegs]);
  const [mountedCount, setMountedCount] = useState(() =>
    Math.min(displayLegs.length, INITIAL_VISIBLE_LEGS),
  );

  useEffect(() => {
    if (displayLegs.length <= INITIAL_VISIBLE_LEGS) {
      setMountedCount(displayLegs.length);
      return;
    }
    if (deferSecondaryWork) {
      setMountedCount(Math.min(displayLegs.length, INITIAL_VISIBLE_LEGS));
      return;
    }
    let cancelled = false;
    let rafId: number | null = null;
    setMountedCount((prev) => Math.max(prev, Math.min(displayLegs.length, INITIAL_VISIBLE_LEGS)));

    const step = () => {
      if (cancelled) return;
      setMountedCount((prev) => {
        const next = Math.min(displayLegs.length, prev + 1);
        if (next < displayLegs.length) {
          rafId = requestAnimationFrame(step);
        }
        return next;
      });
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [legsKey, displayLegs.length, deferSecondaryWork]);

  const isProtectedBridge = (fromLeg?: Leg | null, toLeg?: Leg | null) =>
    Boolean(
      transferState &&
        fromLeg &&
        toLeg &&
        fromLeg.mode !== 'walk' &&
        toLeg.mode !== 'walk' &&
        transferState.currentLine &&
        transferState.nextLine &&
        fromLeg.line === transferState.currentLine &&
        toLeg.line === transferState.nextLine,
    );

  return (
    <View style={s.list}>
      {displayLegs.map((leg, i) => {
        if (i >= mountedCount) {
          return leg.mode === 'walk' ? (
            <ConnectorSkeleton key={leg.id} />
          ) : (
            <LegCardSkeleton key={leg.id} withAmenities={isTrainLeg(leg)} />
          );
        }
        if (leg.mode === 'walk') {
          const walkMin = walkMinutesFor(leg.walkM ?? 200, walkMps);
          const isSameStop =
            normalizeName(leg.fromStop) === normalizeName(leg.toStop) ||
            leg.fromStop.trim().toLowerCase() === leg.toStop.trim().toLowerCase();
          const prevLeg = displayLegs[i - 1];
          const nextLeg = displayLegs[i + 1];
          const isTransferWalk =
            prevLeg != null &&
            prevLeg.mode !== 'walk' &&
            nextLeg != null &&
            nextLeg.mode !== 'walk';
          const isRailTransfer = isTransferWalk && isTrainLeg(prevLeg) && isTrainLeg(nextLeg);

          let transferWaitMin: number | null = null;
          if (isTransferWalk) {
            let gap =
              timeStringToSeconds(nextLeg.departAt) - timeStringToSeconds(prevLeg.arriveAt);
            if (gap < -43200) gap += 86400;
            if (gap > 0 && gap < 14400) {
              transferWaitMin = Math.round(gap / 60);
            }
          }

          const durationLabel =
            transferWaitMin != null ? t.common.durMin(transferWaitMin) : formatWalkTime(walkMin);

          const headline = isRailTransfer
            ? t.leg.stationTransfer
            : isTransferWalk
              ? leg.walkM && leg.walkM > 0
                ? `${t.leg.transfer} \u00b7 ${t.leg.transferWalkMeters(Math.round(leg.walkM))}`
                : t.leg.transfer
              : leg.walkM && leg.walkM > 0
                ? `${t.leg.walkStep} \u00b7 ${Math.round(leg.walkM)} m`
                : t.leg.walkStep;

          const railWalkSub =
            isRailTransfer && leg.walkM && leg.walkM > 0
              ? t.leg.transferWalkMeters(Math.round(leg.walkM))
              : null;

          return (
            <View key={leg.id} style={s.connectorRow}>
              <View style={s.connectorTimeCol}>
                <Text style={s.connectorTimeText} numberOfLines={1}>
                  {durationLabel}
                </Text>
              </View>

              <View style={s.railCol}>
                <View style={s.connectorTick} />
                <View style={s.walkIconBadge}>
                  <Footprints size={14} color={scheme.onSecondaryContainer} />
                </View>
                <View style={s.connectorTick} />
              </View>

              <View style={s.connectorContentCol}>
                <Text style={s.connectorTitle} numberOfLines={2}>
                  {headline}
                </Text>
                {railWalkSub ? (
                  <Text style={s.connectorSub} numberOfLines={1}>
                    {railWalkSub}
                  </Text>
                ) : !isTransferWalk ? (
                  isSameStop ? (
                    <Text style={s.connectorSub} numberOfLines={1}>
                      {leg.fromStop}
                    </Text>
                  ) : isFallbackOrigin(leg.fromStop) ? (
                    <Text style={s.connectorSub} numberOfLines={1}>
                      {t.connection.walkTo(leg.toStop)}
                    </Text>
                  ) : (
                    <View style={s.connectorSubRow}>
                      <Text style={s.connectorSub} numberOfLines={1}>
                        {leg.fromStop}
                      </Text>
                      <ArrowRight size={11} color={scheme.onSurfaceVariant} />
                      <Text style={s.connectorSub} numberOfLines={1}>
                        {leg.toStop}
                      </Text>
                    </View>
                  )
                ) : !isSameStop ? (
                  <View style={s.connectorSubRow}>
                    <Text style={s.connectorSub} numberOfLines={1}>
                      {leg.fromStop}
                    </Text>
                    <ArrowRight size={11} color={scheme.onSurfaceVariant} />
                    <Text style={s.connectorSub} numberOfLines={1}>
                      {leg.toStop}
                    </Text>
                  </View>
                ) : null}
                {leg.fromEntrance ? (
                  <MetroEntranceBlock
                    t={t}
                    kind="exit"
                    entrance={leg.fromEntrance}
                    metroLeg={prevLeg?.mode === 'subway' ? prevLeg : undefined}
                  />
                ) : null}
                {leg.toEntrance ? (
                  <MetroEntranceBlock
                    t={t}
                    kind="entrance"
                    entrance={leg.toEntrance}
                    metroLeg={nextLeg?.mode === 'subway' ? nextLeg : undefined}
                  />
                ) : null}
                {isTransferWalk && transferState && isProtectedBridge(prevLeg, nextLeg) ? (
                  <TransferGuardPill state={transferState} onPress={onOpenTransferProtection} />
                ) : null}
              </View>
            </View>
          );
        }

        const nextVehicle = displayLegs.slice(i + 1).find((next) => next.mode !== 'walk');
        let transferGap = nextVehicle
          ? timeStringToSeconds(nextVehicle.departAt) - timeStringToSeconds(leg.arriveAt)
          : Infinity;
        if (transferGap < -43200) transferGap += 86400;
        const p90DelaySec =
          leg.p90DelaySec != null && Number.isFinite(leg.p90DelaySec) ? leg.p90DelaySec : 0;
        const p90Buf =
          leg.recommendedTransferBufferSec != null && leg.recommendedTransferBufferSec >= 240
            ? leg.recommendedTransferBufferSec
            : p90DelaySec >= 180
              ? p90DelaySec + 60
              : 0;
        const transferWarningText =
          nextVehicle && leg.line && p90Buf > 0 && transferGap >= 0 && transferGap < p90Buf
            ? t.routeDetails.tightTransferByHistory(
                leg.line,
                Math.max(1, Math.round((p90DelaySec || p90Buf) / 60)),
              )
            : (leg.delayConfidence === 'estimated' || leg.delayConfidence === 'untracked') &&
                transferGap >= 0 &&
                transferGap < 360
              ? t.routeDetails.uncertainTransfer
              : undefined;
        const hasNextLeg = i < displayLegs.length - 1;
        const nextLeg = hasNextLeg ? displayLegs[i + 1] : null;
        const nextLegIsTransit = nextLeg != null && nextLeg.mode !== 'walk';
        const prevDisplayedLeg = i > 0 ? displayLegs[i - 1] : null;
        const showFromEntrance = Boolean(
          leg.fromEntrance &&
            (!prevDisplayedLeg || prevDisplayedLeg.mode !== 'walk' || !prevDisplayedLeg.toEntrance),
        );
        const showToEntrance = Boolean(
          leg.toEntrance &&
            (!nextLeg || nextLeg.mode !== 'walk' || !nextLeg.fromEntrance),
        );
        const showStationAmenities = shouldShowStationAmenities(displayLegs, i, walkMps);
        const isRailImplicitTransfer =
          nextLegIsTransit && isTrainLeg(leg) && isTrainLeg(nextLeg);

        const nextPlatform =
          nextLegIsTransit && nextLeg.platformCode
            ? formatPlatformLabel(t, nextLeg.platformCode, nextLeg.mode, nextLeg.fromStop, nextLeg.trackCode)
            : null;

        const swapSlot =
          isRailOrNationalLeg(leg) || leg.mode === 'bike' ? undefined : legSwapStates?.get(leg.id);

        return (
          <View key={leg.id} style={s.cardContainer}>
            <SwipeableLegCard
              legId={leg.id}
              slot={swapSlot}
              currentLine={leg.line}
              onSwap={onSwapLeg}
              onRetry={onRetrySwapLeg}
              renderCard={(footer) => (
                <TransitLegCard
                  leg={leg}
                  expanded={expandedId === leg.id}
                  userLocation={observeOnly || expandedId !== leg.id ? null : location}
                  allowLive={!observeOnly || leg.live}
                  boardedDepartAt={leg.id === firstTransitId ? boardedDepartAt : undefined}
                  showStationAmenities={showStationAmenities}
                  showFromEntrance={showFromEntrance}
                  showToEntrance={showToEntrance}
                  deferSecondaryWork={deferSecondaryWork}
                  railLiveLoading={railLiveLoading}
                  onToggle={toggleLeg}
                  footer={footer}
                />
              )}
            />

            {transferWarningText ? (
              <View style={s.uncertainBanner}>
                <TriangleAlert size={16} color={scheme.onWarningContainer} />
                <Text style={s.uncertainText}>{transferWarningText}</Text>
              </View>
            ) : null}

            {nextLegIsTransit ? (
              <View style={s.connectorRow}>
                <View style={s.connectorTimeCol}>
                  {transferGap > 0 && transferGap < 14400 ? (
                    <Text style={s.connectorTimeText} numberOfLines={1}>
                      {t.common.durMin(Math.round(transferGap / 60))}
                    </Text>
                  ) : null}
                </View>

                <View style={s.railCol}>
                  <View style={s.connectorTick} />
                  <View style={s.walkIconBadge}>
                    <Footprints size={14} color={scheme.onSecondaryContainer} />
                  </View>
                  <View style={s.connectorTick} />
                </View>

                <View style={s.connectorContentCol}>
                  <Text style={s.connectorTitle} numberOfLines={2}>
                    {isRailImplicitTransfer ? t.leg.stationTransfer : t.leg.transfer}
                  </Text>
                  {nextPlatform ? (
                    <Text style={s.connectorSub} numberOfLines={1}>
                      {`${t.leg.toPrefix}${nextPlatform}`}
                    </Text>
                  ) : null}
                  {transferState && isProtectedBridge(leg, nextLeg) ? (
                    <TransferGuardPill state={transferState} onPress={onOpenTransferProtection} />
                  ) : null}
                </View>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
});

const s = StyleSheet.create({
  list: {
    gap: 10,
  },
  cardContainer: {
    width: '100%',
    gap: 10,
  },
  card: {
    width: '100%',
    backgroundColor: scheme.surfaceContainer,
    borderRadius: shape.extraLarge,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    paddingHorizontal: CARD_PAD_H,
    paddingVertical: 16,
    ...elev.level1,
  },
  gridRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: COL_GAP,
  },
  timeCol: {
    width: TIME_COL_W,
    alignItems: 'flex-end',
    flexShrink: 0,
  },
  endpointTimeCol: {
    width: TIME_COL_W,
    alignItems: 'flex-end',
    flexShrink: 0,
    gap: 2,
  },
  endpointTime: {
    fontSize: 17.5,
    lineHeight: 22,
    fontWeight: '800',
    letterSpacing: -0.4,
    color: scheme.onSurface,
    fontVariant: ['tabular-nums'],
  },
  scheduledStrike: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    color: scheme.onSurfaceVariant,
    textDecorationLine: 'line-through',
    fontVariant: ['tabular-nums'],
  },
  arrivalDelayCaption: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  durationCol: {
    width: TIME_COL_W,
    alignItems: 'flex-end',
    paddingTop: 16,
    flexShrink: 0,
  },
  durationText: {
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: '600',
    color: scheme.onSurfaceVariant,
    fontVariant: ['tabular-nums'],
  },
  railCol: {
    width: RAIL_COL_W,
    alignItems: 'center',
    flexShrink: 0,
  },
  departureNode: {
    width: 12,
    height: 12,
    borderRadius: shape.full,
    borderWidth: 2.5,
    backgroundColor: scheme.surfaceContainer,
    marginTop: 5,
    zIndex: 2,
  },
  departureSpine: {
    position: 'absolute',
    top: 17,
    bottom: 0,
    width: SPINE_W,
  },
  arrivalSpine: {
    position: 'absolute',
    top: 0,
    height: 11,
    width: SPINE_W,
  },
  arrivalNode: {
    width: 12,
    height: 12,
    borderRadius: shape.full,
    marginTop: 5,
    zIndex: 2,
  },
  railContinuous: {
    flex: 1,
    width: SPINE_W,
  },
  railHalfTop: {
    flex: 1,
    width: SPINE_W,
    minHeight: 8,
  },
  railHalfBottom: {
    flex: 1,
    width: SPINE_W,
    minHeight: 8,
  },
  vehicleSquircle: {
    width: 24,
    height: 24,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 3,
  },
  passedStopDot: {
    width: 7,
    height: 7,
    borderRadius: shape.full,
    backgroundColor: scheme.outline,
    zIndex: 2,
  },
  upcomingStopRing: {
    width: 10,
    height: 10,
    borderRadius: shape.full,
    borderWidth: 2.5,
    backgroundColor: scheme.surfaceContainerLow,
    zIndex: 2,
  },
  departureContentCol: {
    flex: 1,
    minWidth: 0,
    gap: 6,
    paddingBottom: 12,
  },
  arrivalContentCol: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  endpointTitle: {
    fontSize: 18,
    lineHeight: 22,
    fontWeight: '800',
    letterSpacing: -0.3,
    color: scheme.onSurface,
  },
  platformBadge: {
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: shape.small,
    backgroundColor: scheme.secondaryContainer,
  },
  platformBadgeText: {
    ...type.labelSmall,
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: '700',
    color: scheme.onSecondaryContainer,
  },
  arrivalMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 8,
    rowGap: 4,
  },
  departureMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 8,
    rowGap: 4,
  },
  doorSideHint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  doorSideText: {
    ...type.labelSmall,
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: '500',
    color: scheme.onSurfaceVariant,
  },
  stopHintBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  stopHintIconWrap: {
    width: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  stopHintBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  stopHintAccentBar: {
    width: 3,
    alignSelf: 'stretch',
    borderRadius: 2,
  },
  stopHintLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  stopHintLabel: {
    ...type.labelMedium,
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: '700',
    color: scheme.onSurface,
  },
  stopHintText: {
    ...type.bodySmall,
    fontSize: 12.5,
    lineHeight: 17.5,
    color: scheme.onSurfaceVariant,
  },
  bodyContentCol: {
    flex: 1,
    minWidth: 0,
    gap: 8,
    paddingBottom: 10,
  },
  lineCard: {
    justifyContent: 'center',
    minHeight: 48,
    backgroundColor: scheme.surfaceContainerHigh,
    borderRadius: shape.large,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  lineCardWithSpecs: {
    padding: 6,
    gap: 6,
  },
  lineCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 32,
  },
  lineCardHeaderWithSpecs: {
    paddingHorizontal: 4,
    paddingTop: 2,
  },
  lineCardPressed: {
    opacity: 0.78,
  },
  lineTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  lineDirection: {
    ...type.titleSmall,
    fontSize: 14.5,
    lineHeight: 19,
    fontWeight: '700',
    color: scheme.onSurface,
  },
  lineAgencySub: {
    ...type.bodySmall,
    fontSize: 12,
    lineHeight: 16,
    color: scheme.onSurfaceVariant,
  },
  liveBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: 14,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  liveBannerSkeleton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 18,
  },
  liveIconWrap: {
    width: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  liveBannerText: {
    ...type.bodySmall,
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17.5,
    color: scheme.onSurfaceVariant,
  },
  liveLeadBold: {
    fontWeight: '700',
  },
  liveInlineMuted: {
    color: scheme.onSurfaceVariant,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  stopsToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    minHeight: 44,
    backgroundColor: scheme.surfaceContainerHigh,
    borderRadius: shape.full,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  stopsToggleBtnExpanded: {
    backgroundColor: scheme.secondaryContainer,
  },
  stopsToggleBtnPressed: {
    opacity: 0.82,
  },
  stopsToggleText: {
    ...type.labelLarge,
    fontSize: 13,
    lineHeight: 17,
    fontWeight: '700',
    color: scheme.onSurface,
    flexShrink: 1,
  },
  stopsToggleTextExpanded: {
    color: scheme.onSecondaryContainer,
  },
  directRideRow: {
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  directRideText: {
    ...type.bodySmall,
    fontSize: 12,
    fontWeight: '600',
    color: scheme.onSurfaceVariant,
  },
  trayAnimClip: {
    marginHorizontal: -TRAY_BLEED,
    overflow: 'hidden',
  },
  trayMeasuredWrap: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  trayOuter: {
    width: '100%',
  },
  trayCard: {
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: 18,
    borderWidth: TRAY_BORDER_W,
    borderColor: scheme.outlineVariant,
    paddingHorizontal: TRAY_BLEED - TRAY_BORDER_W,
  },
  trayCapRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: COL_GAP,
    height: 8,
  },
  trayFooterConnector: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: COL_GAP,
    height: 10,
    paddingHorizontal: TRAY_BLEED,
  },
  capSpacer: {
    flex: 1,
  },
  stopGridRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: COL_GAP,
    minHeight: 44,
  },
  stopTimeCol: {
    width: TIME_COL_W,
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingVertical: 7,
    flexShrink: 0,
  },
  stopTimeSingle: {
    fontSize: 12.5,
    lineHeight: 16,
    fontWeight: '700',
    color: scheme.onSurface,
    fontVariant: ['tabular-nums'],
  },
  stopTimePrimary: {
    fontSize: 12,
    lineHeight: 15,
    fontWeight: '700',
    color: scheme.onSurface,
    fontVariant: ['tabular-nums'],
  },
  stopTimeSecondary: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '500',
    color: scheme.onSurfaceVariant,
    fontVariant: ['tabular-nums'],
  },
  stopTimePassed: {
    color: scheme.onSurfaceVariant,
    fontWeight: '500',
  },
  stopContentCol: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
    paddingVertical: 8,
    paddingRight: 6,
    gap: 2,
  },
  stopName: {
    ...type.bodyMedium,
    fontSize: 14,
    lineHeight: 19,
    fontWeight: '700',
    color: scheme.onSurface,
  },
  stopNamePassed: {
    color: scheme.onSurfaceVariant,
    fontWeight: '500',
  },
  stopNameActive: {
    color: scheme.onSurface,
    fontWeight: '800',
  },
  stopMeta: {
    ...type.bodySmall,
    fontSize: 12,
    lineHeight: 16,
    color: scheme.onSurfaceVariant,
  },
  atStopPill: {
    alignSelf: 'flex-start',
    marginTop: 3,
    backgroundColor: scheme.primaryContainer,
    borderRadius: shape.full,
    paddingHorizontal: 9,
    paddingVertical: 2.5,
  },
  atStopPillText: {
    ...type.labelSmall,
    fontSize: 11,
    fontWeight: '700',
    color: scheme.onPrimaryContainer,
  },
  inTransitRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: COL_GAP,
    minHeight: 38,
  },
  inTransitContent: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
    paddingVertical: 5,
    paddingRight: 6,
  },
  inTransitPill: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    backgroundColor: scheme.primaryContainer,
    borderRadius: shape.full,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  inTransitPillText: {
    ...type.labelSmall,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '700',
    color: scheme.onPrimaryContainer,
  },
  boundaryChip: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: shape.medium,
    backgroundColor: scheme.secondaryContainer,
  },
  boundaryText: {
    flex: 1,
    gap: 1,
  },
  boundaryTitle: {
    ...type.labelMedium,
    color: scheme.onSecondaryContainer,
    fontWeight: '700',
  },
  boundaryDetail: {
    ...type.bodySmall,
    color: scheme.onSecondaryContainer,
    lineHeight: 16,
  },
  skeletonBar: {
    height: 11,
    borderRadius: shape.full,
    backgroundColor: scheme.surfaceContainerHigh,
  },
  uncertainBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: scheme.warningContainer,
    borderRadius: shape.large,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  uncertainText: {
    ...type.bodySmall,
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: '700',
    color: scheme.onWarningContainer,
  },
  connectorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: COL_GAP,
    paddingHorizontal: CARD_PAD_H,
  },
  connectorTimeCol: {
    width: TIME_COL_W,
    alignItems: 'flex-end',
    flexShrink: 0,
  },
  connectorTimeText: {
    fontSize: 12.5,
    lineHeight: 16,
    fontWeight: '700',
    color: scheme.onSurfaceVariant,
    fontVariant: ['tabular-nums'],
  },
  connectorTick: {
    width: 2,
    height: 8,
    backgroundColor: scheme.outlineVariant,
    borderRadius: 1,
  },
  walkIconBadge: {
    width: 28,
    height: 28,
    borderRadius: shape.full,
    backgroundColor: scheme.secondaryContainer,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: 2,
  },
  entranceConnectorWrap: {
    gap: 6,
    marginTop: 6,
  },
  guardPill: {
    marginTop: 6,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    minHeight: 30,
  },
  guardPillText: {
    fontSize: 12,
    fontWeight: '700',
  },
  detourBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
  },
  detourBannerText: {
    ...type.labelMedium,
    color: scheme.onSurfaceVariant,
    fontWeight: '600',
    flexShrink: 1,
  },
  connectorContentCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
    paddingVertical: 4,
  },
  connectorTitle: {
    ...type.labelLarge,
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: '700',
    color: scheme.onSurface,
  },
  connectorSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexWrap: 'wrap',
  },
  connectorSub: {
    ...type.bodySmall,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
    color: scheme.onSurfaceVariant,
    flexShrink: 1,
  },
});
