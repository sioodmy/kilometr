import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TransitMap } from 'app-transitmap';
import { ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getCity } from '../../src/cities';
import { distanceMeters } from '../../src/gtfs/geo';
import {
  createHeadingFilter,
  shortestAngleDelta,
  stepHeadingFilter,
  type RawCompassSample,
} from '../../src/services/hub3dHeading';
import { liveTracker } from '../../src/services/liveTracker';
import { TransitDelayVoiceMonitor } from '../../src/services/bikeNavigation/delayVoiceMonitor';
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
import { getTrackingNative } from '../../src/services/notifications/module';
import { AppState } from './platform/runtime';
import { useStopHint } from '../../src/services/stopHints';
import { BikeNavigationTracker, cueCacheKey, type BikeNavSnapshot } from '../../src/services/bikeNavigation/tracker';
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
  BikeVoiceQueueItem,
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
import { watchHeadingAsync } from './platform/location';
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
    case 'platform': return 'directions-transit';
    case 'arrive': return 'flag';
    case 'enterCycleway':
      return 'directions-bike';
    case 'depart':
      return mode === 'walk' ? 'directions-walk' : 'directions-bike';
    default:
      return 'straight';
  }
}

const INITIAL_FIX_TIMEOUT_MS = 4500;
const CYCLE_COURSE_SPEED_MPS = 2.5;
type VoiceCue = Pick<BikeVoiceQueueItem, 'key' | 'text'>;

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
    nextTripId,
    nextInitialDelayMin,
    nextStopId,
    nextStopName,
    nextStopMode,
    nextPlatformCode,
    entranceNum,
    entranceWheelchair,
    entranceHint,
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
  useEffect(() => () => { map.discardPreload(); }, [map]);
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
  const [compact, setCompact] = useState(false);
  const [liveDelayMin, setLiveDelayMin] = useState<number | null>(null);
  const [wilga, setWilga] = useState<WilgaEngineState>(() => getWilgaState());
  const [snap, setSnap] = useState<BikeNavSnapshot | null>(null);
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');

  const trackerRef = useRef<BikeNavigationTracker | null>(null);
  const lastFixByTracker = useRef<{ tracker: BikeNavigationTracker; timestamp: number } | null>(null);
  const processFixRef = useRef<((fix: {
    lat: number;
    lon: number;
    accuracy: number | null;
    speed: number | null;
    heading: number | null;
    timestamp: number;
  }) => void) | null>(null);
  const liveSnapRef = useRef<BikeNavSnapshot | null>(null);
  const lastSpokenRef = useRef<VoiceCue | null>(null);
  const initialCueSpokenRef = useRef(false);
  const initialCueRef = useRef<{ cue: VoiceCue | null; deadline: number } | null>(null);
  const pendingCueRef = useRef<BikeVoiceQueueItem | null>(null);
  const refreshDelayRef = useRef<(() => void) | null>(null);
  const filterRef = useRef(createHeadingFilter());
  const compassRef = useRef<RawCompassSample | null>(null);
  const sentHeadingRef = useRef<number | null>(null);
  const reroutingRef = useRef(false);
  const voiceEnabledRef = useRef(true);

  const { location, state: locationState } = useCurrentLocation(focused && !snap?.arrived, true);
  const locationRef = useRef(location);
  locationRef.current = location;

  const releaseInitialCue = useCallback(() => {
    const initial = initialCueRef.current;
    const tracker = trackerRef.current;
    if (!tracker || !voiceEnabledRef.current || getWilgaState().phase !== 'ready') return;
    const opening = !initialCueSpokenRef.current;
    if (opening) {
      if (!initial) return;
      const fix = locationRef.current;
      const goodFix = fix && (fix.accuracy == null || fix.accuracy <= 28);
      if (!goodFix && Date.now() < initial.deadline) return;
      initialCueSpokenRef.current = true;
      if (initial.cue) {
        tracker.markCueSpoken(initial.cue.key);
        lastSpokenRef.current = initial.cue;
        void speakWilgaCue(initial.cue, false);
      }
    }
    const pending = pendingCueRef.current;
    pendingCueRef.current = null;
    if (pending && pending.stepIndex === liveSnapRef.current?.currentStepIndex) {
      lastSpokenRef.current = pending;
      void speakWilgaCue(pending, false);
    }
    if (opening) refreshDelayRef.current?.();
  }, []);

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
    const sub = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!focused) return;
    setClockMs(Date.now());
    const timer = setInterval(() => setClockMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [focused]);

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
    entranceNum,
    entranceWheelchair,
    entranceHint,
    nextTransitLine,
    nextTransitDirection: nextTransitDirection ? formatStopTitle(nextTransitDirection) : undefined,
    nextDepartureAt,
    targetDepartureMs,
  }), [entranceHint, entranceNum, entranceWheelchair, isTransitStop, leg.fromStop, leg.toStop, nextDepartureAt, nextStopName, nextTransitDirection, nextTransitLine, targetDepartureMs]);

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
    initialCueRef.current = null;
    initialCueSpokenRef.current = false;
    pendingCueRef.current = null;
    const loader = isWalk
      ? loadWalkNavigationPlan({
          from: [leg.fromLat, leg.fromLon],
          to: [leg.toLat, leg.toLon],
          cityId: leg.cityId ?? city,
          wheelchairMode: leg.wheelchairPath,
          geometry: leg.geometry,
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
          shortcut: false,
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

      const depart = built.steps[0];
      initialCueRef.current = {
        cue: depart?.kind === 'depart' && depart.cues.approach
          ? { key: cueCacheKey(depart.id, 'approach', depart.cues.approach), text: depart.cues.approach }
          : null,
        deadline: Date.now() + INITIAL_FIX_TIMEOUT_MS,
      };
      if (voiceEnabledRef.current) enqueueWilgaPrefetch(tracker.getInitialPrefetchQueue());
    }).catch(() => {
      if (!ctrl.signal.aborted) {
        setFailed(true);
        setLoading(false);
      }
    });
    return () => ctrl.abort();
  }, [city, dropoffMeta, focused, isWalk, leg.cityId, leg.fromLat, leg.fromLon, leg.geometry, leg.toLat, leg.toLon, leg.wheelchairPath, pickupMeta, revision, walkMeta]);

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

  useEffect(() => {
    if (!mapReady || !plan) return;
    const start = leg.fromLat != null && leg.fromLon != null ? [leg.fromLat, leg.fromLon] : plan.coords[0];
    const end = leg.toLat != null && leg.toLon != null
      ? [leg.toLat, leg.toLon]
      : plan.coords[plan.coords.length - 1];
    const zone = dropoffMeta.rackLocks === false;
    const racks = zone ? undefined : dropoffMeta.freeRacks;
    map.evaluate(`window.__bikePlan(${JSON.stringify({
      coords: plan.coords,
      segments: plan.segments.map((seg) => ({ roadKind: seg.roadKind })),
      pickup: isWalk ? null : {
        kind: 'pickup', point: start, name: pickupMeta.name, color: leg.bikeSystemColor,
        count: pickupMeta.availableBikes,
        detail: pickupMeta.availableBikes == null ? pickupMeta.systemName : s.bike.bikesAvailable(pickupMeta.availableBikes),
      },
      destination: isWalk ? {
        kind: isTransitStop ? 'transit' : 'destination', point: end, name: walkMeta.toName,
      } : {
        kind: 'return', point: end, name: dropoffMeta.name, count: racks, zone,
        detail: zone ? s.bike.returnZone : racks == null ? dropoffMeta.systemName : s.bike.freeRacks(racks),
      },
    })});true;`);
  }, [dropoffMeta, isTransitStop, isWalk, leg.bikeSystemColor, leg.fromLat, leg.fromLon,
    leg.toLat, leg.toLon, map, mapReady, pickupMeta, plan, s.bike, walkMeta.toName]);

  useEffect(() => {
    if (!focused || loading || !plan || !voiceEnabled || wilga.phase !== 'ready') return;
    const deadline = initialCueRef.current?.deadline;
    releaseInitialCue();
    if (deadline == null || initialCueSpokenRef.current) return;
    const timer = setTimeout(releaseInitialCue, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [focused, loading, plan, releaseInitialCue, voiceEnabled, wilga.phase]);

  // Reaktywna aktualizacja pozycji GPS (z ekranu i z FGS w tle), głos Marta i lokalna rekalkulacja off-route.
  const processFix = useCallback((fix: {
    lat: number;
    lon: number;
    accuracy: number | null;
    speed: number | null;
    heading: number | null;
    timestamp: number;
  }) => {
    const tracker = trackerRef.current;
    if (!focused || !tracker || !plan || loading) return;
    if (fix.accuracy != null && fix.accuracy > 65) return;
    if (lastFixByTracker.current?.tracker === tracker && fix.timestamp <= lastFixByTracker.current.timestamp) return;
    lastFixByTracker.current = { tracker, timestamp: fix.timestamp };
    locationRef.current = fix;
    const nextSnap = tracker.update({
      lat: fix.lat,
      lon: fix.lon,
      speedMps: fix.speed,
      headingDeg: fix.heading,
      accuracyM: fix.accuracy,
      timestampMs: fix.timestamp,
    });
    liveSnapRef.current = nextSnap;
    setSnap(nextSnap);

    if (voiceEnabledRef.current) {
      const wasStarted = initialCueSpokenRef.current;
      releaseInitialCue();
      enqueueWilgaPrefetch(nextSnap.prefetchQueue);
      for (const cue of nextSnap.triggeredCues) {
        if (plan.steps[cue.stepIndex]?.kind === 'depart' && cue.stage === 'approach') continue;
        if (!initialCueSpokenRef.current) {
          if (cue.stepIndex === nextSnap.currentStepIndex) pendingCueRef.current = cue;
          continue;
        }
        if (cue.stage === 'alert' && !wasStarted) continue;
        lastSpokenRef.current = cue;
        void speakWilgaCue(cue, cue.stage === 'alert');
      }
    }

    if (nextSnap.needsReroute && !reroutingRef.current && leg.toLat != null && leg.toLon != null) {
      reroutingRef.current = true;
      const rerouteLoader = isWalk
        ? loadWalkNavigationPlan({
            from: [fix.lat, fix.lon],
            to: [leg.toLat, leg.toLon],
            cityId: leg.cityId ?? city,
            wheelchairMode: leg.wheelchairPath,
            walkMeta: { ...walkMeta, stopHint: targetStopHintRef.current },
          })
        : loadBikeNavigationPlan({
            from: [fix.lat, fix.lon],
            to: [leg.toLat, leg.toLon],
            cityId: leg.cityId ?? city,
            pickupStation: pickupMeta,
            dropoffStation: dropoffMeta,
          });
      void rerouteLoader.then((rebuilt) => {
        if (!rebuilt || trackerRef.current !== tracker) return;
        tracker.replacePlan(rebuilt, true);
        pendingCueRef.current = null;
        lastFixByTracker.current = null;
        setPlan(rebuilt);
        if (voiceEnabledRef.current) {
          enqueueWilgaPrefetch(tracker.getInitialPrefetchQueue());
          const first = rebuilt.steps[1];
          if (first?.cues.approach && initialCueSpokenRef.current && first.cues.approach !== lastSpokenRef.current?.text) {
            const cue = { key: cueCacheKey(first.id, 'approach', first.cues.approach), text: first.cues.approach };
            tracker.markCueSpoken(cue.key);
            lastSpokenRef.current = cue;
            void speakWilgaCue(cue, false);
          }
        }
      }).catch(() => undefined).finally(() => {
        reroutingRef.current = false;
      });
    }
  }, [city, dropoffMeta, focused, isWalk, leg.cityId, leg.toLat, leg.toLon, leg.wheelchairPath, loading,
    pickupMeta, plan, releaseInitialCue, walkMeta]);
  processFixRef.current = processFix;

  useEffect(() => {
    if (!location) return;
    processFix(location);
  }, [location, processFix]);

  // Na Androidzie FGS `LiveTripService` dostarcza pomiary GPS co 2 s także na zablokowanym ekranie.
  useEffect(() => {
    if (!focused || loading || !plan || snap?.arrived) return;
    const unsub = getTrackingNative()?.subscribeTripLocation?.((fix) => {
      processFixRef.current?.({
        lat: fix.lat,
        lon: fix.lon,
        accuracy: fix.accuracy ?? null,
        speed: fix.speed ?? null,
        heading: fix.heading ?? null,
        timestamp: fix.timestamp,
      });
    });
    return () => unsub?.();
  }, [focused, loading, plan, snap?.arrived]);

  const publishHeading = useCallback(() => {
    const fix = locationRef.current;
    const now = Date.now();
    const latest = liveSnapRef.current;
    const gps = fix && fix.heading != null && fix.heading >= 0 ? fix : null;
    const fused = stepHeadingFilter(filterRef.current, compassRef.current, gps, now);
    const freshFix = fix && now - fix.timestamp <= 5000 && (fix.accuracy == null || fix.accuracy <= 28);
    const course = freshFix && gps ? gps.heading : null;
    const routeBearing = freshFix && latest && !latest.offRoute ? latest.segmentBearingDeg : null;
    const courseHeading = course ?? routeBearing;
    const speed = freshFix ? fix.speed ?? 0 : 0;
    let heading = fused?.heading ?? routeBearing;
    if (!isWalk && speed >= CYCLE_COURSE_SPEED_MPS && courseHeading != null) {
      const weight = Math.min(1, (speed - CYCLE_COURSE_SPEED_MPS) / 1.5);
      heading = heading == null ? courseHeading : heading + shortestAngleDelta(heading, courseHeading) * weight;
    }
    if (!mapReady || heading == null || !Number.isFinite(heading)) return;
    const last = sentHeadingRef.current;
    if (last != null && Math.abs(shortestAngleDelta(last, heading)) < .6) return;
    sentHeadingRef.current = heading;
    map.evaluate(`window.__bikeHeading(${heading.toFixed(1)});true;`);
  }, [isWalk, map, mapReady]);

  useEffect(() => {
    sentHeadingRef.current = null;
  }, [mapReady]);

  useEffect(() => {
    // Na zablokowanym ekranie wyłączamy kompas, żeby nie marnować baterii w kieszeni.
    if (!focused || !appActive || snap?.arrived || !mapReady) return;
    let active = true;
    let remove: (() => void) | undefined;
    void watchHeadingAsync((sample) => {
      if (!active) return;
      const heading = sample.trueHeading >= 0 ? sample.trueHeading : sample.magHeading;
      if (!(heading >= 0)) return;
      compassRef.current = { heading, accuracyDeg: sample.accuracyDeg, trueNorth: sample.trueNorth, timestamp: Date.now() };
      publishHeading();
    }).then((sub) => {
      if (!active) sub.remove();
      else remove = sub.remove;
    }).catch(() => undefined);
    return () => {
      active = false;
      remove?.();
      compassRef.current = null;
      filterRef.current = createHeadingFilter();
    };
  }, [appActive, focused, mapReady, publishHeading, snap?.arrived]);

  const nextStepAt = snap?.arrived ? null : snap?.nextStep.at;
  useEffect(() => {
    if (!mapReady || !focused || !appActive) return;
    const latestLoc = locationRef.current ?? location;
    publishHeading();
    map.evaluate(`window.__bikeLive(${JSON.stringify({
      user: latestLoc ? [latestLoc.lat, latestLoc.lon] : null,
      accuracy: latestLoc?.accuracy,
      nextStepAt,
    })});true;`);
  }, [appActive, focused, location, map, mapReady, nextStepAt, publishHeading]);

  // Czas w parametrach uwzględnia opóźnienie znane przy wyznaczaniu połączenia.
  const plannedDepartureMs = targetDepartureMs == null
    ? undefined
    : targetDepartureMs - (nextInitialDelayMin ?? 0) * 60_000;
  useEffect(() => {
    setLiveDelayMin(null);
    if (!focused || !nextTransitLine || snap?.arrived) return;
    const monitor = new TransitDelayVoiceMonitor({
      line: nextTransitLine,
      mode: nextStopMode,
      plannedDepartureMs,
      initialDelayMin: nextInitialDelayMin,
    });
    let observedLive = false;
    const refresh = () => {
      let delaySec = nextTripId ? liveTracker.getTripDelays().get(nextTripId) : undefined;
      if (!nextTripId && nextStopName && leg.toLat != null && leg.toLon != null) {
        const stopName = formatStopTitle(nextStopName);
        let nearestM = 1500;
        for (const vehicle of liveTracker.snapshot(nextTransitLine)) {
          if (vehicle.delaySec == null || !vehicle.nextStopName || formatStopTitle(vehicle.nextStopName) !== stopName) continue;
          if (nextStopMode && nextStopMode !== vehicle.type) continue;
          const distance = distanceMeters(leg.toLat, leg.toLon, vehicle.lat, vehicle.lon);
          if (distance >= nearestM) continue;
          nearestM = distance;
          delaySec = vehicle.delaySec;
        }
      }
      const delayMin = delaySec == null ? null : delaySec / 60;
      observedLive ||= delayMin != null;
      setLiveDelayMin(delayMin);
      if (!voiceEnabledRef.current || getWilgaState().phase !== 'ready') return;
      const alert = monitor.update({
        delayMin: observedLive ? delayMin : nextInitialDelayMin,
        remainingTravelSec: liveSnapRef.current?.remainingSec ?? 0,
        nowMs: Date.now(),
        hasInitialCueSpoken: initialCueSpokenRef.current,
      });
      if (alert) void speakWilgaCue({ key: alert.key, text: alert.text }, false);
    };
    liveTracker.acquire();
    const unsubscribe = liveTracker.subscribe(refresh);
    refreshDelayRef.current = refresh;
    refresh();
    return () => {
      refreshDelayRef.current = null;
      unsubscribe();
      liveTracker.release();
    };
  }, [focused, leg.toLat, leg.toLon, nextInitialDelayMin, nextStopMode, nextStopName,
    nextTransitLine, nextTripId, plannedDepartureMs, snap?.arrived]);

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
      const msg = JSON.parse(raw) as { t?: string; following?: boolean; compact?: boolean };
      if (msg.t === 'ready') setMapReady(true);
      if (msg.t === 'layout' && typeof msg.compact === 'boolean') setCompact(msg.compact);
      if (msg.t === 'tracking' && typeof msg.following === 'boolean') setFollowing(msg.following);
    } catch {
      // ignoruj nieznane zdarzenia WebView
    }
  }, []);

  const toggleVoice = useCallback(() => {
    const next = !voiceEnabledRef.current;
    voiceEnabledRef.current = next;
    setVoiceEnabled(next);
    if (!next) {
      pendingCueRef.current = null;
      stopWilgaSpeech();
    }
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
  const shortcut = Boolean(snap?.shortcut);
  const offRoute = Boolean(snap?.offRoute);
  const arrived = Boolean(snap?.arrived);
  const shortcutLabel = activeStep?.streetName
    ? s.bike.navShortcutTo(activeStep.streetName)
    : s.bike.navShortcut;
  const voiceStatusText = voiceEnabled
    ? wilga.phase === 'downloading' ? s.bike.navVoiceDownloading(Math.round(wilga.progress * 100))
      : wilga.phase === 'warming' ? s.bike.navVoiceWarming
        : wilga.phase === 'error' ? s.bike.navVoiceError : null
    : null;

  const remainingSec = snap?.remainingSec ?? plan?.estimatedDurationSec ?? 0;
  const remainingMin = arrived ? 0 : Math.max(1, Math.ceil(remainingSec / 60));
  const remainingM = snap?.remainingM ?? plan?.totalDistanceM ?? 0;
  const remainingDist = formatDistance(remainingM);
  const ddrPct = plan ? Math.round(plan.cyclewayRatio * 100) : 0;
  const expectedDepartureMs = plannedDepartureMs == null || liveDelayMin == null
    ? targetDepartureMs
    : plannedDepartureMs + liveDelayMin * 60_000;

  const paceInfo = useMemo(() => {
    if (!isWalk || !expectedDepartureMs || arrived || !snap) return null;
    const nowMs = clockMs;
    const depInMin = Math.ceil((expectedDepartureMs - nowMs) / 60_000);
    if (expectedDepartureMs < nowMs - 30_000) {
      return { text: s.bike.navPaceMissed, urgent: true };
    }
    const slackMin = Math.floor((expectedDepartureMs - (nowMs + remainingSec * 1000)) / 60_000);
    return slackMin >= 1
      ? { text: s.bike.navPaceOk(slackMin), urgent: false }
      : { text: s.bike.navPaceTight(Math.max(0, depInMin)), urgent: true };
  }, [arrived, clockMs, expectedDepartureMs, isWalk, remainingSec, s.bike, snap]);

  const destination = isWalk ? walkMeta.toName : dropoffMeta.name;
  const arrivedText = isWalk
    ? (isTransitStop ? s.bike.navWalkArrivedStop(destination) : s.bike.navWalkArrived)
    : s.bike.navArrived;
  const rackStatus = dropoffMeta.rackLocks === false
    ? s.bike.returnZone
    : dropoffMeta.freeRacks == null ? dropoffMeta.systemName : s.bike.freeRacks(dropoffMeta.freeRacks);
  const departureAt = liveDelayMin != null && expectedDepartureMs != null
    ? new Date(expectedDepartureMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
    : nextDepartureAt;
  const destinationContext = isWalk
    ? (nextTransitLine && departureAt ? s.bike.navNextDeparture(nextTransitLine, departureAt) : null)
    : [rackStatus, ddrPct > 0 ? s.bike.navCyclewayShare(ddrPct) : null].filter(Boolean).join(' · ');
  const visibleStopHint = isWalk && snap && remainingM <= 160 ? targetStopHint : undefined;
  const compactWidth = { width: '45%' as const, maxWidth: 400 };
  const top = insets.top + 10;
  const bottom = Math.max(insets.bottom, 8) + 8;
  const left = insets.left + 12;
  const right = insets.right + 12;
  const panelShadow = [{ offsetX: 0, offsetY: 4, blurRadius: 16, color: '#00000066' }];
  const maneuverColor = offRoute ? scheme.onErrorContainer : scheme.onPrimaryContainer;
  const showManeuverDistance = !arrived && !offRoute && !shortcut && locationState !== 'denied';
  const afterNext = showManeuverDistance && !loading && !failed ? snap?.afterNextStep : undefined;

  const maneuver = (
    <View style={{ cornerRadius: 26, cornerCurve: 'continuous', boxShadow: panelShadow }}>
      <View
        layout={{ padding: compact ? 12 : 14, gap: 12 }}
        style={{
          background: offRoute ? scheme.errorContainer : scheme.primaryContainer,
          cornerRadius: 26,
          cornerCurve: 'continuous',
          maskedCorners: afterNext ? ['topLeft', 'topRight'] : undefined,
        }}
      >
        {loading ? (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <Icon name={isWalk ? 'directions-walk' : 'directions-bike'} size={26} color={maneuverColor} />
            <Text fontSize={16} fontWeight="bold" color={maneuverColor} layout={{ flex: 1 }}>
              {isWalk ? s.bike.navWalkLoading : s.bike.navLoading}
            </Text>
          </View>
        ) : failed || !activeStep ? (
          <>
            <Text fontSize={16} fontWeight="bold" color={maneuverColor}>
              {isWalk ? s.bike.navWalkError : s.bike.navError}
            </Text>
            <Button variant="filled" icon="refresh" title={s.bike.navRetry} onPress={() => setRevision((value) => value + 1)} />
          </>
        ) : (
          <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 14 }}>
            <View
              layout={{
                width: compact ? 54 : 66, height: compact ? 54 : 66,
                alignItems: 'center', justifyContent: 'center', flexShrink: 0,
              }}
              style={{ background: offRoute ? scheme.error : scheme.primary, cornerRadius: compact ? 17 : 22, cornerCurve: 'continuous' }}
            >
              <Icon
                name={offRoute ? 'warning' : shortcut ? 'navigation' : arrived ? 'flag' : maneuverIcon(activeStep.kind, navMode)}
                size={compact ? 32 : 40}
                color={offRoute ? scheme.onError : scheme.onPrimary}
              />
            </View>
            <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text
                fontSize={showManeuverDistance || shortcut ? (compact ? 32 : 40) : 20}
                fontWeight="bold"
                color={maneuverColor}
              >
                {locationState === 'denied' ? s.bike.navGpsDenied
                  : arrived ? arrivedText
                    : offRoute ? s.bike.navOffRoute
                      : shortcut ? formatDistance(snap?.shortcutDistanceM ?? snap?.distanceToNextStepM ?? 0)
                        : formatDistance(snap?.distanceToNextStepM ?? activeStep.alongM)}
              </Text>
              {shortcut && (
                <Text fontSize={17} lineHeight={22} fontWeight="bold" color={maneuverColor}>
                  {shortcutLabel}
                </Text>
              )}
              {showManeuverDistance && (
                <>
                  <Text fontSize={17} lineHeight={22} fontWeight="bold" color={maneuverColor}>
                    {maneuverTitle(activeStep)}
                  </Text>
                  {!!activeSubtitle && <Text fontSize={14} lineHeight={19} color={maneuverColor}>{activeSubtitle}</Text>}
                </>
              )}
            </View>
          </View>
        )}
      </View>
      {afterNext && (
        <View
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 10 }}
          style={{
            background: scheme.surfaceContainerHigh, cornerRadius: 26, cornerCurve: 'continuous',
            maskedCorners: ['bottomLeft', 'bottomRight'],
          }}
        >
          <Icon name={maneuverIcon(afterNext.kind, navMode)} size={20} color={scheme.primary} />
          <Text fontSize={14} lineHeight={19} fontWeight="semibold" color={scheme.onSurface} layout={{ flex: 1 }}>
            {s.bike.navThen(maneuverTitle(afterNext))}
          </Text>
        </View>
      )}
    </View>
  );

  const actions: {
    icon: IconName; label: string; selected?: boolean; disabled?: boolean; onPress: () => void;
  }[] = [
    { icon: voiceEnabled ? 'volume-up' : 'volume-off', label: voiceEnabled ? s.bike.navVoiceOn : s.bike.navVoiceOff,
      selected: voiceEnabled, onPress: toggleVoice },
    { icon: 'replay', label: s.bike.navRepeatA11y, disabled: !voiceEnabled || !activeStep, onPress: repeatLastCue },
    { icon: following ? 'map' : 'my-location', label: following ? s.bike.navOverviewA11y : s.bike.navFollowA11y,
      selected: !following, disabled: !mapReady || !plan,
      onPress: () => map.evaluate(`window.__bikeControl('${following ? 'overview' : 'follow'}');true;`) },
    { icon: 'format-list-bulleted', label: s.bike.navStepsListA11y, disabled: !plan,
      onPress: () => setShowSteps(true) },
  ];
  const dock = (
    <View
      layout={{ flexDirection: compact ? 'column' : 'row', alignSelf: 'flex-end', gap: 4, padding: 4 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: 28, boxShadow: panelShadow }}
    >
      {actions.map(({ icon, label, selected, disabled, onPress }) => (
        <Pressable
          key={icon}
          label={label}
          selected={selected}
          disabled={disabled}
          onPress={onPress}
          layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}
          style={{
            background: selected ? scheme.primaryContainer : scheme.surfaceContainerHigh,
            cornerRadius: 24, opacity: disabled ? 0.55 : 1,
          }}
        >
          <Icon name={icon} size={22} color={selected ? scheme.onPrimaryContainer : scheme.onSurface} />
        </Pressable>
      ))}
    </View>
  );

  const status = (
    <View
      layout={{ padding: 14, gap: 10 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: 26, cornerCurve: 'continuous', boxShadow: panelShadow }}
    >
      <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <View layout={{ flexShrink: 1, gap: 6 }}>
          {!loading && !failed && snap && (
            <Text fontSize={compact ? 21 : 25} fontWeight="bold" color={scheme.onSurface}>
              {s.bike.navRemaining(remainingDist, remainingMin)}
            </Text>
          )}
          {paceInfo && (
            <View
              layout={{ alignSelf: 'flex-start', paddingHorizontal: 9, paddingVertical: 4 }}
              style={{ background: paceInfo.urgent ? scheme.warningContainer : scheme.secondaryContainer, cornerRadius: 12 }}
            >
              <Text fontSize={12} fontWeight="semibold" color={paceInfo.urgent ? scheme.onWarningContainer : scheme.onSecondaryContainer}>
                {paceInfo.text}
              </Text>
            </View>
          )}
        </View>
        <Pressable
          label={s.bike.navEnd}
          onPress={() => {
            stopWilgaSpeech();
            clearActiveNavGuidance();
            nav.goBack();
          }}
          layout={{ minHeight: 48, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6 }}
          style={{ background: scheme.errorContainer, cornerRadius: shape.full }}
        >
          <Icon name="close" size={18} color={scheme.onErrorContainer} />
          <Text fontSize={14} fontWeight="bold" color={scheme.onErrorContainer}>{s.bike.navEnd}</Text>
        </Pressable>
      </View>
      <View
        layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}
      >
        <Icon name={isWalk ? (isTransitStop ? 'directions-bus' : 'flag') : 'directions-bike'} size={21} color={scheme.primary} />
        <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text fontSize={15} lineHeight={19} fontWeight="bold" color={scheme.onSurface}>{destination}</Text>
          {!!destinationContext && <Text fontSize={13} lineHeight={18} color={scheme.onSurfaceVariant}>{destinationContext}</Text>}
          {visibleStopHint && <Text fontSize={13} lineHeight={18} color={scheme.onSurfaceVariant}>{visibleStopHint}</Text>}
          {voiceStatusText && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Icon name="volume-up" size={15} color={wilga.phase === 'error' ? scheme.error : scheme.primary} />
              <Text fontSize={12} color={wilga.phase === 'error' ? scheme.error : scheme.onSurfaceVariant} layout={{ flex: 1 }}>
                {voiceStatusText}
              </Text>
            </View>
          )}
        </View>
      </View>
    </View>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={handleMapMessage} />

      {compact ? (
        <>
          <ScrollView
            layout={{ position: 'absolute', top, bottom, left, ...compactWidth }}
            contentInsetAdjustmentBehavior="never"
          >
            <ScrollViewContent layout={{ gap: 8 }}>
              {maneuver}
              {status}
            </ScrollViewContent>
          </ScrollView>
          {!showSteps && <View layout={{ position: 'absolute', right, bottom }}>{dock}</View>}
        </>
      ) : (
        <>
          <View layout={{ position: 'absolute', top, left, right }}>{maneuver}</View>
          <View layout={{ position: 'absolute', bottom, left, right, gap: 8 }}>
            {!showSteps && dock}
            {status}
          </View>
        </>
      )}

      {showSteps && plan && (
        <View
          layout={{ position: 'absolute', left, top, bottom, ...(compact ? compactWidth : { right }), padding: 12, gap: 8 }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: 26, cornerCurve: 'continuous', boxShadow: panelShadow }}
        >
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Text fontSize={20} fontWeight="bold" color={scheme.onSurface} layout={{ flex: 1, marginLeft: 4 }}>
              {s.bike.navStepsTitle}
            </Text>
            <IconButton grouped icon="close" label={s.common.close} onPress={() => setShowSteps(false)} />
          </View>
          <ScrollView layout={{ flex: 1 }} contentInsetAdjustmentBehavior="never">
            <ScrollViewContent layout={{ gap: 6 }}>
              {plan.steps.map((step) => {
                const isActive = snap?.currentStepIndex === step.index;
                const ink = isActive ? scheme.onPrimaryContainer : scheme.onSurface;
                return (
                  <Pressable
                    key={step.id}
                    label={maneuverTitle(step)}
                    selected={isActive}
                    disabled={!voiceEnabled}
                    onPress={() => {
                      if (voiceEnabledRef.current) void speakWilgaCue({ key: `preview:${step.id}`, text: step.cues.approach }, true);
                    }}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 10, minHeight: 56 }}
                    style={{ background: isActive ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: 16 }}
                  >
                    <View
                      layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
                      style={{ background: isActive ? scheme.primary : scheme.surfaceContainerHigh, cornerRadius: 12 }}
                    >
                      <Icon name={maneuverIcon(step.kind, navMode)} size={22} color={isActive ? scheme.onPrimary : scheme.primary} />
                    </View>
                    <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <Text fontSize={12} fontWeight="semibold" color={ink}>{formatDistance(step.alongM)}</Text>
                      <Text fontSize={15} lineHeight={20} fontWeight="bold" color={ink}>{maneuverTitle(step)}</Text>
                      {isActive && <Text fontSize={13} lineHeight={18} color={ink}>{step.cues.approach}</Text>}
                    </View>
                    {voiceEnabled && <Icon name="volume-up" size={19} color={ink} />}
                  </Pressable>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
        </View>
      )}
    </View>
  );
}
