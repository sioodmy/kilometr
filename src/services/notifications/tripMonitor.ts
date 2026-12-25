import { AppState, Platform } from 'react-native';
import { kvGet, kvRemove, kvSet } from '../storage';
import { inCityBounds } from '../../cities';
import { getActiveCitySync } from '../cityStore';
import { RoutingService, rememberPlannedConnection } from '../api';
import { recordJourney } from '../userStats';
import { getSettingsSync, profileWalkSpeedMps } from '../settings';
import { liveTracker } from '../liveTracker';
import { acquireCurrentLocation, getCurrentLocationSnapshot } from '../currentLocation';
import {
  OnboardEstimator,
  onboardStops,
  publishOnboardEstimate,
  type OnboardEstimate,
  type OnboardFix,
} from '../onboardGps';
import type { Connection, Leg, LegStop, VehiclePosition } from '../../types/models';
import {
  buildRoutesLink,
  departureTs,
  legBadge,
  mergeWidgetSnapshot,
  type WidgetPinned,
} from '../widgetSnapshot';
import { clockFromMs, nearestDepartureMs, toAbsoluteMs } from './format';
import { findUserSegment, nowSecOfDay } from '../vehiclePosition';
import { ensureTrainTrack, trainTrackKey, type TrainTrack } from '../trainTrack';
import {
  getNotificationPreferencesSync,
  loadNotificationPreferences,
  subscribeNotificationPreferences,
} from './preferences';
import { computeTripProgress } from './tripProgress';
import { resolveTrackedConnection } from './planMatch';
import { tr } from '../../i18n';
import { ARRIVED_LINGER_MS, presentTrip, dismissTracking } from './presenter';
import {
  getActiveNavOverride,
  PassiveWalkNavController,
  registerActiveNavOverrideListener,
} from './liveNavGuidance';
import type { BikeGpsFix } from '../bikeNavigation/tracker';
import {
  cancelScheduledAlerts,
  sendArrivedNotification,
  sendDisruptionAlert,
  shouldAlertDelay,
} from './alerts';
import {
  areNotificationsSupported,
  getTrackingNative,
  usesNativeTransferProtection,
  warnUnsupportedOnce,
} from './module';
import type { NotificationPreferences, TripProgress, TrackedTrip } from './types';
import type { TransferAlternative, TransferProtectionState } from './transferTypes';
import { hasTransfer } from './transferTypes';
import { applyLiveDelays } from '../routing/engine';
import { anchorConnectionToPlan } from '../routing/connectionTimes';
import { normalizeConnectionId } from '../routing/connectionIdentity';
import { sharedTimeMs } from '../../sharing/progress';
import {
  getTrackedTripSync,
  getTripProgressSync,
  setTrackedSnapshot,
  subscribeTracked,
} from './trackedState';
import type { ForegroundTransferProtection } from './transferForeground';
import { decodeSharedConnection } from '../../sharing/connection';
import { sharedLiveConnection, sharedVehicle } from '../../sharing/native';

export { getTrackedTripSync, getTripProgressSync, subscribeTracked };

// Orkiestrator śledzenia podróży. Trzyma jedną aktywną podróż, cyklicznie
// przelicza plan (żeby łapać opóźnienia i zmiany kursu), z tego wycieka
// TripProgress i aktualizuje plan powiadomienia.
//
// Od planu liczb (godziny, odcinki) pilnuje `LiveTripService`, więc ten
// ticker nie musi tykać co sekundę: wystarczy dowieźć zmiany z planera i
// przeliczenia pozycji pojazdu. Rytm jest adaptive: przed odjazdem i w trakcie
// jazdy częściej, po przyjeździe rzadko. Zawsze dodatkowo odświeżamy przy
// powrocie aplikacji na pierwszy plan.

const STORAGE_KEY = 'kilometr.trackedTrip.v2';
/** Ile po odjeździe kurs wciąż uznajemy za „swoje” połączenie. */
const BOARDING_GRACE_SEC = 240;
/** Zapis stanu i widgetu najwyżej raz na 30 s, i tylko gdy plan się zmienił. */
const WRITE_THROTTLE_MS = 30_000;

/** Ile po utracie fixa GPS w pociągu trzymamy ostatnie opóźnienie z telefonu (np. tunel). */
const ONBOARD_DELAY_HOLD_MS = 5 * 60_000;

let tracked: TrackedTrip | null = null;
let progress: TripProgress | null = null;
let maxAlertedDelayMin = 0;
let lastDelayAlertAt = 0;
let lastOnboardDelay: { legId: string; delaySec: number; measuredAtMs: number } | null = null;
let arrivedAt = 0;
/**
 * Po odjeździe przestajemy przeliczać plan. Śledzony jest już konkretny kurs:
 * kolejne zapytania do RAPTOR-a tylko marnowałyby baterię, a po północy
 * potrafiłyby podmienić plan na jutrzejszy.
 */
let planLocked = false;
let ticker: ReturnType<typeof setInterval> | null = null;
let refreshing: Promise<void> | null = null;
let generation = 0;
let foregroundProtection: ForegroundTransferProtection | null = null;
let lastPersistAt = 0;
let lastPersistSig = '';
let lastWidgetAt = 0;
let lastWidgetSig = '';

/**
 * Start i stop z UI przechodzą jeden po drugim. Dzięki temu nowy start czeka
 * na pełne sprzątanie po poprzednim stopie i nie walczy z jego spóźnionymi
 * awaitami. Wewnętrzne stop-y z refresh() omijają kolejkę (stopTrackingNow),
 * bo start sam je wywołuje.
 */
let transition: Promise<unknown> = Promise.resolve();

function enqueueTransition<T>(work: () => Promise<T>): Promise<T> {
  const next = transition.then(work, work);
  transition = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function setTracked(next: TrackedTrip | null): void {
  tracked = next;
  setTrackedSnapshot(tracked, progress, false);
}

function setProgress(next: TripProgress | null): void {
  progress = next;
  setTrackedSnapshot(tracked, progress, false);
}

function notify() {
  setTrackedSnapshot(tracked, progress, true);
}

// ─── Pojazd ────────────────────────────────────────────────────────────────

/**
 * Pojazd dopasowany do odcinka, na którym właśnie jesteśmy.
 *
 * Bez dopasowania po `tripId` zwracamy null zamiast pierwszego pojazdu z
 * linii. `rows[0]` to dowolny autobus tej linii, więc przy trzech pojazdach na
 * przystanku użytkownik dostawał w powiadomieniu cudzy pojazd i opóźnienie
 * z nieznanego kursu. Brak informacji jest tu uczciwszy niż zła.
 */
function vehicleForTrip(p: TripProgress): VehiclePosition | null {
  if (!p.leg || p.leg.mode === 'walk') return null;
  const tripId = p.leg.tripId;
  if (!tripId) return null;
  const line = (p.leg.line || '').trim().toUpperCase();
  const rows = liveTracker.snapshot(line || undefined);
  if (rows.length === 0) return null;
  return rows.find((v) => v.matchedTripId === tripId) ?? null;
}

// ─── GPS pasażera ──────────────────────────────────────────────────────────

const onboard = new OnboardEstimator();
const passiveWalkNav = new PassiveWalkNavController();
let lastPassivePublishAt = 0;

function toBikeGpsFix(fix: OnboardFix | null): BikeGpsFix | null {
  if (!fix) return null;
  return {
    lat: fix.lat,
    lon: fix.lon,
    speedMps: fix.speed,
    headingDeg: fix.heading,
    accuracyM: fix.accuracy,
    timestampMs: fix.timestamp,
  };
}

function presentWithNav(trip: TrackedTrip, p: TripProgress, prefs: NotificationPreferences): Promise<void> {
  if (trip.sharedJourney) return presentTrip(trip, p, prefs);
  const override = getActiveNavOverride();
  const passive = override ? null : passiveWalkNav.sync(trip.connection, p, toBikeGpsFix(latestOnboardFix()), tr());
  const navGuidance = override ?? passive;
  const gpsWalkNavEnabled = Boolean(navGuidance || passiveWalkNav.isWalkLegActive());
  return presentTrip(trip, p, prefs, { navGuidance, gpsWalkNavEnabled });
}

function republishTrackedNavNow(): void {
  if (!tracked || !progress || tracked.sharedJourney) return;
  const now = Date.now();
  if (now - lastPassivePublishAt < 1800) return;
  lastPassivePublishAt = now;
  void presentWithNav(tracked, progress, getNotificationPreferencesSync()).catch(() => undefined);
}

passiveWalkNav.setListener(republishTrackedNavNow);
registerActiveNavOverrideListener(() => {
  if (!tracked || !progress || tracked.sharedJourney) return;
  lastPassivePublishAt = Date.now();
  void presentWithNav(tracked, progress, getNotificationPreferencesSync()).catch(() => undefined);
});

/** Miejscowe na pomiarach z natywnego serwisu (Android, także w tle). */
let nativeFix: OnboardFix | null = null;
let nativeFixSub: (() => void) | null = null;
/** Watch expo-location dla platform bez natywnych eventów (iOS, Expo Go). */
let locationWatchRelease: (() => void) | null = null;

function subscribeOnboardFixes(): void {
  nativeFix = null;
  const native = getTrackingNative();
  if (native?.subscribeTripLocation) {
    nativeFixSub =
      native.subscribeTripLocation((fix) => {
        nativeFix = fix;
        if (tracked && progress && !tracked.sharedJourney && !getActiveNavOverride()) {
          if (passiveWalkNav.observeFix(toBikeGpsFix(fix)!, tr())) {
            republishTrackedNavNow();
          }
        }
      }) ?? null;
  }
  // Bez natywnych eventów (iOS, Expo Go) watch expo-location to jedyne
  // źródło pomiarów; na Androidzie wystarczą eventy z serwisu.
  if (!nativeFixSub) locationWatchRelease = acquireCurrentLocation(false);
}

function releaseOnboardFixes(): void {
  nativeFixSub?.();
  nativeFixSub = null;
  nativeFix = null;
  locationWatchRelease?.();
  locationWatchRelease = null;
  onboard.reset();
  onboardTrack = null;
  onboardTrackKey = null;
  publishOnboardEstimate(null);
}

/** Najświeższy pomiar: natywny event albo watch expo-location. */
function latestOnboardFix(): OnboardFix | null {
  const watched = getCurrentLocationSnapshot().location;
  const fix = watched
    ? {
        lat: watched.lat,
        lon: watched.lon,
        accuracy: watched.accuracy,
        speed: watched.speed,
        heading: watched.heading,
        timestamp: watched.timestamp,
      }
    : null;
  if (nativeFix && fix) return nativeFix.timestamp >= fix.timestamp ? nativeFix : fix;
  return nativeFix ?? fix;
}

// Oś toru bieżącej nogi: dociągana raz na nogę, między stacjami z niej
// interpolujemy opóźnienie (onboardGps) zamiast zamrażać je na ostatniej stacji.
let onboardTrack: TrainTrack | null = null;
let onboardTrackKey: string | null = null;

function onboardTrackFor(leg: Leg, stops: LegStop[]): TrainTrack | null {
  const window = findUserSegment(stops, leg);
  const key = trainTrackKey(leg, stops, window);
  if (key === onboardTrackKey) return onboardTrack;
  onboardTrackKey = key;
  onboardTrack = null;
  if (key != null) {
    void ensureTrainTrack(leg, stops, window).then(
      (track) => {
        if (onboardTrackKey === key) onboardTrack = track;
      },
      () => {},
    );
  }
  return null;
}

/**
 * Estymacja z GPS na bieżącej nodze kolejowej. Zwraca null poza jazdą
 * (dojście pieszo, oczekiwanie, przesiadka) albo przy nieświeżym pomiarze.
 */
function observeOnboard(p: TripProgress): OnboardEstimate | null {
  if (p.phase !== 'riding' || !p.leg || p.leg.mode !== 'train') return null;
  const fix = latestOnboardFix();
  if (!fix) return null;
  const stops = onboardStops(p.leg);
  return onboard.observe(p.leg, stops, fix, Date.now(), onboardTrackFor(p.leg, stops));
}

/** Pojazd syntetyczny z GPS telefonu: pasażer wygrywa z feedem, bo jedzie tym pociągiem. */
function onboardVehicle(
  estimate: OnboardEstimate | null,
  leg: TripProgress['leg'],
): VehiclePosition | null {
  if (!estimate || !leg || estimate.legId !== leg.id || !leg.tripId) return null;
  if (Date.now() - estimate.fix.timestamp > 60_000) return null;
  return {
    vehicleId: 'onboard',
    line: leg.line ?? '',
    lat: estimate.fix.lat,
    lon: estimate.fix.lon,
    delaySec: estimate.delaySec,
    matchedTripId: leg.tripId,
    updatedAt: estimate.fix.timestamp,
  };
}

// ─── Odświeżenie ───────────────────────────────────────────────────────────

/**
 * Absolutny odjazd planu: data serwisowa przy udostępnionej podróży, inaczej
 * wystąpienie wskazane przez `departInMin`. Sam `departureSec` nie rozróżnia
 * kursu 24:xx od kursu z jutra, bo oba mają tę samą wartość.
 */
function departureMsOf(connection: Connection, at: Date): number {
  if (connection.serviceDate) return sharedTimeMs(connection.serviceDate, connection.departureSec);
  const aligned = toAbsoluteMs(connection.departureSec, at);
  const nearest = nearestDepartureMs(connection.departureSec, at);
  const hinted = at.getTime() + Math.max(0, connection.departInMin ?? 0) * 60_000;
  return Math.abs(nearest - hinted) <= Math.abs(aligned - hinted) ? nearest : aligned;
}

async function planTracked(): Promise<Connection | null> {
  if (!tracked) return null;
  const s = getSettingsSync();
  const walkSpeedMps = profileWalkSpeedMps(s.walkPace);
  const conns = await RoutingService.getConnections({
    fromTitle: tracked.fromTitle,
    fromLat: tracked.fromLat,
    fromLon: tracked.fromLon,
    toId: tracked.toId,
    toTitle: tracked.toTitle,
    toLat: tracked.toLat,
    toLon: tracked.toLon,
    anchorStopId: tracked.anchorStopId,
    anchorStopLat: tracked.anchorStopLat,
    anchorStopLon: tracked.anchorStopLon,
    departureTimeSec: tracked.connection.departureSec,
    maxTransfers: s.maxTransfers,
    minTransferSec: s.minTransferSec,
    trainsEnabled: s.trainsEnabled,
    cableEnabled: s.cableEnabled,
    allowedTransferModes: s.allowedModes,
    trainMinTransferSec: s.trainMinTransferSec,
    maxWalkM: s.maxWalkM,
    walkSpeedMps,
  });
  if (conns.length === 0 || !tracked) return null;

  // Całą politykę doboru kursu trzyma `resolveTrackedConnection`: jest czysta
  // i da się ją przetestować bez planera (patrz scripts/check-notifications.ts).
  return resolveTrackedConnection(conns, tracked.connection, nowSecOfDay(), BOARDING_GRACE_SEC);
}

async function refresh(): Promise<void> {
  if (!tracked) return;
  if (refreshing) return refreshing;

  const work = (async () => {
    const run = generation;
    const before = tracked;
    if (!before) return;

    // Kurs 24:xx po północy należy jeszcze do wczorajszej doby serwisowej.
    // Bez przesunięcia o całe doby odjazd wypadał jutro i śledzenie gasło.
    if (before.plannedDepartureMs != null) {
      const anchored = anchorConnectionToPlan(before.connection, before.plannedDepartureMs);
      if (anchored !== before.connection) setTracked({ ...before, connection: anchored });
    }

    // Użytkownik wcisnął „Zakończ” pod powiadomieniem, a aplikacja dalej
    // żyje w tle. Bez tego sprawdzenia następny tick wskrzesiłby powiadomienie
    // i serwis, które właśnie zniknęły.
    const stopped = await consumeNativeStop();
    if (run !== generation) return;
    if (stopped) {
      await stopTrackingNow();
      return;
    }

    if (before.protectionEnabled) {
      await syncTransferProtection();
      if (run !== generation) return;
    }

    const currentFix = latestOnboardFix();
    const savedProgress = computeTripProgress(tracked?.connection ?? before.connection, {
      now: new Date(before.startedAt),
      userLocation: currentFix,
    });
    const liveProgress = computeTripProgress(tracked?.connection ?? before.connection, {
      userLocation: currentFix,
    });
    if (
      !before.protectionEnabled &&
      !liveProgress.arrivalDeferredByGps &&
      Date.now() >= Math.max(savedProgress.arriveAtMs, liveProgress.arriveAtMs) + ARRIVED_LINGER_MS
    ) {
      await stopTrackingNow();
      return;
    }

    const prefs: NotificationPreferences = getNotificationPreferencesSync();

    const current = tracked ?? before;
    const tripDelays =
      liveTracker.getLiveState() === 'fresh' ? liveTracker.getTripDelays() : new Map();
    const tripArrivalDelays =
      liveTracker.getLiveState() === 'fresh' ? liveTracker.getTripArrivalDelays() : new Map();
    if (current.sharedJourney) {
      const journey = decodeSharedConnection(current.sharedJourney);
      if (!journey) {
        await stopTrackingNow();
        return;
      }
      setTracked({
        ...current,
        connection: sharedLiveConnection(current.connection, journey, tripDelays),
      });
    } else {
      // Zawsze na bieżąco nanosimy aktualne opóźnienia i live-status na śledzone połączenie:
      const updated =
        applyLiveDelays([current.connection], tripDelays, tripArrivalDelays)[0] ??
        current.connection;
      setTracked({ ...current, connection: updated });

      const hasTransfers = current.connection.legs.filter((l) => l.mode !== 'walk').length > 1;
      // Re-planowanie przez RAPTOR-a ma sens tylko przed odjazdem i tylko dla połączeń
      // z przesiadkami (kursy bezpośrednie to jeden stały przejazd, opóźnienia załatwia applyLiveDelays):
      if (!planLocked && hasTransfers) {
        try {
          const fresh = await planTracked();
          if (run !== generation) return;
          if (fresh) {
            setTracked({ ...current, connection: fresh });
          }
        } catch {
          // offline: zostaje ostatni plan
        }
      }
    }

    if (run !== generation) return;
    let trip = tracked;
    if (!trip) return;

    // Użytkownik wyłączył wszystkie powiadomienia: nie ma po co dalej
    // planować, tym bardziej że samo śledzenie kosztuje odpytania planera.
    if (
      (!prefs.trackingEnabled && !prefs.disruptionAlertsEnabled) ||
      ((trip.protectionEnabled || trip.sharedJourney) && !prefs.trackingEnabled)
    ) {
      await stopTrackingNow();
      return;
    }

    let conn = trip.connection;

    const walkSpeedMps = profileWalkSpeedMps(getSettingsSync().walkPace);
    const nowMs = Date.now();
    const userFix = latestOnboardFix();
    let base = computeTripProgress(conn, { walkSpeedMps, userLocation: userFix });

    // Zachowujemy opóźnienie zgłoszone przez feed (PKP / GTFS-RT) osobno od GPS z telefonu.
    const rawReportedDelaySec = base.leg?.tripId ? (tripDelays.get(base.leg.tripId) ?? null) : null;
    const reportedDelayMin =
      rawReportedDelaySec != null && Number.isFinite(rawReportedDelaySec)
        ? Math.round(rawReportedDelaySec / 60)
        : null;

    // GPS pasażera: feed PKP potrafi pokazać pociąg na stacji początkowej
    // długie minuty po odjeździe, a telefon zawsze wie, gdzie jesteśmy.
    // Opóźnienie z przejazdu stacji i osi toru wchodzi do planu jako główne źródło.
    const onboardEstimate = observeOnboard(base);
    publishOnboardEstimate(onboardEstimate);
    if (onboardEstimate?.delaySec != null && base.leg?.id) {
      lastOnboardDelay = {
        legId: base.leg.id,
        delaySec: onboardEstimate.delaySec,
        measuredAtMs: onboardEstimate.measuredAtMs,
      };
    }
    const heldGpsDelaySec =
      onboardEstimate?.delaySec != null
        ? onboardEstimate.delaySec
        : base.leg?.mode === 'train' &&
            lastOnboardDelay &&
            lastOnboardDelay.legId === base.leg.id &&
            nowMs - lastOnboardDelay.measuredAtMs <= ONBOARD_DELAY_HOLD_MS
          ? lastOnboardDelay.delaySec
          : null;
    const gpsDelayMin =
      heldGpsDelaySec != null && Number.isFinite(heldGpsDelaySec)
        ? Math.round(heldGpsDelaySec / 60)
        : null;
    const delaySource: 'gps' | 'feed' | null =
      gpsDelayMin != null ? 'gps' : reportedDelayMin != null ? 'feed' : null;

    if (heldGpsDelaySec != null && base.leg?.tripId) {
      const withGps = new Map(tripDelays);
      const withGpsArrival = new Map(tripArrivalDelays);
      withGps.set(base.leg.tripId, Math.round(heldGpsDelaySec));
      withGpsArrival.set(base.leg.tripId, Math.round(heldGpsDelaySec));
      const updated = applyLiveDelays([conn], withGps, withGpsArrival)[0] ?? conn;
      if (updated !== conn) {
        conn = updated;
        setTracked({ ...trip, connection: updated });
        trip = tracked;
        base = computeTripProgress(updated, {
          walkSpeedMps,
          userLocation: userFix,
          reportedDelayMin,
          gpsDelayMin,
          delaySource,
        });
      }
    }

    const gpsVehicle = onboardVehicle(onboardEstimate, base.leg);
    const vehicle = trip.sharedJourney
      ? sharedVehicle(conn, liveTracker.snapshot())?.vehicle
      : (gpsVehicle ?? vehicleForTrip(base));
    // Drugi przelot z pojazdem i źródłami opóźnień: GPS potrafi wskazać przystanek dokładniej
    // niż interpolacja po czasie, a wynik różni się w tym, ile zostało.
    const p = computeTripProgress(conn, {
      ...(vehicle ? { vehicle } : {}),
      walkSpeedMps,
      userLocation: userFix,
      reportedDelayMin,
      gpsDelayMin,
      delaySource,
    });
    setProgress(p);
    if (!planLocked && p.phase !== 'walking' && p.phase !== 'waiting') {
      planLocked = true;
    }

    // Alert o opóźnieniu ma wysoki próg i cooldown względem najwyższego już
    // zgłoszonego opóźnienia: chwilowa utrata GPS lub wahania feedu nie spamują.
    if (
      prefs.disruptionAlertsEnabled &&
      shouldAlertDelay(maxAlertedDelayMin, p.delayMin, {
        lastAlertAtMs: lastDelayAlertAt,
        nowMs,
        riding: p.phase === 'riding',
      })
    ) {
      maxAlertedDelayMin = p.delayMin;
      lastDelayAlertAt = nowMs;
      void sendDisruptionAlert(p, trip, prefs);
    }

    await presentWithNav(trip, p, prefs);
    // Jak wyżej: stop w trakcie publikacji nie może pozwolić na dalsze alerty.
    if (run !== generation) {
      if (!tracked) await dismissTracking();
      return;
    }
    const stoppedDuringPublish = await consumeNativeStop();
    if (run !== generation) return;
    if (stoppedDuringPublish) {
      await stopTrackingNow();
      return;
    }
    const arrivalAt = Math.max(p.arriveAtMs, trip.transfer?.arrivalAtMs ?? p.arriveAtMs);
    if (
      p.phase === 'arrived' &&
      !p.arrivalDeferredByGps &&
      Date.now() >= arrivalAt &&
      (!trip.protectionEnabled || trip.transfer?.status === 'complete')
    ) {
      // Komunikat o dotarciu pojawia się dopiero po uwzględnieniu opóźnienia z telefonu.
      if (arrivedAt === 0) {
        arrivedAt = arrivalAt;
        if (prefs.trackingEnabled && Platform.OS !== 'ios') await sendArrivedNotification(p, trip);
      }
      // Komunikat zostaje chwilę na ekranie blokady, potem sprzątamy.
      if (Date.now() - arrivedAt >= ARRIVED_LINGER_MS) {
        await stopTrackingNow();
        return;
      }
    }

    // Faza zmienia się w trakcie podróży, a rytm odświeżania zależy od niej.
    rescheduleTicker();
    await persist();
    void pushWidgetPinned(trip);
    notify();
  })().finally(() => {
    if (refreshing === work) refreshing = null;
  });

  refreshing = work;
  return work;
}

/**
 * Rytm odświeżania zależy od tego, jak daleko jesteśmy od odjazdu. Licznik
 * i pasek postępu liczy serwis Androida z zegara, więc JS nie musi tykać co
 * sekundę: wystarczy, że dowieziemy mu plan. Im bliżej odjazdu, tym
 * częściej, bo wtedy zmienia się to, czego użytkownik realnie potrzebuje:
 * pozycja pojazdu, liczba przystanków, opóźnienie.
 */
const TICK_FAR_MS = 5 * 60_000;
const TICK_APPROACH_MS = 20_000;
const TICK_RIDING_MS = 30_000;
const TICK_IDLE_MS = 60_000;
/** Poniżej tej granicy odjazdu warto dopytywać planer częściej. */
const CLOSE_DEPARTURE_SEC = 45 * 60;

function tickIntervalMs(p: TripProgress | null): number {
  if (tracked?.protectionEnabled && AppState.currentState === 'active') return 5000;
  if (passiveWalkNav.isWalkLegActive()) return 8000;
  if (!p) return TICK_IDLE_MS;
  if (p.phase === 'riding' || p.phase === 'transfer') return TICK_RIDING_MS;
  if (p.departInSec > CLOSE_DEPARTURE_SEC) return TICK_FAR_MS;
  if (p.phase === 'walking' || p.phase === 'waiting') return TICK_APPROACH_MS;
  return TICK_IDLE_MS;
}

function rescheduleTicker(): void {
  if (ticker) clearInterval(ticker);
  ticker = null;
  if (!tracked) return;
  ticker = setInterval(() => {
    void refresh();
  }, tickIntervalMs(progress));
}

// ─── Cykl życia ────────────────────────────────────────────────────────────

/** Uruchamia śledzenie podróży: Live Update, alerty odjazdu, widgety. */
export function startTracking(trip: TrackedTrip): Promise<void> {
  return enqueueTransition(() => startTrackingNow(trip));
}

async function startTrackingNow(trip: TrackedTrip): Promise<void> {
  if (!areNotificationsSupported()) {
    warnUnsupportedOnce('Śledzenie podróży');
  }
  await loadNotificationPreferences();
  await stopTrackingNow();
  refreshing = null;
  await consumeNativeStop();
  generation++;
  const run = generation;
  const protectionEnabled =
    !trip.sharedJourney && trip.protectionEnabled === true && hasTransfer(trip.connection);
  const startedAt = Date.now();
  const startedDate = new Date(startedAt);
  const plannedDepartureMs = departureMsOf(trip.connection, startedDate);
  const connection = anchorConnectionToPlan(trip.connection, plannedDepartureMs, startedDate);
  const walkSpeedMps = profileWalkSpeedMps(getSettingsSync().walkPace);
  const initial = computeTripProgress(connection, { now: startedDate, walkSpeedMps });
  setTracked({
    ...trip,
    connection,
    protectionEnabled,
    startedAt,
    plannedDepartureMs,
    plannedArrivalMs: initial.arriveAtMs,
  });
  arrivedAt = 0;
  planLocked = !!trip.sharedJourney || protectionEnabled || trip.transfer?.status === 'changed';
  maxAlertedDelayMin = Math.max(0, trip.connection.delayMin);
  lastDelayAlertAt = 0;
  lastOnboardDelay = null;
  setProgress(initial);
  notify();
  rescheduleTicker();
  await persist(true);
  void recordJourney(connection, getActiveCitySync().id);
  // Live Tracker musi odpytywać także w tle, bo powiadomienia o przesunięciach
  // (Live Update) potrzebują świeżych pozycji pojazdów.
  liveTracker.pin(true);
  // GPS pasażera w trasie (opóźnienie z przejazdu stacji): patrz observeOnboard.
  subscribeOnboardFixes();
  if (run !== generation || !tracked || !progress) return;
  await presentWithNav(tracked, progress, getNotificationPreferencesSync());
  if (run !== generation) {
    if (!tracked) await dismissTracking();
    return;
  }
  await refresh();
  void pushWidgetPinned(tracked);
  if (protectionEnabled) void configureTransferProtection(run);
}

async function cleanupSnapshot(contextPath: string | undefined): Promise<void> {
  if (!contextPath) return;
  try {
    const { removeTransferSnapshot } = await import('./transferSnapshot');
    await removeTransferSnapshot(contextPath);
  } catch {
    /* Snapshot już nie istnieje. */
  }
}

async function configureTransferProtection(
  run: number,
  previousContextPath?: string,
): Promise<void> {
  const trip = tracked;
  if (!trip?.protectionEnabled) return;
  if (!usesNativeTransferProtection()) {
    await syncTransferProtection();
    notify();
    return;
  }
  setTracked({
    ...trip,
    transfer: {
      tripId: trip.id,
      status: 'preparing',
      updatedAt: Date.now(),
      revision: 0,
      scope: 'background',
      activeLegIndex: trip.transfer?.activeLegIndex,
      swappedByUser: trip.transfer?.swappedByUser,
    },
  });
  notify();
  let path: string | undefined;
  try {
    const { prepareTransferSnapshot } = await import('./transferSnapshot');
    path = await prepareTransferSnapshot(trip);
    if (run !== generation || !tracked) {
      await cleanupSnapshot(path);
      return;
    }
    const native = getTrackingNative();
    if (!(await native?.configureTransferProtection?.(trip.id, path))) {
      throw new Error('Transfer protection unavailable');
    }
    if (run !== generation || !tracked) {
      await cleanupSnapshot(path);
      return;
    }
    setTracked({ ...tracked, transferContextPath: path });
    if (previousContextPath && previousContextPath !== path) {
      await cleanupSnapshot(previousContextPath);
    }
    await persist(true);
    if (progress) await presentWithNav(tracked, progress, getNotificationPreferencesSync());
  } catch (error) {
    console.warn('[TransferProtection] setup:', error);
    await cleanupSnapshot(path);
    if (run === generation && tracked) {
      setTracked({
        ...tracked,
        transfer: {
          tripId: trip.id,
          status: 'unavailable',
          updatedAt: Date.now(),
          revision: 0,
          reason: 'routing',
        },
      });
      notify();
    }
  }
}

function normalizeTransferState(state: TransferProtectionState): TransferProtectionState {
  const { connection: _connection, ...rest } = state;
  const alternatives =
    rest.alternatives && rest.alternatives.length > 0
      ? rest.alternatives
      : rest.alternative
        ? [rest.alternative]
        : undefined;
  return {
    ...rest,
    alternative: rest.alternative ?? alternatives?.[0],
    alternatives,
  };
}

async function syncTransferProtection(): Promise<void> {
  const trip = tracked;
  if (!trip?.protectionEnabled) return;
  const run = generation;
  try {
    if (Date.now() - trip.startedAt > 8 * 60 * 60_000) {
      await stopTrackingNow();
      return;
    }
    if (!usesNativeTransferProtection()) {
      if (AppState.currentState !== 'active') return;
      if (!foregroundProtection) {
        const { ForegroundTransferProtection } = await import('./transferForeground');
        if (run !== generation) return;
        foregroundProtection = new ForegroundTransferProtection(trip);
      }
      const transfer = normalizeTransferState(await foregroundProtection.refresh());
      if (run === generation && tracked) {
        setTracked({
          ...tracked,
          transfer: trip.transfer?.swappedByUser
            ? { ...transfer, swappedByUser: true }
            : transfer,
        });
      }
      return;
    }
    const raw = await getTrackingNative()?.getTransferProtectionState?.();
    if (!raw || tracked?.id !== trip.id || tracked.startedAt !== trip.startedAt) return;
    const state = JSON.parse(raw) as TransferProtectionState;
    if (
      state.tripId !== trip.id ||
      !Number.isFinite(state.updatedAt) ||
      !Number.isFinite(state.revision)
    ) {
      return;
    }
    if (Date.now() - trip.startedAt > 8 * 60 * 60_000 || state.reason === 'expired') {
      await stopTrackingNow();
      return;
    }
    const transfer = normalizeTransferState(state);
    setTracked({ ...tracked, transfer, transferRevision: state.revision });
    planLocked = true;
  } catch (error) {
    console.warn('[TransferProtection] state:', error);
    if (run === generation && tracked) {
      setTracked({
        ...tracked,
        transfer: {
          tripId: trip.id,
          status: 'unavailable',
          updatedAt: Date.now(),
          revision: trip.transferRevision ?? 0,
          reason: 'routing',
          scope: usesNativeTransferProtection() ? 'background' : 'foreground',
        },
      });
    }
  }
}

export interface UpdateTrackedConnectionOptions {
  reason?: 'legSwap' | 'alternative' | 'variantSwitch';
  activeLegIndex?: number;
  nextLine?: string;
  transferStop?: string;
  enableProtection?: boolean;
  groupAlternatives?: Connection[];
}

/**
 * Podmienia połączenie w aktywnej podróży bez przerywania śledzenia (Live Update,
 * widget, GPS i ochrona przesiadek przełączają się płynnie w miejscu).
 */
export function updateTrackedConnection(
  nextConnection: Connection,
  options: UpdateTrackedConnectionOptions = {},
): Promise<boolean> {
  return enqueueTransition(() => updateTrackedConnectionNow(nextConnection, options));
}

async function updateTrackedConnectionNow(
  nextConnection: Connection,
  options: UpdateTrackedConnectionOptions,
): Promise<boolean> {
  const current = tracked;
  if (!current) return false;

  const previousContextPath = current.transferContextPath;
  generation++;
  const run = generation;
  refreshing = null;
  foregroundProtection = null;

  const now = Date.now();
  const nowDate = new Date(now);
  const plannedDepartureMs = departureMsOf(nextConnection, nowDate);
  const connection = anchorConnectionToPlan(nextConnection, plannedDepartureMs, nowDate);
  const walkSpeedMps = profileWalkSpeedMps(getSettingsSync().walkPace);
  const nextProgress = computeTripProgress(connection, { now: nowDate, walkSpeedMps });
  const stillHasTransfer = !current.sharedJourney && hasTransfer(connection);
  const wantProtection = options.enableProtection ?? (current.protectionEnabled === true);
  const protectionEnabled = wantProtection && stillHasTransfer;

  const nextNormId = normalizeConnectionId(connection.id);
  const rawPool = options.groupAlternatives ?? [
    current.connection,
    ...(current.groupAlternatives ?? []),
  ];
  const seenAltIds = new Set<string>([nextNormId]);
  const nextGroupAlternatives: Connection[] = [];
  for (const cand of rawPool) {
    const candNormId = normalizeConnectionId(cand.id);
    if (seenAltIds.has(candNormId)) continue;
    seenAltIds.add(candNormId);
    nextGroupAlternatives.push(cand);
    if (nextGroupAlternatives.length >= 3) break;
  }

  const nextTransfer: TransferProtectionState | undefined = protectionEnabled
    ? {
        tripId: current.id,
        status: options.reason === 'alternative' ? 'changed' : 'preparing',
        updatedAt: now,
        revision: 0,
        activeLegIndex: options.activeLegIndex,
        nextLine: options.nextLine,
        transferStop: options.transferStop,
        scope: usesNativeTransferProtection() ? 'background' : 'foreground',
        swappedByUser:
          options.reason === 'legSwap' || options.reason === 'variantSwitch' ? true : undefined,
      }
    : undefined;

  rememberPlannedConnection(connection);
  setTracked({
    ...current,
    connection,
    groupAlternatives: nextGroupAlternatives.length > 0 ? nextGroupAlternatives : undefined,
    fromTitle: connection.fromTitle || current.fromTitle,
    fromLat: connection.legs[0]?.fromLat ?? current.fromLat,
    fromLon: connection.legs[0]?.fromLon ?? current.fromLon,
    plannedDepartureMs,
    plannedArrivalMs: nextProgress.arriveAtMs,
    protectionEnabled,
    transfer: nextTransfer,
    transferRevision: 0,
    transferContextPath: protectionEnabled ? current.transferContextPath : undefined,
  });
  planLocked = true;
  arrivedAt = 0;
  maxAlertedDelayMin = Math.max(0, connection.delayMin);
  lastDelayAlertAt = 0;
  lastOnboardDelay = null;
  setProgress(nextProgress);
  notify();
  rescheduleTicker();
  await persist(true);

  if (!protectionEnabled) {
    if (previousContextPath) await cleanupSnapshot(previousContextPath);
    try {
      await getTrackingNative()?.clearTransferProtection?.();
    } catch {
      /* Serwis natywny nieaktywny. */
    }
  }

  if (run !== generation || !tracked || !progress) return false;
  await presentWithNav(tracked, progress, getNotificationPreferencesSync());
  void pushWidgetPinned(tracked);

  if (protectionEnabled) {
    void configureTransferProtection(run, previousContextPath);
  } else {
    await refresh();
  }
  return true;
}

/** Włącza lub wyłącza samą ochronę przesiadek bez zatrzymywania śledzenia podróży. */
export function setTransferProtectionEnabled(enabled: boolean): Promise<boolean> {
  return enqueueTransition(() => setTransferProtectionEnabledNow(enabled));
}

async function setTransferProtectionEnabledNow(enabled: boolean): Promise<boolean> {
  const current = tracked;
  if (!current) return false;
  const allow = enabled && !current.sharedJourney && hasTransfer(current.connection);
  if (Boolean(current.protectionEnabled) === allow) return allow;

  const previousContextPath = current.transferContextPath;
  generation++;
  const run = generation;
  foregroundProtection = null;

  if (!allow) {
    setTracked({
      ...current,
      protectionEnabled: false,
      transfer: undefined,
      transferContextPath: undefined,
      transferRevision: 0,
    });
    notify();
    rescheduleTicker();
    await persist(true);
    await cleanupSnapshot(previousContextPath);
    try {
      await getTrackingNative()?.clearTransferProtection?.();
    } catch {
      /* Serwis natywny nieaktywny. */
    }
    if (run === generation && tracked && progress) {
      await presentWithNav(tracked, progress, getNotificationPreferencesSync());
    }
    return false;
  }

  setTracked({
    ...current,
    protectionEnabled: true,
    transfer: {
      tripId: current.id,
      status: 'preparing',
      updatedAt: Date.now(),
      revision: 0,
      scope: usesNativeTransferProtection() ? 'background' : 'foreground',
    },
    transferRevision: 0,
  });
  planLocked = true;
  notify();
  rescheduleTicker();
  await persist(true);
  if (run === generation && tracked && progress) {
    await presentWithNav(tracked, progress, getNotificationPreferencesSync());
  }
  void configureTransferProtection(run, previousContextPath);
  return true;
}

/** Wymusza natychmiastowe ponowne sprawdzenie przesiadki i wyszukanie alternatyw. */
export async function refreshTransferAlternatives(): Promise<void> {
  foregroundProtection?.resetSearchCooldown();
  await refresh();
}

function findMatchingAlternative(
  transfer: TransferProtectionState | undefined,
  alternativeId: string,
): TransferAlternative | undefined {
  if (!transfer) return undefined;
  const fromList = transfer.alternatives?.find((item) => item.id === alternativeId);
  if (fromList) return fromList;
  if (transfer.alternative?.id === alternativeId) return transfer.alternative;
  return undefined;
}

/** Podmienia plan wyłącznie po potwierdzeniu aktualnej propozycji. */
export async function acceptTransferAlternative(alternativeId: string): Promise<boolean> {
  await refresh();
  const trip = tracked;
  const alternative = findMatchingAlternative(trip?.transfer, alternativeId);
  const now = Date.now();
  if (
    !trip ||
    !alternative ||
    alternative.validUntil <= now ||
    now - (trip.transfer?.updatedAt ?? 0) > 45_000
  ) {
    return false;
  }
  const ok = await updateTrackedConnection(alternative.connection, {
    reason: 'alternative',
    activeLegIndex: alternative.activeLegIndex,
    nextLine: alternative.nextLine,
    transferStop: alternative.transferStop,
  });
  return ok && tracked?.connection.id === alternative.connection.id;
}

/**
 * Kończy śledzenie: serwis, alerty, widgety i zapisany stan.
 *
 * Sprzątanie sprawdza generation: spóźniony stop nie może zdjąć powiadomienia
 * ani widgetu podróży, którą w międzyczasie uruchomił startTracking.
 */
export function stopTracking(): Promise<void> {
  return enqueueTransition(() => stopTrackingNow());
}

async function stopTrackingNow(): Promise<void> {
  const contextPath = tracked?.transferContextPath;
  const run = ++generation;
  foregroundProtection = null;
  setTracked(null);
  setProgress(null);
  arrivedAt = 0;
  planLocked = false;
  maxAlertedDelayMin = 0;
  lastDelayAlertAt = 0;
  lastOnboardDelay = null;
  lastPersistAt = 0;
  lastPersistSig = '';
  lastWidgetAt = 0;
  lastWidgetSig = '';
  if (ticker) {
    clearInterval(ticker);
    ticker = null;
  }
  liveTracker.pin(false);
  passiveWalkNav.reset();
  lastPassivePublishAt = 0;
  releaseOnboardFixes();
  notify();
  // Zapis KV kasujemy od razu, przed długim sprzątaniem: restart w jego
  // trakcie nie może wskrzesić podróży, którą użytkownik zakończył. Nowy
  // start zapisze swoją podróż dopiero po tym usunięciu.
  const removal = kvRemove(STORAGE_KEY);
  await cleanupSnapshot(contextPath);
  await cancelScheduledAlerts();
  if (run !== generation || tracked) return;
  await dismissTracking();
  if (run !== generation || tracked) return;
  await removal;
  if (run !== generation || tracked) return;
  await mergeWidgetSnapshot({ pinned: null });
  notify();
}

/** Wznawia śledzenie po restarcie aplikacji (telefon zrestartowany, ubity proces). */
export async function restoreTrackedTrip(
  options: { refresh?: boolean } = {},
): Promise<TrackedTrip | null> {
  if (tracked) return { ...tracked };
  // Użytkownik mógł w międzyczasie wcisnąć „Zakończ” pod powiadomieniem:
  // obsłużył to natywny odbiorca, więc myśląc o wznowieniu tylko byśmy
  // odpalili śledzenie, które on właśnie zakończył.
  if (await consumeNativeStop()) {
    await kvRemove(STORAGE_KEY);
    await cancelScheduledAlerts();
    await dismissTracking();
    await mergeWidgetSnapshot({ pinned: null });
    return null;
  }
  try {
    const raw = await kvGet(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TrackedTrip;
    if (!parsed?.connection) return null;
    const startedDate = new Date(parsed.startedAt);
    const plannedDepartureMs =
      parsed.plannedDepartureMs ?? departureMsOf(parsed.connection, startedDate);
    const connection = anchorConnectionToPlan(parsed.connection, plannedDepartureMs);
    const savedProgress = computeTripProgress(connection, {
      now: startedDate,
    });
    if (!parsed.protectionEnabled && Date.now() >= savedProgress.arriveAtMs + ARRIVED_LINGER_MS) {
      await stopTrackingNow();
      return null;
    }
    // Kurs z innego miasta: jego przystanki i opóźnienia istnieją tylko w tamtej
    // bazie, więc po przełączeniu miasta nie da się go odświeżyć.
    if (!inCityBounds(getActiveCitySync(), parsed.fromLat, parsed.fromLon)) {
      await kvRemove(STORAGE_KEY);
      return null;
    }
    const restored: TrackedTrip = {
      ...parsed,
      connection,
      plannedDepartureMs,
      plannedArrivalMs: parsed.plannedArrivalMs ?? savedProgress.arriveAtMs,
      protectionEnabled:
        !parsed.sharedJourney &&
        parsed.protectionEnabled === true &&
        hasTransfer(parsed.connection),
    };
    setTracked(restored);
    planLocked =
      !!restored.sharedJourney ||
      restored.protectionEnabled === true ||
      restored.transfer?.status === 'changed';
    generation++;
    // Jak w startTracking: bez pinu opóźnienia gasną po zablokowaniu ekranu,
    // a bez ostatniego opóźnienia ten sam alert o spóźnieniu dzwoni drugi raz.
    maxAlertedDelayMin = Math.max(0, parsed.connection.delayMin);
    lastDelayAlertAt = 0;
    lastOnboardDelay = null;
    liveTracker.pin(true);
    subscribeOnboardFixes();
    await loadNotificationPreferences();
    setProgress(computeTripProgress(connection, {
      walkSpeedMps: profileWalkSpeedMps(getSettingsSync().walkPace),
    }));
    notify();
    rescheduleTicker();
    // Start aplikacji woła `refresh: false`: planer i sieć nie mogą trzymać
    // splashu. Wołający bez opcji dostają pełne odświeżenie jak dotąd.
    if (options.refresh !== false) await refresh();
    return getTrackedTripSync();
  } catch {
    return null;
  }
}

/** @public Wywoływane przez createRequire w check-notification-runtime.ts. */
export function refreshTrackedTrip(): Promise<void> {
  return refresh();
}

/**
 * Przycisk „Zakończ” pod powiadomieniem obsługuje `TripActionReceiver`
 * natywnie: powiadomienie znika natychmiast, bez otwierania aplikacji. Do
 * JS informacja wraca flagą w SharedPreferences, bo intencja do odbiorcy nie
 * trafia do procesu aplikacji. Sprawdzamy ją przy każdym wyjściu na plan.
 */
async function consumeNativeStop(): Promise<boolean> {
  const native = getTrackingNative();
  if (!native) return false;
  try {
    return await native.consumeStopRequest();
  } catch {
    return false;
  }
}

/** Idempotentny ticker globalny: odświeża przy powrocie na pierwszy plan. */
let trackedTripListenerAttached = false;
export function startTrackedTripListener(): void {
  if (trackedTripListenerAttached) return;
  trackedTripListenerAttached = true;
  subscribeNotificationPreferences(() => {
    if (!tracked) return;
    void (async () => {
      await refreshing;
      await refresh();
    })();
  });
  AppState.addEventListener('change', (state) => {
    if (state !== 'active' || !tracked) return;
    void (async () => {
      if (await consumeNativeStop()) {
        await stopTracking();
        return;
      }
      await refresh();
    })();
  });
}

/** To, co realnie warto zapisać: plan, opóźnienia i status przesiadki. */
function tripSignature(trip: TrackedTrip): string {
  const c = trip.connection;
  const legs = c.legs
    .map((l) =>
      [l.id, l.departAt, l.arriveAt, l.delaySec ?? '', l.live ? 1 : 0, l.liveNextStop ?? ''].join(
        ':',
      ),
    )
    .join(',');
  const t = trip.transfer;
  return [
    c.id,
    c.departureSec,
    c.arrivalSec,
    c.durationMin,
    c.transfers,
    c.delayMin,
    c.live ? 1 : 0,
    legs,
    trip.protectionEnabled ? 1 : 0,
    t?.status ?? '',
    t?.activeLegIndex ?? '',
    t?.nextLine ?? '',
    t?.alternative?.id ?? '',
  ].join('|');
}

async function persist(force = false): Promise<void> {
  if (!tracked) return;
  const sig = tripSignature(tracked);
  const now = Date.now();
  if (!force && (sig === lastPersistSig || now - lastPersistAt < WRITE_THROTTLE_MS)) return;
  lastPersistAt = now;
  try {
    await kvSet(STORAGE_KEY, JSON.stringify(tracked));
    lastPersistSig = sig;
  } catch {
    // persist opcjonalny: bez niego śledzenie nie przeżywa restartu
  }
}

/** Sekcja przypięcia w snapshocie widgetów: godziny dokłada odświeżenie. */
function pushWidgetPinned(trip: TrackedTrip | null): Promise<void> {
  if (!trip) return mergeWidgetSnapshot({ pinned: null });
  if (trip.sharedJourney) return Promise.resolve();
  const conn = trip.connection;
  // Postęp ma już godziny z opóźnieniem live; bez niego liczymy z rozkładu.
  const departTs = progress?.departAtMs || departureTs(conn);
  const arriveTs = progress?.arriveAtMs || departTs + conn.durationMin * 60_000;
  const section: WidgetPinned = {
    fromTitle: trip.fromTitle,
    toTitle: trip.toTitle,
    departTs,
    arriveTs,
    departAt: clockFromMs(departTs) || conn.departAt,
    arriveAt: clockFromMs(arriveTs) || conn.arriveAt,
    delayMin: conn.delayMin,
    live: conn.live,
    legs: conn.legs.map(legBadge),
    deepLink: buildRoutesLink({
      fromTitle: trip.fromTitle,
      fromLat: trip.fromLat,
      fromLon: trip.fromLon,
      toId: trip.toId,
      toTitle: trip.toTitle,
      toLat: trip.toLat,
      toLon: trip.toLon,
      open: conn.id,
    }),
  };
  const sig = JSON.stringify(section);
  const now = Date.now();
  if (sig === lastWidgetSig || now - lastWidgetAt < WRITE_THROTTLE_MS) return Promise.resolve();
  lastWidgetAt = now;
  lastWidgetSig = sig;
  return mergeWidgetSnapshot({ pinned: section });
}
