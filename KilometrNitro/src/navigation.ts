import type { LinePattern } from '../../src/services/lineTimetable';
import { useNavigation, useRoute, type StackNavigationProp } from 'nitro-ui-navigation';
import type { Connection, Leg, LegMode, RouteQuery, SavedPlaceIcon, Suggestion } from '../../src/types/models';
import type { MpkNewsItem } from '../../src/services/mpkNews';
import type { LiveMapDisruptionMarker } from '../../src/services/liveMapDisruptions';
import type { ConnectionGroupOption } from '../../src/services/routing/connectionGroups';
import type { AttachedRailTicket } from '../../src/services/ticketStorage';
import type { RouteMapCamera } from '../../src/map/types';
import { isLegNavigable } from '../../src/services/bikeNavigation/eligibility';
import { computeLegTimeline } from '../../src/services/notifications/tripProgress';

type TripMapOptions = { stageId?: string; sharedId?: string; camera?: RouteMapCamera };

export type Routes = {
  Welcome: undefined;
  City: { onboarding: boolean };
  OnboardingPermissions: undefined;
  Planner: { selection?: PlannerSelection; openSearch?: number } | undefined;
  Connections: RouteQuery & { sharedHeaderId?: string };
  Connection: {
    connection: Connection;
    options?: ConnectionGroupOption[];
    sharedId?: string;
    deckId?: string;
  };
  DepartureAlarm: { connection: Connection };
  RailTicket: { connection: Connection };
  TicketJourney: { ticket: AttachedRailTicket };
  Timetable: undefined;
  Places: undefined;
  Place: { id?: string; preset?: { name: string; icon: SavedPlaceIcon } };
  Lines: undefined;
  Line: { routeId: string; line: string; leg?: Leg; vehicle?: Pick<Leg, 'mode' | 'tripId' | 'direction'> };
  TransferProtection: undefined;
  Departures: {
    line: string; mode: LegMode; pattern: LinePattern; index: number; date: string;
    boarding?: number; alighting?: number; planned?: string; fullscreen?: boolean;
  };
  News: { sharedId?: string } | undefined;
  DelaySummary: undefined;
  Article: { item: MpkNewsItem; fromMap?: boolean };
  TripMap: { connection: Connection } & TripMapOptions;
  Guide: { connection: Connection };
  BikeNav: {
    leg: Leg;
    mode?: 'bike' | 'walk';
    nextTransitLine?: string;
    nextTransitDirection?: string;
    nextDepartureAt?: string;
    nextTripId?: string;
    nextInitialDelayMin?: number;
    nextStopId?: string;
    nextStopName?: string;
    nextStopMode?: LegMode;
    nextPlatformCode?: string;
    entranceNum?: string;
    entranceWheelchair?: boolean;
    entranceHint?: string;
    targetDepartureMs?: number;
    isTransitStop?: boolean;
    connectionId?: string;
  };
  StopHub3D: {
    cityId: string;
    hubKey: string;
    stopCode?: string;
    stopId?: string;
    stopName: string;
    stopLat?: number;
    stopLon?: number;
    stopHint?: string;
    platformLabel?: string;
    line?: string;
    mode?: LegMode;
    tripId?: string;
    departureDir?: [number, number];
  };
  LiveMap: {
    returnTo?: 'routes';
    notice?: LiveMapDisruptionMarker;
    focus?: { lat: number; lon: number; zoom?: number };
    sharedId?: string;
  } | undefined;
  Shared: { token: string };
  NativeRoute: { url: string };
  Settings: undefined;
  RoutingSettings: undefined;
  AppSettings: undefined;
  Backup: undefined;
  TravelStats: undefined;
  Notifications: undefined;
  DataSources: undefined;
  Privacy: undefined;
  LinkError: { title: string; message: string };
};

type PlannerSelection =
  | { field: 'from' | 'to'; place: Suggestion }
  | { field: 'from'; gps: true };

export function useKilometrNavigation() {
  return useNavigation<StackNavigationProp<Routes>>();
}

export function useKilometrRoute<Name extends keyof Routes>() {
  return useRoute<{ key: string; name: Name; params: Routes[Name] }>();
}

/** Buduje parametry ekranu nawigacji GPS dla kwalifikującego się odcinka rowerowego lub pieszego. */
export function buildLegNavParams(connection: Connection, legIndex: number): Routes['BikeNav'] | null {
  const leg = connection.legs[legIndex];
  if (!leg) return null;
  const mode = isLegNavigable(leg, connection);
  if (!mode) return null;
  const nextTransitIdx = connection.legs.findIndex(
    (next, idx) => idx > legIndex && next.mode !== 'walk' && next.mode !== 'bike',
  );
  const nextTransit = nextTransitIdx >= 0 ? connection.legs[nextTransitIdx] : undefined;
  let targetDepartureMs: number | undefined;
  if (nextTransit) {
    const timeline = computeLegTimeline(connection, new Date());
    targetDepartureMs = timeline[nextTransitIdx]?.departMs;
  }
  const leadsToTransit = Boolean(nextTransit && nextTransitIdx === legIndex + 1);
  return {
    leg,
    mode,
    nextTransitLine: nextTransit?.line,
    nextTransitDirection: nextTransit?.direction || nextTransit?.toStop,
    nextDepartureAt: nextTransit?.departAt,
    nextTripId: nextTransit?.tripId,
    nextInitialDelayMin: nextTransit && connection.delayMin > 0 ? connection.delayMin : undefined,
    nextStopId: leadsToTransit ? nextTransit?.fromStopId : undefined,
    nextStopName: leadsToTransit ? nextTransit?.fromStop : undefined,
    nextStopMode: nextTransit?.mode,
    nextPlatformCode: leadsToTransit ? nextTransit?.platformCode : undefined,
    entranceNum: leadsToTransit ? nextTransit?.fromEntrance?.num : undefined,
    entranceWheelchair: leadsToTransit ? nextTransit?.fromEntrance?.wheelchair : undefined,
    entranceHint: leadsToTransit ? nextTransit?.fromEntrance?.hint : undefined,
    targetDepartureMs: nextTransit ? targetDepartureMs : undefined,
    isTransitStop: leadsToTransit,
    connectionId: connection.id,
  };
}
