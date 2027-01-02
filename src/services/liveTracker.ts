// Lokalny tracker pojazdów: poll pozycji (główne źródło: zbiorkom.live, wszędzie)
// + dopasowanie kursów do rozkładu (opóźnienia). Zasilanie RAPTOR-a (tripDelays)
// i flag live w UI. Działa w całości na telefonie, bez serwera pośredniczącego.
// Uzasadnienie przy fetchAll.
//
// Matcher rzutuje pozycję GPS na geometrię trasy kursu (odcinki między
// kolejnymi przystankami) oraz sprawdza oczekiwany czas w rozkładzie.
// Eliminuje to błędy pojazdów w ruchu między przystankami i fałszywe dopasowania.
// Pomiar z feedu weryfikujemy względem GPS i historii pojazdu.

import {
  BinaryReader,
  BinaryWriter,
  CMD_LIVE_LOAD_SCHEDULE,
  CMD_LIVE_MATCH_BATCH,
  encodeUtf8,
  invokeRustAsync,
  isNativeRustAsyncAvailable,
} from '../../modules/kilometr-raptor';
import { getUiYieldBudgetMs, waitForUiScrollIdle, yieldToUiFrame } from './routing/yieldFrame';
import { MPK, WROCLAW_BUS_LINES, WROCLAW_TRAM_LINES } from './gtfsConfig';
import { AppState, type AppStateStatus } from 'react-native';
import { getCity } from '../cities';
import { getActiveCityIdSync } from './cityStore';
import { DayIndex, gtfsStore } from './routing/store';
import { distanceMeters, projectPointToPolyline, shiftWarsawDate, warsawNow } from '../gtfs/geo';
import { kvGet, kvSet } from './storage';
import { fetchKpCityRows } from './kpLive';
import {
  fetchZbBialystokRows,
  fetchZbGzmRails,
  fetchZbGzmRows,
  fetchZbKd,
  fetchZbKielceRows,
  fetchZbKml,
  fetchZbKrakowRows,
  fetchZbLodzRails,
  fetchZbLodzRows,
  fetchZbLublinRows,
  fetchZbNewCityRows,
  fetchZbOlsztynRows,
  fetchZbOpoleRows,
  fetchZbPoznanRails,
  fetchZbPoznanRows,
  fetchZbRadomRows,
  fetchZbRzeszowRows,
  fetchZbSkmtRails,
  fetchZbSzczecinRows,
  fetchZbTricityRows,
  fetchZbWarsawRails,
  fetchZbWarsawRows,
  fetchZbWroclawRows,
  isNewLiveCity,
  matchZbKdAsync,
  type ZbKdVehicle,
} from './zbiorkom';
import type { VehiclePosition } from '../types/models';
import { fetchNationalRailLive, type NationalLiveLeg } from './nationalRailLive';
import { fetchNationalRailUpdates, RAIL_UPDATE_FRESH_MS } from './nationalRailUpdates';
import {
  MAX_DELAY_SEC,
  MAX_SAMPLE_AGE_MS,
  sampleTime,
  matchHints,
  matchScore,
  fusedDelay,
} from './liveQuality';
import { buildRoutingSnapshot, type RoutingSnapshot } from './routing/reliability';
import { ensureDelayTelemetry, getCachedCityWeather } from './delayTelemetry';
import { getCachedNews } from './mpkNews';
import {
  fetchBackendLineDelays,
  fetchBackendVehicles,
  getCachedBackendDelayIntel,
  isKilometrApiAvailable,
  type ViewportBbox,
} from './kilometrApi';
import { mergeDayIndexes } from './routing/raptor';
import { normalizeName } from './vehiclePosition';

/**
 * Tempo polla na ekranie. Pomiar feedu zbiorkom.live: treść zmienia się co
 * ~4-30 s, więc 5 s łapie każdą aktualizację (1 s = 5x transferu za te same
 * dane). W tle wolniej, bo tam liczy się bateria.
 */
const POLL_MS = 5000;
/**
 * Tempo polla, gdy otwarta jest mapa live. Użytkownik patrzy na ruch, więc
 * prosimy o pozycje tak szybko, jak pozwala na to feed i inFlight.
 */
const MAP_POLL_MS = 2000;
/** Szybszy poll widocznego wycinka mapy (bbox), gdy dostępny jest backend Kilometr. */
const MAP_BACKEND_POLL_MS = 1500;
/** Co ile ms pełne miasto ma zostać odświeżone mimo aktywnego filtrowania bbox na mapie. */
const FULL_CITY_SYNC_MS = 30000;
/** Tempo polla w tle: apka nieaktywna, ale śledzenie podróży potrzebuje danych. */
const BACKGROUND_POLL_MS = 20000;
/**
 * Dane uznajemy za wartościowe tak długo, ile minęło od ostatniego sukcesu.
 *
 * Wcześniej okno świeżości stało równe interwałowi pollingu (30 s = 30 s), a
 * odstęp między udanymi pollami to POLL_MS plus czas dopasowania. Stan
 * przeskakiwał więc w „stale” tuż przed każdym kolejnym sukcesem i aplikacja
 * regularnie pokazywała „brak danych live”, choć dane były. Teraz granica jest
 * niezależna od interwału i do tego dużo wyższa, więc toleruje kilka zawodnych
 * polli z rzędu zamiast gasić live po pierwszym potknięciu.
 */
const GIVE_UP_MS = 150000;
/**
 * Ile sekund w tył bierzemy kursy z rozkładu. Musi być równe oknu planera
 * (MAX_DELAY_SEC), żeby live i pierwsze wyszukiwanie dzieliły JEDEN wycinek
 * zamiast budować dwa równolegle na starcie.
 */
const WINDOW_SEC = MAX_DELAY_SEC;
const MAX_CORRIDOR_DIST_M = 350;
const DELAY_CAP_SEC = MAX_DELAY_SEC;
/** Ostatni udany snapshot na dysku, żeby restart apki nie startował od zera. */
function snapshotKey(cityId?: string): string {
  const id = cityId ?? safeCityId();
  // Legacy klucz Wrocławia bez sufiksu (kompat ze starymi instalacjami).
  return id === 'wroclaw' ? 'live.snapshot.v1' : `live.snapshot.${id}.v1`;
}

function safeCityId(): string {
  try {
    return getActiveCityIdSync();
  } catch {
    return 'wroclaw';
  }
}
/** Snapshot v3 dokłada listę feedów kolei (starszy format z jednym `kd` dalej się wczytuje). */
interface StoredSnapshot {
  at: number;
  rows: RawVehicleRow[];
  kd?: ZbKdVehicle[];
  /** Prefiks pojazdów kolei (`KD:` / `KML:`); brak = legacy `KD:`. */
  railPrefix?: string;
  rails?: RailFeed[];
}

/** Jeden feed kolei: pojazdy plus prefiks ich identyfikatorów. */
interface RailFeed {
  vehicles: ZbKdVehicle[];
  prefix: string;
}
/** Ile wytrzymujemy snapshot z dysku bez odświeżenia. */
const SNAPSHOT_MAX_AGE_MS = 15 * 60 * 1000;

/** Czy snapshot z dysku mieści się w oknie świeżości i ma sensowny znacznik czasu. */
export function snapshotIsUsable(at: unknown, now: number): boolean {
  if (typeof at !== 'number' || !Number.isFinite(at)) return false;
  // Znacznik z przyszłości (przestawiony zegar, uszkodzony plik) odrzucamy:
  // bez tego ujemny wiek zawsze mieściłby się w oknie świeżości.
  return at <= now && now - at <= SNAPSHOT_MAX_AGE_MS;
}

export interface RawVehicleRow {
  name: string;
  type: string;
  x: number;
  y: number;
  k: number | string;
  /** Kierunek z API w stopniach (0-360), jesli dostepny. */
  bearing?: number;
  /** Sekundy z API, weryfikowane względem GPS. */
  delaySec?: number;
  /** Czas pomiaru GPS w milisekundach epoch. */
  timestamp?: number;
  headsign?: string;
  brigade?: string;
  upcomingStops?: { name: string; schedSec: number }[];
  /** Model pojazdu z feedu live (np. "Konstal 105NWr"). */
  model?: string;
}

/**
 * Zdrowie pojedynczego źródła live w obrębie sesji. `lastError` to ostatni
 * powód porażki, a `lastSuccessAt` znacznik ostatniej udanej odpowiedzi, żeby
 * dało się odróżnić „źródło padło” od „źródło nigdy nie odpowiedziało”.
 */
interface SourceHealth {
  attempts: number;
  failures: number;
  lastSuccessAt: number | null;
  lastError: string | null;
}

export interface TrackedVehicle extends VehiclePosition {
  type: 'bus' | 'tram' | 'train' | 'trolleybus' | 'subway';
  /** Oznaczenia alternatywne linii (np. relacja handlowa "D1", nr rozkładowy "69559") */
  aliases?: string[];
}

interface PatternPolylineNode {
  lat: number;
  lon: number;
  stopId: string;
  name: string;
  schedulePos: number;
}


class LiveTracker {
  private byId = new Map<string, TrackedVehicle>();
  private byLine = new Map<string, TrackedVehicle[]>();
  private tripDelays = new Map<string, number>();
  private nationalTripDelays = new Map<string, { delaySec: number; arrivalDelaySec?: number; updatedAt: number }>();
  /** Kiedy ostatni raz przyszły dane (albo odtwarzamy je z dysku). 0 = jeszcze nigdy. */
  private lastOk = 0;
  private inFlight = false;
  private pollStartedAt = 0;
  private activePollToken = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private restored = false;
  private health = new Map<string, SourceHealth>();
  /** Czy ticker ma aktywnie chodzić (false po stop(), true po start()). */
  private wantPoll = false;
  /** Widoczne ekrany, które potrzebują świeżych danych live. */
  private consumers = 0;
  /** Podzbiór konsumentów to mapa live: dla niej poll idzie w tempie MAP_POLL_MS. */
  private mapConsumers = 0;
  /** Aktualny kadr mapy live [minLon, minLat, maxLon, maxLat] dla szybkiego viewport pollingu. */
  private mapViewport: ViewportBbox | null = null;
  /** Kiedy ostatni raz pobrano pełny snapshot całego miasta (bez filtra bbox). */
  private lastFullCitySyncAt = 0;
  /** Kto sam tego wymaga, bo działa w tle (śledzenie podróży). Pin > 0 = poll i na tle. */
  private pinned = 0;
  private appStateSub: { remove(): void } | null = null;
  private listeners = new Set<() => void>();
  private snapshotVersion = 0;
  private routingSnapshotCache: {
    index: DayIndex | null;
    offsets: Map<string, number> | undefined;
    cityId: string;
    feedFresh: boolean;
    backendIntel: ReturnType<typeof getCachedBackendDelayIntel>;
    version: number;
    builtAt: number;
    snapshot: RoutingSnapshot;
  } | null = null;

  /** Subskrypcja na zdarzenia aktualizacji live (nowe dane po udanym poll/restore). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.snapshotVersion += 1;
    this.routingSnapshotCache = null;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.warn('[LiveTracker] listener error:', err);
      }
    }
  }

  /**
   * Stan danych live: 'fresh' (mamy świeże opóźnienia), 'stale' (od dawna
   * nie ma udanego response'a, więc opóźnień nie będzie), 'unknown' (jeszcze
   * nie wiadomo). Bez tego użytkownik widzi połączenia bez żadnej informacji,
   * dlaczego nie ma ani kropki, ani opóźnienia.
   */
  getLiveState(): 'fresh' | 'stale' | 'unknown' {
    if (this.lastOk === 0) return 'unknown';
    // Dane przestają być „na żywo” dopiero po GIVE_UP_MS bez sukcesu. Jeden
    // przeterminowany poll nie znaczy, że feed umarł.
    return Date.now() - this.lastOk < GIVE_UP_MS ? 'fresh' : 'stale';
  }

  /**
   * Czy aktywnemu miastu da się w ogóle pobrać pozycje (features.live).
   * Miasta bez endpointu w zbiorkom nie mogą pokazywać chipa „brak danych
   * live”: to nie awaria, tylko nieistniejące źródło.
   */
  supportsLive(): boolean {
    return getCity(safeCityId()).features.live;
  }

  /**
   * Znacznik ostatniej udanej dostawy danych (0 = nigdy). UI porównuje go
   * między tickami: zmiana = przyszły nowe opóźnienia, można przerysować.
   */
  getLastOk(): number {
    return this.lastOk;
  }

  /**
   * Czyści stan w pamięci (zmiana miasta, nowy import). Snapshotu na dysku NIE
   * kasujemy: klucze są per-miasto, a wpis, który tam jest, należy do miasta,
   * z którego właśnie wyszliśmy. Nadpisze go następny udany poll.
   */
  reset(): void {
    this.byId.clear();
    this.byLine.clear();
    this.tripDelays.clear();
    this.nationalTripDelays.clear();
    this.liveScheduleKey = null;
    this.liveScheduleOffsets = undefined;
    this.liveTripIds = [];
    this.liveTripIndex.clear();
    this.liveStopNames = [];
    this.latestDayIndex = null;
    this.sampleHistory.clear();
    this.lastOk = 0;
    this.restored = false;
    this.mapViewport = null;
    this.lastFullCitySyncAt = 0;
    // Nowe miasto: pierwszy udany poll ma od razu pójść na dysk pod nowy klucz.
    this.lastPersistAt = 0;
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.notify();
    if (this.consumers > 0 || this.wantPoll || this.pinned > 0) {
      this.refreshDelayTelemetry(safeCityId());
    }
  }

  private refreshDelayTelemetry(cityId: string): void {
    void ensureDelayTelemetry(cityId)
      .then((changed) => {
        if (changed && safeCityId() === cityId) {
          this.snapshotVersion += 1;
          this.routingSnapshotCache = null;
        }
      })
      .catch(() => {});
  }

  /** Ustawia aktualny kadr mapy live (tylko widoczne pojazdy z backendu + szybsze odświeżanie). */
  setMapViewport(bbox: ViewportBbox | null): void {
    const prev = this.mapViewport;
    this.mapViewport = bbox;
    if (!bbox || this.mapConsumers <= 0 || !isKilometrApiAvailable()) return;
    const moved =
      !prev ||
      Math.abs(prev[0] - bbox[0]) > 0.0025 ||
      Math.abs(prev[1] - bbox[1]) > 0.0025 ||
      Math.abs(prev[2] - bbox[2]) > 0.0025 ||
      Math.abs(prev[3] - bbox[3]) > 0.0025;
    if (moved && !this.inFlight && AppState.currentState === 'active') {
      void this.poll();
    }
  }

  /** Idempotentny start tickera; ekrany wołają acquire(), nie start(). */
  start(): void {
    this.wantPoll = true;
    this.ensureAppStateListener();
    if (this.pinned === 0 && AppState.currentState !== 'active') return;
    this.armTimer();
  }

  /**
   * Ekran zgłasza zapotrzebowanie na świeże dane, dopóki jest widoczny.
   * Licznik, bo podczas przejścia przez chwilę działa stary i nowy ekran.
   * `fast` ustawia mapa live: szybkie odświeżanie na czas jej widoczności.
   */
  acquire(fast = false): void {
    this.consumers += 1;
    if (fast) this.mapConsumers += 1;
    this.start();
  }

  /** Zwolnienie ekranu; ostatni gasi poll, chyba że śledzenie podróży pinuje. */
  release(fast = false): void {
    this.consumers = Math.max(0, this.consumers - 1);
    if (fast) this.mapConsumers = Math.max(0, this.mapConsumers - 1);
    if (this.consumers === 0) {
      this.stop();
      // Pin w tle ma własne tempo; po wyjściu z mapy musi wrócić do wolniejszego.
      if (this.pinned > 0) this.armTimer();
    } else {
      this.armTimer();
    }
  }

  /**
   * Natychmiastowe odświeżenie pozycji (np. po wejściu na ekran szczegółów połączenia
   * lub wybudzeniu z tła bez czekania na interwał).
   */
  async refresh(): Promise<void> {
    this.start();
    if (this.pinned > 0 || AppState.currentState === 'active') {
      this.armTimer(true);
    }
  }

  /**
   * Pociągi ogólnopolskie (`pl:...`): pozycje z zbiorkomu dopasowane po
   * numerze i nazwach stacji. Wołane przy każdym pollu z nogami kolejowymi,
   * które ekran właśnie pokazuje (`setNationalWatch`). Bez tego ogólnopolska
   * baza nie miała żadnego live: KD ma własny feed per miasto, a PLK nie.
   */
  private nationalWatch: NationalLiveLeg[] = [];
  private nationalInFlight = false;

  /** Ekran zgłasza nogi kolejowe, dla których chce live (bbox + numery). */
  setNationalWatch(legs: NationalLiveLeg[]): void {
    const next = legs.slice(0, 12);
    if (
      this.nationalWatch.length === next.length &&
      this.nationalWatch.every(
        (l, i) =>
          l.tripId === next[i]?.tripId &&
          l.trainNumber === next[i]?.trainNumber &&
          l.line === next[i]?.line,
      )
    ) {
      return;
    }
    this.nationalWatch = next;
    if (next.length > 0) void this.pollNational();
  }

  private async pollNational(): Promise<void> {
    if (this.nationalInFlight || this.nationalWatch.length === 0) return;
    this.nationalInFlight = true;
    try {
      const [live, updates] = await Promise.all([
        fetchNationalRailLive(this.nationalWatch),
        fetchNationalRailUpdates(this.nationalWatch).catch(() => new Map()),
      ]);
      const nowMs = Date.now();
      let changed = false;
      for (const [tripId, delaySec] of live.delays) {
        const clamped = Math.max(-MAX_DELAY_SEC, Math.min(MAX_DELAY_SEC, delaySec));
        if (this.tripDelays.get(tripId) !== clamped) {
          changed = true;
        }
        this.tripDelays.set(tripId, clamped);
        this.nationalTripDelays.set(tripId, { delaySec: clamped, updatedAt: nowMs });
      }
      for (const [tripId, update] of updates) {
        if (update.hasRealtimeDelay === false) continue;
        // fetchedAt z feedu/dysku: nie udawaj „teraz” dla wczorajszego cache.
        if (nowMs - update.fetchedAt > RAIL_UPDATE_FRESH_MS) continue;
        const clamped = Math.max(-MAX_DELAY_SEC, Math.min(MAX_DELAY_SEC, update.delaySec));
        if (this.tripDelays.get(tripId) !== clamped) {
          changed = true;
        }
        this.tripDelays.set(tripId, clamped);
        const arrivalDelaySec =
          update.arrivalDelaySec == null
            ? undefined
            : Math.max(-MAX_DELAY_SEC, Math.min(MAX_DELAY_SEC, update.arrivalDelaySec));
        this.nationalTripDelays.set(tripId, {
          delaySec: clamped,
          arrivalDelaySec,
          updatedAt: update.fetchedAt,
        });
      }
      // Pozycje wchodzą do byId pod tripId, żeby ekran mógł je dopasować
      // tak samo jak KD (matchedTripId === leg.tripId).
      for (const [tripId, pos] of live.positions) {
        const vehicleId = `PL:${tripId}`;
        const prev = this.byId.get(vehicleId);
        const leg = this.nationalWatch.find((l) => l.tripId === tripId);
        const delay = this.tripDelays.get(tripId) ?? null;
        const model = pos.model ?? prev?.model;
        if (
          !prev ||
          prev.lat !== pos.lat ||
          prev.lon !== pos.lon ||
          prev.bearing !== pos.bearing ||
          prev.delaySec !== delay ||
          prev.model !== model
        ) {
          changed = true;
        }
        this.byId.set(vehicleId, {
          vehicleId,
          line: leg?.line ?? 'PKP',
          lat: pos.lat,
          lon: pos.lon,
          bearing: pos.bearing,
          type: 'train',
          delaySec: delay,
          matchedTripId: tripId,
          currentStopName: leg?.fromStop,
          nextStopName: leg?.toStop,
          updatedAt: pos.updatedAt,
          ...(model ? { model } : {}),
        });
      }
      if (changed) {
        this.lastOk = Date.now();
        this.notify();
      }
    } catch {
      // live kolei nie może wywrócić polla miasta
    } finally {
      this.nationalInFlight = false;
    }
  }

  /** Zatrzymuje ticker: apka ma iść bez polla, dopóki czegoś nie potrzebuje. */
  stop(): void {
    this.wantPoll = false;
    // Pin ma własne tempo (także w tle), więc nie gasimy mu timera.
    if (this.pinned === 0) this.disarmTimer();
  }

  /** Śledzenie podróży potrzebuje polla nawet w tle: pin zamiast twardego start(). */
  pin(value: boolean): void {
    this.pinned += value ? 1 : -1;
    if (this.pinned < 0) this.pinned = 0;
    this.ensureAppStateListener();
    if (this.pinned > 0) {
      this.armTimer();
      void this.poll();
    } else if (AppState.currentState !== 'active' || !this.wantPoll) {
      this.disarmTimer();
    }
  }

  /**
   * Tylko jeden listener na żywotność modułu: w tle ticker ginie (bateria), na
   * ekranie wraca, jeśli ktoś go właśnie chce. Pinned (śledzenie podróży)
   * omija pauzę, bo powiadomienia o odjazdach potrzebują świeżych pozycji.
   */
  private ensureAppStateListener(): void {
    if (this.appStateSub) return;
    this.appStateSub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'active') {
        if (this.wantPoll || this.pinned > 0) {
          // Natychmiast po powrocie z tła odpytaj o świeże pozycje, bez czekania na tick interwału
          this.armTimer(true);
        }
      } else if (this.pinned > 0) {
        // Pin w tle zostaje, ale przechodzi na rzadsze tempo (bateria).
        this.armTimer();
      } else {
        this.disarmTimer();
      }
    });
  }

  private timerMs = 0;

  /**
   * Tempo polla zależy od stanu aplikacji i od tego, czy widoczna jest mapa
   * live (na ekranie 5 s, mapa 2 s, w tle 20 s), więc przy każdej zmianie
   * przestawiamy interval. To samo tempo jest no-op (chyba że forceImmediate).
   */
  private armTimer(forceImmediate = false): void {
    const ms =
      AppState.currentState === 'active'
        ? this.mapConsumers > 0
          ? isKilometrApiAvailable()
            ? MAP_BACKEND_POLL_MS
            : MAP_POLL_MS
          : POLL_MS
        : BACKGROUND_POLL_MS;
    if (this.timer && this.timerMs === ms && !forceImmediate) return;
    this.disarmTimer();
    void this.poll();
    this.timerMs = ms;
    this.timer = setInterval(() => {
      void this.poll();
    }, ms);
  }

  private disarmTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Szybka ścieżka przed planowaniem: gdy snapshot świeży - nic nie robi,
   * w przeciwnym razie odpala jednorazowy poll W TLE i wraca od razu
   * (planowanie nigdy nie czeka na sieć; najwyżej użyje opóźnień sprzed ≤5 s).
   * Ciągły poll zostaje po stronie widocznych ekranów (acquire/release).
   */
  async ensureFresh(): Promise<void> {
    void this.restoreSnapshot();
    this.refreshDelayTelemetry(safeCityId());
    if (this.lastOk > 0 || this.inFlight) return;
    void this.poll();
  }

  /**
   * Opóźnienia kursów: tripId -> sekundy. Do RAPTOR-a.
   *
   * Kopia, nie referencja: konsument dostaje stan, którego nie może zepsuć
   * następny poll (matchSingle pisał do tej samej mapy co poprzedni snapshot).
   */
  getTripDelays(): Map<string, number> {
    const now = Date.now();
    const out = new Map<string, number>();
    for (const v of this.snapshot()) {
      if (v.matchedTripId && v.delaySec != null && now - v.updatedAt <= MAX_SAMPLE_AGE_MS) {
        out.set(v.matchedTripId, v.delaySec);
      }
    }
    for (const [tripId, entry] of this.nationalTripDelays) {
      if (now - entry.updatedAt <= MAX_SAMPLE_AGE_MS) {
        out.set(tripId, entry.delaySec);
      }
    }
    return out;
  }

  /**
   * Prognozy przyjazdu na stacje koncowe z feedu PKP. Osobno od
   * `getTripDelays`, bo opoznienie rosnie po drodze i przyjazd ma inna
   * wartosc niz odjazd ze stacji poczatkowej.
   */
  getTripArrivalDelays(): Map<string, number> {
    const now = Date.now();
    const out = new Map<string, number>();
    for (const [tripId, entry] of this.nationalTripDelays) {
      if (entry.arrivalDelaySec != null && now - entry.updatedAt <= MAX_SAMPLE_AGE_MS) {
        out.set(tripId, entry.arrivalDelaySec);
      }
    }
    return out;
  }

  private latestDayIndex: DayIndex | null = null;
  private sampleHistory = new Map<string, { lat: number; lon: number; since: number }>();
  /** Merge wczorajszego wycinka nocnego, cache per para indeksów (jak w planerze). */
  private mergedLiveIndexes = new WeakMap<
    DayIndex,
    WeakMap<DayIndex, { index: DayIndex; offsets: Map<string, number> }>
  >();

  /**
   * Wycinek dopasowania na teraz. Przed 07:00 dokłada wczorajsze kursy 24:xx
   * z zegarem przesuniętym o dobę, żeby nocne pojazdy miały swój rozkład.
   */
  private async liveDayIndex(
    now: Date,
    nowSec: number,
  ): Promise<{ dayIndex: DayIndex; offsets?: Map<string, number> }> {
    const nowWarsaw = warsawNow(now);
    const dayIndex = await gtfsStore.getDayIndexSlice(
      nowWarsaw.weekday,
      nowWarsaw.dateStr,
      nowSec - WINDOW_SEC,
      nowSec + 3600,
    );
    if (nowSec >= 7 * 3600) return { dayIndex };
    const prevWarsaw = shiftWarsawDate(nowWarsaw, -1);
    const overnight = await gtfsStore.getDayIndexSlice(
      prevWarsaw.weekday,
      prevWarsaw.dateStr,
      86400 + nowSec - WINDOW_SEC,
      86400 + nowSec + 3600,
    );
    let inner = this.mergedLiveIndexes.get(dayIndex);
    if (!inner) {
      inner = new WeakMap();
      this.mergedLiveIndexes.set(dayIndex, inner);
    }
    let merged = inner.get(overnight);
    if (!merged) {
      merged = mergeDayIndexes(dayIndex, overnight, 'y_', -86400);
      inner.set(overnight, merged);
    }
    return { dayIndex: merged.index, offsets: merged.offsets };
  }

  getRoutingSnapshot(
    index = this.latestDayIndex,
    offsets?: Map<string, number>,
    filterRouteIds?: ReadonlySet<string>,
  ): RoutingSnapshot {
    const cityId = safeCityId();
    const feedFresh = this.getLiveState() === 'fresh';
    const backendIntel = getCachedBackendDelayIntel(cityId);
    const now = Date.now();
    const cached = this.routingSnapshotCache;
    if (
      !filterRouteIds &&
      cached &&
      cached.index === index &&
      cached.offsets === offsets &&
      cached.cityId === cityId &&
      cached.feedFresh === feedFresh &&
      cached.backendIntel === backendIntel &&
      cached.version === this.snapshotVersion &&
      now - cached.builtAt < 15_000
    ) {
      return cached.snapshot;
    }
    const snapshot = buildRoutingSnapshot(
      index,
      gtfsStore,
      this.snapshot(),
      feedFresh,
      now,
      offsets,
      backendIntel,
      filterRouteIds,
      {
        weather: getCachedCityWeather(cityId, now),
        announcements: getCachedNews(),
      },
    );
    if (!filterRouteIds) {
      this.routingSnapshotCache = {
        index,
        offsets,
        cityId,
        feedFresh,
        backendIntel,
        version: this.snapshotVersion,
        builtAt: now,
        snapshot,
      };
    }
    return snapshot;
  }

  private previousFor(row: RawVehicleRow): TrackedVehicle | undefined {
    const v = this.byId.get(`${row.name.trim().toUpperCase()}-${row.k}`);
    const at = sampleTime(row, Date.now());
    const headsign: string | undefined = v?.matchedTripId
      ? gtfsStore.trips.get(v.matchedTripId)?.trip_headsign
      : undefined;
    if (row.headsign && headsign && normalizeName(row.headsign) !== normalizeName(headsign))
      return undefined;
    return v && at != null && at - v.updatedAt >= 0 && at - v.updatedAt <= MAX_SAMPLE_AGE_MS
      ? v
      : undefined;
  }

  /** Zdrowie źródeł live w tej sesji (do diagnostyki i canary). */
  getSourceHealth(): Record<string, SourceHealth> {
    const out: Record<string, SourceHealth> = {};
    for (const [name, h] of this.health) out[name] = { ...h };
    return out;
  }

  private recordSource(name: string, ok: boolean, error?: unknown): void {
    const h = this.health.get(name) ?? {
      attempts: 0,
      failures: 0,
      lastSuccessAt: null,
      lastError: null,
    };
    h.attempts += 1;
    if (ok) {
      h.lastSuccessAt = Date.now();
      h.lastError = null;
    } else {
      h.failures += 1;
      if (error !== undefined) h.lastError = error instanceof Error ? error.message : String(error);
    }
    this.health.set(name, h);
  }

  /** Ostatni snapshot (np. do spinania pozycji z kartą przejazdu). */
  lookup(vehicleId: string): TrackedVehicle | undefined {
    const vehicle = this.byId.get(vehicleId);
    const now = Date.now();
    return vehicle && vehicle.updatedAt <= now && now - vehicle.updatedAt <= MAX_SAMPLE_AGE_MS
      ? vehicle
      : undefined;
  }

  /** Bezalokacyjne wyszukiwanie świeżego pojazdu przypisanego do danego tripId. */
  findVehicleByTripId(
    tripId: string,
    line?: string,
    maxAgeMs = MAX_SAMPLE_AGE_MS,
  ): TrackedVehicle | undefined {
    const now = Date.now();
    if (line) {
      const byLine = this.byLine.get(line.trim().toUpperCase());
      if (byLine) {
        for (let i = 0; i < byLine.length; i++) {
          const candidate = byLine[i];
          if (
            candidate.matchedTripId === tripId &&
            candidate.updatedAt <= now &&
            now - candidate.updatedAt <= maxAgeMs
          ) {
            return candidate;
          }
        }
      }
    }
    for (const candidate of this.byId.values()) {
      if (
        candidate.matchedTripId === tripId &&
        candidate.updatedAt <= now &&
        now - candidate.updatedAt <= maxAgeMs
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  snapshot(line?: string): TrackedVehicle[] {
    const vehicles = line
      ? (this.byLine.get(line.trim().toUpperCase()) ?? [])
      : Array.from(this.byId.values());
    const now = Date.now();
    return vehicles.filter((v) => v.updatedAt <= now && now - v.updatedAt <= MAX_SAMPLE_AGE_MS);
  }

  /** Bezstanowe odpytanie źródła MPK (canary/diagnostyka), bez zapisu snapshotu. */
  async probeMpkDirect(): Promise<RawVehicleRow[] | null> {
    return this.fetchDirect();
  }

  async poll(): Promise<void> {
    const now = Date.now();
    if (this.inFlight) {
      // Odzyskujemy stan dopiero po przekroczeniu maksymalnego czasu fetchAll (32 s),
      // żeby wygasły poll nie nakładał się na bieżący ani nie zerował mu flagi inFlight.
      if (now - this.pollStartedAt > 32_000) {
        this.inFlight = false;
      } else {
        return;
      }
    }
    const pollToken = ++this.activePollToken;
    this.inFlight = true;
    this.pollStartedAt = now;
    const cityAtStart = safeCityId();
    // Profile historyczne i migawki R2 odświeżamy w tle niezależnie od VPS i feedu GPS.
    this.refreshDelayTelemetry(cityAtStart);
    try {
      // Miasto bez feedu pozycji (features.live): zbiorkom nie ma tu
      // endpointu, więc poll miejski byłby wiecznym „brakiem danych”.
      // Kolej ogólnopolska (podgląd pociągów w podróży) działa dalej.
      if (!getCity(cityAtStart).features.live) {
        await this.pollNational();
        return;
      }

      // Ścieżka główna: backend Kilometr (api.kilometr.app) z viewport bbox na mapie live.
      // Przy braku odpowiedzi lub pustym stanie backendu natychmiastowy fallback na bezpośrednie źródła.
      const cityFeatures = getCity(cityAtStart).features;
      const shouldUseViewport =
        this.mapConsumers > 0 &&
        this.mapViewport != null &&
        this.lastOk > 0 &&
        now - this.lastFullCitySyncAt < FULL_CITY_SYNC_MS;

      let rows: RawVehicleRow[] | null = null;
      let rail: RailFeed[] | null = null;
      let usedViewportBbox: ViewportBbox | null = null;
      let previewPublished = false;
      const isColdStart = this.byId.size === 0;

      if (isKilometrApiAvailable()) {
        const backendBatch = await fetchBackendVehicles(cityAtStart, {
          bbox: shouldUseViewport ? this.mapViewport : null,
          includeRail: cityFeatures.regionalRail,
        });
        if (backendBatch) {
          this.recordSource('kilometr_api', true);
          rows = backendBatch.urban;
          rail = backendBatch.rails;
          if (shouldUseViewport && this.mapViewport) {
            usedViewportBbox = this.mapViewport;
          } else {
            this.lastFullCitySyncAt = Date.now();
          }
          if (isColdStart && safeCityId() === cityAtStart) {
            if (this.publishUnmatchedPreview(rows, rail, Date.now(), true)) {
              previewPublished = true;
            }
          }
          // Asynchronicznie odświeżamy profile opóźnień linii (własny TTL 45 s, best-effort).
          void fetchBackendLineDelays(cityAtStart).catch(() => {});
        } else {
          this.recordSource('kilometr_api', false, 'fallback');
        }
      }

      if (rows === null && rail === null) {
        const urbanPromise = this.fetchAll();
        const railPromise = this.fetchRailSafe();
        // Na zimnym starcie publikujemy pojazdy miejskie i kolejowe zaraz po przyjściu
        // odpowiedzi HTTP, zanim załaduje się lokalne GTFS i skończy dopasowanie w Rust/WASM.
        if (isColdStart) {
          void urbanPromise.then((urbanRows) => {
            if (
              !urbanRows ||
              urbanRows.length === 0 ||
              this.activePollToken !== pollToken ||
              safeCityId() !== cityAtStart
            ) {
              return;
            }
            if (this.publishUnmatchedPreview(urbanRows, null, Date.now(), true)) {
              previewPublished = true;
            }
          });
          void railPromise.then((railFeeds) => {
            if (
              !railFeeds ||
              railFeeds.length === 0 ||
              this.activePollToken !== pollToken ||
              safeCityId() !== cityAtStart
            ) {
              return;
            }
            if (this.publishUnmatchedPreview(null, railFeeds, Date.now(), true)) {
              previewPublished = true;
            }
          });
        }
        [rows, rail] = await Promise.all([urbanPromise, railPromise]);
        this.lastFullCitySyncAt = Date.now();
      }

      // Użytkownik zmienił miasto w trakcie pobierania (do 10 s na zapytanie).
      // Odpowiedź dotyczy poprzedniego miasta: nie wolno jej dopasowywać do
      // nowego rozkładu ani zapisywać pod kluczem nowego miasta.
      if (safeCityId() !== cityAtStart) {
        return;
      }
      let ok = false;
      const rails = rail ?? [];
      if (rows && rows.length > 0) {
        await this.matchAll(rows, usedViewportBbox);
        ok = true;
        if (!usedViewportBbox) {
          void this.persistSnapshot(rows, rails, cityAtStart);
        }
      } else if (usedViewportBbox) {
        // Pusty viewport nie znaczy, że miasto zniknęło: zachowujemy stan spoza kadru.
        ok = true;
      } else {
        // Pusta odpowiedź to nie awaria: po północy miasto milknie. Ostatni
        // dobry snapshot zostaje w pamięci, a stan przejdzie na „stale” dopiero
        // po GIVE_UP_MS, więc noc nie miga komunikatem o braku danych.
      }
      let railOk = false;
      for (const feed of rails) {
        if (feed.vehicles.length === 0) continue;
        await this.matchRailAll(feed.vehicles, feed.prefix);
        railOk = true;
      }
      if (railOk) {
        ok = true;
        if (!rows || rows.length === 0) void this.persistSnapshot([], rails, cityAtStart);
      }
      if ((ok || previewPublished) && safeCityId() === cityAtStart) {
        if (ok) this.lastOk = Date.now();
        this.notify();
      }
      // Pociągi ogólnopolskie: osobno od feedu miasta, nie blokują publikacji pojazdów miejskich.
      await this.pollNational();
    } catch (err) {
      console.warn('[LiveTracker] poll failed:', err);
    } finally {
      if (this.activePollToken === pollToken) {
        this.inFlight = false;
      }
    }
  }

  /**
   * Pociągi regionalne nigdy nie rzucają: brak live dla kolei to nie awaria
   * miasta. Wrocław: KD, Kraków: Koleje Małopolskie (agencja KML),
   * GZM: Koleje Śląskie, PKP Intercity i POLREGIO (agencje KS, IC, PR),
   * Warszawa: Koleje Mazowieckie i WKD (agencje KM, WKD), Poznań: Koleje
   * Wielkopolskie i POLREGIO (agencje KW, PR), Trójmiasto: SKM (agencja
   * SKMT), Łódź: ŁKA (agencja LKA). SKA nie ma feedu live, więc zostaje
   * na rozkładzie. Szczecin, Kielce, Olsztyn, Białystok, Opole, Rzeszów, Lublin i Radom nie mają kolei wcale
   * (features.regionalRail gaśnie i fetchRailSafe zwraca pustą listę bez zapytań).
   */
  private async fetchRailSafe(): Promise<RailFeed[] | null> {
    const id = safeCityId();
    try {
      if (!getCity(id).features.regionalRail) return [];
    } catch {
      return null;
    }
    try {
      const feeds = await this.fetchRailByCity(id);
      this.recordSource('rail', feeds !== null, feeds === null ? 'brak odpowiedzi' : undefined);
      return feeds;
    } catch (err) {
      this.recordSource('rail', false, err);
      console.warn('[LiveTracker] rail fetch failed:', err);
      return null;
    }
  }

  private async fetchRailByCity(id: string): Promise<RailFeed[] | null> {
    if (id === 'krakow') {
      const rows = await fetchZbKml();
      return rows ? [{ vehicles: rows, prefix: 'KML:' }] : null;
    }
    if (id === 'gzm') {
      const feeds = await fetchZbGzmRails();
      if (feeds === null) return null;
      const prefixes: Record<string, string> = { KS: 'KŚ:', IC: 'IC:', PR: 'PR:' };
      return feeds.map((f) => ({
        vehicles: f.vehicles,
        prefix: prefixes[f.agency] ?? `${f.agency}:`,
      }));
    }
    if (id === 'warszawa') {
      const feeds = await fetchZbWarsawRails();
      if (feeds === null) return null;
      return feeds.map((f) => ({ vehicles: f.vehicles, prefix: `${f.agency}:` }));
    }
    if (id === 'poznan') {
      const feeds = await fetchZbPoznanRails();
      if (feeds === null) return null;
      return feeds.map((f) => ({ vehicles: f.vehicles, prefix: `${f.agency}:` }));
    }
    if (id === 'trojmiasto') {
      const feeds = await fetchZbSkmtRails();
      if (feeds === null) return null;
      return feeds.map((f) => ({ vehicles: f.vehicles, prefix: `${f.agency}:` }));
    }
    if (id === 'lodz') {
      const feeds = await fetchZbLodzRails();
      if (feeds === null) return null;
      return feeds.map((f) => ({ vehicles: f.vehicles, prefix: `${f.agency}:` }));
    }
    const rows = await fetchZbKd();
    return rows ? [{ vehicles: rows, prefix: 'KD:' }] : null;
  }

  /** Dopasowanie pojedynczego pojazdu na żądanie (np. przy wejściu w kartę przejazdu). */
  async matchSingle(row: RawVehicleRow): Promise<TrackedVehicle | null> {
    if (!row.x || !row.y || !row.name || sampleTime(row, Date.now()) == null) return null;
    const line = row.name.trim().toUpperCase();
    const vehicleId = `${line}-${row.k}`;

    const existing = this.byId.get(vehicleId);
    if (existing && Date.now() - existing.updatedAt < 10000) {
      return existing;
    }

    try {
      if (!gtfsStore.isLoaded) await gtfsStore.load();
      const now = new Date();
      const nowSec = warsawNow(now).sec;
      const { dayIndex, offsets } = await this.liveDayIndex(now, nowSec);

      const patternPolylines = new Map<string, PatternPolylineNode[]>();
      const { tracked } = this.matchRow(row, dayIndex, nowSec, patternPolylines, offsets);

      this.byId.set(vehicleId, tracked);
      if (tracked.matchedTripId && tracked.delaySec !== null) {
        this.tripDelays.set(tracked.matchedTripId, tracked.delaySec);
      }
      let list = this.byLine.get(line);
      if (!list) {
        list = [];
        this.byLine.set(line, list);
      }
      const idx = list.findIndex((v) => v.vehicleId === vehicleId);
      if (idx >= 0) list[idx] = tracked;
      else list.push(tracked);

      return tracked;
    } catch (err) {
      console.warn('[LiveTracker] matchSingle error:', err);
      return null;
    }
  }

  /**
   * Pozycje pojazdów per-miasto: główne źródło zbiorkom.live dla wszystkich
   * miast (żaden z operatorów nie ma publicznego bus_position).
   * Fallback: POST bus_position MPK (tylko Wrocław), gdy zbiorkom nie odpowie.
   * Jedno ponowienie po krótkiej przerwie łapie przejściowy timeout.
   */
  private async fetchAll(): Promise<RawVehicleRow[] | null> {
    const first = await this.fetchZbCity();
    if (first) return first;
    await new Promise((r) => setTimeout(r, 400));
    const second = await this.fetchZbCity();
    if (second) return second;
    try {
      if (!getCity(safeCityId()).features.directBusPosition) return null;
    } catch {
      // Nieznane miasto: próbujemy fallbacku i tak (getCity domyślnie daje Wrocław).
    }
    const fallback = await this.fetchDirect();
    if (fallback) console.warn('[LiveTracker] zbiorkom down, fallback bus_position MPK');
    return fallback;
  }

  private async fetchZbCity(): Promise<RawVehicleRow[] | null> {
    try {
      const id = safeCityId();
      let rows: RawVehicleRow[] | null;
      if (id === 'krakow') rows = await fetchZbKrakowRows();
      else if (id === 'gzm') rows = await fetchZbGzmRows();
      else if (id === 'warszawa') rows = await fetchZbWarsawRows();
      else if (id === 'poznan') rows = await fetchZbPoznanRows();
      else if (id === 'trojmiasto') rows = await fetchZbTricityRows();
      else if (id === 'lodz') rows = await fetchZbLodzRows();
      else if (id === 'szczecin') rows = await fetchZbSzczecinRows();
      else if (id === 'kielce') rows = await fetchZbKielceRows();
      else if (id === 'olsztyn') rows = await fetchZbOlsztynRows();
      else if (id === 'bialystok') rows = await fetchZbBialystokRows();
      else if (id === 'opole') rows = await fetchZbOpoleRows();
      else if (id === 'rzeszow') rows = await fetchZbRzeszowRows();
      else if (id === 'lublin') rows = await fetchZbLublinRows();
      else if (id === 'radom') rows = await fetchZbRadomRows();
      else if (getCity(id).kpPrefix && getCity(id).features.live) rows = await fetchKpCityRows(getCity(id));
      else if (isNewLiveCity(id)) rows = await fetchZbNewCityRows(id);
      else rows = await fetchZbWroclawRows();
      this.recordSource('zbiorkom', rows !== null, rows === null ? 'brak odpowiedzi' : undefined);
      return rows;
    } catch (err) {
      this.recordSource('zbiorkom', false, err);
      console.warn('[LiveTracker] zbiorkom city fetch failed:', err);
      return null;
    }
  }

  private async fetchDirect(): Promise<RawVehicleRow[] | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), MPK.timeoutMs);
    try {
      const body = new URLSearchParams();
      for (const t of WROCLAW_TRAM_LINES) body.append('busList[tram][]', t);
      for (const b of WROCLAW_BUS_LINES) body.append('busList[bus][]', b);
      const res = await fetch(MPK.busPositionUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'Mozilla/5.0',
        },
        body: body.toString(),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        this.recordSource('mpk', false, `HTTP ${res.status}`);
        return null;
      }
      const rows = this.parseRows(await res.text());
      this.recordSource('mpk', rows !== null, rows === null ? 'nieoczekiwany schemat' : undefined);
      return rows;
    } catch (err) {
      this.recordSource('mpk', false, err);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Pusta odpowiedź (noc) to nie błąd, więc rozróżniamy „nic nie jeździ”
   * od „serwer zwrócił śmieci”. W obu przypadkach nie psujemy poprzedniego
   * snapshotu.
   */
  private parseRows(text: string): RawVehicleRow[] | null {
    if (!text.trim()) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    if (parsed.length === 0) return [];
    const rows: RawVehicleRow[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.name !== 'string' || !r.name.trim()) continue;
      if (typeof r.x !== 'number' || typeof r.y !== 'number') continue;
      if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) continue;
      if (typeof r.k !== 'number' && typeof r.k !== 'string') continue;
      rows.push(r as unknown as RawVehicleRow);
    }
    // Niepusta odpowiedź bez ani jednego poprawnego wiersza to zmiana schematu,
    // nie noc. Zwracamy null, żeby uruchomił się fallback zamiast cichej pustki.
    return rows.length > 0 ? rows : null;
  }

  /** Ostatni zapis snapshotu: przy polli co 5 s zapis na dysk co raz to tarcie. */
  private lastPersistAt = 0;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  /** Minimalna przerwa między zapisami snapshotu na dysk. */
  private static PERSIST_MIN_MS = 30000;

  private persistSnapshot(rows: RawVehicleRow[], rails?: RailFeed[], cityId?: string): void {
    // Snapshot służy tylko odtworzeniu po restarcie (okno 15 min), więc wolno
    // mu gubić intermediate polle i czekać na bezczynność scrolla. Bez tego
    // JSON.stringify (~600 KB) wchodził w środek pierwszego scrolla listy tras.
    const now = Date.now();
    if (now - this.lastPersistAt < LiveTracker.PERSIST_MIN_MS) return;
    this.lastPersistAt = now;
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
    }
    const payload: StoredSnapshot = { at: now, rows, rails: rails ?? [] };
    const key = snapshotKey(cityId);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void waitForUiScrollIdle(800).then(() => {
        if (cityId && safeCityId() !== cityId) return;
        void kvSet(key, JSON.stringify(payload));
      });
    }, 700);
  }

  /**
   * Natychmiastowa publikacja pozycji bez czekania na załadowanie GTFS i pełny matching.
   * Nie wpisuje `matchedTripId` ani `tripDelays`, więc RAPTOR nigdy nie dostaje niedopasowanych
   * danych, a mapa live pokazuje wszystkie pojazdy w kilka milisekund po odpowiedzi z sieci lub dysku.
   */
  private publishUnmatchedPreview(
    rows: RawVehicleRow[] | null,
    rails: RailFeed[] | null,
    atMs: number,
    markFresh: boolean,
  ): boolean {
    const nowMs = Date.now();
    let added = 0;

    const addTracked = (tracked: TrackedVehicle) => {
      // Nie nadpisujemy już dopasowanych pojazdów surowym podglądem.
      const existing = this.byId.get(tracked.vehicleId);
      if (existing?.matchedTripId) return;
      this.byId.set(tracked.vehicleId, tracked);
      const keys = tracked.aliases?.length ? [tracked.line, ...tracked.aliases] : [tracked.line];
      for (const k of keys) {
        const key = k.trim().toUpperCase();
        let list = this.byLine.get(key);
        if (!list) {
          list = [];
          this.byLine.set(key, list);
        }
        const idx = list.findIndex((v) => v.vehicleId === tracked.vehicleId);
        if (idx >= 0) list[idx] = tracked;
        else list.push(tracked);
      }
      added += 1;
    };

    if (rows && rows.length > 0) {
      const routeTypeByLine = new Map<string, TrackedVehicle['type']>();
      const resolveFastType = (
        line: string,
        rawType?: string,
      ): TrackedVehicle['type'] => {
        const cachedType = routeTypeByLine.get(line);
        if (cachedType) return cachedType;
        let resolved: TrackedVehicle['type'] =
          rawType === 'tram' ? 'tram' : rawType === 'trolleybus' ? 'trolleybus' : 'bus';
        if (gtfsStore.isLoaded) {
          const rids = gtfsStore.getRouteIdsByShortName(line);
          if (rids.length > 0) {
            const rt = gtfsStore.routes.get(rids[0])?.route_type;
            if (rt === 0) resolved = 'tram';
            else if (rt === 1) resolved = 'subway';
            else if (rt === 2) resolved = 'train';
            else if (rt === 11) resolved = 'trolleybus';
          }
        }
        routeTypeByLine.set(line, resolved);
        return resolved;
      };

      const seen = new Set<string>();
      for (const row of rows) {
        if (!row.x || !row.y || !row.name) continue;
        const line = row.name.trim().toUpperCase();
        if (!line) continue;
        const vehicleId = `${line}-${row.k}`;
        if (seen.has(vehicleId)) continue;
        const ts = sampleTime(row, nowMs);
        if (ts == null) continue;
        seen.add(vehicleId);
        const rawDelay =
          typeof row.delaySec === 'number' &&
          Number.isFinite(row.delaySec) &&
          Math.abs(row.delaySec) <= DELAY_CAP_SEC
            ? row.delaySec
            : null;
        addTracked({
          vehicleId,
          line,
          lat: row.x,
          lon: row.y,
          bearing: row.bearing,
          type: resolveFastType(line, row.type),
          delaySec: rawDelay,
          nextStopName: row.upcomingStops?.[0]?.name,
          updatedAt: ts,
          model: row.model,
        });
      }
    }

    if (rails && rails.length > 0) {
      for (const feed of rails) {
        for (const veh of feed.vehicles) {
          if (!veh.lat || !veh.lon || !veh.trainNumber) continue;
          const vehicleId = `${feed.prefix}${veh.trainNumber}:${veh.id}`;
          const aliases = veh.line ? [veh.line.trim().toUpperCase()] : undefined;
          const outOfRange = Math.abs(veh.delaySec) > DELAY_CAP_SEC;
          addTracked({
            vehicleId,
            line: veh.trainNumber,
            aliases,
            lat: veh.lat,
            lon: veh.lon,
            bearing: veh.bearing,
            type: 'train',
            delaySec: outOfRange ? null : veh.delaySec,
            currentStopName: veh.currentStopName,
            nextStopName: veh.nextStopName,
            updatedAt: veh.updatedAt,
            model: veh.model,
          });
        }
      }
    }

    if (added === 0) return false;
    if (markFresh && atMs > this.lastOk) {
      this.lastOk = atMs;
    }
    this.notify();
    return true;
  }

  /**
   * Po restarcie apki mamy zero danych, dopóki pierwszy poll nie wróci (~8 s).
   * Odtwarzamy więc ostatni udany snapshot z dysku: opóźnione dane są lepsze
   * niż „brak danych live”. Świeży poll i tak nadpisze je w tle.
   */
  private async restoreSnapshot(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    const cityAtStart = safeCityId();
    // Profile historyczne i migawki R2 odświeżamy w tle niezależnie od VPS i feedu GPS.
    this.refreshDelayTelemetry(cityAtStart);
    try {
      const raw = await kvGet(snapshotKey(cityAtStart));
      if (!raw || safeCityId() !== cityAtStart) return;
      const parsed = JSON.parse(raw) as StoredSnapshot;
      if (
        !parsed ||
        (!Array.isArray(parsed.rows) && !Array.isArray(parsed.kd) && !Array.isArray(parsed.rails))
      )
        return;
      // Stary snapshot to nie „live”: bez tego apka po dłuższej przerwie
      // pokazywałaby nieaktualne pojazdy, dopóki nie wróci pierwszy poll.
      if (!snapshotIsUsable(parsed.at, Date.now())) return;
      // Jeśli świeży poll z sieci już zdążył przyjść, nie cofamy stanu starszym snapshotem.
      if (this.lastOk > parsed.at) return;

      const stampedRows =
        Array.isArray(parsed.rows) && parsed.rows.length > 0
          ? parsed.rows.map((row) => ({ ...row, timestamp: row.timestamp ?? parsed.at }))
          : [];
      const rails: RailFeed[] = Array.isArray(parsed.rails)
        ? parsed.rails
        : Array.isArray(parsed.kd)
          ? [{ vehicles: parsed.kd, prefix: parsed.railPrefix || 'KD:' }]
          : [];

      // Faza 1: natychmiastowy podgląd pozycji bez czekania na ładowanie SQLite/GTFS.
      if (this.byId.size === 0) {
        this.publishUnmatchedPreview(stampedRows, rails, parsed.at, true);
      }

      // Faza 2: pełne dopasowanie do rozkładu (chyba że nowszy poll z sieci już go zastąpił).
      if (this.lastOk > parsed.at || safeCityId() !== cityAtStart) return;
      if (stampedRows.length > 0) {
        await this.matchAll(stampedRows);
      }
      if (this.lastOk > parsed.at || safeCityId() !== cityAtStart) return;
      for (const feed of rails) {
        if (feed.vehicles.length > 0) await this.matchRailAll(feed.vehicles, feed.prefix);
      }
      if (this.byId.size === 0 || safeCityId() !== cityAtStart) return;
      // Wiek liczymy od chwili snapshotu, nie od teraz, żeby stare dane nie udawały świeżych.
      if (parsed.at > this.lastOk) this.lastOk = parsed.at;
      this.notify();
    } catch (err) {
      console.warn('[LiveTracker] snapshot restore failed:', err);
    }
  }

  /**
   * Pociągi regionalne z zbiorkom.live do lokalnych kursów (tripDelays dla RAPTOR-a).
   * Numer pociągu (brygada) to nasz route_short_name; matchZbKd weryfikuje
   * go jeszcze nazwami i czasami najbliższych postojów, bo identyfikatory
   * tripów obu źródeł są różne. Dopasowuje się addytywnie do wyniku matchAll
   * (przestrzeń tripId kolei nie koliduje z miejską).
   */
  private async matchRailAll(vehicles: ZbKdVehicle[], prefix: string): Promise<void> {
    try {
      if (!gtfsStore.isLoaded) await gtfsStore.load();
    } catch (err) {
      throw new Error(`gtfs load failed: ${String(err)}`);
    }
    const now = new Date();
    const nowSec = warsawNow(now).sec;
    let dayIndex: DayIndex;
    let offsets: Map<string, number> | undefined;
    try {
      ({ dayIndex, offsets } = await this.liveDayIndex(now, nowSec));
    } catch (err) {
      throw new Error(`day index failed: ${String(err)}`);
    }

    // Indeksujemy wzorce po routeId raz zamiast skanować całe miasto per pociąg.
    type DayPatternEntry = [string, DayIndex['patterns'] extends Map<string, infer P> ? P : never];
    const patternsByRouteId = new Map<string, DayPatternEntry[]>();
    for (const entry of dayIndex.patterns.entries()) {
      const rid = entry[1].routeId;
      let list = patternsByRouteId.get(rid);
      if (!list) {
        list = [];
        patternsByRouteId.set(rid, list);
      }
      list.push(entry);
    }

    let sliceStart = performance.now();
    for (let vIdx = 0; vIdx < vehicles.length; vIdx++) {
      const veh = vehicles[vIdx];
      if (!veh.lat || !veh.lon || !veh.trainNumber) continue;
      if (performance.now() - sliceStart >= getUiYieldBudgetMs()) {
        await yieldToUiFrame();
        sliceStart = performance.now();
      }
      const vehicleId = `${prefix}${veh.trainNumber}:${veh.id}`;
      const match = await matchZbKdAsync(veh, dayIndex, offsets, patternsByRouteId);
      const outOfRange = match != null && Math.abs(veh.delaySec) > DELAY_CAP_SEC;
      if (outOfRange) {
        console.warn(
          `[LiveTracker] KD ${veh.trainNumber}: odrzucone opóźnienie ${Math.round(veh.delaySec / 60)} min (> ${DELAY_CAP_SEC / 60})`,
        );
      }

      const aliases = new Set<string>();
      if (veh.line) aliases.add(veh.line.trim().toUpperCase());
      if (match?.routeShortName) aliases.add(match.routeShortName.trim().toUpperCase());

      // Ta sama zasada uczciwości co w matchRow: podejrzane opóźnienie to
      // delaySec = null (pozycja znana, pomiar nie), nie fałszywe „na czas”.
      const tracked: TrackedVehicle = {
        vehicleId,
        line: veh.trainNumber,
        aliases: Array.from(aliases),
        lat: veh.lat,
        lon: veh.lon,
        bearing: veh.bearing,
        type: 'train',
        delaySec: match && !outOfRange ? veh.delaySec : null,
        matchedTripId: match && !outOfRange ? match.tripId : undefined,
        currentStopName: veh.currentStopName,
        nextStopName: veh.nextStopName,
        updatedAt: veh.updatedAt,
        model: veh.model,
      };
      // Najświeższy odczyt wygrywa: gdy pociąg zniknie z feedu, jego wpis
      // zniknie przy następnej przebudowie matchAll tak samo jak wpisy MPK.
      const prev = this.byId.get(vehicleId);
      if (prev?.matchedTripId && tracked.matchedTripId !== prev.matchedTripId) {
        this.tripDelays.delete(prev.matchedTripId);
      }
      this.byId.set(vehicleId, tracked);

      // Rejestrujemy pojazd w this.byLine pod wszystkimi dopuszczalnymi identyfikatorami linii
      // (numer brygady, relacja handlowa D1, numer rozkładowy w GTFS).
      const allLines = [tracked.line, ...aliases];
      for (const l of allLines) {
        const key = l.trim().toUpperCase();
        let list = this.byLine.get(key);
        if (!list) {
          list = [];
          this.byLine.set(key, list);
        }
        const idx = list.findIndex((v) => v.vehicleId === vehicleId);
        if (idx >= 0) list[idx] = tracked;
        else list.push(tracked);
      }

      if (tracked.matchedTripId && tracked.delaySec !== null) {
        this.tripDelays.set(tracked.matchedTripId, tracked.delaySec);
      }
    }
  }

  private matchRow(
    row: RawVehicleRow,
    dayIndex: DayIndex,
    nowSec: number,
    patternPolylines: Map<string, PatternPolylineNode[]>,
    offsets?: Map<string, number>,
  ): { tracked: TrackedVehicle; score: number } {
    const line = row.name.trim().toUpperCase();
    const vehicleId = `${line}-${row.k}`;
    const lat = row.x;
    const lon = row.y;
    const previous = this.previousFor(row);
    const hints = matchHints(row, previous);
    const at = sampleTime(row, Date.now()) ?? Date.now();
    const sampleSec = nowSec - Math.round((Date.now() - at) / 1000);
    let type: 'bus' | 'tram' | 'trolleybus' | 'subway' | 'train' =
      row.type === 'tram' ? 'tram' : row.type === 'trolleybus' ? 'trolleybus' : 'bus';

    let routeIds = gtfsStore.getRouteIdsByShortName(line);
    if (routeIds.length === 0) routeIds = [line];

    let bestTripId: string | undefined;
    let bestDelay = 0;
    let bestScore = Infinity;
    let bestCurrentStop: string | undefined;
    let bestNextStop: string | undefined;

    for (const [patternId, pattern] of dayIndex.patterns.entries()) {
      if (!routeIds.includes(pattern.routeId)) continue;
      const trips = pattern.trips;
      if (!trips || trips.length === 0) continue;
      // Wzorce wczorajsze mają zegar przesunięty o dobę względem „teraz”.
      const offset = offsets?.get(patternId) ?? 0;

      let polyline = patternPolylines.get(patternId);
      if (!polyline) {
        polyline = [];
        for (const [schedulePos, stopId] of pattern.stopSequence.entries()) {
          const s = gtfsStore.stops.get(stopId);
          if (s && s.stop_lat != null && s.stop_lon != null) {
            polyline.push({
              lat: s.stop_lat,
              lon: s.stop_lon,
              stopId,
              name: s.stop_name || stopId,
              schedulePos,
            });
          }
        }
        patternPolylines.set(patternId, polyline);
      }

      if (polyline.length < 2) continue;

      const proj = projectPointToPolyline(lat, lon, polyline);
      if (proj.distanceMeters > MAX_CORRIDOR_DIST_M) continue;

      const segIdx = Math.max(0, Math.min(polyline.length - 2, proj.segmentIndex));
      const p1 = polyline[segIdx];
      const p2 = polyline[segIdx + 1];
      const d1 = distanceMeters(p1.lat, p1.lon, proj.closestLat, proj.closestLon);
      const dSeg = distanceMeters(p1.lat, p1.lon, p2.lat, p2.lon);
      const t = dSeg > 0 ? Math.min(1, Math.max(0, d1 / dSeg)) : 0;

      for (const trip of trips) {
        const times = gtfsStore.stopTimes.get(trip.trip_id);
        if (!times || times.length <= p2.schedulePos) continue;

        const dep1 = times[p1.schedulePos].departure_sec;
        const arr2 = times[p2.schedulePos].arrival_sec;
        const expectedSec = Math.round(dep1 + t * (arr2 - dep1)) + offset;
        const delay = sampleSec - expectedSec;
        const score = matchScore(
          hints,
          trip.trip_id,
          trip.trip_headsign ?? '',
          delay,
          proj.distanceMeters,
          lat,
          lon,
          p2.lat,
          p2.lon,
          p2.name,
          arr2 + offset,
        );
        if (score < bestScore) {
          bestScore = score;
          bestTripId = trip.trip_id;
          bestDelay = delay;
          bestCurrentStop = p1.name;
          bestNextStop = p2.name;
        }
      }
    }

    // Fallback: dopasowanie do pojedynczych przystanków (np. pętla końcowa lub ostre zakręty)
    if (!bestTripId) {
      for (const [patternId, pattern] of dayIndex.patterns.entries()) {
        if (!routeIds.includes(pattern.routeId)) continue;
        const trips = pattern.trips;
        if (!trips) continue;
        const offset = offsets?.get(patternId) ?? 0;

        for (const trip of trips) {
          const times = gtfsStore.stopTimes.get(trip.trip_id);
          if (!times) continue;

          for (let i = 0; i < times.length; i++) {
            const stop = gtfsStore.stops.get(times[i].stop_id);
            if (!stop || stop.stop_lat == null || stop.stop_lon == null) continue;

            const d = distanceMeters(lat, lon, stop.stop_lat, stop.stop_lon);
            if (d > 200) continue;

            const rawSec = times[i].departure_sec ?? times[i].arrival_sec;
            const expectedSec = rawSec != null ? rawSec + offset : nowSec;
            const delay = sampleSec - expectedSec;
            const next = gtfsStore.stops.get(times[i + 1]?.stop_id);
            const nextRaw = times[i + 1]?.departure_sec ?? times[i + 1]?.arrival_sec;
            const score = matchScore(
              hints,
              trip.trip_id,
              trip.trip_headsign ?? '',
              delay,
              d,
              lat,
              lon,
              next?.stop_lat ?? stop.stop_lat,
              next?.stop_lon ?? stop.stop_lon,
              next?.stop_name ?? stop.stop_name,
              nextRaw != null ? nextRaw + offset : expectedSec,
            );
            if (score < bestScore) {
              bestScore = score;
              bestTripId = trip.trip_id;
              bestDelay = delay;
              bestCurrentStop = stop.stop_name;
              bestNextStop = times[i + 1]
                ? gtfsStore.stops.get(times[i + 1].stop_id)?.stop_name
                : undefined;
            }
          }
        }
      }
    }

    const delayOutOfRange = bestDelay !== 0 && Math.abs(bestDelay) > DELAY_CAP_SEC;
    if (delayOutOfRange) {
      console.warn(
        `[LiveTracker] ${line} ${vehicleId}: odrzucone opóźnienie ${Math.round(bestDelay / 60)} min (> ${DELAY_CAP_SEC / 60})`,
      );
    }
    // Typ z feedu bywa zgadywany, więc po dopasowaniu bierzemy go z bazy:
    // route_type 0 to tramwaj, 1 to metro, 2 to pociąg (SKA), 11 to trolejbus.
    // Bez meczu zostaje typ z wiersza. Ta sama kolejność co w ścieżce Rusta.
    if (bestTripId) {
      const trip = gtfsStore.trips.get(bestTripId);
      const routeType = gtfsStore.routes.get(trip?.route_id ?? '')?.route_type;
      if (routeType === 0) type = 'tram';
      else if (routeType === 1) type = 'subway';
      else if (routeType === 2) type = 'train';
      else if (routeType === 11) type = 'trolleybus';
    }

    return {
      tracked: {
        vehicleId,
        line,
        lat,
        lon,
        bearing: row.bearing,
        type,
        delaySec:
          bestTripId && !delayOutOfRange
            ? fusedDelay(
                row,
                bestDelay,
                previous?.matchedTripId === bestTripId ? previous : undefined,
              )
            : null,
        matchedTripId: bestTripId && !delayOutOfRange ? bestTripId : undefined,
        currentStopName: bestCurrentStop,
        nextStopName: bestNextStop,
        updatedAt: at,
        model: row.model ?? previous?.model,
      },
      score: bestTripId ? bestScore : Number.POSITIVE_INFINITY,
    };
  }

  /**
   * Rozwiązanie konfliktów po jednym pollu. Bez tego kilka pojazdów tej samej
   * linii dostawało ten sam `matchedTripId`, a `tripDelays` zapisywał
   * opóźnienie ostatniego z nich - kolejność z odpowiedzi MPK, czyli losowa.
   * Stąd „ Tramwaj pokazuje się w losowym miejscu” i skoki opóźnienia.
   *
   * Zasada: kurs ma dokładnie jeden pojazd (najlepiej dopasowany), a pojazd
   * ma dokładnie jeden kurs. Przy remisie wygrywa ten, którego pozycja
   * pokrywa się z rozkładem najlepiej.
   */
  private resolveConflicts(matched: Map<string, { tracked: TrackedVehicle; score: number }>): {
    byId: Map<string, TrackedVehicle>;
    delays: Map<string, number>;
  } {
    // Który pojazd wygrywa każdy kurs.
    const byTrip = new Map<string, { vehicleId: string; score: number }>();
    for (const [vehicleId, entry] of matched) {
      const tripId = entry.tracked.matchedTripId;
      if (!tripId) continue;
      const held = byTrip.get(tripId);
      if (!held || entry.score < held.score) byTrip.set(tripId, { vehicleId, score: entry.score });
    }

    const byId = new Map<string, TrackedVehicle>();
    const delays = new Map<string, number>();
    for (const [vehicleId, entry] of matched) {
      const tripId = entry.tracked.matchedTripId;
      const winner = tripId ? byTrip.get(tripId) : undefined;
      if (winner && winner.vehicleId === vehicleId) {
        byId.set(vehicleId, entry.tracked);
        if (tripId && entry.tracked.delaySec !== null) delays.set(tripId, entry.tracked.delaySec);
      } else {
        // Ten pojazd przegrał spór o kurs (albo w ogóle się nie dopasował)-
        // zostaje w snapshocie, ale bez kursu, żeby nie wmieszać go w cudzą
        // podróż. Dla RAPTOR-a brak opóźnienia jest bezpieczniejszy niż zły.
        // `null`, nie `0`: zero oznaczałoby „na czas”, a tu po prostu nie
        // wiemy - i UI pokazałoby zielony badge dla pojazdu bez pomiaru.
        byId.set(vehicleId, { ...entry.tracked, matchedTripId: undefined, delaySec: null });
      }
    }
    return { byId, delays };
  }

  private liveScheduleKey: DayIndex | null = null;
  private liveScheduleOffsets: Map<string, number> | undefined;
  private liveSchedulePromise: Promise<boolean> | null = null;
  private liveTripIds: string[] = [];
  private liveTripIndex = new Map<string, number>();
  private liveStopNames: string[] = [];

  private async ensureLiveScheduleAsync(
    dayIndex: DayIndex,
    offsets?: Map<string, number>,
  ): Promise<boolean> {
    if (
      this.liveScheduleKey === dayIndex &&
      this.liveScheduleOffsets === offsets &&
      this.liveTripIds.length > 0
    ) {
      return true;
    }
    if (this.liveSchedulePromise) {
      await this.liveSchedulePromise;
      if (
        this.liveScheduleKey === dayIndex &&
        this.liveScheduleOffsets === offsets &&
        this.liveTripIds.length > 0
      ) {
        return true;
      }
    }
    const task = (async () => {
      const byLine = new Map<
        string,
        {
          routeId: string;
          stopSequence: string[];
          trips: { trip_id: string; trip_headsign?: string }[];
          offset: number;
        }[]
      >();
      let sliceStart = performance.now();
      let patCount = 0;
      let totalTrips = 0;
      for (const [patternId, pattern] of dayIndex.patterns.entries()) {
        const route = gtfsStore.routes.get(pattern.routeId);
        const line = String(route?.route_short_name ?? pattern.routeId ?? '')
          .trim()
          .toUpperCase();
        if (!line) continue;
        let list = byLine.get(line);
        if (!list) {
          list = [];
          byLine.set(line, list);
        }
        list.push({ ...pattern, offset: offsets?.get(patternId) ?? 0 });
        totalTrips += pattern.trips.length;
        if ((++patCount & 31) === 0 && performance.now() - sliceStart >= getUiYieldBudgetMs()) {
          await yieldToUiFrame();
          sliceStart = performance.now();
        }
      }
      const tripIds: string[] = [];
      const tripIndex = new Map<string, number>();
      const stopNames: string[] = [];
      // Deduplikujemy nazwy przystanków i znormalizowane bajty UTF-8 po stop_id
      // oraz kierunki po headsign (zamiast normalizować 120 tys. razy w pętli).
      const stopMetaById = new Map<
        string,
        { nameIdx: number; normBytes: Uint8Array; lat: number; lon: number }
      >();
      const headsignBytesCache = new Map<string, Uint8Array>();
      const emptyBytes = new Uint8Array(0);
      const getStopMeta = (stopId: string) => {
        const cached = stopMetaById.get(stopId);
        if (cached !== undefined) return cached;
        const stop = gtfsStore.stops.get(stopId);
        if (!stop || stop.stop_lat == null || stop.stop_lon == null) return null;
        const rawName = stop.stop_name || stopId;
        const nameIdx = stopNames.length;
        stopNames.push(rawName);
        const meta = {
          nameIdx,
          normBytes: encodeUtf8(normalizeName(rawName)),
          lat: stop.stop_lat,
          lon: stop.stop_lon,
        };
        stopMetaById.set(stopId, meta);
        return meta;
      };
      const getHeadsignBytes = (raw?: string): Uint8Array => {
        if (!raw) return emptyBytes;
        let cached = headsignBytesCache.get(raw);
        if (!cached) {
          cached = encodeUtf8(normalizeName(raw));
          headsignBytesCache.set(raw, cached);
        }
        return cached;
      };

      const initialCap = Math.min(2 * 1024 * 1024, Math.max(65536, totalTrips * 256));
      const w = new BinaryWriter(initialCap);
      w.u32(byLine.size);
      let writtenTrips = 0;
      for (const [line, patterns] of byLine) {
        w.str(line).u32(patterns.length);
        for (const { offset, ...pattern } of patterns) {
          const seq: {
            stopId: string;
            nameIdx: number;
            normBytes: Uint8Array;
            lat: number;
            lon: number;
            pos: number;
          }[] = [];
          const seqStopIds = new Set<string>();
          for (const [pos, stopId] of pattern.stopSequence.entries()) {
            const meta = getStopMeta(stopId);
            if (!meta) continue;
            seqStopIds.add(stopId);
            seq.push({
              stopId,
              nameIdx: meta.nameIdx,
              normBytes: meta.normBytes,
              lat: meta.lat,
              lon: meta.lon,
              pos,
            });
          }
          w.u16(seq.length);
          for (const node of seq) {
            w.u32(node.nameIdx).f64(node.lat).f64(node.lon).strBytes(node.normBytes);
          }
          const hasPolyline = seq.length >= 2;
          const trips = pattern.trips;
          w.u32(trips.length);
          for (const trip of trips) {
            const times = gtfsStore.stopTimes.get(trip.trip_id);
            const tripIdx = tripIds.length;
            tripIds.push(trip.trip_id);
            tripIndex.set(trip.trip_id, tripIdx);
            w.u32(tripIdx).strBytes(getHeadsignBytes(trip.trip_headsign));
            for (let i = 0; i < seq.length; i++) {
              const t = times?.[seq[i].pos];
              w.i32(t ? (t.departure_sec + offset) | 0 : -2147483648).i32(
                t ? (t.arrival_sec + offset) | 0 : -2147483648,
              );
            }
            // Gdy wzorzec ma polilinię (>= 2 przystanki), Krok 1 w Rust pokrywa już
            // każdy wierzchołek w promieniu 350 m (> 200 m fallbacku). Do fallbacku
            // dokładamy więc tylko krańce (pętle) oraz ewentualne przystanki spoza seq,
            // redukując payload i czas ładowania rozkładu w Rust/WASM o rząd wielkości.
            const fallback: {
              nameIdx: number;
              normBytes: Uint8Array;
              lat: number;
              lon: number;
              dep: number;
            }[] = [];
            if (times && times.length > 0) {
              const lastIdx = times.length - 1;
              for (let ti = 0; ti < times.length; ti++) {
                const t = times[ti];
                if (hasPolyline && ti !== 0 && ti !== lastIdx && seqStopIds.has(t.stop_id)) {
                  continue;
                }
                const meta = getStopMeta(t.stop_id);
                if (!meta) continue;
                const dep = t.departure_sec ?? t.arrival_sec;
                if (dep == null) continue;
                fallback.push({
                  nameIdx: meta.nameIdx,
                  normBytes: meta.normBytes,
                  lat: meta.lat,
                  lon: meta.lon,
                  dep: dep + offset,
                });
              }
            }
            w.u16(fallback.length);
            for (const fb of fallback) {
              w.u32(fb.nameIdx).f64(fb.lat).f64(fb.lon).i32(fb.dep | 0).strBytes(fb.normBytes);
            }
            if ((++writtenTrips & 7) === 0 && performance.now() - sliceStart >= getUiYieldBudgetMs()) {
              await yieldToUiFrame();
              sliceStart = performance.now();
            }
          }
        }
      }
      const res = await invokeRustAsync(CMD_LIVE_LOAD_SCHEDULE, w.finish());
      if (!res || res.byteLength < 4) return false;
      this.liveScheduleKey = dayIndex;
      this.liveScheduleOffsets = offsets;
      this.liveTripIds = tripIds;
      this.liveTripIndex = tripIndex;
      this.liveStopNames = stopNames;
      return true;
    })();
    this.liveSchedulePromise = task;
    try {
      return await task;
    } finally {
      if (this.liveSchedulePromise === task) this.liveSchedulePromise = null;
    }
  }

  private async matchRowsRustAsync(
    rows: RawVehicleRow[],
    dayIndex: DayIndex,
    nowSec: number,
    offsets?: Map<string, number>,
  ): Promise<Map<string, { tracked: TrackedVehicle; score: number }> | null> {
    if (!(await this.ensureLiveScheduleAsync(dayIndex, offsets))) return null;
    const usable = rows.filter((row) => row.x && row.y && row.name);
    if (usable.length === 0) return null;
    const matched = new Map<string, { tracked: TrackedVehicle; score: number }>();
    const now = Date.now();
    // Na natywnym Androidzie/iOS invokeRustAsync działa na wątku roboczym, więc
    // wysyłamy pełny wsad. W przeglądarce (WASM na wątku głównym) dzielimy wsad na
    // porcje 256 pojazdów, żeby uniknąć narzutu throtlowanych timerów przy dużych miastach.
    const batchSize = isNativeRustAsyncAvailable() ? usable.length : 256;

    for (let start = 0; start < usable.length; start += batchSize) {
      const end = Math.min(usable.length, start + batchSize);
      const batchLen = end - start;
      const w = new BinaryWriter(16 + batchLen * 48);
      w.i32(nowSec).u32(batchLen);
      const batchPrevs = new Array<TrackedVehicle | undefined>(batchLen);
      const batchLines = new Array<string>(batchLen);
      let sliceStart = performance.now();
      for (let i = start; i < end; i++) {
        const row = usable[i];
        const prev = this.previousFor(row);
        const line = row.name.trim().toUpperCase();
        batchPrevs[i - start] = prev;
        batchLines[i - start] = line;
        const hints = matchHints(row, prev);
        const previous = hints.previous;
        const prevIdx = previous?.matchedTripId
          ? (this.liveTripIndex.get(previous.matchedTripId) ?? -1)
          : -1;
        w.str(line)
          .f64(row.x)
          .f64(row.y)
          .i32(nowSec - Math.round((now - (sampleTime(row, now) ?? now)) / 1000))
          .i32(hints.api ?? -2147483648)
          .str(hints.headsign)
          .i32(prevIdx)
          .f64(previous?.lat ?? row.x)
          .f64(previous?.lon ?? row.y)
          .str(hints.nextStop)
          .i32(hints.nextSec ?? -2147483648);
        if ((i & 31) === 31 && performance.now() - sliceStart >= getUiYieldBudgetMs()) {
          await yieldToUiFrame();
          sliceStart = performance.now();
        }
      }
      const res = await invokeRustAsync(CMD_LIVE_MATCH_BATCH, w.finish());
      if (!res || res.byteLength < 4) return null;
      const r = new BinaryReader(res);
      const count = r.u32();
      if (count !== batchLen || res.byteLength < 4 + count * 25) return null;
      sliceStart = performance.now();
      for (let j = 0; j < count; j++) {
        const row = usable[start + j];
        const line = batchLines[j];
        const ok = r.u8Val() !== 0;
        const tripIdx = r.u32();
        const delay = r.i32();
        const curIdx = r.u32();
        const nextIdx = r.u32();
        const score = r.f64();
        const tripId = ok ? this.liveTripIds[tripIdx] : undefined;
        const delayOutOfRange = !!tripId && delay !== 0 && Math.abs(delay) > DELAY_CAP_SEC;
        const previous = batchPrevs[j];
        // Ścieżka Rusta nie zna route_type, więc typ bierzemy z bazy po meczu
        // (metro M1/M2 z feedu miasta przychodzi jako „bus", a po meczu
        // dostaje route_type 1 i kropkę metra).
        let vtype: TrackedVehicle['type'] = row.type === 'tram' ? 'tram' : 'bus';
        if (tripId) {
          const trip = gtfsStore.trips.get(tripId);
          const routeType = gtfsStore.routes.get(trip?.route_id ?? '')?.route_type;
          if (routeType === 0) vtype = 'tram';
          else if (routeType === 1) vtype = 'subway';
          else if (routeType === 2) vtype = 'train';
          else if (routeType === 11) vtype = 'trolleybus';
        }
        matched.set(line + '-' + row.k, {
          tracked: {
            vehicleId: `${line}-${row.k}`,
            line,
            lat: row.x,
            lon: row.y,
            bearing: row.bearing,
            type: vtype,
            delaySec:
              tripId && !delayOutOfRange
                ? fusedDelay(row, delay, previous?.matchedTripId === tripId ? previous : undefined)
                : null,
            matchedTripId: tripId && !delayOutOfRange ? tripId : undefined,
            currentStopName: tripId ? this.liveStopNames[curIdx] : undefined,
            nextStopName: tripId ? this.liveStopNames[nextIdx] : undefined,
            updatedAt: sampleTime(row, now) ?? now,
            model: row.model ?? previous?.model,
          },
          score: tripId && !delayOutOfRange ? score : Number.POSITIVE_INFINITY,
        });
        if ((j & 31) === 31 && performance.now() - sliceStart >= getUiYieldBudgetMs()) {
          await yieldToUiFrame();
          sliceStart = performance.now();
        }
      }
      if (end < usable.length) {
        await yieldToUiFrame();
      }
    }
    return matched;
  }

  private async matchAll(
    rows: RawVehicleRow[],
    mergeOutsideBbox: ViewportBbox | null = null,
  ): Promise<void> {
    try {
      if (!gtfsStore.isLoaded) await gtfsStore.load();
    } catch (err) {
      throw new Error(`gtfs load failed: ${String(err)}`);
    }
    const now = new Date();
    const nowSec = warsawNow(now).sec;
    let dayIndex: DayIndex;
    let offsets: Map<string, number> | undefined;
    try {
      ({ dayIndex, offsets } = await this.liveDayIndex(now, nowSec));
    } catch (err) {
      throw new Error(`day index failed: ${String(err)}`);
    }

    const patternPolylines = new Map<string, PatternPolylineNode[]>();
    this.latestDayIndex = dayIndex;
    const seen = new Set<string>();
    rows = rows.filter((row) => {
      const id = `${row.name.trim().toUpperCase()}-${row.k}`;
      if (seen.has(id) || sampleTime(row, now.getTime()) == null) return false;
      seen.add(id);
      if (row.timestamp == null) {
        const old = this.sampleHistory.get(id);
        if (!old || old.lat !== row.x || old.lon !== row.y) {
          this.sampleHistory.set(id, { lat: row.x, lon: row.y, since: now.getTime() });
        } else if (now.getTime() - old.since > MAX_SAMPLE_AGE_MS) return false;
      }
      return true;
    });
    for (const id of this.sampleHistory.keys()) if (!seen.has(id)) this.sampleHistory.delete(id);
    const matched =
      (await this.matchRowsRustAsync(rows, dayIndex, nowSec, offsets)) ??
      new Map<string, { tracked: TrackedVehicle; score: number }>();

    if (matched.size === 0) {
      let fallbackSliceStart = performance.now();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        // MPK potrafi w odpowiedzi umieścić wiersz z zerowymi współrzędnymi
        // (zdarza się np. dla linii 153). Taki wiersz nie ma pozycji, więc
        // dopasowanie do kursu byłoby zmyślone.
        if (!row.x || !row.y || !row.name) continue;
        matched.set(
          row.name.trim().toUpperCase() + '-' + row.k,
          this.matchRow(row, dayIndex, nowSec, patternPolylines, offsets),
        );
        if ((i & 7) === 7 && performance.now() - fallbackSliceStart >= getUiYieldBudgetMs()) {
          await yieldToUiFrame();
          fallbackSliceStart = performance.now();
        }
      }
    }

    // Jeden kurs = jeden pojazd (patrz resolveConflicts), inaczej opóźnienia
    // i strzałka na mapie skakałyby między pojazdami w kolejności z API.
    const { byId, delays } = this.resolveConflicts(matched);
    // Przebudowa dotyczy tylko miasta: pociągi regionalne (osobny poll)
    // przeżywają, żeby chwilowa dziura w feedzie kolei nie gasiła opóźnień.
    // Wpisy kolei noszą prefiks z dwukropkiem (`KD:123:veh`, `KŚ:…`, `KM:…`),
    // miejskie to `linia-id` bez dwukropka, więc rozróżnienie nie wymaga
    // listy agencji per-miasto.
    const nowMs = Date.now();
    for (const [id, kept] of this.byId) {
      if (id.includes(':')) {
        // Przeterminowane pociągi (> 5 min) usuwamy, żeby nie wisiały w nieskończoność
        if (nowMs - kept.updatedAt > 300000) continue;
        byId.set(id, kept);
        if (kept.matchedTripId && kept.delaySec !== null)
          delays.set(kept.matchedTripId, kept.delaySec);
        continue;
      }
      // W trybie viewport bbox zachowujemy świeże pojazdy spoza kadru, aby wyszukiwarka
      // i powrót z oddalenia nie traciły reszty miasta.
      if (mergeOutsideBbox && !byId.has(id) && nowMs - kept.updatedAt <= MAX_SAMPLE_AGE_MS) {
        const [minLon, minLat, maxLon, maxLat] = mergeOutsideBbox;
        const inViewport =
          kept.lat >= minLat && kept.lat <= maxLat && kept.lon >= minLon && kept.lon <= maxLon;
        if (!inViewport) {
          byId.set(id, kept);
          if (kept.matchedTripId && kept.delaySec !== null && !delays.has(kept.matchedTripId)) {
            delays.set(kept.matchedTripId, kept.delaySec);
          }
        }
      }
    }
    for (const [tripId, entry] of this.nationalTripDelays) {
      if (nowMs - entry.updatedAt > 300000) {
        this.nationalTripDelays.delete(tripId);
        continue;
      }
      delays.set(tripId, entry.delaySec);
    }
    const newByLine = new Map<string, TrackedVehicle[]>();
    const seenByLine = new Map<string, Set<string>>();
    for (const tracked of byId.values()) {
      const keys = tracked.aliases?.length ? [tracked.line, ...tracked.aliases] : [tracked.line];
      for (const k of keys) {
        const key = k.trim().toUpperCase();
        let list = newByLine.get(key);
        let seen = seenByLine.get(key);
        if (!list || !seen) {
          list = [];
          seen = new Set<string>();
          newByLine.set(key, list);
          seenByLine.set(key, seen);
        }
        if (!seen.has(tracked.vehicleId)) {
          seen.add(tracked.vehicleId);
          list.push(tracked);
        }
      }
    }

    this.byId = byId;
    this.byLine = newByLine;
    this.tripDelays = delays;
  }
}

export const liveTracker = new LiveTracker();
