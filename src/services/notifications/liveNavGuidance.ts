/**
 * Mostek łączący nawigację pieszą i rowerową z natywnym Live Update (Android)
 * oraz Dynamic Island / Live Activity (iOS).
 *
 * Obsługuje dwa tryby:
 * 1. Pasywny w trakcie śledzenia podróży (`PassiveWalkNavController`): gdy pasażer
 *    jest na sensownym odcinku pieszym (np. >= 180 m), automatycznie buduje lokalny
 *    plan pieszy i zasila powiadomienie wskazówkami zakręt po zakręcie nawet bez
 *    otwierania ekranu nawigacji.
 * 2. Aktywny (`publishActiveNavGuidance` / `clearActiveNavGuidance`): gdy użytkownik
 *    korzysta z ekranu nawigacji pieszej lub rowerowej, pokazuje bieżący manewr
 *    w powiadomieniu / Dynamic Island (nawet bez włączonego śledzenia podróży).
 */

import { Platform } from 'react-native';
import type { Strings } from '../../i18n/pl';
import { getLocaleSync } from '../../i18n/locale';
import { tr } from '../../i18n';
import type { Connection, Leg } from '../../types/models';
import { findActiveWalkLegForProgress } from '../bikeNavigation/eligibility';
import { loadWalkNavigationPlan } from '../bikeNavigation/routeLoader';
import { BikeNavigationTracker, type BikeGpsFix, type BikeNavSnapshot } from '../bikeNavigation/tracker';
import type { BikeManeuverKind, BikeNavStep, BikeNavigationPlan, NavMode } from '../bikeNavigation/types';
import { getTrackingNative } from './module';
import { getTrackedTripSync } from './trackedState';
import type { LiveNavGuidance, LivePlanNav, TripPhase, TripProgress } from './types';

const WALK_NAV_ACCENT = '#0D9468';
const BIKE_NAV_ACCENT = '#C98A00';

/** Zaokrągla dystans do manewru, żeby powiadomienie nie migotało co 1 metr. */
function formatNavStepDistance(meters: number, nowLabel: string): {
  distanceText: string;
  shortChip: string;
} {
  const m = Math.max(0, Math.round(meters));
  if (m <= 14) return { distanceText: nowLabel, shortChip: nowLabel.slice(0, 7) };
  if (m < 100) {
    const rounded = Math.max(15, Math.round(m / 5) * 5);
    return { distanceText: `${rounded} m`, shortChip: `${rounded}m` };
  }
  if (m < 950) {
    const rounded = Math.round(m / 10) * 10;
    return { distanceText: `${rounded} m`, shortChip: `${rounded}m` };
  }
  const km = (m / 1000).toFixed(1);
  return { distanceText: `${km} km`, shortChip: `${km}km` };
}

function maneuverShortTitle(step: BikeNavStep, mode: NavMode, s: Strings): string {
  const kind: BikeManeuverKind = step.kind;
  const label =
    mode === 'walk' && kind in s.bike.navWalkManeuver
      ? s.bike.navWalkManeuver[kind as keyof typeof s.bike.navWalkManeuver]
      : s.bike.navManeuver[kind];
  return [
    label,
    step.roundaboutExit != null ? s.bike.navRoundaboutExit(step.roundaboutExit) : null,
    step.streetName,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Buduje zunifikowany obiekt wskazówki dla Android Live Update oraz iOS Dynamic Island. */
export function buildLiveNavGuidance(params: {
  plan: BikeNavigationPlan;
  snap: BikeNavSnapshot;
  strings: Strings;
  destinationLabel?: string;
  contextTail?: string;
  activePhases?: TripPhase[];
}): LiveNavGuidance {
  const { plan, snap, strings: s, destinationLabel, contextTail, activePhases } = params;
  const mode = plan.mode;
  const isWalk = mode === 'walk';
  const step = snap.nextStep;
  const { distanceText, shortChip } = snap.arrived
    ? { distanceText: '', shortChip: '' }
    : snap.shortcut && snap.shortcutDistanceM != null
      ? formatNavStepDistance(snap.shortcutDistanceM, s.bike.navWalkNow)
      : formatNavStepDistance(snap.distanceToNextStepM, s.bike.navWalkNow);

  const instruction = snap.arrived
    ? isWalk
      ? plan.walkMeta?.isTransitStop
        ? s.bike.navWalkArrivedStop(plan.walkMeta.toName)
        : s.bike.navWalkArrived
      : s.bike.navArrived
    : snap.offRoute
      ? s.bike.navOffRoute
      : snap.shortcut
        ? step.streetName
          ? s.bike.navShortcutTo(step.streetName)
          : s.bike.navShortcut
        : maneuverShortTitle(step, mode, s);

  const hintParts = [
    step.landmark?.name,
    step.tramCrossing ? s.bike.navTramTracks : null,
    snap.remainingM <= 140 && plan.walkMeta?.stopHint ? plan.walkMeta.stopHint : null,
  ].filter(Boolean);
  const hint = hintParts.length > 0 ? hintParts.join(' · ') : undefined;

  const after = !snap.arrived && !snap.offRoute && !snap.shortcut ? snap.afterNextStep : undefined;
  const nextManeuver = after?.kind;
  const nextText = after ? s.bike.navThen(maneuverShortTitle(after, mode, s)) : undefined;

  const remMin = Math.max(1, Math.round(snap.remainingSec / 60));
  const remDist =
    snap.remainingM < 950
      ? `${Math.max(10, Math.round(snap.remainingM / 10) * 10)} m`
      : `${(snap.remainingM / 1000).toFixed(1)} km`;
  const modeWord = isWalk ? s.bike.navLiveModeWalk : s.bike.navLiveModeBike;
  const subText = [modeWord, s.bike.navRemaining(remDist, remMin), contextTail ?? destinationLabel]
    .filter(Boolean)
    .join(' · ');

  return {
    mode,
    maneuver: snap.arrived ? 'arrive' : step.kind,
    distanceText,
    shortChip,
    instruction,
    hint,
    nextManeuver,
    nextText,
    subText,
    accentColor: isWalk ? WALK_NAV_ACCENT : BIKE_NAV_ACCENT,
    progress: Math.max(0, Math.min(1, snap.progress)),
    activePhases,
  };
}

/** Konwertuje `LiveNavGuidance` na sekcję `nav` w JSON-ie dla serwisu Androida. */
function toAndroidLivePlanNav(g: LiveNavGuidance): LivePlanNav {
  const title = g.distanceText ? `${g.distanceText} · ${g.instruction}` : g.instruction;
  const text = [g.hint, g.nextText].filter(Boolean).join(' · ') || g.subText || '';
  return {
    mode: g.mode,
    maneuver: g.maneuver,
    distanceText: g.distanceText,
    shortChip: g.shortChip,
    title: title.slice(0, 140),
    text: text.slice(0, 180),
    subText: (g.subText ?? '').slice(0, 140),
    accentColor: g.accentColor,
    progressPermille:
      g.progress != null && Number.isFinite(g.progress)
        ? Math.max(0, Math.min(1000, Math.round(g.progress * 1000)))
        : undefined,
    activePhases: g.activePhases,
  };
}

function guidanceSignature(g: LiveNavGuidance | null): string {
  if (!g) return 'none';
  return `${g.mode}|${g.maneuver}|${g.distanceText}|${g.instruction}|${g.hint ?? ''}|${g.nextText ?? ''}|${Math.round((g.progress ?? 0) * 20)}`;
}

// ─── Pasywna nawigacja piesza dla śledzenia podróży ────────────────────────

export class PassiveWalkNavController {
  private activeKey: string | null = null;
  private loadingKey: string | null = null;
  private plan: BikeNavigationPlan | null = null;
  private tracker: BikeNavigationTracker | null = null;
  private currentGuidance: LiveNavGuidance | null = null;
  private activeLeg: Leg | null = null;
  private activeNextTransit: Leg | undefined;
  private rerouting = false;
  private onUpdated: (() => void) | null = null;

  setListener(fn: (() => void) | null): void {
    this.onUpdated = fn;
  }

  reset(): void {
    this.activeKey = null;
    this.loadingKey = null;
    this.plan = null;
    this.tracker = null;
    this.currentGuidance = null;
    this.activeLeg = null;
    this.activeNextTransit = undefined;
    this.rerouting = false;
  }

  isWalkLegActive(): boolean {
    return this.activeKey != null;
  }

  getGuidance(): LiveNavGuidance | null {
    return this.currentGuidance;
  }

  /**
   * Synchronizuje pasywny stan nawigacji pieszej z bieżącym `TripProgress`.
   * Jeśli użytkownik jest na sensownym odcinku pieszym, ładuje plan w tle i
   * aktualizuje wskazówkę (również przed pierwszym fixem GPS).
   */
  sync(
    connection: Connection,
    progress: TripProgress,
    fix: BikeGpsFix | null,
    strings: Strings,
  ): LiveNavGuidance | null {
    const match = findActiveWalkLegForProgress(connection, progress);
    if (!match) {
      if (this.activeKey != null) this.reset();
      return null;
    }

    const { leg, nextTransitLeg } = match;
    const legKey = `${connection.id}:${leg.id}`;
    this.activeLeg = leg;
    this.activeNextTransit = nextTransitLeg;

    if (this.activeKey !== legKey) {
      this.reset();
      this.activeKey = legKey;
      this.activeLeg = leg;
      this.activeNextTransit = nextTransitLeg;
      this.loadPlanForLeg(legKey, leg, nextTransitLeg, strings);
      return null;
    }

    if (!this.plan || !this.tracker) {
      return this.currentGuidance;
    }

    if (fix) {
      this.applyFix(fix, strings);
    }
    return this.currentGuidance;
  }

  /** Szybka ścieżka dla nowego fixa GPS (np. z natywnego LiveTripService co 2 s). */
  observeFix(fix: BikeGpsFix, strings: Strings): boolean {
    if (!this.plan || !this.tracker || !this.activeLeg) return false;
    const prevSig = guidanceSignature(this.currentGuidance);
    this.applyFix(fix, strings);
    const nextSig = guidanceSignature(this.currentGuidance);
    return nextSig !== prevSig;
  }

  private contextTail(strings: Strings): string | undefined {
    const next = this.activeNextTransit;
    if (next?.line && next.departAt) {
      return strings.bike.navNextDeparture(next.line, next.departAt);
    }
    return this.activeLeg?.toStop;
  }

  private applyFix(fix: BikeGpsFix, strings: Strings): void {
    if (!this.plan || !this.tracker || !this.activeLeg) return;
    if (fix.accuracyM != null && fix.accuracyM > 70) return;

    const snap = this.tracker.update(fix);
    this.currentGuidance = buildLiveNavGuidance({
      plan: this.plan,
      snap,
      strings,
      destinationLabel: this.activeLeg.toStop,
      contextTail: this.contextTail(strings),
      activePhases: ['walking', 'transfer'],
    });

    if (
      snap.needsReroute &&
      !this.rerouting &&
      this.activeLeg.toLat != null &&
      this.activeLeg.toLon != null
    ) {
      const targetKey = this.activeKey;
      const destLat = this.activeLeg.toLat;
      const destLon = this.activeLeg.toLon;
      const leg = this.activeLeg;
      const nextTransit = this.activeNextTransit;
      this.rerouting = true;
      void loadWalkNavigationPlan({
        from: [fix.lat, fix.lon],
        to: [destLat, destLon],
        cityId: leg.cityId,
        wheelchairMode: leg.wheelchairPath,
        walkMeta: {
          fromName: leg.fromStop,
          toName: nextTransit?.fromStop ?? leg.toStop,
          isTransitStop: Boolean(nextTransit),
          nextTransitLine: nextTransit?.line,
          nextTransitDirection: nextTransit?.direction || nextTransit?.toStop,
          nextDepartureAt: nextTransit?.departAt,
          entranceNum: nextTransit?.fromEntrance?.num,
          entranceWheelchair: nextTransit?.fromEntrance?.wheelchair,
          entranceHint: nextTransit?.fromEntrance?.hint,
        },
      })
        .then((rebuilt) => {
          if (!rebuilt || this.activeKey !== targetKey) return;
          this.plan = rebuilt;
          this.tracker?.replacePlan(rebuilt, true);
          const first = rebuilt.steps[1] ?? rebuilt.steps[0];
          if (first) {
            this.currentGuidance = buildLiveNavGuidance({
              plan: rebuilt,
              snap: initialSnapForPlan(rebuilt, first),
              strings: tr(),
              destinationLabel: leg.toStop,
              contextTail: this.contextTail(tr()),
              activePhases: ['walking', 'transfer'],
            });
            this.onUpdated?.();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.rerouting = false;
        });
    }
  }

  private loadPlanForLeg(
    legKey: string,
    leg: Leg,
    nextTransit: Leg | undefined,
    strings: Strings,
  ): void {
    if (leg.fromLat == null || leg.fromLon == null || leg.toLat == null || leg.toLon == null) return;
    if (this.loadingKey === legKey) return;
    this.loadingKey = legKey;
    void loadWalkNavigationPlan({
      from: [leg.fromLat, leg.fromLon],
      to: [leg.toLat, leg.toLon],
      cityId: leg.cityId,
      wheelchairMode: leg.wheelchairPath,
      geometry: leg.geometry,
      walkMeta: {
        fromName: leg.fromStop,
        toName: nextTransit?.fromStop ?? leg.toStop,
        isTransitStop: Boolean(nextTransit),
        nextTransitLine: nextTransit?.line,
        nextTransitDirection: nextTransit?.direction || nextTransit?.toStop,
        nextDepartureAt: nextTransit?.departAt,
        entranceNum: nextTransit?.fromEntrance?.num,
        entranceWheelchair: nextTransit?.fromEntrance?.wheelchair,
        entranceHint: nextTransit?.fromEntrance?.hint,
      },
    })
      .then((built) => {
        if (this.activeKey !== legKey) return;
        this.loadingKey = null;
        if (!built) return;
        this.plan = built;
        this.tracker = new BikeNavigationTracker(built);
        const first = built.steps[1] ?? built.steps[0];
        if (first) {
          this.currentGuidance = buildLiveNavGuidance({
            plan: built,
            snap: initialSnapForPlan(built, first),
            strings,
            destinationLabel: leg.toStop,
            contextTail: this.contextTail(strings),
            activePhases: ['walking', 'transfer'],
          });
          this.onUpdated?.();
        }
      })
      .catch(() => {
        if (this.loadingKey === legKey) this.loadingKey = null;
      });
  }
}

function initialSnapForPlan(plan: BikeNavigationPlan, firstStep: BikeNavStep): BikeNavSnapshot {
  return {
    alongM: 0,
    remainingM: plan.totalDistanceM,
    remainingSec: plan.estimatedDurationSec,
    progress: 0,
    snappedPoint: plan.coords[0],
    segmentBearingDeg: 0,
    offsetM: 0,
    shortcut: false,
    offRoute: false,
    needsReroute: false,
    arrived: false,
    currentStepIndex: firstStep.index,
    nextStep: firstStep,
    afterNextStep: plan.steps[firstStep.index + 1],
    distanceToNextStepM: firstStep.alongM,
    triggeredCues: [],
    prefetchQueue: [],
  };
}

// ─── Aktywna sesja nawigacji z ekranu BikeNav (pieszo lub rower) ───────────

type ActiveOverrideListener = (guidance: LiveNavGuidance | null) => void;
let activeNavOverride: LiveNavGuidance | null = null;
let standaloneSessionActive = false;
let lastPublishedSig = '';
let overrideListener: ActiveOverrideListener | null = null;

export function registerActiveNavOverrideListener(listener: ActiveOverrideListener | null): void {
  overrideListener = listener;
}

export function getActiveNavOverride(): LiveNavGuidance | null {
  return activeNavOverride;
}

function buildStandaloneAndroidJson(
  g: LiveNavGuidance,
  destination: string,
  remainingSec: number,
  connectionId?: string,
): string {
  const s = tr();
  const nowMs = Date.now();
  const endAtMs = nowMs + Math.max(60, remainingSec) * 1000;
  const nav = toAndroidLivePlanNav(g);
  const copy = {
    title: nav.title,
    text: nav.text,
    subText: nav.subText,
  };
  return JSON.stringify({
    tripId: `nav:${g.mode}:${connectionId ?? destination}`,
    deepLink: connectionId ? `kilometr://routes/${encodeURIComponent(connectionId)}` : 'kilometr://home',
    channelName: s.notification.channelTracking,
    channelDescription: s.notification.channelTrackingDesc,
    accentColor: g.accentColor,
    startAtMs: nowMs - 1000,
    endAtMs,
    countdownAtMs: endAtMs,
    countdownDown: true,
    delayMin: 0,
    stopAfterMs: 0,
    segments: [
      {
        mode: g.mode,
        line: '',
        color: g.accentColor,
        startAtMs: nowMs - 1000,
        endAtMs,
      },
    ],
    states: [
      {
        atMs: nowMs,
        phase: 'walking',
        countdownAtMs: endAtMs,
        accentColor: g.accentColor,
        copy,
      },
    ],
    alightAlertsEnabled: false,
    gpsOnboardEnabled: false,
    gpsWalkNavEnabled: true,
    transferProtectionEnabled: false,
    transferAlertsEnabled: false,
    nav,
    copy: {
      walking: copy,
      waiting: copy,
      riding: copy,
      transfer: copy,
      arrived: {
        title: g.instruction,
        text: destination,
        subText: '',
      },
    },
    actions: [
      { id: 'route', title: s.notification.actionRoute },
      { id: 'stop', title: s.bike.navEnd },
    ],
  });
}

function buildStandaloneIosJson(
  g: LiveNavGuidance,
  destination: string,
  remainingSec: number,
  connectionId?: string,
): string {
  const s = tr();
  const nowSec = Date.now() / 1000;
  const endSec = nowSec + Math.max(60, remainingSec);
  const modeLabel = g.mode === 'bike' ? s.bike.navLiveModeBike : s.bike.navLiveModeWalk;
  return JSON.stringify({
    tripId: `nav:${g.mode}:${connectionId ?? destination}`,
    deepLink: connectionId ? `kilometr://routes/${encodeURIComponent(connectionId)}` : 'kilometr://home',
    title: (g.distanceText ? `${g.distanceText} · ${g.instruction}` : g.instruction).slice(0, 160),
    subtitle: (g.hint ?? g.subText ?? destination).slice(0, 180),
    line: modeLabel.slice(0, 12),
    brand: s.onboarding.brand,
    locale: getLocaleSync(),
    phase: g.maneuver === 'arrive' ? 'arrived' : 'walking',
    phaseLabel: modeLabel,
    mode: g.mode,
    lineBg: g.accentColor,
    lineFg: g.mode === 'bike' ? '#101413' : '#FFFFFF',
    destination: destination.slice(0, 120),
    targetName: destination.slice(0, 120),
    timerLabel: s.ios.arrival,
    arrivalLabel: g.subText ?? '',
    detail: (g.hint ?? g.nextText ?? destination).slice(0, 180),
    startAt: nowSec - 1,
    timerStartAt: nowSec - 1,
    endAt: endSec,
    countdownAt: endSec,
    staleAt: endSec + 60,
    staleLabel: s.ios.stale,
    staleTitle: destination.slice(0, 160),
    arrived: g.maneuver === 'arrive',
    navMode: g.mode,
    navManeuver: g.maneuver,
    navDistance: g.distanceText,
    navInstruction: g.instruction.slice(0, 140),
    navHint: g.hint?.slice(0, 140),
    navNextManeuver: g.nextManeuver,
    navNextText: g.nextText?.slice(0, 140),
    navProgress: g.progress,
  });
}

/**
 * Publikuje bieżącą wskazówkę z otwartego ekranu nawigacji (pieszej lub rowerowej)
 * do powiadomienia Live Update / Dynamic Island.
 */
export function publishActiveNavGuidance(
  guidance: LiveNavGuidance,
  meta: { destination: string; remainingSec: number; connectionId?: string },
): void {
  const sig = guidanceSignature(guidance);
  if (sig === lastPublishedSig) return;
  lastPublishedSig = sig;
  activeNavOverride = guidance;

  // Jeśli trwa śledzenie podróży, wpinamy wskazówkę bezpośrednio w powiadomienie podróży.
  if (getTrackedTripSync()) {
    standaloneSessionActive = false;
    overrideListener?.(guidance);
    return;
  }

  // Samodzielna nawigacja bez śledzenia podróży: podnosimy natywne Live Update / Dynamic Island.
  const native = getTrackingNative();
  if (!native) return;
  standaloneSessionActive = true;
  const json =
    Platform.OS === 'ios'
      ? buildStandaloneIosJson(guidance, meta.destination, meta.remainingSec, meta.connectionId)
      : buildStandaloneAndroidJson(guidance, meta.destination, meta.remainingSec, meta.connectionId);
  void native.startTrip(json).catch(() => undefined);
}

/** Sprząta wskazówkę po zamknięciu ekranu aktywnej nawigacji. */
export function clearActiveNavGuidance(): void {
  lastPublishedSig = '';
  const hadOverride = activeNavOverride != null;
  activeNavOverride = null;

  if (getTrackedTripSync()) {
    standaloneSessionActive = false;
    if (hadOverride) overrideListener?.(null);
    return;
  }

  if (standaloneSessionActive) {
    standaloneSessionActive = false;
    const native = getTrackingNative();
    if (native) {
      void native.stopTrip().catch(() => undefined);
    }
  }
}
