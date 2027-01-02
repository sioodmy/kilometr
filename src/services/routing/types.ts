/** 'cable' = kolej linowa / powietrzna (Polinka przy Politechnice Wrocławskiej). */
export type LegMode = 'tram' | 'bus' | 'train' | 'cable' | 'trolleybus' | 'subway' | 'bike' | 'walk';

/** Pojazd komunikacji zbiorowej, na który da się przesiąść. */
export type TransitVehicleMode = Exclude<LegMode, 'walk' | 'bike'>;

/** Które pojazdy biorą udział w wynikach. Wszystko true = brak ograniczeń. */
export type AllowedTransferModes = Record<TransitVehicleMode, boolean>;

/** Jednorazowy filtr pojazdów: 'all' = tramwaje + autobusy + pociągi KD (default). */
export type TransitModePreference = 'all' | 'tram' | 'bus';

export type JourneyTimeMode = 'departure' | 'arrival';

export interface LegStop {
  stopId: string;
  name: string;
  requestStop?: boolean;
  lat?: number;
  lon?: number;
  seq: number;
  arriveSec?: number;
  departSec?: number;
  isDetour?: boolean;
  isEstimatedTime?: boolean;
}

export interface Leg {
  id: string;
  geometry?: [number, number][];
  cityId?: string;
  mode: LegMode;
  line?: string;
  direction?: string;
  fromStop: string;
  toStop: string;
  departAt: string;
  arriveAt: string;
  scheduledDepartureSec?: number;
  scheduledArrivalSec?: number;
  delaySec?: number;
  arrivalDelaySec?: number;
  stopsCount: number;
  walkM?: number;
  live: boolean;
  delayConfidence?: import('../../types/models').DelayConfidence;
  fromStopId?: string;
  toStopId?: string;
  fromLat?: number;
  fromLon?: number;
  toLat?: number;
  toLon?: number;
  platformCode?: string;
  trackCode?: string;
  fromEntrance?: import('../../types/models').MetroEntranceRef;
  toEntrance?: import('../../types/models').MetroEntranceRef;
  railAgency?: string;
  railLine?: string;
  railColor?: string;
  trainNumber?: string;
  trainName?: string;
  tripId?: string;
  routeId?: string;
  vehicleModel?: string;
  wheelchairAccessibility?: import('../../gtfs/types').WheelchairAccess;
  wheelchairPath?: boolean;
  intermediateStops?: LegStop[];
  detour?: import('../../types/models').LegDetourInfo;
  bikeSystemName?: string;
  bikeSystemColor?: string;
  bikeAvailable?: number;
  bikeFreeRacks?: number;
  bikeRackLocks?: boolean;
}

export interface Connection {
  id: string;
  serviceDate?: string;
  fromTitle: string;
  toTitle: string;
  departInMin: number;
  departureSec: number;
  arrivalSec?: number;
  departAt: string;
  arriveAt: string;
  durationMin: number;
  transfers: number;
  delayMin: number;
  live: boolean;
  boarded?: boolean;
  legs: Leg[];
  interchange?: string;
}

export interface JourneySegment {
  type: 'transit' | 'walk';
  tripId?: string;
  routeId?: string;
  line?: string;
  mode?: LegMode;
  direction?: string;
  fromStopId: string;
  fromStopName: string;
  toStopId: string;
  toStopName: string;
  departSec: number;
  arriveSec: number;
  stopsCount: number;
  walkMeters?: number;
  wheelchairAccessibility?: import('../../gtfs/types').WheelchairAccess;
  vehicleModel?: string;
  detour?: import('../../types/models').LegDetourInfo;
  detourStops?: LegStop[];
  detourGeometry?: [number, number][];
}

export interface RawJourney {
  departureSec: number;
  arrivalSec: number;
  transfers: number;
  segments: JourneySegment[];
}
