// Modele domenowe aplikacji. Ekrany UI zależą wyłącznie od tych typów i kontraktów w `src/services/types.ts`.

export type LatLon = { lat: number; lon: number };

type SuggestionKind = 'stop' | 'address' | 'place' | 'history';

export interface Suggestion extends LatLon {
  id: string;
  title: string;
  address: string;
  kind: SuggestionKind;
  requestStop?: boolean;
  category?: string;
  /** dodatkowe warianty nazwy do rankingu (np. kod bez myślnika: "D21") */
  aliases?: string[];
  /** metres from current location, if known */
  distanceM?: number;
  /** dystans do najbliższego przystanku GTFS w metrach; undefined = brak danych */
  stopM?: number;
  /** stop popularity: departures served (drives stop ranking) */
  weight?: number;
  /** Ikona zapisanego miejsca użytkownika (gdy podpowiedź pochodzi z zapisanych miejsc). */
  savedIcon?: SavedPlaceIcon;
  /** Wygaszana częstotliwość wyborów, zapisywana tylko w historii wyszukiwania. */
  searchUsage?: { score: number; lastUsedAt: number };
}

export type SavedPlaceIcon =
  | 'home'
  | 'school'
  | 'work'
  | 'gym'
  | 'star'
  | 'heart'
  | 'coffee'
  | 'shopping'
  | 'train'
  | 'mapPin'
  | 'plus'
  | 'restaurant'
  | 'pharmacy'
  | 'park'
  | 'cinema'
  | 'culture'
  | 'library'
  | 'friends'
  | 'church'
  | 'car'
  | 'bike'
  | 'plane'
  | 'market'
  | 'university'
  | 'tram'
  | 'bus'
  | 'fuel'
  | 'ship'
  | 'compass'
  | 'pizza'
  | 'sandwich'
  | 'beer'
  | 'wine'
  | 'cart'
  | 'hospital'
  | 'doctor'
  | 'scissors'
  | 'sparkles'
  | 'theater'
  | 'music'
  | 'ticket'
  | 'gamepad'
  | 'mountain'
  | 'tent'
  | 'trophy'
  | 'swimming'
  | 'baby'
  | 'pet'
  | 'hotel'
  | 'bank'
  | 'post'
  | 'laptop';

export interface SavedPlace {
  id: string;
  /** user-defined label, e.g. "Dom", "Szkoła" */
  name: string;
  icon: SavedPlaceIcon;
  placeId: string;
  address: string;
  lat: number;
  lon: number;
  /** Zakotwiczony przystanek odjazdu dla tej lokalizacji */
  anchorStopId?: string;
  anchorStopName?: string;
  anchorStopLat?: number;
  anchorStopLon?: number;
}

/** Połączenie przypięte przez użytkownika (trzymane w kv, nie w cache). */
export interface SavedRoute {
  id: string;
  savedAt: number;
  connection: Connection;
}

export interface SmartDestination extends LatLon {
  id: string;
  title: string;
  address: string;
  /** Ile razy sprawdzano tę trasę z tego miejsca - napędza ranking */
  frequency: number;
  /** Szacowany czas dojazdu w minutach (pomiar z planera albo wartość domyślna) */
  avgDurationMin: number;
  originId: string;
}

/** 'cable' = kolej linowa / powietrzna (Polinka przy Politechnice Wrocławskiej). */
export type LegMode = 'tram' | 'bus' | 'train' | 'cable' | 'trolleybus' | 'subway' | 'bike' | 'walk';

export interface LegStop {
  stopId: string;
  name: string;
  requestStop?: boolean;
  lat?: number;
  lon?: number;
  /** kolejność w kursie (stop_sequence) */
  seq: number;
  /** sekundy od północy, jeśli znane z GTFS */
  arriveSec?: number;
  departSec?: number;
  /** Peron i tor stacji pośredniej (kolej ogólnopolska). */
  platform?: string;
  track?: string;
  /** Przystanek należący do aktywnego odcinka objazdowego (spoza stałej trasy). */
  isDetour?: boolean;
  /** Godzina przyjazdu/odjazdu na tym przystanku jest oszacowana dla trasy objazdowej. */
  isEstimatedTime?: boolean;
}

export interface MetroEntranceRef {
  /** GTFS stop_id wejścia, np. "1003M:E1" */
  id: string;
  /** Numer lub oznaczenie wejścia z GTFS, np. "1", "2 (Winda)", "1·2·3" */
  num: string;
  /** Krótki opis lokalizacji wejścia */
  hint?: string;
  /** Czy wejście ma windę / dostęp bez barier */
  wheelchair?: boolean;
}

export interface VehiclePosition {
  vehicleId: string;
  line: string;
  lat: number;
  lon: number;
  /** Kierunek jazdy w stopniach (0-360), jesli podany przez feed live */
  bearing?: number;
  /**
   * `null` = brak wiarygodnego pomiaru, co jest INNYM stanem niż 0.
   * Zero znaczy „na czas”; `null` znaczy „nie wiadomo” (np. dopasowanie
   * pojazdu do kursu przekroczyło sensowny limit i zostało odrzucone).
   */
  delaySec: number | null;
  currentStopName?: string;
  nextStopName?: string;
  updatedAt: number;
  /** GTFS trip_id dopasowany przez backend (matcher) - do matchowania z Leg.tripId */
  matchedTripId?: string;
  /** Model pojazdu z zbiorkom.live (np. "Konstal 105NWr", "Pesa Twist 146N") */
  model?: string;
}

export type DelayConfidence = 'live' | 'estimated' | 'historical' | 'untracked' | 'scheduled';

/** Metadane zweryfikowanego objazdu zastosowanego przez silnik RAPTOR na tym odcinku. */
export interface LegDetourInfo {
  id: string;
  alertId: string;
  headline?: string;
  change: 'detour' | 'shortened' | 'stops_skipped' | 'cancelled' | 'temporary_line';
  source?: 'disruption' | 'gps_detected';
  /** Różnica czasu przejazdu względem stałego rozkładu w sekundach (+ dłużej, - krócej). */
  deltaSec: number;
  /** Liczba niezależnych przejazdów GPS, które potwierdziły objazd na serwerze. */
  confirmations: number;
  maeSec?: number;
  confidence?: number;
  headwaySec?: number;
  geometry?: [number, number][];
  /** Czy godziny na odcinku są szacowane na podstawie przejazdów live po objeździe. */
  estimatedTimes: boolean;
  /** Czy przystanek wsiadania leży na trasie objazdowej (spoza stałej trasy). */
  boardsOnDetour?: boolean;
  /** Czy przystanek wysiadania leży na trasie objazdowej (spoza stałej trasy). */
  alightsOnDetour?: boolean;
}

export interface Leg {
  id: string;
  cityId?: string;
  geometry?: [number, number][];
  mode: LegMode;
  /** e.g. "4", "K", "D" - undefined for walk */
  line?: string;
  /** headsign, e.g. "BISKUPIN" */
  direction?: string;
  fromStop: string;
  toStop: string;
  departAt: string; // "14:02"
  arriveAt: string; // "14:18"
  /** Rozkład pojazdu lub bazowy czas spaceru, z offsetem dnia. */
  scheduledDepartureSec?: number;
  scheduledArrivalSec?: number;
  /** Opóźnienie już uwzględnione w godzinach tego odcinka. */
  delaySec?: number;
  arrivalDelaySec?: number;
  /** Historyczne typowe opóźnienie linii o tej porze (sekundy, bez przesuwania rozkładu). */
  typicalDelaySec?: number;
  /** Historyczne p90 opóźnień linii o tej porze (sekundy). */
  p90DelaySec?: number;
  /** Zalecany bufor przesiadkowy wynikający z p90 (sekundy). */
  recommendedTransferBufferSec?: number;
  stopsCount: number;
  /** metres for walk legs */
  walkM?: number;
  /** Potwierdzony pomiar, bez szacunków z innych pojazdów. */
  live: boolean;
  delayConfidence?: DelayConfidence;
  fromStopId?: string;
  toStopId?: string;
  fromLat?: number;
  fromLon?: number;
  toLat?: number;
  toLon?: number;
  /** GTFS stop_code / numer słupka (np. 10121) lub numer peronu */
  platformCode?: string;
  /** Numer toru kolejowego (np. 1, 2, 105) */
  trackCode?: string;
  /** Optymalne wejście/wyjście stacji metra (dla odcinków pieszych i metra). */
  fromEntrance?: MetroEntranceRef;
  toEntrance?: MetroEntranceRef;
  stopHint?: string;
  liveNextStop?: string;
  /** Dane handlowe kursu z zbiorkom.live, bez nadpisywania identyfikatorów GTFS. */
  railAgency?: string;
  railLine?: string;
  railColor?: string;
  trainNumber?: string;
  trainName?: string;
  /** Odwołany przez PLK / tablicę odjazdów (kolej). */
  cancelled?: boolean;
  /** Aktywny zweryfikowany objazd uwzględniony przez RAPTOR na tym odcinku. */
  detour?: LegDetourInfo;
  /** GTFS trip_id kursu - klucz do /trips/:id/stops i matchowania pojazdu */
  tripId?: string;
  routeId?: string;
  /** pełna sekwencja przystanków kursu (cała linia); nasz odcinek to podzbiór */
  intermediateStops?: LegStop[];
  /** Model pojazdu z zbiorkom.live dla pociągów ogólnopolskich (np. "48WEc Pesa Elf 2"). */
  vehicleModel?: string;
  wheelchairAccessibility?: import('../gtfs/types').WheelchairAccess;
  wheelchairPath?: boolean;
  /** Udogodnienia składu z vagonweb (klucze z RAIL_AMENITIES), puste = brak danych. */
  amenities?: RailAmenity[];
  /** Liczniki przy udogodnieniach (np. miejsca na rowery). */
  amenityCounts?: Partial<Record<RailAmenity, number>>;
  /** Dane systemu roweru miejskiego dla odcinka `mode: 'bike'`. */
  bikeSystemName?: string;
  bikeSystemColor?: string;
  bikeAvailable?: number;
  bikeFreeRacks?: number;
  bikeRackLocks?: boolean;
}

/**
 * Klucze udogodnień pokazywanych w karcie połączenia. Muszą się zgadzać
 * z UDOGODNIENIA_UI w scripts/vagonweb/scrape_vagonweb.py i z sekcją
 * railAmenities w słownikach i18n.
 */
export type RailAmenity =
  | 'klimatyzacja'
  | 'gniazdka_230V'
  | 'gniazdka_usb'
  | 'wifi'
  | 'wagon_restauracyjny'
  | 'bar'
  | 'przewoz_rowerow'
  | 'dostepny_wozkarze'
  | 'miejsca_lezace'
  | 'miejsca_sypialne'
  | 'strefa_ciszy';

/**
 * Klucze udogodnień stacji kolejowej (OSM 50 m od dworca). Muszą się zgadzać
 * z STATION_AMENITY_ORDER w build-polska.mjs i sekcją stationAmenities w i18n.
 */
export type StationAmenity =
  | 'toilets'
  | 'gastronomy'
  | 'shop'
  | 'cafe'
  | 'bakery'
  | 'pharmacy'
  | 'atm'
  | 'luggage';

export interface Connection {
  id: string;
  serviceDate?: string;
  fromTitle: string;
  toTitle: string;
  /** minutes until departure, from "now" */
  departInMin: number;
  departureSec: number;
  arrivalSec?: number;
  departAt: string;
  arriveAt: string;
  durationMin: number;
  transfers: number;
  /** +late / -early / 0 on time */
  delayMin: number;
  /** any leg has live GPS? */
  live: boolean;
  /** True gdy połączenie startuje z pokładu wybranego pojazdu. */
  boarded?: boolean;
  legs: Leg[];
  /** interchange hint, e.g. "Przesiadka: Rondo" */
  interchange?: string;
}

/** Aktywny pojazd (kurs GTFS), z pokładu którego planujemy dalszą podróż. */
export interface BoardedTripOrigin {
  tripId: string;
  routeId?: string;
  line: string;
  mode?: LegMode;
  direction?: string;
  /** Aktualny lub ostatni minięty przystanek na trasie kursu (opcjonalnie). */
  boardStopId?: string;
  /** Pozycja pojazdu/pasażera użyta do ustalenia postępu na kursie. */
  currentLat?: number;
  currentLon?: number;
  /** Znane opóźnienie pojazdu w sekundach, gdy brak wpisu w liveTracker. */
  delaySec?: number;
}

export interface RouteQuery {
  fromId?: string;
  fromTitle: string;
  fromLat: number;
  fromLon: number;
  toId: string;
  toTitle: string;
  toLat: number;
  toLon: number;
  departureTimeSec?: number;
  /** „Bądź na X” (sekundy, z offsetem dnia jak departureTimeSec). Rozłączne z departureTimeSec. */
  arriveBySec?: number;
  /** 0–3, default 2 */
  maxTransfers?: number;
  /** Jednorazowy filtr pojazdów ('all' = tramwaje + autobusy + pociągi KD, default).
      Trzymaj w sync z TransitModePreference w services/routing/types. */
  modes?: 'all' | 'tram' | 'bus';
  /** Pociągi KD w trybie 'all' (default true). Szybki filtr ich nie rusza. */
  trainsEnabled?: boolean;
  /** Koleje linowe (Polinka) w trybie 'all' (default true). Jak trainsEnabled. */
  cableEnabled?: boolean;
  /** Na które pojazdy wolno się przesiadać (default wszystko true). */
  allowedTransferModes?: Partial<Record<Leg['mode'], boolean>>;
  /** Minimalny zapas na wsiadanie do pociągu po przesiadce (default 300). */
  trainMinTransferSec?: number;
  /** sekundy, default 120 */
  minTransferSec?: number;
  /** metry, default 800 */
  maxWalkM?: number;
  /** m/s, default 1.3. Tempo chodzenia. */
  walkSpeedMps?: number;
  /**
   * Preferowany przystanek startowy (kotwica miejsca).
   * Ułatwienie, NIE sztywne nadpisanie pozycji: routing liczy prawdziwy
   * spacer z fromLat/fromLon do kotwicy i dopuszcza też sąsiednie słupki.
   */
  anchorStopId?: string;
  anchorStopLat?: number;
  anchorStopLon?: number;
  /** Aktywny pojazd (kurs), z którego kontynuujemy podróż bez szukania dojścia na start. */
  boardedTrip?: BoardedTripOrigin;
  /**
   * Jak daleko w przód szukać wsiadania (sekundy). Default 10800 w planerze.
   * Krótszy horyzont daje mniejszy wycinek i szybszy pierwszy wynik.
   */
  searchAheadSec?: number;
  /** Uwzględnij rowery miejskie (przejazd bezpośredni i dojazd/przesiadka na komunikację). */
  bikeMode?: boolean;
  wheelchairMode?: boolean;
  /** Maksymalny dystans po drodze dla pojedynczego odcinka rowerem miejskim (m). */
  maxBikeM?: number;
}
