import type { LinePattern } from '../../src/services/lineTimetable';
import { useNavigation, useRoute, type StackNavigationProp } from 'nitro-ui-navigation';
import type { Connection, Leg, LegMode, RouteQuery, SavedPlaceIcon, Suggestion } from '../../src/types/models';
import type { MpkNewsItem } from '../../src/services/mpkNews';
import type { LiveMapDisruptionMarker } from '../../src/services/liveMapDisruptions';
import type { ConnectionGroupOption } from '../../src/services/routing/connectionGroups';

export type Routes = {
  Welcome: undefined;
  City: { onboarding: boolean };
  OnboardingPermissions: undefined;
  Planner: { selection?: PlannerSelection; openSearch?: number } | undefined;
  PlannerSearch: { field: 'from' | 'to' };
  Connections: RouteQuery & { sharedHeaderId?: string };
  Connection: { connection: Connection; options?: ConnectionGroupOption[]; sharedId?: string };
  DepartureAlarm: { connection: Connection };
  RailTicket: { connection: Connection };
  Timetable: undefined;
  SavedTrips: undefined;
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
  Article: { item: MpkNewsItem; fromMap?: boolean };
  TripMap: { connection: Connection; stageId?: string; sharedId?: string };
  Guide: { connection: Connection };
  BikeNav: { leg: Leg; nextTransitLine?: string };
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
  };
  LiveMap: { returnTo?: 'routes'; notice?: LiveMapDisruptionMarker; sharedId?: string } | undefined;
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
