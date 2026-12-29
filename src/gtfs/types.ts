export type WheelchairAccess = 0 | 1 | 2;

// Pure TS typy GTFS - współdzielone między telefonem a skryptami.
// Bez żadnych importów node:, żeby działały w Expo (Hermes).

export interface GtfsStop {
  stop_id: string;
  stop_code: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  normalized_name: string;
  wheelchair_boarding?: WheelchairAccess;
}

export interface GtfsRoute {
  route_id: string;
  route_short_name: string;
  route_long_name: string;
  route_type: number; // 0 = tramwaj, 3 = autobus
}

export interface GtfsTrip {
  route_id: string;
  service_id: string;
  trip_id: string;
  trip_headsign: string;
  direction_id: number;
  shape_id: string;
  brigade_id?: string;
  wheelchair_accessible?: WheelchairAccess;
}

export interface GtfsStopTime {
  trip_id: string;
  /** Opcjonalne: sklep RAPTOR trzyma tylko sekundy. */
  arrival_time?: string; // "14:02:00"
  departure_time?: string; // "14:02:00"
  arrival_sec: number; // sekundy od północy
  departure_sec: number; // sekundy od północy
  stop_id: string;
  stop_sequence: number;
  requestStop?: boolean;
}

export interface GtfsCalendar {
  service_id: string;
  monday: number;
  tuesday: number;
  wednesday: number;
  thursday: number;
  friday: number;
  saturday: number;
  sunday: number;
  start_date: string;
  end_date: string;
}

export interface GtfsCalendarDate {
  service_id: string;
  date: string; // YYYYMMDD
  exception_type: number; // 1 = dodany, 2 = usunięty
}
