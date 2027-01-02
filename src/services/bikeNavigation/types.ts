export type BikeCoord = [number, number];

export type NavMode = 'bike' | 'walk';

export type BikeRoadKind =
  | 'cycleway'
  | 'living_street'
  | 'residential'
  | 'path'
  | 'pedestrian'
  | 'tertiary'
  | 'secondary'
  | 'primary'
  | 'service'
  | 'track'
  | 'steps'
  | 'crossing'
  | 'platform'
  | 'unknown';

export type BikeBrunnel = 'surface' | 'bridge' | 'tunnel';

export interface BikeRouteSegment {
  roadKind: BikeRoadKind;
  brunnel: BikeBrunnel;
  layer?: number;
  unpaved: boolean;
  oneway: number;
  dismount: boolean;
  tramCrossing: boolean;
  majorCrossing: boolean;
  streetName: string | null;
  branchCount: number;
  branchAngles: number[];
  roundabout: boolean;
}

export interface BikeLandmarkPoi {
  name: string;
  class: string;
  subclass: string;
  rank: number;
  lat: number;
  lon: number;
  source?: 'mvt' | 'db';
  street?: string | null;
  extId?: string;
  navVoice?: boolean | null;
  navSalience?: number | null;
  navStreet?: string | null;
  navAt?: string | null;
  navBefore?: string | null;
  navAhead?: string | null;
}

interface BikeNamedSpot {
  name: string;
  lat: number;
  lon: number;
}

export interface BikeDetailedRoute {
  coords: BikeCoord[];
  segments: BikeRouteSegment[];
  pois: BikeLandmarkPoi[];
  waters: BikeNamedSpot[];
  parks: BikeNamedSpot[];
}

export interface BikeStationMeta {
  name: string;
  systemName?: string;
  availableBikes?: number;
  freeRacks?: number;
  rackLocks?: boolean;
  nextTransitLine?: string;
}

export interface WalkDestinationMeta {
  fromName?: string;
  toName: string;
  isTransitStop?: boolean;
  stopHint?: string;
  entranceNum?: string;
  entranceWheelchair?: boolean;
  entranceHint?: string;
  nextTransitLine?: string;
  nextTransitDirection?: string;
  nextDepartureAt?: string;
  targetDepartureMs?: number;
}

export type NavInfraKind = 'steps' | 'tunnel' | 'bridge' | 'platform';

export type BikeManeuverKind =
  | 'depart'
  | 'straight'
  | 'slightLeft'
  | 'left'
  | 'sharpLeft'
  | 'slightRight'
  | 'right'
  | 'sharpRight'
  | 'uturn'
  | 'roundabout'
  | 'forkLeft'
  | 'forkRight'
  | 'enterCycleway'
  | 'leaveCycleway'
  | 'bridge'
  | 'tunnel'
  | 'steps'
  | 'platform'
  | 'surfaceWarn'
  | 'arrive';

export type LandmarkRelation = 'before' | 'at' | 'ahead' | 'towards';
export type LandmarkSide = 'left' | 'right' | 'ahead';

export interface LandmarkAnchor {
  name: string;
  spokenPhrase: string;
  relation: LandmarkRelation;
  side: LandmarkSide;
  category: string;
  lat: number;
  lon: number;
  distM: number;
  score: number;
}

export interface ChainedManeuverHint {
  kind: BikeManeuverKind;
  gapM: number;
  streetName?: string;
  roadKind: BikeRoadKind;
}

export interface StepVoiceCues {
  /** Wczesna zapowiedź kontekstowa (~160 do 220 m przed manewrem). */
  advance?: string;
  /** Główna zapowiedź przygotowawcza (~45 do 70 m przed manewrem). */
  approach: string;
  /** Krótka, natychmiastowa komenda w miejscu wykonania (~12 do 22 m). */
  now?: string;
  /** Spokojne potwierdzenie po wjechaniu na długi prosty odcinek (> 350 m). */
  reassurance?: string;
}

export interface BikeNavStep {
  id: string;
  index: number;
  coordIndex: number;
  at: BikeCoord;
  alongM: number;
  segmentLengthM: number;
  kind: BikeManeuverKind;
  angleDeg: number;
  roundaboutExit?: number;
  roundaboutDirection?: 'right' | 'straight' | 'left' | 'uturn';
  streetName?: string;
  fromStreetName?: string;
  roadKind: BikeRoadKind;
  prevRoadKind?: BikeRoadKind;
  brunnel: BikeBrunnel;
  waterName?: string;
  parkName?: string;
  landmark?: LandmarkAnchor;
  infraAfter?: NavInfraKind;
  stairsDirection?: 'up' | 'down';
  crossingStreetName?: string;
  tramCrossing: boolean;
  majorCrossing: boolean;
  unpaved: boolean;
  dismount: boolean;
  isTJunction: boolean;
  chainedNext?: ChainedManeuverHint;
  visualTitle: string;
  visualSubtitle: string;
  cues: StepVoiceCues;
}

export interface BikeNavigationPlan {
  mode: NavMode;
  coords: BikeCoord[];
  segments: BikeRouteSegment[];
  steps: BikeNavStep[];
  totalDistanceM: number;
  estimatedDurationSec: number;
  cyclewayRatio: number;
  pickupStation?: BikeStationMeta;
  dropoffStation?: BikeStationMeta;
  walkMeta?: WalkDestinationMeta;
  poisUsed: LandmarkAnchor[];
  routeSummaryCue: string;
}

export interface BikeVoiceQueueItem {
  key: string;
  text: string;
  stage: 'summary' | 'advance' | 'approach' | 'now' | 'reassurance' | 'alert';
  stepIndex: number;
  priority: number;
}
