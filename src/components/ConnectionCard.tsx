import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  type AnimatedStyle,
} from 'react-native-reanimated';
import { AltRoute, ChevronRight, Footprints, M3SolidArrowDown, M3SolidArrowRight, Radar, TriangleAlert } from './icons';
import { hapticTap } from '../services/haptics';
import { motion } from '../theme/motion';
import { elev, scheme, shape, type } from '../theme/tokens';
import { journeyStripModel, interchangeStops } from './journeyStripModel';
import type { Connection } from '../types/models';
import type { ConnectionGroupOption } from '../services/routing/connectionGroups';
import { LineBadge, resolveLegBadgeColors } from './LineBadge';
import { VariantLegChain } from './VariantLegChain';
import { DirectionsWalk } from './DirectionsWalk';
import { LiveSensors } from './LiveDot';
import { ConnectionPeekTarget, type ConnectionPeekHandlers } from './ConnectionPeek';
import { RailAlertsChip } from './RailAlertsChip';
import { useRouteCardTransition } from './RouteCardTransition';
import type { CardSurfaceVariant, TransitionRect } from './routeCardTransitionMath';
import {
  formatDistance,
  formatWalkTime,
  useTransferThresholds,
  useWalkSpeedMps,
  walkMinutesFor,
} from '../services/settings';
import { getActiveCityIdSync } from '../services/cityStore';
import {
  analyzeConnection,
  type ConnectionInsights,
} from './connectionInsights';
import { tr, useStrings } from '../i18n';
import {
  boardingDepartureMs,
  boardingDepartureSec,
  scheduledLegTimes,
} from '../services/routing/connectionTimes';
import { reliabilityNoticeDetail } from './reliabilityNotice';
import { transfersLabel } from './connectionLabels';
import { secondsToTimeString } from '../gtfs/geo';

const PRESS_SPRING = motion.spring.press;
const DASH_COUNT = 20;
const DASH_INDICES = Array.from({ length: DASH_COUNT }, (_, i) => i);

export const JourneyStrip = memo(function JourneyStrip({
  insights,
  dimmed = false,
  interactive = true,
}: {
  insights: ConnectionInsights;
  dimmed?: boolean;
  interactive?: boolean;
}) {
  const s = useStrings();
  const { width } = useWindowDimensions();
  const cityId = getActiveCityIdSync();
  const boxWRef = useRef(0);
  const contentWRef = useRef(0);
  const [stripOverflows, setStripOverflows] = useState(false);

  const syncStripOverflow = useCallback(
    (boxW: number, contentW: number) => {
      if (!interactive) return;
      const next = boxW > 0 && contentW > boxW + 2;
      setStripOverflows((prev) => (prev === next ? prev : next));
    },
    [interactive],
  );

  const { steps, segments, pinFinalWalk } = useMemo(() =>
    journeyStripModel(insights, dimmed, (leg) => resolveLegBadgeColors({ leg, compact: true, cityId }).bg),
    [insights, cityId, dimmed]);

  if (insights.transitLegs.length === 0) return null;

  const stripItems = steps.map((step) => {
    if (step.kind === 'leg') {
      return (
        <LineBadge
          key={step.key}
          leg={step.leg}
          compact
          maxWidth={Math.min(width, 640) - 128}
        />
      );
    }

    if (step.kind === 'risk') {
      const critical = step.risk.level === 'critical';
      const fg = critical ? scheme.onErrorContainer : scheme.onWarningContainer;
      const timeLabel = step.risk.slackMin <= 0 ? "<1'" : `${step.risk.slackMin}'`;
      return (
        <View
          key={step.key}
          style={[
            styles.riskConnector,
            critical ? styles.riskConnectorCritical : styles.riskConnectorTight,
          ]}
        >
          <TriangleAlert size={11} color={fg} />
          {step.walkMin > 0 && <DirectionsWalk size={12} color={fg} />}
          <Text style={[styles.riskConnectorText, { color: fg }]}>{timeLabel}</Text>
        </View>
      );
    }

    return (
      <View key={step.key} style={styles.walkStep}>
        <DirectionsWalk size={13} color={scheme.onSurfaceVariant} />
        <Text style={styles.walkMinutes}>{`${step.walkMin}'`}</Text>
      </View>
    );
  });

  // Większość kart ma 1-2 etapy i nigdy nie przelewa szerokości: zwykły View
  // omija montaż natywnego HorizontalScrollView i podwójny layout pass w FlatList.
  const needsHorizontalScroll = interactive && (steps.length > 2 || pinFinalWalk);

  return (
    <View
      style={[styles.stripSurface, dimmed && styles.stripSurfaceDimmed]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={styles.stripTopRow}>
        {needsHorizontalScroll ? (
          <ScrollView
            horizontal
            style={styles.stripScroll}
            contentContainerStyle={styles.stripContent}
            showsHorizontalScrollIndicator={false}
            scrollEnabled={stripOverflows}
            nestedScrollEnabled={stripOverflows}
            onLayout={(event) => {
              const w = event.nativeEvent.layout.width;
              boxWRef.current = w;
              syncStripOverflow(w, contentWRef.current);
            }}
            onContentSizeChange={(w) => {
              contentWRef.current = w;
              syncStripOverflow(boxWRef.current, w);
            }}
          >
            {stripItems}
          </ScrollView>
        ) : (
          <View style={[styles.stripScroll, styles.stripContent]}>{stripItems}</View>
        )}

        {pinFinalWalk && (
          <View style={styles.pinnedFinalWalk}>
            <DirectionsWalk size={13} color={scheme.onWarningContainer} />
            <Text style={styles.pinnedFinalWalkText} numberOfLines={1}>
              {s.connection.finalWalkPill(insights.finalWalkMin)}
            </Text>
          </View>
        )}
      </View>

      {segments.length > 0 && (
        <View style={styles.proportionBar}>
          {segments.map((seg) => {
            if (seg.kind === 'longWalk') {
              return (
                <View
                  key={seg.key}
                  style={[
                    styles.barLongWalk,
                    { flexGrow: Math.max(1, seg.min), flexBasis: 0 },
                  ]}
                >
                  {DASH_INDICES.map((idx) => (
                    <View key={idx} style={styles.barDash} />
                  ))}
                </View>
              );
            }

            const barColor =
              seg.kind === 'leg'
                ? seg.color
                : seg.kind === 'riskCritical'
                  ? scheme.error
                  : seg.kind === 'riskTight'
                    ? scheme.warning
                    : scheme.outlineVariant;

            return (
              <View
                key={seg.key}
                style={[
                  styles.barSegment,
                  {
                    flexGrow: Math.max(1, seg.min),
                    flexBasis: 0,
                    backgroundColor: barColor,
                  },
                ]}
              />
            );
          })}
        </View>
      )}
    </View>
  );
});

function useConnectionCardModel(item: Connection, dimmed: boolean, tick: number) {
  const s = useStrings();
  const { width, fontScale } = useWindowDimensions();

  const verticalTimes = (width - 64) / fontScale < 148;
  const walkMps = useWalkSpeedMps();
  const thresholds = useTransferThresholds();
  const now = useMemo(() => new Date(), [tick]);

  const boarding = useMemo(() => item.legs.filter((l) => l.mode !== 'walk'), [item.legs]);
  const walkOnly = boarding.length === 0;
  const insights = useMemo(
    () => analyzeConnection(item, walkMps, thresholds),
    [item, walkMps, thresholds],
  );
  const transfers = useMemo(() => interchangeStops(item.interchange), [item.interchange]);

  const departureMs = boardingDepartureMs(item, now);
  const departAt = walkOnly ? item.departAt : secondsToTimeString(boardingDepartureSec(item));
  const firstVehicle = boarding[0];
  const notice = reliabilityNoticeDetail(boarding, s);
  const firstVehicleHasDelay =
    firstVehicle?.delaySec != null && Number.isFinite(firstVehicle.delaySec);
  const isEstimatedDelay =
    !item.boarded &&
    !firstVehicle?.live &&
    firstVehicle?.delayConfidence === 'estimated' &&
    firstVehicleHasDelay &&
    item.delayMin !== 0;
  const scheduledDeparture =
    !item.boarded &&
    (firstVehicle?.live || isEstimatedDelay) &&
    firstVehicleHasDelay &&
    Math.round((firstVehicle.delaySec ?? 0) / 60) === item.delayMin
      ? scheduledLegTimes(firstVehicle, boardingDepartureSec(item)).departure
      : undefined;
  const minsAgo =
    !item.boarded && item.departureSec > 0
      ? Math.floor((now.getTime() - departureMs) / 60000)
      : -1;
  const historical = minsAgo >= 1;

  const effectiveMin =
    item.departureSec > 0
      ? Math.max(0, Math.ceil((departureMs - now.getTime()) / 60000))
      : item.departInMin;

  const walkM = walkOnly ? item.legs[0]?.walkM : undefined;
  const walkMin = item.durationMin || (walkM != null ? walkMinutesFor(walkM, walkMps) : 1);

  const departureText = item.boarded
    ? s.connection.inVehicleNow
    : historical
      ? minsAgo <= 1
        ? tr().common.departJustAgo
        : tr().common.departAgo(minsAgo)
      : walkOnly && walkM != null
        ? formatWalkTime(walkMin)
        : effectiveMin <= 0
          ? tr().common.departNow
          : effectiveMin > 59
            ? departAt
            : tr().common.departIn(effectiveMin);

  const showLiveOnTime =
    item.live &&
    firstVehicleHasDelay &&
    item.delayMin === 0 &&
    !item.boarded &&
    !dimmed &&
    !walkOnly;
  const showDelayPill =
    !notice &&
    (item.live || isEstimatedDelay) &&
    item.delayMin !== 0 &&
    !item.boarded &&
    !dimmed &&
    !walkOnly;

  const departureColor =
    dimmed || historical
      ? scheme.onSurfaceVariant
      : item.boarded || showLiveOnTime
        ? scheme.primary
        : walkOnly && insights.hasLongDestinationWalk
          ? scheme.warning
          : scheme.onSurface;

  const linesSummary = boarding
    .map((b) => b.line)
    .filter(Boolean)
    .join(', ');
  const transferSummary = walkOnly ? s.connection.walkLeg : transfersLabel(item.transfers);
  const transferA11y = [transferSummary, ...transfers].join(' • ');

  const contextRightText = walkOnly
    ? s.connection.walkLeg
    : transfers.length > 0
      ? `${transferSummary} · ${transfers.join(' · ')}`
      : item.boarded && insights.lastTransitStop
        ? `${transferSummary} · ${s.connection.exitStopLabel(insights.lastTransitStop)}`
        : insights.firstBoardingStop
          ? `${transferSummary} · ${s.connection.fromStopLabel(insights.firstBoardingStop)}`
          : transferSummary;

  const worstRisk = !dimmed ? insights.worstTransferRisk : undefined;
  const riskA11yText = worstRisk
    ? s.connection.riskyTransferA11y(worstRisk.stopName, worstRisk.slackMin)
    : undefined;
  const longWalkA11yText = insights.hasLongDestinationWalk
    ? s.connection.longWalkA11y(insights.destinationWalkMin)
    : undefined;

  const accessibilityDesc = [
    tr().connection.cardA11y(
      departureText,
      item.durationMin,
      departAt,
      item.arriveAt,
      walkOnly ? tr().connection.walkRoute : transferA11y,
      linesSummary,
    ),
    riskA11yText,
    longWalkA11yText,
    notice?.text,
  ]
    .filter(Boolean)
    .join('. ');

  const showLongWalkStyle = insights.hasLongDestinationWalk && !dimmed && !item.boarded;
  const surfaceVariant: CardSurfaceVariant = dimmed
    ? 'past'
    : item.boarded
      ? 'boarded'
      : showLongWalkStyle
        ? 'longWalk'
        : 'default';

  return {
    s,
    fontScale,
    verticalTimes,
    walkOnly,
    insights,
    departAt,
    notice,
    scheduledDeparture,
    walkM,
    departureText,
    showLiveOnTime,
    showDelayPill,
    isEstimatedDelay,
    departureColor,
    contextRightText,
    accessibilityDesc,
    showLongWalkStyle,
    surfaceVariant,
  };
}

type ConnectionCardModel = ReturnType<typeof useConnectionCardModel>;

function ConnectionCardBody({
  item,
  dimmed,
  model,
  interactive = true,
  onStripLayout,
  stripAnimatedStyle,
}: {
  item: Connection;
  dimmed: boolean;
  model: ConnectionCardModel;
  interactive?: boolean;
  onStripLayout?: (event: LayoutChangeEvent) => void;
  stripAnimatedStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
}) {
  const {
    s,
    fontScale,
    verticalTimes,
    walkOnly,
    insights,
    departAt,
    notice,
    scheduledDeparture,
    walkM,
    departureText,
    showLiveOnTime,
    showDelayPill,
    isEstimatedDelay,
    departureColor,
    contextRightText,
  } = model;

  const detourInfo = useMemo(() => {
    const lines: string[] = [];
    let allShortened = true;
    let allTemporary = true;
    let hasAny = false;
    let firstEstimated = false;
    let lastEstimated = false;
    const transitLegs = item.legs.filter((l) => l.mode !== 'walk' && l.mode !== 'bike');
    for (let i = 0; i < transitLegs.length; i++) {
      const l = transitLegs[i];
      if (!l.detour) continue;
      hasAny = true;
      if (l.line && !lines.includes(l.line)) lines.push(l.line);
      if (l.detour.change !== 'shortened') allShortened = false;
      if (l.detour.change !== 'temporary_line') allTemporary = false;
      if (i === 0 && (l.detour.boardsOnDetour || l.detour.change === 'temporary_line')) {
        firstEstimated = true;
      }
      if (i === transitLegs.length - 1 && l.detour.estimatedTimes) lastEstimated = true;
    }
    if (!hasAny || lines.length === 0) return null;
    const joined = lines.join(', ');
    return {
      text: allTemporary
        ? s.connection.temporaryLineInline(joined)
        : allShortened
          ? s.connection.detourShortenedInline(joined)
          : s.connection.detourInline(joined),
      firstEstimated,
      lastEstimated,
    };
  }, [item.legs, s]);

  return (
    <>
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Text style={[styles.departure, { color: departureColor }]}>
            {walkOnly ? s.connection.walkRoute : departureText}
          </Text>

          {showLiveOnTime && (
            <View style={styles.onTimePill}>
              <LiveSensors
                size={13}
                color={scheme.onSuccessContainer}
                pulse={false}
              />
              <Text style={styles.onTimePillText}>{s.connection.onTimeBadge}</Text>
            </View>
          )}

          {showDelayPill && (
            <View
              style={[
                styles.delayPill,
                isEstimatedDelay
                  ? styles.delayPillEstimated
                  : item.delayMin > 0
                    ? styles.delayPillLate
                    : styles.delayPillEarly,
              ]}
            >
              {isEstimatedDelay && (
                <Radar size={13} color={scheme.onWarningContainer} />
              )}
              <Text
                style={[
                  styles.delayPillText,
                  {
                    color:
                      !isEstimatedDelay && item.delayMin > 0
                        ? scheme.onErrorContainer
                        : scheme.onWarningContainer,
                  },
                ]}
              >
                {isEstimatedDelay
                  ? item.delayMin > 0
                    ? s.routeDetails.estimatedLate(item.delayMin)
                    : s.routeDetails.estimatedEarly(-item.delayMin)
                  : item.delayMin > 0
                    ? `+${item.delayMin} min`
                    : `${item.delayMin} min`}
              </Text>
            </View>
          )}
        </View>

        <View style={styles.headerRight}>
          <RailAlertsChip connection={item} dimmed={dimmed} />
          <View style={[styles.durationPill, dimmed && styles.durationPillDimmed]}>
            <Text style={[styles.durationText, dimmed && styles.durationTextDimmed]}>
              {s.common.durMin(item.durationMin)}
            </Text>
          </View>
        </View>
      </View>

      <View style={[styles.timeRow, fontScale > 1.3 && styles.timeRowStacked]}>
        <View style={[styles.timeRange, verticalTimes && styles.timeRangeStacked]}>
          <Text style={[styles.departClock, dimmed && styles.textDimmed]}>
            {detourInfo?.firstEstimated || isEstimatedDelay ? `~${departAt}` : departAt}
          </Text>
          {verticalTimes ? (
            <M3SolidArrowDown
              size={15}
              color={dimmed ? scheme.onSurfaceVariant : scheme.primary}
            />
          ) : (
            <M3SolidArrowRight
              size={15}
              width={22}
              color={dimmed ? scheme.onSurfaceVariant : scheme.primary}
            />
          )}
          <Text style={[styles.arriveClock, dimmed && styles.textDimmed]}>
            {detourInfo?.lastEstimated ? `~${item.arriveAt}` : item.arriveAt}
          </Text>
          {scheduledDeparture != null && (item.live || isEstimatedDelay) && item.delayMin !== 0 && (
            <Text style={styles.plannedInline}>
              {s.connection.plannedShort(secondsToTimeString(scheduledDeparture))}
            </Text>
          )}
        </View>

        <Text
          style={styles.contextRight}
          numberOfLines={fontScale > 1.3 ? 2 : 1}
          ellipsizeMode="tail"
        >
          {contextRightText}
        </Text>
      </View>

      {walkOnly ? (
        <View
          style={[
            styles.walkOnlyBox,
            insights.hasLongDestinationWalk && !dimmed && styles.walkOnlyBoxLong,
            dimmed && styles.stripSurfaceDimmed,
          ]}
        >
          <View
            style={[
              styles.walkIconBadge,
              insights.hasLongDestinationWalk && !dimmed && styles.walkIconBadgeLong,
            ]}
          >
            <Footprints
              size={16}
              color={
                insights.hasLongDestinationWalk && !dimmed
                  ? scheme.onWarningContainer
                  : scheme.onSurfaceVariant
              }
            />
          </View>
          <Text
            style={[
              styles.walkOnlyLabel,
              insights.hasLongDestinationWalk && !dimmed && styles.walkOnlyLabelLong,
            ]}
          >
            {s.connection.walkAll}
            {walkM != null && walkM > 0 ? ` · ${formatDistance(walkM)}` : ''}
          </Text>
        </View>
      ) : insights.transitLegs.length > 0 ? (
        stripAnimatedStyle ? (
          <Animated.View style={stripAnimatedStyle}>
            <JourneyStrip insights={insights} dimmed={dimmed} interactive={interactive} />
          </Animated.View>
        ) : onStripLayout ? (
          <View collapsable={false} onLayout={onStripLayout}>
            <JourneyStrip insights={insights} dimmed={dimmed} interactive={interactive} />
          </View>
        ) : (
          <JourneyStrip insights={insights} dimmed={dimmed} interactive={interactive} />
        )
      ) : null}

      {detourInfo && (
        <View style={styles.detourRow}>
          <AltRoute size={13} color={scheme.onSurfaceVariant} />
          <Text style={styles.detourRowText} numberOfLines={1}>
            {detourInfo.text}
          </Text>
        </View>
      )}

      {notice && (
        <Text
          style={[
            styles.noticeText,
            {
              color:
                notice.tone === 'error'
                  ? scheme.error
                  : notice.tone === 'warning'
                    ? scheme.warning
                    : scheme.onSurfaceVariant,
            },
          ]}
        >
          {notice.text}
        </Text>
      )}
    </>
  );
}

/** Zgrupowane warianty przesiadkowe współdzielące pierwszy kurs karty głównej. */
const ConnectionCardVariants = memo(function ConnectionCardVariants({
  alternatives,
  primaryLines,
  dimmed,
  interactive = true,
  onSelect,
}: {
  alternatives: ConnectionGroupOption[];
  primaryLines: string[];
  dimmed: boolean;
  interactive?: boolean;
  onSelect?: (connection: Connection) => void;
}) {
  const s = useStrings();
  const primaryLineSet = useMemo(() => new Set(primaryLines), [primaryLines]);
  if (alternatives.length === 0) return null;

  return (
    <View style={styles.variantsSection}>
      <View style={styles.variantsHeader}>
        <Text style={styles.variantsHeading}>{s.connection.variantAlternativeHeading}</Text>
        <View style={styles.variantsHeaderLine} />
      </View>
      <View style={styles.variantsBox}>
        {alternatives.map((opt, idx) => {
          const contTags = opt.continuationLegs
            .map((leg) => leg.line || leg.mode)
            .filter(Boolean);
          const sameLineAsPrimary =
            contTags.length > 0 && contTags.every((tag) => primaryLineSet.has(tag));
          const showStopFallback = sameLineAsPrimary && Boolean(opt.firstTransferStop);

          const chainLabel = opt.transitSteps
            .map((step) => step.leg.line || step.leg.mode)
            .filter(Boolean)
            .join(', ');
          const a11ySummary = showStopFallback
            ? `${chainLabel}, ${opt.firstTransferStop}`
            : chainLabel;
          const a11yLabel = s.connection.variantCardA11y(a11ySummary, opt.connection.arriveAt);

          const rowBody = (
            <>
              {opt.savedMin > 0 && (
                <View style={styles.variantTopRow}>
                  <AltRoute
                    size={13}
                    color={dimmed ? scheme.onSurfaceVariant : scheme.primary}
                  />
                  <Text style={[styles.variantFasterText, dimmed && styles.textDimmed]}>
                    {s.connection.variantFasterBy(opt.savedMin)}
                  </Text>
                </View>
              )}

              <View style={styles.variantBottomRow}>
                <View style={styles.variantLeft}>
                  <VariantLegChain steps={opt.transitSteps} dimmed={dimmed} dense />
                  {showStopFallback && (
                    <View style={styles.variantStopChip}>
                      <Text style={styles.variantStopChipText} numberOfLines={1}>
                        {opt.firstTransferStop}
                      </Text>
                    </View>
                  )}
                </View>

                <View style={styles.variantRight}>
                  <Text style={[styles.variantArrive, dimmed && styles.textDimmed]}>
                    {opt.connection.arriveAt}
                  </Text>
                  <ChevronRight size={12} color={scheme.onSurfaceVariant} />
                </View>
              </View>
            </>
          );

          if (!interactive) {
            return (
              <View
                key={opt.connection.id}
                style={[styles.variantRow, idx > 0 && styles.variantRowDivider]}
              >
                {rowBody}
              </View>
            );
          }

          return (
            <Pressable
              key={opt.connection.id}
              onPress={() => {
                hapticTap();
                onSelect?.(opt.connection);
              }}
              accessibilityRole="button"
              accessibilityLabel={a11yLabel}
              style={({ pressed }) => [
                styles.variantRow,
                idx > 0 && styles.variantRowDivider,
                pressed && styles.variantRowPressed,
              ]}
            >
              {rowBody}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

/** Nieinteraktywna kopia karty używana w kontenerowym przejściu do ekranu szczegółów. */
export const ConnectionCardMorphPreview = memo(function ConnectionCardMorphPreview({
  item,
  dimmed = false,
  stripAnimatedStyle,
  alternatives,
}: {
  item: Connection;
  dimmed?: boolean;
  stripAnimatedStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
  alternatives?: ConnectionGroupOption[];
}) {
  const model = useConnectionCardModel(item, dimmed, 0);
  const hasAlts = (alternatives?.length ?? 0) > 0;
  const primaryLines = useMemo(
    () =>
      item.legs
        .filter((leg) => leg.mode !== 'walk')
        .map((leg) => leg.line || leg.mode),
    [item.legs],
  );
  return (
    <View
      style={[
        styles.cardShell,
        model.showLongWalkStyle && styles.longWalkCard,
        item.boarded && styles.boardedCard,
        dimmed && styles.pastCard,
        styles.morphGhostCard,
        item.boarded && styles.morphGhostBoardedTint,
      ]}
    >
      <View style={[styles.primaryArea, hasAlts && styles.primaryAreaWithAlts]}>
        <ConnectionCardBody
          item={item}
          dimmed={dimmed}
          model={model}
          interactive={false}
          stripAnimatedStyle={stripAnimatedStyle}
        />
      </View>
      {hasAlts && alternatives && (
        <ConnectionCardVariants
          alternatives={alternatives}
          primaryLines={primaryLines}
          dimmed={dimmed}
          interactive={false}
        />
      )}
    </View>
  );
});

export const ConnectionCard = memo(function ConnectionCard({
  item,
  onPress,
  dimmed = false,
  tick = 0,
  peek,
  alternatives,
  onSelectAlternative,
}: {
  item: Connection;
  onPress: (item: Connection) => void;
  /** historyczne (przeszłe) połączenie: przygaszony wygląd tła karty */
  dimmed?: boolean;
  /** Zmienia się co interwał, żeby odliczanie „za X min” nie zamarzło pod memo. */
  tick?: number;
  peek?: ConnectionPeekHandlers;
  alternatives?: ConnectionGroupOption[];
  onSelectAlternative?: (connection: Connection) => void;
}) {
  const reduceMotion = useReducedMotion();
  const transition = useRouteCardTransition();
  const [focused, setFocused] = useState(false);
  const press = useSharedValue(0);
  const cardBoundsRef = useRef<View>(null);
  const stripLocalRectRef = useRef<TransitionRect | null>(null);

  const model = useConnectionCardModel(item, dimmed, tick);
  const hasAlts = (alternatives?.length ?? 0) > 0;
  const primaryLines = useMemo(
    () =>
      item.legs
        .filter((leg) => leg.mode !== 'walk')
        .map((leg) => leg.line || leg.mode),
    [item.legs],
  );
  const variantRef = useRef<CardSurfaceVariant>(model.surfaceVariant);
  variantRef.current = model.surfaceVariant;
  const dimmedRef = useRef(dimmed);
  dimmedRef.current = dimmed;

  useEffect(() => {
    if (!transition) return undefined;
    return transition.registerCard(item.id, {
      viewRef: cardBoundsRef,
      getStripLocalRect: () => stripLocalRectRef.current,
      getVariant: () => variantRef.current,
      getDimmed: () => dimmedRef.current,
    });
  }, [item.id, transition]);

  useEffect(() => {
    if (model.walkOnly || model.insights.transitLegs.length === 0) {
      stripLocalRectRef.current = null;
    }
  }, [model.insights.transitLegs.length, model.walkOnly]);

  const handleStripLayout = useCallback((event: LayoutChangeEvent) => {
    const { x, y, width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) {
      stripLocalRectRef.current = { x, y, width, height };
    }
  }, []);

  const animatedCardStyle = useAnimatedStyle(() => {
    if (reduceMotion) return {};
    return {
      opacity: 1 - press.value * 0.05,
      transform: [{ scale: 1 - press.value * 0.016 }],
    };
  });

  const setPress = useCallback(
    (value: number) => {
      if (reduceMotion) return;
      press.value = withSpring(value, PRESS_SPRING);
    },
    [press, reduceMotion],
  );

  const handlePress = useCallback(() => {
    hapticTap();
    onPress(item);
  }, [item, onPress]);

  return (
    <View ref={cardBoundsRef} collapsable={false}>
      <Animated.View
        style={[
          styles.cardShell,
          model.showLongWalkStyle && styles.longWalkCard,
          item.boarded && styles.boardedCard,
          dimmed && styles.pastCard,
          focused && styles.focused,
          animatedCardStyle,
        ]}
      >
        <ConnectionPeekTarget item={item} handlers={peek}>
          <Pressable
            collapsable={false}
            unstable_pressDelay={55}
            onPress={handlePress}
            onPressIn={() => setPress(1)}
            onPressOut={() => setPress(0)}
            accessibilityRole="button"
            accessibilityLabel={model.accessibilityDesc}
            accessibilityHint={peek ? model.s.connection.previewHint : undefined}
            accessibilityActions={
              peek
                ? [{ name: 'activate' }, { name: 'longpress', label: model.s.connection.previewTitle }]
                : undefined
            }
            onAccessibilityTap={handlePress}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === 'longpress') peek?.show(item, true);
              if (event.nativeEvent.actionName === 'activate') handlePress();
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            style={[styles.primaryArea, hasAlts && styles.primaryAreaWithAlts]}
          >
            <ConnectionCardBody
              item={item}
              dimmed={dimmed}
              model={model}
              onStripLayout={handleStripLayout}
            />
          </Pressable>
        </ConnectionPeekTarget>

        {hasAlts && alternatives && (
          <ConnectionCardVariants
            alternatives={alternatives}
            primaryLines={primaryLines}
            dimmed={dimmed}
            onSelect={onSelectAlternative ?? onPress}
          />
        )}
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  cardShell: {
    backgroundColor: scheme.surfaceContainer,
    borderRadius: shape.extraLarge,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    ...elev.level1,
  },
  primaryArea: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 10,
  },
  primaryAreaWithAlts: {
    paddingBottom: 8,
  },
  variantsSection: {
    paddingHorizontal: 16,
    paddingBottom: 14,
    gap: 8,
  },
  variantsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  variantsHeading: {
    ...type.labelSmall,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    color: scheme.onSurfaceVariant,
  },
  variantsHeaderLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
    backgroundColor: scheme.outlineVariant + '80',
  },
  variantsBox: {
    backgroundColor: scheme.surfaceContainerHigh,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant + '85',
    overflow: 'hidden',
  },
  variantRow: {
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 5,
  },
  variantRowDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: scheme.outlineVariant + '55',
  },
  variantRowPressed: {
    backgroundColor: scheme.surfaceContainerHighest,
  },
  variantTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  variantFasterText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    color: scheme.primary,
    fontVariant: ['tabular-nums'],
  },
  variantBottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  variantLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingLeft: 7,
  },
  variantStopChip: {
    maxWidth: 132,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: shape.small,
    backgroundColor: scheme.surfaceContainerHighest,
  },
  variantStopChipText: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: '700',
    color: scheme.onSurface,
  },
  variantRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 0,
  },
  variantArrive: {
    fontSize: 12,
    lineHeight: 15,
    fontWeight: '700',
    color: scheme.onSurface,
    fontVariant: ['tabular-nums'],
  },
  morphGhostCard: {
    backgroundColor: 'transparent',
    borderColor: 'transparent',
    shadowOpacity: 0,
    elevation: 0,
  },
  morphGhostBoardedTint: {
    backgroundColor: scheme.primaryContainer + '35',
  },
  boardedCard: {
    backgroundColor: scheme.primaryContainer + '35',
    borderWidth: 1.5,
    borderColor: scheme.primary + '85',
  },
  longWalkCard: {
    backgroundColor: scheme.surfaceContainer,
    borderWidth: 1.5,
    borderColor: scheme.warning + '75',
  },
  pastCard: {
    backgroundColor: scheme.surfaceContainerLow,
    borderColor: scheme.outlineVariant + '55',
    shadowOpacity: 0,
    elevation: 0,
  },
  focused: {
    borderWidth: 2,
    borderColor: scheme.primary,
  },
  headerRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 10,
    rowGap: 6,
  },
  headerLeft: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    flexShrink: 1,
  },
  headerRight: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 6,
  },
  departure: {
    fontSize: 25,
    lineHeight: 29,
    fontWeight: '800',
    letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
  },
  onTimePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: shape.full,
    backgroundColor: scheme.successContainer,
  },
  onTimePillText: {
    ...type.labelMedium,
    color: scheme.onSuccessContainer,
    fontWeight: '700',
  },
  delayPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: shape.full,
  },
  delayPillLate: {
    backgroundColor: scheme.errorContainer,
  },
  delayPillEarly: {
    backgroundColor: scheme.warningContainer,
  },
  delayPillEstimated: {
    backgroundColor: scheme.warningContainer,
    borderWidth: 1,
    borderColor: scheme.warning,
  },
  delayPillText: {
    ...type.labelMedium,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  durationPill: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: shape.full,
    backgroundColor: scheme.secondaryContainer,
  },
  durationPillDimmed: {
    backgroundColor: scheme.surfaceContainerHigh,
  },
  durationText: {
    fontSize: 13,
    lineHeight: 17,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    color: scheme.onSecondaryContainer,
  },
  durationTextDimmed: {
    color: scheme.onSurfaceVariant,
  },
  timeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  timeRowStacked: {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 4,
  },
  timeRange: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  timeRangeStacked: {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 2,
  },
  departClock: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '800',
    color: scheme.onSurface,
    fontVariant: ['tabular-nums'],
  },
  arriveClock: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '600',
    color: scheme.onSurfaceVariant,
    fontVariant: ['tabular-nums'],
  },
  plannedInline: {
    fontSize: 13,
    lineHeight: 18,
    color: scheme.onSurfaceVariant,
    fontVariant: ['tabular-nums'],
    marginLeft: 2,
  },
  textDimmed: {
    color: scheme.onSurfaceVariant,
  },
  contextRight: {
    ...type.bodySmall,
    fontSize: 13,
    lineHeight: 18,
    color: scheme.onSurfaceVariant,
    flexShrink: 1,
    textAlign: 'right',
  },
  stripSurface: {
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    paddingHorizontal: 10,
    paddingVertical: 10,
    gap: 9,
  },
  stripSurfaceDimmed: {
    opacity: 0.72,
  },
  stripTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stripScroll: {
    flex: 1,
    minWidth: 0,
  },
  stripContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  walkStep: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: shape.full,
    minHeight: 26,
    backgroundColor: scheme.surfaceContainerHigh,
  },
  walkMinutes: {
    fontSize: 12,
    lineHeight: 14,
    fontWeight: '700',
    color: scheme.onSurfaceVariant,
    fontVariant: ['tabular-nums'],
  },
  riskConnector: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: shape.full,
    minHeight: 26,
  },
  riskConnectorTight: {
    backgroundColor: scheme.warningContainer,
  },
  riskConnectorCritical: {
    backgroundColor: scheme.errorContainer,
  },
  riskConnectorText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  pinnedFinalWalk: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    minHeight: 26,
    borderRadius: shape.full,
    backgroundColor: scheme.warningContainer,
    flexShrink: 0,
  },
  pinnedFinalWalkText: {
    fontSize: 12,
    lineHeight: 14,
    fontWeight: '700',
    color: scheme.onWarningContainer,
    fontVariant: ['tabular-nums'],
  },
  proportionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  barSegment: {
    height: 5,
    borderRadius: shape.full,
    minWidth: 10,
  },
  barLongWalk: {
    height: 5,
    minWidth: 28,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    overflow: 'hidden',
  },
  barDash: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: scheme.warning,
    flexShrink: 0,
  },
  walkOnlyBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  walkOnlyBoxLong: {
    backgroundColor: scheme.warningContainer,
    borderColor: scheme.warning + '50',
  },
  walkIconBadge: {
    width: 30,
    height: 30,
    borderRadius: shape.full,
    backgroundColor: scheme.surfaceContainerHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  walkIconBadgeLong: {
    backgroundColor: scheme.surfaceContainerLow + '40',
  },
  walkOnlyLabel: {
    ...type.labelLarge,
    color: scheme.onSurfaceVariant,
    fontWeight: '600',
  },
  walkOnlyLabelLong: {
    color: scheme.onWarningContainer,
    fontWeight: '700',
  },
  detourRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  detourRowText: {
    ...type.labelSmall,
    color: scheme.onSurfaceVariant,
    fontWeight: '600',
  },
  noticeText: {
    ...type.labelSmall,
    color: scheme.error,
    fontWeight: '700',
  },
});
