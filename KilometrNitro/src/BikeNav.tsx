import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TransitMap } from 'app-transitmap';
import { ScrollView, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getCity } from '../../src/cities';
import { formatDistance } from '../../src/services/settings';
import { loadBundledMapLibreHead } from '../../src/map/bundledMapLibre';
import { buildBikeNavMapDocument } from '../../src/map/bikeNavMapDocument';
import { useActiveCityId } from '../../src/services/cityStore';
import { useCurrentLocation } from '../../src/services/currentLocation';
import { acquireMapServerForRoute, type MapServerLease } from '../../src/services/mapServerLease';
import { loadBikeNavigationPlan, loadWalkNavigationPlan } from '../../src/services/bikeNavigation/routeLoader';
import {
  buildLiveNavGuidance,
  clearActiveNavGuidance,
  publishActiveNavGuidance,
} from '../../src/services/notifications/liveNavGuidance';
import { useStopHint } from '../../src/services/stopHints';
import { BikeNavigationTracker, type BikeNavSnapshot } from '../../src/services/bikeNavigation/tracker';
import {
  enqueueWilgaPrefetch,
  ensureWilgaReady,
  getWilgaState,
  speakWilgaCue,
  stopWilgaSpeech,
  subscribeWilgaState,
  type WilgaEngineState,
} from '../../src/services/bikeNavigation/wilgaVoiceEngine';
import type {
  BikeManeuverKind,
  BikeNavStep,
  BikeNavigationPlan,
  NavMode,
  WalkDestinationMeta,
} from '../../src/services/bikeNavigation/types';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { useThemeSetting } from '../../src/theme/personalization';
import { Button } from './Controls';
import { Icon, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { MapHost } from './MapHost';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { useFocusEffect } from './platform/focus';
import { formatStopTitle } from './textFormat';

function maneuverIcon(kind: BikeManeuverKind, mode: NavMode = 'bike'): IconName {
  switch (kind) {
    case 'right': return 'turn-right';
    case 'left': return 'turn-left';
    case 'slightRight': return 'turn-slight-right';
    case 'slightLeft': return 'turn-slight-left';
    case 'sharpRight': return 'turn-sharp-right';
    case 'sharpLeft': return 'turn-sharp-left';
    case 'forkRight': return 'fork-right';
    case 'forkLeft': return 'fork-left';
    case 'roundabout': return 'roundabout-right';
    case 'uturn': return 'u-turn-left';
    case 'steps': return 'directions-walk';
    case 'arrive': return 'flag';
    case 'enterCycleway':
      return 'directions-bike';
    case 'depart':
      return mode === 'walk' ? 'directions-walk' : 'directions-bike';
    default:
      return 'straight';
  }
}

function providerLabel(provider: string): string {
  if (provider === 'nnapi-tensor') return 'NNAPI';
  if (provider === 'coreml-ane') return 'Core ML';
  if (provider === 'xnnpack') return 'XNNPACK';
  if (provider === 'cpu-accelerate') return 'Accelerate';
  return provider;
}

export function BikeNav() {
  const s = useStrings();
  const theme = useThemeSetting();
  const nav = useKilometrNavigation();
  const { params } = useKilometrRoute<'BikeNav'>();
  const city = useActiveCityId();
  const insets = useSafeAreaInsets();
  const {
    leg,
    nextTransitLine,
    nextTransitDirection,
    nextDepartureAt,
    nextStopId,
    nextStopName,
    nextStopMode,
    nextPlatformCode,
    targetDepartureMs,
    isTransitStop,
    connectionId,
  } = params;
  const navMode: NavMode = params.mode ?? (leg.mode === 'walk' ? 'walk' : 'bike');
  const isWalk = navMode === 'walk';
  const hintCity = isWalk && isTransitStop ? (leg.cityId ?? city) : '';
  const targetStopHint = useStopHint(
    hintCity,
    nextPlatformCode,
    nextStopId ?? leg.toStopId,
    nextStopName ?? leg.toStop,
    nextStopMode,
  );
  const targetStopHintRef = useRef<string | undefined>(undefined);
  targetStopHintRef.current = targetStopHint ?? undefined;

  const [map] = useState(() => new TransitMap());
  const [mapReady, setMapReady] = useState(false);
  const [focused, setFocused] = useState(false);
  const [resources, setResources] = useState<{ head: string; base: string | null }>();
  const [plan, setPlan] = useState<BikeNavigationPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [showSteps, setShowSteps] = useState(false);
  const [following, setFollowing] = useState(true);
  const [wilga, setWilga] = useState<WilgaEngineState>(() => getWilgaState());
  const [snap, setSnap] = useState<BikeNavSnapshot | null>(null);

  const trackerRef = useRef<BikeNavigationTracker | null>(null);
  const lastFixByTracker = useRef<{ tracker: BikeNavigationTracker; timestamp: number } | null>(null);
  const liveSnapRef = useRef<BikeNavSnapshot | null>(null);
  const lastSpokenRef = useRef<{ key: string; text: string } | null>(null);
  const reroutingRef = useRef(false);
  const voiceEnabledRef = useRef(true);

  const { location, state: locationState } = useCurrentLocation(focused && !snap?.arrived, true);

  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => {
      setFocused(false);
      trackerRef.current = null;
      stopWilgaSpeech();
      clearActiveNavGuidance();
    };
  }, []));

  useEffect(() => subscribeWilgaState(setWilga), []);

  useEffect(() => {
    if (focused && voiceEnabled) void ensureWilgaReady();
  }, [focused, voiceEnabled]);

  // Ładowanie zasobów MapLibre i lokalnego serwera kafelków offline.
  useEffect(() => {
    let active = true;
    let lease: MapServerLease | undefined;
    void (async () => {
      const head = await loadBundledMapLibreHead();
      lease = await acquireMapServerForRoute(null);
      if (!active) {
        lease.release();
        return;
      }
      setResources({ head, base: lease.base });
    })().catch(() => undefined);
    return () => {
      active = false;
      lease?.release();
    };
  }, [city]);

  // Budowa szczegółowej trasy rowerowej lub pieszej 100% on-device.
  const pickupMeta = useMemo(() => ({
    name: formatStopTitle(leg.fromStop),
    systemName: leg.bikeSystemName,
    availableBikes: leg.bikeAvailable,
  }), [leg.bikeAvailable, leg.bikeSystemName, leg.fromStop]);

  const dropoffMeta = useMemo(() => ({
    name: formatStopTitle(leg.toStop),
    systemName: leg.bikeSystemName,
    freeRacks: leg.bikeFreeRacks,
    rackLocks: leg.bikeRackLocks,
    nextTransitLine,
  }), [leg.bikeFreeRacks, leg.bikeRackLocks, leg.bikeSystemName, leg.toStop, nextTransitLine]);

  const walkMeta = useMemo<WalkDestinationMeta>(() => ({
    fromName: formatStopTitle(leg.fromStop),
    toName: formatStopTitle(nextStopName ?? leg.toStop),
    isTransitStop: Boolean(isTransitStop),
    stopHint: targetStopHintRef.current,
    nextTransitLine,
    nextTransitDirection: nextTransitDirection ? formatStopTitle(nextTransitDirection) : undefined,
    nextDepartureAt,
    targetDepartureMs,
  }), [isTransitStop, leg.fromStop, leg.toStop, nextDepartureAt, nextStopName, nextTransitDirection, nextTransitLine, targetDepartureMs]);

  useEffect(() => {
    if (!focused) return;
    if (leg.fromLat == null || leg.fromLon == null || leg.toLat == null || leg.toLon == null) {
      setLoading(false);
      setFailed(true);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setFailed(false);
    trackerRef.current = null;
    setSnap(null);
    liveSnapRef.current = null;
    lastSpokenRef.current = null;
    const loader = isWalk
      ? loadWalkNavigationPlan({
          from: [leg.fromLat, leg.fromLon],
          to: [leg.toLat, leg.toLon],
          cityId: leg.cityId ?? city,
          walkMeta: { ...walkMeta, stopHint: targetStopHintRef.current },
          signal: ctrl.signal,
        })
      : loadBikeNavigationPlan({
          from: [leg.fromLat, leg.fromLon],
          to: [leg.toLat, leg.toLon],
          cityId: leg.cityId ?? city,
          pickupStation: pickupMeta,
          dropoffStation: dropoffMeta,
          signal: ctrl.signal,
        });
    void loader.then((built) => {
      if (ctrl.signal.aborted) return;
      if (!built) {
        setFailed(true);
        setLoading(false);
        return;
      }
      const tracker = new BikeNavigationTracker(built);
      trackerRef.current = tracker;
      setPlan(built);
      setLoading(false);

      const firstStep = built.steps[1] ?? built.steps[0];
      if (firstStep) {
        setSnap({
          alongM: 0,
          remainingM: built.totalDistanceM,
          remainingSec: built.estimatedDurationSec,
          progress: 0,
          snappedPoint: built.coords[0],
          segmentBearingDeg: 0,
          offsetM: 0,
          offRoute: false,
          needsReroute: false,
          arrived: false,
          currentStepIndex: firstStep.index,
          nextStep: firstStep,
          afterNextStep: built.steps[firstStep.index + 1],
          distanceToNextStepM: firstStep.alongM,
          triggeredCues: [],
          prefetchQueue: tracker.getInitialPrefetchQueue(),
        });
      }

      // Natychmiastowe uruchomienie Wilgi (Marta PL) i pre-generowanie kolejki w tle.
      if (voiceEnabledRef.current) {
        void ensureWilgaReady().then((ok) => {
          if (!ok || ctrl.signal.aborted || !voiceEnabledRef.current || trackerRef.current !== tracker) return;
          const initial = tracker.getInitialPrefetchQueue();
          enqueueWilgaPrefetch(initial);
          const departCue = built.steps[0]?.cues.approach;
          if (departCue && (liveSnapRef.current?.alongM ?? 0) <= 25 && !liveSnapRef.current?.offRoute) {
            const key = initial.find((q) => q.text === departCue)?.key ?? `depart:${built.steps[0].id}`;
            lastSpokenRef.current = { key, text: departCue };
            tracker.markCueSpoken(key);
            void speakWilgaCue({ key, text: departCue }, true);
          }
        });
      }
    }).catch(() => {
      if (!ctrl.signal.aborted) {
        setFailed(true);
        setLoading(false);
      }
    });
    return () => ctrl.abort();
  }, [city, dropoffMeta, focused, isWalk, leg.cityId, leg.fromLat, leg.fromLon, leg.toLat, leg.toLon, pickupMeta, revision, walkMeta]);

  // Ładowanie dokumentu mapy MapLibre 3D heading-up.
  useEffect(() => {
    if (!resources) return;
    setMapReady(false);
    const fallbackCenter = getCity(city).center;
    const centerLon = leg.fromLon ?? fallbackCenter.lon;
    const centerLat = leg.fromLat ?? fallbackCenter.lat;
    map.load(
      buildBikeNavMapDocument({
        offlineBase: resources.base,
        mapLibreHead: resources.head,
        center: [centerLon, centerLat],
        mode: navMode,
      }),
      resources.base ?? undefined,
    );
  }, [city, leg.fromLat, leg.fromLon, map, navMode, resources, theme]);

  // Przekazanie planu trasy i pinów landmarków POI na mapę.
  useEffect(() => {
    if (!mapReady || !plan) return;
    map.evaluate(`window.__bikePlan(${JSON.stringify({
      coords: plan.coords,
      segments: plan.segments.map((seg) => ({ roadKind: seg.roadKind })),
      landmarks: plan.poisUsed.map((p) => ({ name: p.name, lat: p.lat, lon: p.lon })),
    })});true;`);
  }, [map, mapReady, plan]);

  // Reaktywna aktualizacja pozycji GPS, wyzwalanie głosu Marta i lokalna rekalkulacja off-route.
  useEffect(() => {
    const tracker = trackerRef.current;
    if (!focused || !location || !tracker || !plan) return;
    if (location.accuracy != null && location.accuracy > 65) return;
    if (lastFixByTracker.current?.tracker === tracker && lastFixByTracker.current.timestamp === location.timestamp) return;
    lastFixByTracker.current = { tracker, timestamp: location.timestamp };
    const nextSnap = tracker.update({
      lat: location.lat,
      lon: location.lon,
      speedMps: location.speed,
      headingDeg: location.heading,
      accuracyM: location.accuracy,
      timestampMs: location.timestamp,
    });
    liveSnapRef.current = nextSnap;
    setSnap(nextSnap);

    if (voiceEnabled && wilga.phase === 'ready') {
      enqueueWilgaPrefetch(nextSnap.prefetchQueue);
      for (const cue of nextSnap.triggeredCues) {
        lastSpokenRef.current = { key: cue.key, text: cue.text };
        void speakWilgaCue(cue, cue.stage === 'now' || cue.stage === 'alert');
      }
    }

    if (nextSnap.needsReroute && !reroutingRef.current && leg.toLat != null && leg.toLon != null) {
      reroutingRef.current = true;
      const rerouteLoader = isWalk
        ? loadWalkNavigationPlan({
            from: [location.lat, location.lon],
            to: [leg.toLat, leg.toLon],
            cityId: leg.cityId ?? city,
            walkMeta: { ...walkMeta, stopHint: targetStopHintRef.current },
          })
        : loadBikeNavigationPlan({
            from: [location.lat, location.lon],
            to: [leg.toLat, leg.toLon],
            cityId: leg.cityId ?? city,
            pickupStation: pickupMeta,
            dropoffStation: dropoffMeta,
          });
      void rerouteLoader.then((rebuilt) => {
        if (!rebuilt || trackerRef.current !== tracker) return;
        stopWilgaSpeech();
        tracker.replacePlan(rebuilt, true);
        lastFixByTracker.current = null;
        setPlan(rebuilt);
        if (voiceEnabledRef.current && getWilgaState().phase === 'ready') {
          enqueueWilgaPrefetch(trackerRef.current.getInitialPrefetchQueue());
          const first = rebuilt.steps[1]?.cues.approach ?? rebuilt.steps[0]?.cues.approach;
          if (first) {
            const cue = { key: `reroute:${Date.now()}`, text: `Mam nową trasę. ${first}` };
            lastSpokenRef.current = cue;
            void speakWilgaCue(cue, true);
          }
        }
      }).catch(() => undefined).finally(() => {
        reroutingRef.current = false;
      });
    }
  }, [city, dropoffMeta, focused, isWalk, leg.cityId, leg.toLat, leg.toLon, location, pickupMeta, plan, voiceEnabled, walkMeta, wilga.phase]);

  // Płynna aktualizacja pozycji i kamery heading-up na mapie.
  useEffect(() => {
    if (!mapReady || !snap) return;
    map.evaluate(`window.__bikeLive(${JSON.stringify({
      user: location ? [location.lat, location.lon] : snap.snappedPoint,
      bearing: location?.heading ?? snap.segmentBearingDeg,
      nextStepAt: snap.nextStep.at,
    })});true;`);
  }, [location, map, mapReady, snap]);

  // Synchronizacja bieżącego manewru z Android Live Update i iOS Dynamic Island.
  useEffect(() => {
    if (!focused || !plan || !snap) return;
    const destLabel = formatStopTitle(nextStopName ?? leg.toStop);
    const contextTail = isWalk && nextTransitLine && nextDepartureAt
      ? s.bike.navNextDeparture(nextTransitLine, nextDepartureAt)
      : destLabel;
    const guidance = buildLiveNavGuidance({
      plan,
      snap,
      strings: s,
      destinationLabel: destLabel,
      contextTail,
    });
    publishActiveNavGuidance(guidance, {
      destination: destLabel,
      remainingSec: snap.remainingSec,
      connectionId,
    });
  }, [connectionId, focused, isWalk, leg.toStop, nextDepartureAt, nextStopName, nextTransitLine, plan, s, snap]);

  const handleMapMessage = useCallback((raw: string) => {
    try {
      const msg = JSON.parse(raw) as { t?: string; following?: boolean };
      if (msg.t === 'ready') setMapReady(true);
      if (msg.t === 'tracking' && typeof msg.following === 'boolean') setFollowing(msg.following);
    } catch {
      // ignoruj nieznane zdarzenia WebView
    }
  }, []);

  const toggleVoice = useCallback(() => {
    const next = !voiceEnabledRef.current;
    voiceEnabledRef.current = next;
    setVoiceEnabled(next);
    if (!next) stopWilgaSpeech();
  }, []);

  const repeatLastCue = useCallback(() => {
    const activeCue = lastSpokenRef.current ?? (snap ? { key: `manual:${snap.nextStep.id}`, text: snap.nextStep.cues.approach } : null);
    if (!activeCue || !voiceEnabledRef.current) return;
    void speakWilgaCue(activeCue, true);
  }, [snap]);

  const maneuverLabel = (kind: BikeManeuverKind) => {
    if (isWalk && kind in s.bike.navWalkManeuver) {
      return s.bike.navWalkManeuver[kind as keyof typeof s.bike.navWalkManeuver];
    }
    return s.bike.navManeuver[kind];
  };
  const maneuverTitle = (step: BikeNavStep) => [
    maneuverLabel(step.kind),
    step.roundaboutExit == null ? null : s.bike.navRoundaboutExit(step.roundaboutExit),
    step.streetName,
  ].filter(Boolean).join(' · ');
  const maneuverSubtitle = (step: BikeNavStep) => [
    step.landmark?.name,
    step.tramCrossing ? s.bike.navTramTracks : null,
  ].filter(Boolean).join(' · ');
  const activeStep: BikeNavStep | undefined = snap?.nextStep;
  const activeSubtitle = activeStep ? maneuverSubtitle(activeStep) : '';
  const voiceStatusText = !voiceEnabled
    ? s.bike.navVoiceOff
    : wilga.phase === 'downloading'
      ? s.bike.navVoiceDownloading(Math.round(wilga.progress * 100))
      : wilga.phase === 'warming'
        ? s.bike.navVoiceWarming
        : wilga.phase === 'ready'
          ? s.bike.navVoiceReady(providerLabel(wilga.provider))
          : wilga.phase === 'error'
            ? s.bike.navVoiceError
            : s.bike.navVoiceOn;

  const remainingSec = snap?.remainingSec ?? plan?.estimatedDurationSec ?? 60;
  const remainingMin = Math.max(1, Math.round(remainingSec / 60));
  const remainingM = snap?.remainingM ?? plan?.totalDistanceM ?? (leg.walkM ?? 0);
  const remainingDist = formatDistance(remainingM);
  const ddrPct = plan ? Math.round(plan.cyclewayRatio * 100) : 0;

  // Żywa ocena tempa dojścia na najbliższy pojazd komunikacji miejskiej.
  const paceInfo = useMemo(() => {
    if (!isWalk || !targetDepartureMs || snap?.arrived) return null;
    const nowMs = Date.now();
    const depInMin = Math.ceil((targetDepartureMs - nowMs) / 60_000);
    if (targetDepartureMs < nowMs - 30_000) {
      return { text: s.bike.navPaceMissed, urgent: true };
    }
    const slackMin = Math.floor((targetDepartureMs - (nowMs + remainingSec * 1000)) / 60_000);
    if (slackMin >= 1) {
      return { text: s.bike.navPaceOk(slackMin), urgent: false };
    }
    return { text: s.bike.navPaceTight(Math.max(0, depInMin)), urgent: true };
  }, [isWalk, remainingSec, s.bike, snap?.arrived, targetDepartureMs]);

  const arrivedText = isWalk
    ? (isTransitStop ? s.bike.navWalkArrivedStop(formatStopTitle(nextStopName ?? leg.toStop)) : s.bike.navWalkArrived)
    : s.bike.navArrived;
  const showTargetStopHint = Boolean(isWalk && targetStopHint && remainingM <= 160);

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={handleMapMessage} />

      {/* Górna, wysoko-kontrastowa karta manewru. */}
      <View
        layout={{
          position: 'absolute',
          top: insets.top + 8,
          left: insets.left + 12,
          right: insets.right + 12,
          gap: 6,
        }}
      >
        <View
          layout={{ padding: 14, gap: 10 }}
          style={{
            background: snap?.offRoute ? scheme.errorContainer : scheme.primaryContainer,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 20, color: '#00000066' }],
          }}
        >
          {loading ? (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Icon name={isWalk ? 'directions-walk' : 'directions-bike'} size={28} color={scheme.onPrimaryContainer} />
              <Text fontSize={16} fontWeight="bold" color={scheme.onPrimaryContainer} layout={{ flex: 1 }}>
                {isWalk ? s.bike.navWalkLoading : s.bike.navLoading}
              </Text>
            </View>
          ) : failed || !activeStep ? (
            <View layout={{ gap: 8 }}>
              <Text fontSize={15} fontWeight="bold" color={scheme.onPrimaryContainer}>
                {isWalk ? s.bike.navWalkError : s.bike.navError}
              </Text>
              <Button variant="filled" icon="refresh" title={s.bike.navRetry} onPress={() => setRevision((v) => v + 1)} />
            </View>
          ) : (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
              <View
                layout={{ width: 54, height: 54, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                style={{ background: scheme.primary, cornerRadius: 18, cornerCurve: 'continuous' }}
              >
                <Icon
                  name={snap?.offRoute ? 'warning' : maneuverIcon(activeStep.kind, navMode)}
                  size={32}
                  color={scheme.onPrimary}
                />
              </View>
              <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text
                  fontSize={26}
                  lineHeight={30}
                  fontWeight="bold"
                  color={snap?.offRoute ? scheme.onErrorContainer : scheme.onPrimaryContainer}
                >
                  {snap?.arrived
                    ? arrivedText
                    : snap?.offRoute
                      ? s.bike.navOffRoute
                      : formatDistance(snap?.distanceToNextStepM ?? activeStep.alongM)}
                </Text>
                <Text
                  fontSize={16}
                  lineHeight={21}
                  fontWeight="bold"
                  numberOfLines={2}
                  color={snap?.offRoute ? scheme.onErrorContainer : scheme.onPrimaryContainer}
                >
                  {locationState === 'denied' ? s.bike.navGpsDenied : maneuverTitle(activeStep)}
                </Text>
                {!!activeSubtitle && (
                  <Text
                    fontSize={13}
                    lineHeight={17}
                    numberOfLines={1}
                    color={snap?.offRoute ? scheme.onErrorContainer : scheme.onPrimaryContainer}
                    style={{ opacity: 0.85 }}
                  >
                    {activeSubtitle}
                  </Text>
                )}
              </View>
            </View>
          )}
        </View>

        {!loading && snap?.afterNextStep && !snap.arrived && (
          <View
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 8 }}
            style={{
              background: scheme.surfaceContainerHigh,
              cornerRadius: 16,
              cornerCurve: 'continuous',
              boxShadow: [{ offsetX: 0, offsetY: 3, blurRadius: 12, color: '#00000044' }],
            }}
          >
            <Icon name={maneuverIcon(snap.afterNextStep.kind, navMode)} size={18} color={scheme.primary} />
            <Text fontSize={13} fontWeight="semibold" color={scheme.onSurface} numberOfLines={1} layout={{ flex: 1 }}>
              {s.bike.navThen(maneuverTitle(snap.afterNextStep))}
            </Text>
          </View>
        )}
      </View>

      {/* Prawy pasek przycisków szybkich (tap target >= 48px, wygodne w rękawiczkach). */}
      <View
        layout={{
          position: 'absolute',
          right: insets.right + 12,
          bottom: Math.max(insets.bottom, 12) + 122,
          gap: 8,
        }}
      >
        <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [{ offsetX: 0, offsetY: 3, blurRadius: 10, color: '#00000055' }] }}>
          <IconButton
            icon={voiceEnabled ? 'volume-up' : 'volume-off'}
            selected={voiceEnabled}
            label={voiceEnabled ? s.bike.navVoiceOn : s.bike.navVoiceOff}
            onPress={toggleVoice}
          />
        </View>
        <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [{ offsetX: 0, offsetY: 3, blurRadius: 10, color: '#00000055' }] }}>
          <IconButton
            icon="replay"
            label={s.bike.navRepeatA11y}
            onPress={repeatLastCue}
          />
        </View>
        <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [{ offsetX: 0, offsetY: 3, blurRadius: 10, color: '#00000055' }] }}>
          <IconButton
            icon={following ? 'map' : 'my-location'}
            selected={!following}
            label={following ? s.bike.navOverviewA11y : s.bike.navFollowA11y}
            onPress={() => {
              const nextCmd = following ? 'overview' : 'follow';
              setFollowing(!following);
              map.evaluate(`window.__bikeControl('${nextCmd}');true;`);
            }}
          />
        </View>
        <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [{ offsetX: 0, offsetY: 3, blurRadius: 10, color: '#00000055' }] }}>
          <IconButton
            icon="format-list-bulleted"
            selected={showSteps}
            label={s.bike.navStepsListA11y}
            onPress={() => setShowSteps((v) => !v)}
          />
        </View>
      </View>

      {/* Rozwijana lista wszystkich wskazówek i głosowych komend na trasie. */}
      {showSteps && plan && (
        <View
          layout={{
            position: 'absolute',
            left: insets.left + 12,
            right: insets.right + 12,
            top: insets.top + 132,
            bottom: Math.max(insets.bottom, 12) + 116,
            padding: 14,
            gap: 10,
          }}
          style={{
            background: scheme.surfaceContainerLow,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 24, color: '#00000088' }],
          }}
        >
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text fontSize={16} fontWeight="bold" color={scheme.onSurface}>{s.bike.navStepsTitle}</Text>
            <IconButton grouped icon="close" label={s.common.close} onPress={() => setShowSteps(false)} />
          </View>
          <ScrollView layout={{ flex: 1 }}>
            <View layout={{ gap: 8 }}>
              {plan.steps.map((step) => {
                const isActive = snap?.currentStepIndex === step.index;
                return (
                  <Pressable
                    key={step.id}
                    label={maneuverTitle(step)}
                    onPress={() => {
                      if (voiceEnabledRef.current) void speakWilgaCue({ key: `preview:${step.id}`, text: step.cues.approach }, true);
                    }}
                    layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, padding: 10, minHeight: 48 }}
                    style={{
                      background: isActive ? scheme.primaryContainer : scheme.surfaceContainer,
                      cornerRadius: 16,
                    }}
                  >
                    <Icon name={maneuverIcon(step.kind, navMode)} size={20} color={isActive ? scheme.onPrimaryContainer : scheme.primary} />
                    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text fontSize={14} fontWeight="bold" color={isActive ? scheme.onPrimaryContainer : scheme.onSurface}>
                        {`${formatDistance(step.alongM)} · ${maneuverTitle(step)}`}
                      </Text>
                      <Text fontSize={12.5} lineHeight={17} color={isActive ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {step.cues.approach}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </View>
      )}

      {/* Dolna karta statusu trasy, kontekstu celu (przystanek/stacja) i głosu Marta. */}
      <View
        layout={{
          position: 'absolute',
          left: insets.left + 12,
          right: insets.right + 12,
          bottom: Math.max(insets.bottom, 12),
          paddingHorizontal: 16,
          paddingVertical: 12,
          gap: 8,
        }}
        style={{
          background: scheme.surfaceContainerLow,
          cornerRadius: 26,
          cornerCurve: 'continuous',
          boxShadow: [{ offsetX: 0, offsetY: -4, blurRadius: 22, color: '#00000066' }],
        }}
      >
        {showTargetStopHint && targetStopHint && (
          <View
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 7 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 14 }}
          >
            <Icon name="location-on" size={16} color={scheme.primary} />
            <Text fontSize={12.5} lineHeight={17} color={scheme.onSurface} numberOfLines={2} layout={{ flex: 1 }}>
              {targetStopHint}
            </Text>
          </View>
        )}
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Text fontSize={18} fontWeight="bold" color={scheme.onSurface}>
                {s.bike.navRemaining(remainingDist, remainingMin)}
              </Text>
              {paceInfo && (
                <View
                  layout={{ paddingHorizontal: 8, paddingVertical: 2 }}
                  style={{
                    background: paceInfo.urgent ? scheme.warningContainer : scheme.secondaryContainer,
                    cornerRadius: shape.full,
                  }}
                >
                  <Text
                    fontSize={11.5}
                    fontWeight="bold"
                    color={paceInfo.urgent ? scheme.onWarningContainer : scheme.onSecondaryContainer}
                  >
                    {paceInfo.text}
                  </Text>
                </View>
              )}
            </View>
            <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>
              {isWalk
                ? [
                    formatStopTitle(nextStopName ?? leg.toStop),
                    nextTransitLine && nextDepartureAt
                      ? s.bike.navNextDeparture(nextTransitLine, nextDepartureAt)
                      : undefined,
                  ].filter(Boolean).join(' · ')
                : [
                    formatStopTitle(leg.toStop),
                    leg.bikeFreeRacks != null && leg.bikeFreeRacks > 0
                      ? s.bike.freeRacks(leg.bikeFreeRacks)
                      : s.bike.returnZone,
                    ddrPct > 0 ? s.bike.navCyclewayShare(ddrPct) : undefined,
                  ].filter(Boolean).join(' · ')}
            </Text>
            <Text fontSize={11.5} color={wilga.phase === 'error' ? scheme.error : scheme.primary} numberOfLines={1}>
              {voiceStatusText}
            </Text>
          </View>
          <Pressable
            label={s.bike.navEnd}
            onPress={() => {
              stopWilgaSpeech();
              clearActiveNavGuidance();
              nav.goBack();
            }}
            layout={{
              minHeight: 46,
              minWidth: 92,
              paddingHorizontal: 16,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
            }}
            style={{ background: scheme.errorContainer, cornerRadius: shape.full }}
          >
            <Icon name="close" size={18} color={scheme.onErrorContainer} />
            <Text fontSize={14} fontWeight="bold" color={scheme.onErrorContainer}>
              {s.bike.navEnd}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
