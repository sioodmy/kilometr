// View-model mapy: to, co WebView dostaje do narysowania. Świadomie oddzielone
// od domenowego `Connection`: mapa potrzebuje kolorów, ról przystanków i flag
// „geometria jeszcze się dociąga”, a nie całej reszty planera.

import type { LatLon, LegDetourInfo, LegMode, MetroEntranceRef } from '../types/models';

export type MapStopRole = 'board' | 'alight' | 'intermediate' | 'walk';

export interface MapStop extends LatLon {
  /** unikalny w obrębie trasy: `${legId}#${seq}` */
  id: string;
  legId: string;
  name: string;
  seq: number;
  role: MapStopRole;
  arriveSec?: number;
  departSec?: number;
}

export interface MapLeg {
  id: string;
  cityId?: string;
  wheelchairPath?: boolean;
  geometry?: [number, number][];
  mode: LegMode;
  line?: string;
  /** kierunek kursu (np. "BISKUPIN") */
  direction?: string;
  /** kolor linii z palety TRANSIT_PALETTE, rozjaśniony pod ciemną mapę (mapLineColor) */
  color: string;
  /** kolory i przewoźnik dokładnego pigułkowego LineBadge */
  badgeBg?: string;
  badgeFg?: string;
  badgeLine?: string;
  railAgency?: string;
  fromStop: string;
  toStop: string;
  departAt: string;
  arriveAt: string;
  departSec?: number;
  arriveSec?: number;
  stopsCount: number;
  walkM?: number;
  live: boolean;
  tripId?: string;
  platformCode?: string;
  trackCode?: string;
  fromEntrance?: MetroEntranceRef;
  toEntrance?: MetroEntranceRef;
  detour?: LegDetourInfo;
  stops: MapStop[];
  /**
   * true = noga rysowana po prostych między przystankami, dopóki nie wróci
   * prawdziwa geometria ulic. Użytkownik widzi trasę od razu.
   */
  approx: boolean;
}

export interface MapRoute {
  id: string;
  fromTitle: string;
  toTitle: string;
  departAt: string;
  arriveAt: string;
  durationMin: number;
  legs: MapLeg[];
  /** 'osrm' = cała trasa po ulicach, 'approx' = sama prosta, 'mixed' = w trakcie */
  geometry: 'osrm' | 'approx' | 'mixed';
}

export interface MapVehicle extends LatLon {
  vehicleId: string;
  legId: string;
  line: string;
  mode: 'bus' | 'tram' | 'train' | 'cable' | 'trolleybus' | 'subway';
  color: string;
  badgeBg?: string;
  badgeFg?: string;
  railAgency?: string;
  /** kurs pojazdu w stopniach (0 = północ) */
  heading: number;
  delaySec: number | null;
  /** Pozostały dojazd do przystanku w kolejności GeoJSON. */
  approach?: [number, number][];
  currentStopName?: string;
  nextStopName?: string;
  updatedAt: number;
}

export interface RouteIncident {
  legId: string;
  kind: 'delay' | 'disruption';
  label: string;
  detail: string;
  coords: [number, number][];
}

export interface MapPoiFeature {
  id: number;
  name: string;
  category: string;
  subtype: string;
  lat: number;
  lon: number;
  rank: number;
  minZoom: number;
}

export type RouteMapCamera = {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
};

/** Komunikat mapa -> aplikacja (RouteMap -> rodzic). */
export type MapOutMessage =
  | { t: 'ready' }
  | { t: 'expandPreview'; camera: RouteMapCamera; gesture?: boolean }
  | { t: 'previewCamera'; camera: RouteMapCamera }
  | { t: 'previewPanReady' }
  | { t: 'error'; message: string }
  | {
      t: 'stopTap';
      stopId: string;
      legId: string;
      name: string;
      role: MapStopRole;
      arriveSec?: number;
    }
  | { t: 'legTap'; legId: string }
  | { t: 'poiTap'; poiId: number }
  | { t: 'viewport'; bbox: [number, number, number, number]; zoom: number }
  | { t: 'tiles'; ok: boolean }
  | { t: 'open'; url: string }
  | { t: 'userDrag' };

/** Komunikat aplikacja -> mapa (RouteMap -> WebView). */
export type MapInMessage =
  | {
      t: 'route';
      route: MapRoute;
      fit?: boolean;
      pad?: [number, number, number, number];
      animate?: boolean;
    }
  | {
      t: 'geometry';
      legId: string;
      coords: [number, number][];
      approx: boolean;
      fit?: boolean;
      pad?: [number, number, number, number];
    }
  | {
      t: 'select';
      legId: string | null;
      focusCoords?: [number, number][] | null;
      stopRange?: [number, number] | null;
      maxZoom?: number | null;
      pad?: [number, number, number, number];
      camera?: RouteMapCamera;
      preserveCamera?: boolean;
    }
  | { t: 'expandPreview' }
  | { t: 'camera'; camera: RouteMapCamera }
  | { t: 'fit'; pad?: [number, number, number, number] }
  | { t: 'incidents'; items: RouteIncident[] }
  | { t: 'vehicle'; vehicle: MapVehicle | null }
  | { t: 'user'; lat: number | null; lon: number | null }
  | { t: 'center'; lat: number; lon: number; zoom?: number; follow?: boolean }
  | { t: 'zoom'; delta: number }
  | { t: 'poi'; visible: boolean }
  | { t: 'pois'; pois: MapPoiFeature[]; selectedPoiId?: number | null }
  | { t: 'mode'; expanded: boolean; pad: [number, number, number, number]; animate?: boolean };
