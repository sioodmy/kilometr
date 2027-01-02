import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { TransitMap } from 'app-transitmap';
import { SharedElement } from 'nitro-ui-navigation';
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  TapGestureRecognizer,
  Text,
  View,
  useRootContext,
  useSafeAreaInsets,
  type ScrollEvent,
  type ViewRef,
} from 'nitro-ui-renderer';
import { getCity, type CityId } from '../../src/cities';
import { MAP_SOURCE_URL } from '../../src/config';
import { distanceMeters, secondsToTimeString, warsawNow } from '../../src/gtfs/geo';
import { loadBundledMapLibreHead } from '../../src/map/bundledMapLibre';
import { MAP_COLORS } from '../../src/map/mapStyle';
import { invalidateOnlineVectorSource, prefetchOnlineVectorSource } from '../../src/map/mapTileSource';
import { routeBridgeKey, routeCenter, toGeoJson } from '../../src/map/routeViewport';
import { buildNavMapDocument } from '../../src/map/navMapDocument';
import { buildRouteMapDocument } from '../../src/map/routeMapDocument';
import { buildLiveVehiclesMapDocument, type LiveMapDelaySegmentItem, type LiveMapInMessage, type LiveMapOutMessage, type LiveMapSavedPlaceItem, type LiveMapStopItem, type LiveMapVehicleItem } from '../../src/map/liveVehiclesMapDocument';
import type { MapInMessage, MapOutMessage, MapRoute, MapStop, MapVehicle, RouteMapCamera } from '../../src/map/types';
import { useActiveCityId } from '../../src/services/cityStore';
import { setPendingBoardedOrigin } from '../../src/services/boardedOriginSelection';
import { getCurrentLocationSnapshot, useCurrentLocation } from '../../src/services/currentLocation';
import { ensureDelayTelemetry } from '../../src/services/delayTelemetry';
import { matchDisruptionsToStop } from '../../src/services/disruptionMatching';
import { routeFootLocal, routeWheelchairLocal } from '../../src/services/footRouter';
import { fetchBackendDelayHubs } from '../../src/services/kilometrApi';
import { getLineColors, inferTransitMode } from '../../src/services/lineIdentity';
import { buildLiveMapStops, buildSelectedVehicleRoute, getStopDepartureBoard, getVehicleUpcomingBoard, loadLiveMapSchedule, resolveNationalTrainVehicleRoute } from '../../src/services/liveMapBoard';
import { buildLiveMapDisruptions, isDisruptionActiveForMap } from '../../src/services/liveMapDisruptions';
import { buildHistoricalDelayHeatmapPoints, buildLiveMapDelayCorridors, polylineMidpointLonLat, resolveRoadCorridorGeometry } from '../../src/services/liveMapDelays';
import { liveTracker, type TrackedVehicle } from '../../src/services/liveTracker';
import { acquireMapServerForRoute, routeFitsOfflinePack, type MapServerLease } from '../../src/services/mapServerLease';
import { fetchCityNews, loadNewsCache, type MpkNewsItem } from '../../src/services/mpkNews';
import { navigationTarget, rideNavigation, type NavigationTarget } from '../../src/services/navigationTarget';
import { computeLegTimeline } from '../../src/services/notifications/tripProgress';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { buildBoardedOriginFromVehicle } from '../../src/services/onboardDetector';
import { FavoritesService } from '../../src/services/api';
import { reverseNominatimDirect } from '../../src/services/nominatimDirect';
import { placeIconTone } from '../../src/services/placeIcons';
import { queryPoisInViewport, type MapPoiItem } from '../../src/services/poiDatabase';
import { ensureCityPoiDb } from '../../src/services/poiSync';
import { attachCachedGeometry, buildMapRoute, getCachedLiveVehicleRouteGeometry, resolveGeometry, resolveLiveVehicleRouteGeometry, splitPolylineAtPoint, type Coord } from '../../src/services/routeGeometry';
import { buildMapStages, resolveStageSelection, useEnrichedConnection, type MapStage } from '../../src/map/stages';
import { RouteLineBadge } from './ConnectionVisuals';
import { boardingDepartureSec } from '../../src/services/routing/connectionTimes';
import { normalizeConnectionId } from '../../src/services/routing/connectionIdentity';
import { gtfsStore } from '../../src/services/routing/store';
import { useThemeSetting } from '../../src/theme/personalization';
import { onSchemeChanged, scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { BoardedTripOrigin, Connection, SavedPlace, SavedPlaceIcon, Suggestion, VehiclePosition } from '../../src/types/models';
import { Action, IconButton, Pressable } from './layout';
import { Icon, placeIcon, type IconName } from './icons';
import { Button } from './Controls';
import { useStrings } from './locale';
import { buildLegNavParams, useKilometrNavigation, useKilometrRoute } from './navigation';
import { estimateLegWalkMeters, isLegNearUserForNav } from '../../src/services/bikeNavigation/eligibility';
import { formatDistance } from '../../src/services/settings';
import { useFocusEffect } from './platform/focus';
import { Linking } from './platform/runtime';
import { useRouteLive } from '../../src/map/useRouteLive';
import { MapHost } from './MapHost';
import { MapButtons } from './MapTools';
import { LiveStopBoard, LiveVehicleBoard, liveBoardListHeight } from './LiveMapBoards';
import { LiveMapBottomDock, type LiveModeFilter, normalizeMapSearch, matchesLiveMode } from './LiveMapControls';
import {
  classifyLiveVehicleStanding,
  type LiveVehicleStanding,
} from '../../src/services/liveVehicleStatus';
import { formatStopTitle } from './textFormat';
import { PLANNER_GUTTER, PLANNER_TOP } from './plannerLayout';
import { haptic, KineticRail, SkeletonPulse, useEntrance } from './Motion';

function MapLoadingBackdrop({
  topInset = 0,
  bottomHeight,
}: {
  topInset?: number;
  bottomHeight?: number;
}) {
  const s = useStrings();
  const isBand = bottomHeight !== undefined;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        ...(isBand ? { height: bottomHeight } : { bottom: 0 }),
        overflow: 'hidden',
      }}
      style={{ background: MAP_COLORS.land }}
    >
      <SkeletonPulse layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
        {/* Delikatna siatka ulic i korytarz torowiska spójna z tłem MapLibre. */}
        <View layout={{ position: 'absolute', left: 0, right: 0, top: '26%', height: 1 }}
          style={{ background: '#FFFFFF0D' }} />
        <View layout={{ position: 'absolute', left: 0, right: 0, top: '52%', height: 1.5 }}
          style={{ background: '#FFFFFF12' }} />
        <View layout={{ position: 'absolute', left: 0, right: 0, top: '76%', height: 1 }}
          style={{ background: '#FFFFFF0B' }} />
        <View layout={{ position: 'absolute', top: 0, bottom: 0, left: '22%', width: 1 }}
          style={{ background: '#FFFFFF0B' }} />
        <View layout={{ position: 'absolute', top: 0, bottom: 0, left: '54%', width: 1.5 }}
          style={{ background: '#FFFFFF12' }} />
        <View layout={{ position: 'absolute', top: 0, bottom: 0, left: '81%', width: 1 }}
          style={{ background: '#FFFFFF0A' }} />
        <View layout={{ position: 'absolute', left: '12%', right: '14%', top: '44%', height: 2 }}
          style={{ background: scheme.primary, opacity: 0.16, cornerRadius: 1 }} />
      </SkeletonPulse>
      <View layout={{
        flex: 1,
        paddingTop: topInset,
        paddingBottom: 14,
        alignItems: 'center',
        justifyContent: 'center',
      }}>
        <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>
          {s.compass.mapLoading}
        </Text>
      </View>
      <View layout={{ position: 'absolute', left: 28, right: 28, bottom: isBand ? 0 : 18 }}>
        <KineticRail active color={scheme.primary} height={2.5} />
      </View>
    </View>
  );
}

function useMapResources(
  route: MapRoute | null,
  revision: number,
  preloaded = false,
  resourceKey?: string,
) {
  const [resources, setResources] = useState<{ head: string; base: string | null }>();
  const [failed, setFailed] = useState(false);
  const city = useActiveCityId();
  const routeRef = useRef(route);
  routeRef.current = route;
  const effectiveKey = resourceKey ?? route;
  useEffect(() => {
    let active = true;
    let lease: MapServerLease | undefined;
    setResources(undefined);
    setFailed(false);
    if (preloaded) return;
    void (async () => {
      const [head, acquiredLease] = await Promise.all([
        loadBundledMapLibreHead(),
        acquireMapServerForRoute(routeRef.current),
      ]);
      if (!active) {
        acquiredLease.release();
        return;
      }
      lease = acquiredLease;
      setResources({ head, base: acquiredLease.base });
    })().catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      lease?.release();
    };
  }, [effectiveKey, city, revision, preloaded]);
  return { resources, failed };
}

function mailMap(map: TransitMap, value: MapInMessage | LiveMapInMessage) {
  const payload = JSON.stringify(JSON.stringify(value));
  map.evaluate(`window.dispatchEvent(new MessageEvent('message',{data:${payload}}));true;`);
}

function mapMessage(raw: string): MapOutMessage | undefined {
  try {
    return JSON.parse(raw) as MapOutMessage;
  } catch {
    return undefined;
  }
}

const ROUTE_MAP_HERO_HEIGHT = 246;
const SHEET_CORNER_RADIUS = 28;
const EXPAND_DRAG_THRESHOLD = 74;
const EXPAND_FLICK_VELOCITY = 520;
const COLLAPSE_DRAG_THRESHOLD = 44;
const COLLAPSE_FLICK_VELOCITY = 300;

function routeMapPadding(
  preview: boolean,
  top: number,
  viewportHeight = 0,
  bottomInset = 0,
): [number, number, number, number] {
  if (preview) {
    const heroHeight = ROUTE_MAP_HERO_HEIGHT + top;
    const bottom = viewportHeight > 0 ? Math.max(30, Math.round(viewportHeight - heroHeight) + 26) : 30;
    return [top + 56, 76, bottom, 76];
  }
  const bottom = Math.max(bottomInset, 12) + 174;
  return [top + 58, 68, bottom, 28];
}

function routeDocument(
  route: MapRoute, city: CityId, preview: boolean, padding: [number, number, number, number], head: string, base: string | null,
  preloadTilesOnly = false, camera?: RouteMapCamera, unified = false,
) {
  const center = getCity(city).center;
  const showPoi = unified || !preview;
  return buildRouteMapDocument({
    route, center: routeCenter(route) ?? [center.lon, center.lat],
    padding, preview, camera, showPoi, useCustomPoi: showPoi, poiVisible: !preview,
    maxZoom: preview ? 16 : 17, fitOnGeometry: true,
    mapLibreHead: head, offlineBase: base, preloadTilesOnly,
  });
}

type PreloadedRouteMap = {
  key: string;
  city: CityId;
  preview: boolean;
  fromTitle: string;
  toTitle: string;
  fitsOfflinePack: boolean;
  map?: TransitMap;
  lease?: MapServerLease;
  ready: boolean;
  failed: boolean;
  expiry?: ReturnType<typeof setTimeout>;
};

let preloadedRouteMap: PreloadedRouteMap | undefined;

function discardRouteMap(entry: PreloadedRouteMap | undefined) {
  if (!entry || entry !== preloadedRouteMap) return;
  preloadedRouteMap = undefined;
  clearTimeout(entry.expiry);
  entry.map?.discardPreload();
  entry.lease?.release();
}

export function preloadRouteMap(
  connection: Connection, city: CityId, width: number, height: number, top: number, preview: boolean,
) {
  const route = buildMapRoute(connection);
  const key = routeBridgeKey(route);
  if (!route.legs.length || width <= 0 || height <= 0 || canReuseRouteMap(preloadedRouteMap, route, key, city, preview)) return;
  discardRouteMap(preloadedRouteMap);
  const entry: PreloadedRouteMap = {
    key, city, preview, fromTitle: route.fromTitle, toTitle: route.toTitle,
    fitsOfflinePack: routeFitsOfflinePack(route, city), ready: false, failed: false,
  };
  preloadedRouteMap = entry;
  entry.expiry = setTimeout(() => discardRouteMap(entry), 25_000);
  void (async () => {
    const head = await loadBundledMapLibreHead();
    if (entry !== preloadedRouteMap) return;
    const lease = await acquireMapServerForRoute(route);
    if (entry !== preloadedRouteMap) {
      lease.release();
      return;
    }
    entry.lease = lease;
    const map = new TransitMap();
    entry.map = map;
    map.onMessage = (raw) => {
      const message = mapMessage(raw);
      if (message?.t === 'ready') entry.ready = true;
      if (message?.t === 'tiles') entry.failed = !message.ok;
      if (message?.t === 'error') entry.failed = true;
    };
    map.preload(
      routeDocument(route, city, preview, routeMapPadding(preview, top, height), head, lease.base, preview, undefined, preview),
      width, height, lease.base ?? undefined,
    );
  })().catch(() => discardRouteMap(entry));
}

function canReuseRouteMap(entry: PreloadedRouteMap | undefined, route: MapRoute, key: string, city: CityId, preview: boolean) {
  return entry?.city === city && entry.preview === preview && (
    entry.key === key || (preview && entry.fromTitle === route.fromTitle && entry.toTitle === route.toTitle &&
      entry.fitsOfflinePack === routeFitsOfflinePack(route, city))
  );
}

function takeRouteMap(route: MapRoute, key: string, city: CityId, preview: boolean) {
  const entry = preloadedRouteMap;
  if (!entry || !canReuseRouteMap(entry, route, key, city, preview)) return;
  if (!entry.map || entry.failed) {
    discardRouteMap(entry);
    return;
  }
  preloadedRouteMap = undefined;
  clearTimeout(entry.expiry);
  return entry;
}

type Viewport = { bbox: [number, number, number, number]; zoom: number };

function liveMapDocument(
  center: { lat: number; lon: number },
  head: string,
  base: string | null,
  options?: {
    initialPad?: { top: number; bottom: number };
    initialZoom?: number;
    allowDropPin?: boolean;
  },
) {
  return buildLiveVehiclesMapDocument({
    center: [center.lon, center.lat],
    offlineBase: base,
    mapLibreHead: head,
    vehicles: [],
    stops: [],
    selectedId: null,
    selectedStopId: null,
    userPos: null,
    initialPad: options?.initialPad,
    initialZoom: options?.initialZoom,
    allowDropPin: options?.allowDropPin,
  });
}

type DroppedPin = {
  lat: number;
  lon: number;
  title: string;
  subtitle: string;
  resolving: boolean;
};

function savedPlaceMarkerColors(icon: SavedPlaceIcon) {
  const tone = placeIconTone(icon);
  const bg = tone.bg === 'primaryContainer'
    ? scheme.primary
    : tone.bg === 'tertiaryContainer'
      ? scheme.tertiary
      : scheme.secondary;
  const fg = tone.bg === 'primaryContainer'
    ? scheme.onPrimary
    : tone.bg === 'tertiaryContainer'
      ? scheme.onTertiary
      : scheme.onSecondary;
  return {
    bg,
    fg,
    containerBg: scheme[tone.bg],
    containerFg: scheme[tone.fg],
  };
}

function toMapSavedPlaces(places: SavedPlace[]): LiveMapSavedPlaceItem[] {
  return places.map((place) => {
    const colors = savedPlaceMarkerColors(place.icon);
    return {
      id: place.id,
      name: place.name,
      icon: place.icon,
      lat: place.lat,
      lon: place.lon,
      bg: colors.bg,
      fg: colors.fg,
    };
  });
}

function formatPinCoords(lat: number, lon: number) {
  return `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
}

function LivePointCard({
  icon,
  iconBg,
  iconFg,
  title,
  subtitle,
  distanceM,
  onClose,
  onNavigate,
  onOrigin,
}: {
  icon: IconName;
  iconBg: string;
  iconFg: string;
  title: string;
  subtitle?: string;
  distanceM?: number;
  onClose: () => void;
  onNavigate: () => void;
  onOrigin?: () => void;
}) {
  const s = useStrings();
  const detail = [subtitle, distanceM !== undefined ? formatDistance(distanceM) : undefined]
    .filter(Boolean)
    .join(' · ');
  return (
    <View layout={{ padding: 14, gap: 10 }} style={{
      background: scheme.surfaceContainerLow,
      cornerRadius: 24,
      cornerCurve: 'continuous',
      boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
    }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View layout={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{ background: iconBg, cornerRadius: 14 }}>
          <Icon name={icon} size={20} color={iconFg} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface} numberOfLines={2}>
            {title}
          </Text>
          {!!detail && (
            <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant} numberOfLines={1}>
              {detail}
            </Text>
          )}
        </View>
        <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
          <IconButton grouped icon="close" label={s.liveMap.poiCloseA11y} onPress={onClose} />
        </View>
      </View>
      <View layout={{ flexDirection: 'row', gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <Button variant="filled" icon="route" title={s.liveMap.poiRouteCta} onPress={onNavigate} />
        </View>
        {onOrigin && (
          <Button variant="tonal" icon="my-location" title={s.liveMap.droppedPinOriginCta} onPress={onOrigin} />
        )}
      </View>
    </View>
  );
}

export function discardMapPreloads() {
  discardRouteMap(preloadedRouteMap);
}

// Dokumenty WebView mapy wypalają kolory motywu w CSS/stylu, więc po zmianie palety unieważniamy cache.
onSchemeChanged(discardMapPreloads);

function useViewportPois(city: CityId, showPois: boolean, viewport?: Viewport) {
  const [pois, setPois] = useState<MapPoiItem[]>([]);
  useEffect(() => {
    if (!showPois || !viewport || viewport.zoom < 12) {
      setPois([]);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void (async () => {
        await ensureCityPoiDb(city);
        if (!active) return;
        const items = await queryPoisInViewport(viewport.bbox, viewport.zoom, city);
        if (active) setPois(items);
      })().catch(() => undefined);
    }, 140);
    return () => { active = false; clearTimeout(timer); };
  }, [city, showPois, viewport]);

  return pois;
}

export function TripMap() {
  const { params } = useKilometrRoute<'TripMap'>();
  const connection = useEnrichedConnection(params.connection);
  return <RouteMapSurface connection={connection ?? params.connection} selectedLegId={params.stageId}
    sharedId={params.sharedId} initialCamera={params.camera} />;
}

type RouteDetailsSheetProps = {
  onBack: () => void;
  centerChip?: string;
  onScroll?: (event: ScrollEvent) => void;
  bottomInset: number;
  bottomBar?: ReactNode;
  summaryCard: ReactNode;
  summaryFooter?: ReactNode;
  summaryFullBleed?: boolean;
  morphSummaryCard?: ReactNode;
  children: ReactNode;
};

const FLOATING_SHADOW = { offsetX: 0, offsetY: 4, blurRadius: 14, color: '#00000055' } as const;
const SHEET_SHADOW = { offsetX: 0, offsetY: -6, blurRadius: 24, color: '#00000055' } as const;
const MORPH_CARD_SHADOW = { offsetX: 0, offsetY: 10, blurRadius: 28, color: '#00000077' } as const;
const SUMMARY_CARD_RADIUS = 24;

function stageMinutes(stage: MapStage): number {
  const { departSec, arriveSec } = stage.leg;
  if (departSec != null && arriveSec != null && arriveSec > departSec) {
    return Math.max(1, Math.round((arriveSec - departSec) / 60));
  }
  if (stage.leg.mode === 'walk') return Math.max(1, Math.round((stage.walkM ?? 80) / 72));
  return 4;
}

function MapRouteCard({
  connection,
  stages,
  stage,
  city,
  ready,
  failed,
  place,
  selected,
  vehicle,
  follow,
  hasApproach,
  userPanned,
  selectedNavParams,
  canNavigate,
  showHandle,
  handleGestures,
  onSelectStage,
  onFitRoute,
  onRetry,
  onClearPlace,
  onClearStop,
  onToggleFollow,
  onFitApproach,
  onNavigate,
}: {
  connection: Connection;
  stages: readonly MapStage[];
  stage: MapStage | null;
  city: CityId;
  ready: boolean;
  failed: boolean;
  place?: MapPoiItem;
  selected?: MapStop;
  vehicle: MapVehicle | null;
  follow: boolean;
  hasApproach: boolean;
  userPanned: boolean;
  selectedNavParams: ReturnType<typeof buildLegNavParams> | null;
  canNavigate: boolean;
  showHandle: boolean;
  handleGestures?: TapGestureRecognizer[];
  onSelectStage: (id: string | null) => void;
  onFitRoute: () => void;
  onRetry: () => void;
  onClearPlace: () => void;
  onClearStop: () => void;
  onToggleFollow: () => void;
  onFitApproach: () => void;
  onNavigate: () => void;
}) {
  const s = useStrings();
  const vehicles = connection.legs.filter((leg) => leg.mode !== 'walk');
  const first = vehicles[0];
  const departure = connection.boarded || !first
    ? connection.departAt
    : secondsToTimeString(boardingDepartureSec(connection));
  const fromLabel = formatStopTitle(connection.boarded ? connection.fromTitle : first?.fromStop ?? connection.fromTitle);
  const toLabel = formatStopTitle(connection.toTitle);
  const showVehicleCtx = Boolean(vehicle && !selected && !place && !failed && !stage);
  const showFitAction = Boolean(ready && (stage || userPanned));

  const fitButton = showFitAction ? (
    <Pressable label={s.map.fitRouteA11y} haptic="selection" onPress={onFitRoute}
      layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
      style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
      <Icon name="center-focus-strong" size={20} color={scheme.primary} />
    </Pressable>
  ) : null;

  const topContent = failed ? (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 }}>
      <Icon name="warning" size={19} color={scheme.error} />
      <Text fontSize={13} color={scheme.onSurfaceVariant} layout={{ flex: 1, minWidth: 0 }} numberOfLines={2}>
        {s.map.mapLoadFail}
      </Text>
      <Pressable label={s.map.retryMap} onPress={onRetry}
        layout={{ minHeight: 40, paddingHorizontal: 14, justifyContent: 'center' }}
        style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
        <Text fontSize={13} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.map.retryMap}</Text>
      </Pressable>
    </View>
  ) : place ? (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 }}>
      <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        style={{ background: scheme.primaryContainer, cornerRadius: 12 }}>
        <Icon name="place" size={19} color={scheme.onPrimaryContainer} />
      </View>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text fontSize={15} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>{place.name}</Text>
        {!!place.address && (
          <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>{place.address}</Text>
        )}
      </View>
      <Pressable label={s.map.closePoiA11y} haptic="selection" onPress={onClearPlace}
        layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
        <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
      </Pressable>
    </View>
  ) : selected ? (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 }}>
      <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        style={{ background: scheme.primaryContainer, cornerRadius: 12 }}>
        <Icon name="directions-bus" size={19} color={scheme.onPrimaryContainer} />
      </View>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text fontSize={15} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>
          {formatStopTitle(selected.name)}
        </Text>
        <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>{s.map.closeStopA11y}</Text>
      </View>
      <Pressable label={s.map.closeStopA11y} haptic="selection" onPress={onClearStop}
        layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
        <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
      </Pressable>
    </View>
  ) : stage && selectedNavParams ? (
    <View layout={{ gap: 10 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{ background: scheme.primaryContainer, cornerRadius: 12 }}>
          <Icon
            name={selectedNavParams.mode === 'bike' ? 'directions-bike' : 'directions-walk'}
            size={19}
            color={scheme.onPrimaryContainer}
          />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={15} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>
            {formatStopTitle(selectedNavParams.leg.toStop)}
          </Text>
          <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>
            {[
              selectedNavParams.mode === 'bike'
                ? (selectedNavParams.leg.bikeSystemName || s.bike.navMapBikeHint)
                : s.bike.navMapWalkHint,
              formatDistance(estimateLegWalkMeters(selectedNavParams.leg)),
              selectedNavParams.mode === 'bike' && selectedNavParams.leg.bikeFreeRacks != null && selectedNavParams.leg.bikeFreeRacks > 0
                ? s.bike.freeRacks(selectedNavParams.leg.bikeFreeRacks)
                : selectedNavParams.mode === 'walk' && selectedNavParams.nextTransitLine && selectedNavParams.nextDepartureAt
                  ? s.bike.navNextDeparture(selectedNavParams.nextTransitLine, selectedNavParams.nextDepartureAt)
                  : undefined,
            ].filter(Boolean).join(' · ')}
          </Text>
        </View>
        {fitButton}
      </View>
      {canNavigate && (
        <Pressable
          label={
            selectedNavParams.mode === 'bike'
              ? s.bike.navButtonA11y(formatStopTitle(selectedNavParams.leg.toStop))
              : s.bike.navWalkButtonA11y(formatStopTitle(selectedNavParams.leg.toStop))
          }
          haptic="medium"
          onPress={onNavigate}
          layout={{
            minHeight: 44,
            paddingHorizontal: 16,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 7,
          }}
          style={{ background: scheme.primary, cornerRadius: shape.full }}>
          <Icon name="navigation" size={17} color={scheme.onPrimary} />
          <Text fontSize={14} fontWeight="bold" color={scheme.onPrimary}>{s.bike.navButton}</Text>
        </Pressable>
      )}
    </View>
  ) : stage ? (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
          <Text fontSize={22} lineHeight={26} fontWeight="bold" color={scheme.onSurface}>{stage.departAt}</Text>
          <Icon name="arrow-forward" size={18} color={scheme.primary} />
          <Text fontSize={22} lineHeight={26} fontWeight="bold" color={scheme.onSurface}>{stage.arriveAt}</Text>
        </View>
        {fitButton}
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Text fontSize={12.5} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurfaceVariant}>
          {formatStopTitle(stage.fromStop)}
        </Text>
        <Icon name="arrow-forward" size={13} color={scheme.onSurfaceVariant} />
        <Text fontSize={12.5} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurface}>
          {formatStopTitle(stage.toStop)}
        </Text>
      </View>
    </View>
  ) : showVehicleCtx && vehicle ? (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 }}>
      <RouteLineBadge compact leg={vehicle} />
      <Pressable label={s.map.followVehicleA11y} selected={follow} onPress={onToggleFollow} haptic="selection"
        layout={{ flex: 1, minWidth: 0, gap: 1, minHeight: 40, justifyContent: 'center' }}>
        <Text fontSize={14} numberOfLines={1} fontWeight="bold" color={scheme.onSurface}>
          {vehicle.approach ? s.map.approaching : formatStopTitle(vehicle.nextStopName ?? vehicle.line)}
        </Text>
        {vehicle.nextStopName && (
          <Text fontSize={12} numberOfLines={1} color={follow ? scheme.primary : scheme.onSurfaceVariant}>
            {s.liveMap.nextStop(formatStopTitle(vehicle.nextStopName))}
          </Text>
        )}
      </Pressable>
      {hasApproach && (
        <IconButton grouped icon="route" label={s.map.focusApproachA11y} onPress={onFitApproach} />
      )}
      <IconButton grouped icon="navigation" selected={follow} label={s.map.followVehicleA11y} onPress={onToggleFollow} />
    </View>
  ) : (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text fontSize={24} lineHeight={28} fontWeight="bold" color={scheme.onSurface}>{departure}</Text>
          <Icon name="arrow-forward" size={18} color={scheme.primary} />
          <Text fontSize={24} lineHeight={28} fontWeight="bold" color={scheme.onSurface}>{connection.arriveAt}</Text>
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View layout={{ paddingHorizontal: 10, paddingVertical: 5 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Text fontSize={13} fontWeight="bold" color={scheme.onSurface}>
              {s.common.durMin(connection.durationMin)}
            </Text>
          </View>
          {fitButton}
        </View>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Text fontSize={12.5} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurfaceVariant}>
          {fromLabel}
        </Text>
        <Icon name="arrow-forward" size={13} color={scheme.onSurfaceVariant} />
        <Text fontSize={12.5} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurfaceVariant}>
          {toLabel}
        </Text>
      </View>
    </View>
  );

  return (
    <View layout={{ paddingHorizontal: 16, paddingBottom: 14, paddingTop: showHandle ? 0 : 14, gap: 8 }}>
      {showHandle && (
        <View gestureRecognizers={handleGestures}
          layout={{ height: 38, justifyContent: 'center', alignItems: 'center', marginHorizontal: -16 }}>
          <View layout={{ width: 46, height: 4.5 }}
            style={{ background: scheme.outlineVariant, cornerRadius: 3, opacity: 0.88 }} />
        </View>
      )}
      {topContent}
      {stages.length > 0 && (
        <View layout={{ gap: 8 }}>
          <ScrollView layout={{ height: 48, flexGrow: 0, flexShrink: 0, marginHorizontal: -16 }} showsHorizontalScrollIndicator={false} showsVerticalScrollIndicator={false}>
            <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', flexShrink: 0, gap: 8, paddingHorizontal: 16 }}>
              {stages.map((st) => {
                const active = stage?.id === st.id;
                const dimmed = Boolean(stage && !active);
                const minutes = stageMinutes(st);
                const isTransit = st.leg.mode !== 'walk' && st.leg.mode !== 'bike';
                const a11y = `${formatStopTitle(st.toStop)}, ${st.departAt} ${st.arriveAt}`;
                const toggle = () => {
                  if (active) onFitRoute();
                  else onSelectStage(st.id);
                };
                const chipStyle = {
                  background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
                  borderColor: active ? scheme.primary : scheme.outlineVariant,
                  cornerRadius: shape.full,
                  cornerCurve: 'continuous' as const,
                  boxShadow: active ? undefined : [{ offsetX: 0, offsetY: 1, blurRadius: 3, color: '#00000033' }],
                };
                const textColor = active ? scheme.onPrimaryContainer : scheme.onSurface;
                if (isTransit) {
                  return (
                    <Pressable key={st.id} label={a11y} selected={active} haptic="selection" onPress={toggle}
                      layout={{ minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center', flexShrink: 0 }}
                      style={{ opacity: dimmed ? 0.45 : 1 }}>
                      <View layout={{
                        height: 38,
                        paddingLeft: 5,
                        paddingRight: 11,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 7,
                        borderWidth: active ? 1.5 : 1,
                      }} style={chipStyle}>
                        <RouteLineBadge leg={st.leg} compact cityId={st.leg.cityId ?? city} />
                        <Text fontSize={12.5} fontWeight="bold" color={textColor}>
                          {`${minutes}'`}
                        </Text>
                      </View>
                    </Pressable>
                  );
                }
                return (
                  <Pressable key={st.id} label={a11y} selected={active} haptic="selection" onPress={toggle}
                    layout={{ minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center', flexShrink: 0 }}
                    style={{ opacity: dimmed ? 0.45 : 1 }}>
                    <View layout={{
                      height: 38,
                      paddingHorizontal: 11,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 5,
                      borderWidth: active ? 1.5 : 1,
                    }} style={chipStyle}>
                      <Icon
                        name={st.leg.mode === 'bike' ? 'directions-bike' : 'directions-walk'}
                        size={15}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
                      />
                      <Text fontSize={12.5} fontWeight="bold" color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {`${minutes}'`}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
          <View layout={{ flexDirection: 'row', gap: 4, height: 5 }}>
            {stages.map((st) => {
              const active = !stage || stage.id === st.id;
              const color = st.leg.mode === 'walk'
                ? scheme.outlineVariant
                : (st.leg.badgeBg ?? st.leg.color);
              return (
                <View key={st.id} layout={{ flex: stageMinutes(st) }}
                  style={{
                    background: color,
                    cornerRadius: shape.full,
                    opacity: active ? 1 : 0.26,
                  }} />
              );
            })}
          </View>
        </View>
      )}
    </View>
  );
}

function RouteMapSurface({
  connection, selectedLegId = null, sharedId, initialCamera, detailsSheet,
}: {
  connection: Connection;
  selectedLegId?: string | null;
  sharedId?: string;
  initialCamera?: RouteMapCamera;
  detailsSheet?: RouteDetailsSheetProps;
}) {
  const s = useStrings();
  const theme = useThemeSetting();
  const warmTheme = useRef<typeof theme | null>(theme);
  if (warmTheme.current !== theme) warmTheme.current = null;
  const isSheetMode = Boolean(detailsSheet);
  const [expanded, setExpanded] = useState(!isSheetMode);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const current = useMemo(() => attachCachedGeometry(buildMapRoute(connection)), [connection]);
  const key = routeBridgeKey(current);
  const stable = useRef({ key, route: current });
  if (stable.current.key !== key) stable.current = { key, route: current };
  const route = stable.current.route;
  const [picked, setPicked] = useState(selectedLegId);
  const [pois, setPois] = useState(true);
  const poisRef = useRef(pois);
  poisRef.current = pois;
  const [follow, setFollow] = useState(false);
  const [userPanned, setUserPanned] = useState(false);
  const stages = useMemo(() => buildMapStages(route), [route]);
  const stage = resolveStageSelection(stages, expanded ? picked : selectedLegId);
  const geometry = useMemo(() => new Map<string, Coord[]>(), [route]);
  const city = useActiveCityId();
  const insets = useSafeAreaInsets();
  const nav = useKilometrNavigation();
  const root = useRootContext();
  const subscribeSize = useCallback((update: () => void) => root.addOnSizeChangedListener(update).remove, [root]);
  const windowHeight = useSyncExternalStore(subscribeSize, () => root.view.getFrame().height);
  const effectiveHeight = windowHeight > 0 ? windowHeight : 820;
  const heroVisibleHeight = ROUTE_MAP_HERO_HEIGHT + insets.top;
  const heroRestY = Math.max(150, heroVisibleHeight - insets.top);
  const heroRestYRef = useRef(heroRestY);
  heroRestYRef.current = heroRestY;
  const sheetTopRef = useRef(false);
  const collapseDistance = Math.max(420, Math.round(effectiveHeight - heroVisibleHeight) + 56);
  const collapseDistanceRef = useRef(collapseDistance);
  collapseDistanceRef.current = collapseDistance;

  const [warm] = useState(() => takeRouteMap(route, key, city, isSheetMode));
  const [map] = useState(() => warm?.map ?? new TransitMap());
  useEffect(() => () => { map.discardPreload(); }, [map]);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<MapStop>();
  const [ready, setReady] = useState(() => warm?.ready ?? false);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const { trip } = useTrackedTrip();
  const isTracked = Boolean(trip && normalizeConnectionId(trip.id) === normalizeConnectionId(connection.id));
  const [focused, setFocused] = useState(false);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => setFocused(false);
  }, []));
  const { location, state: gpsState } = useCurrentLocation(focused && expanded);
  const { vehicle, incidents } = useRouteLive(route, connection, geometry, city, ready && focused, isTracked, !expanded);
  const [viewport, setViewport] = useState<Viewport>();
  const places = useViewportPois(city, expanded && focused && pois, viewport);
  const [place, setPlace] = useState<MapPoiItem>();
  const [failed, setFailed] = useState(false);
  const fitsOffline = useMemo(() => routeFitsOfflinePack(route, city), [route, city]);
  const docKey = `${city}|${theme}|${revision}|${fitsOffline ? 'off' : 'cdn'}`;
  const warmFitsOfflineRef = useRef<boolean>(warm?.fitsOfflinePack ?? fitsOffline);
  const warmDocKey = warm && warmTheme.current !== null
    ? `${warm.city}|${warmTheme.current}|0|${warmFitsOfflineRef.current ? 'off' : 'cdn'}`
    : null;
  const reuseWarmMap = isSheetMode
    ? Boolean(warmDocKey !== null && warmDocKey === docKey && !warm?.failed)
    : revision === 0 && warmTheme.current !== null && canReuseRouteMap(warm, route, key, city, isSheetMode);
  const resourceKey = isSheetMode ? docKey : `${docKey}|${key}`;
  const { resources, failed: resourceError } = useMapResources(route, revision, reuseWarmMap, resourceKey);
  const loadedDocKeyRef = useRef<string | null>(reuseWarmMap ? docKey : null);
  const lastSentRouteKeyRef = useRef<string | undefined>(undefined);
  const hasShownInitialRouteRef = useRef(false);
  const collapsedPadding = useMemo(
    () => routeMapPadding(true, insets.top, effectiveHeight),
    [insets.top, effectiveHeight],
  );
  const expandedPadding = useMemo(
    () => routeMapPadding(false, insets.top, effectiveHeight, insets.bottom),
    [insets.top, effectiveHeight, insets.bottom],
  );
  const collapsedPaddingRef = useRef(collapsedPadding);
  collapsedPaddingRef.current = collapsedPadding;
  const expandedPaddingRef = useRef(expandedPadding);
  expandedPaddingRef.current = expandedPadding;
  const padding = expanded ? expandedPadding : collapsedPadding;
  const paddingRef = useRef(padding);
  paddingRef.current = padding;
  const toolsEntrance = useEntrance(0, 24, 0.96, 0.12, !isSheetMode && Boolean(sharedId), true);
  const canInteract = ready && !failed && !resourceError;
  const lastStageId = useRef<string | null | undefined>(undefined);

  const sheetWrapRef = useRef<ViewRef>(null);
  const summarySlotRef = useRef<ViewRef>(null);
  const bottomBarRef = useRef<ViewRef>(null);
  const topScrimRef = useRef<ViewRef>(null);
  const chipRef = useRef<ViewRef>(null);
  const fsControlsRef = useRef<ViewRef>(null);
  const morphHostRef = useRef<ViewRef>(null);
  const morphBgRef = useRef<ViewRef>(null);
  const morphFromRef = useRef<ViewRef>(null);
  const morphToRef = useRef<ViewRef>(null);

  const scrollYRef = useRef(0);
  const atTopRef = useRef(true);
  const draggingRef = useRef(false);
  const morphActiveRef = useRef(!isSheetMode);
  const morphMetricsRef = useRef({
    startTop: heroVisibleHeight + 26,
    startHeight: 184,
    endTop: Math.max(120, effectiveHeight - Math.max(insets.bottom, 12) - 146),
    endHeight: 146,
  });
  const activeAnimRef = useRef<ReturnType<ViewRef['animateSpring']> | undefined>(undefined);
  const handoffTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const externalOnScrollRef = useRef(detailsSheet?.onScroll);
  externalOnScrollRef.current = detailsSheet?.onScroll;

  const measureMorphMetrics = useCallback(() => {
    const summarySlot = summarySlotRef.current;
    const sheetWrap = sheetWrapRef.current;
    const morphHost = morphHostRef.current;
    const summaryFrame = summarySlot?.getFrameInWindow();
    const baseSheetY = sheetTopRef.current ? 52 : heroRestYRef.current;
    const sheetOffsetY = (sheetWrap?.translation.y ?? baseSheetY) - baseSheetY;
    const fallbackStartTop = heroVisibleHeight + 26 - scrollYRef.current;
    const startTop = summaryFrame && summaryFrame.height > 0
      ? summaryFrame.y - sheetOffsetY
      : fallbackStartTop;
    const startHeight = summaryFrame && summaryFrame.height > 0 ? summaryFrame.height : 184;
    const morphFrame = morphHost?.getFrame();
    const endHeight = morphFrame && morphFrame.height > 0 ? morphFrame.height : 146;
    const endTop = morphFrame && morphFrame.height > 0
      ? morphFrame.y
      : Math.max(120, effectiveHeight - Math.max(insets.bottom, 12) - endHeight);
    morphMetricsRef.current = { startTop, startHeight, endTop, endHeight };
  }, [effectiveHeight, heroVisibleHeight, insets.bottom]);

  const applyVisualState = useCallback((rawP: number, extraY = 0) => {
    const p = Math.max(0, Math.min(1, rawP));
    const distance = collapseDistanceRef.current;
    const scrollY = scrollYRef.current;

    const baseSheetY = sheetTopRef.current ? 52 : heroRestYRef.current;
    const sheetWrap = sheetWrapRef.current;
    if (sheetWrap) {
      sheetWrap.setTranslation(0, baseSheetY + p * distance + extraY, 0);
      sheetWrap.opacity = Math.max(0, 1 - p * 1.55);
    }

    const bottomBar = bottomBarRef.current;
    if (bottomBar) {
      bottomBar.setTranslation(0, Math.min(120, p * 120 + extraY * 0.4), 0);
      bottomBar.opacity = Math.max(0, 1 - p * 2.2);
    }

    const topScrim = topScrimRef.current;
    if (topScrim) {
      const scrollRatio = Math.max(0, Math.min(1, (scrollY - (heroVisibleHeight - insets.top - 28)) / 36));
      topScrim.opacity = scrollRatio * 0.94 * Math.max(0, 1 - p * 3);
    }

    const chip = chipRef.current;
    if (chip) {
      const scrollFade = Math.max(0, Math.min(1, 1 - scrollY / 88));
      const dragFade = Math.max(0, 1 - p * 2.4);
      chip.opacity = scrollFade * dragFade;
      chip.setTranslation(0, -Math.min(scrollY, 48) - p * 8, 0);
    }

    const summarySlot = summarySlotRef.current;
    const morphHost = morphHostRef.current;
    const morphBg = morphBgRef.current;
    const morphFrom = morphFromRef.current;
    const morphTo = morphToRef.current;
    if (morphActiveRef.current) {
      if (summarySlot) summarySlot.opacity = 0;
      const { startTop, startHeight, endTop, endHeight } = morphMetricsRef.current;
      const safeEndH = Math.max(64, endHeight);
      const scaleY = 1 + (startHeight / safeEndH - 1) * (1 - p);
      const bgShiftY = ((startHeight - safeEndH) / 2) * (1 - p);
      if (morphHost) {
        morphHost.opacity = 1;
        morphHost.setTranslation(0, (startTop - endTop) * (1 - p) + extraY * 0.3, 0);
      }
      if (morphBg) {
        morphBg.setScale(1, scaleY, 1);
        morphBg.setTranslation(0, bgShiftY, 0);
      }
      if (morphFrom) {
        const fp = Math.max(0, 1 - p * 2.35);
        morphFrom.opacity = fp;
        const fs = 0.97 + 0.03 * fp;
        morphFrom.setScale(fs, fs, 1);
      }
      if (morphTo) {
        const tp = Math.max(0, Math.min(1, (p - 0.24) / 0.66));
        morphTo.opacity = tp;
        morphTo.setTranslation(0, -8 * (1 - tp), 0);
        const ts = 0.97 + 0.03 * tp;
        morphTo.setScale(ts, ts, 1);
      }
    } else {
      if (summarySlot) summarySlot.opacity = 1;
      if (morphHost) {
        morphHost.opacity = 0;
        morphHost.setTranslation(0, 0, 0);
      }
      if (morphBg) {
        morphBg.setScale(1, 1, 1);
        morphBg.setTranslation(0, 0, 0);
      }
      if (morphFrom) morphFrom.opacity = 0;
      if (morphTo) morphTo.opacity = 0;
    }

    const fsControls = fsControlsRef.current;
    if (fsControls) {
      const cp = Math.max(0, Math.min(1, (p - 0.38) / 0.62));
      fsControls.opacity = cp;
      const cs = 0.92 + 0.08 * cp;
      fsControls.setScale(cs, cs, 1);
    }
  }, [heroVisibleHeight, insets.top]);

  const finishCollapseHandoff = useCallback(() => {
    clearTimeout(handoffTimerRef.current);
    handoffTimerRef.current = undefined;
    if (expandedRef.current || draggingRef.current) return;
    morphActiveRef.current = false;
    applyVisualState(0);
  }, [applyVisualState]);

  useLayoutEffect(() => {
    if (!isSheetMode || draggingRef.current) return;
    morphActiveRef.current = expandedRef.current;
    applyVisualState(expandedRef.current ? 1 : 0);
  }, [isSheetMode, ready, applyVisualState]);

  useEffect(() => {
    if (!isSheetMode || draggingRef.current) return;
    if (expandedRef.current) {
      measureMorphMetrics();
      applyVisualState(1);
    }
  }, [isSheetMode, collapseDistance, measureMorphMetrics, applyVisualState]);

  useEffect(() => () => {
    clearTimeout(handoffTimerRef.current);
    activeAnimRef.current?.stopAnimation(true);
    activeAnimRef.current = undefined;
  }, []);

  const animateTo = useCallback((nextExpanded: boolean, withHaptic: boolean) => {
    clearTimeout(handoffTimerRef.current);
    handoffTimerRef.current = undefined;
    activeAnimRef.current?.stopAnimation(true);
    activeAnimRef.current = undefined;
    if (withHaptic) haptic('soft');
    const changed = nextExpanded !== expandedRef.current;
    if (!morphActiveRef.current) {
      measureMorphMetrics();
      morphActiveRef.current = true;
      // Ustawia warstwę morphu na pozycji startowej przed uruchomieniem sprężyny.
      applyVisualState(expandedRef.current ? 1 : 0);
    }
    if (changed) {
      expandedRef.current = nextExpanded;
      setExpanded(nextExpanded);
      if (!nextExpanded) {
        setFollow(false);
        setUserPanned(false);
        setSelected(undefined);
        setPlace(undefined);
        setPicked(null);
      }
      if (readyRef.current) {
        mailMap(map, {
          t: 'mode',
          expanded: nextExpanded,
          pad: nextExpanded ? expandedPaddingRef.current : collapsedPaddingRef.current,
          animate: true,
        });
        mailMap(map, { t: 'poi', visible: nextExpanded && poisRef.current });
      }
    }
    const target = nextExpanded ? 1 : 0;
    const driver = morphHostRef.current ?? sheetWrapRef.current;
    if (driver && SystemPreferences.motionEnabled()) {
      const anim = driver.animateSpring(nextExpanded ? 0.24 : 0.21, nextExpanded ? 0.92 : 0.90, () => {
        applyVisualState(target);
      });
      activeAnimRef.current = anim;
      anim.startAnimation();
      if (!nextExpanded) {
        handoffTimerRef.current = setTimeout(finishCollapseHandoff, 240);
      }
    } else {
      applyVisualState(target);
      if (!nextExpanded) finishCollapseHandoff();
    }
  }, [applyVisualState, finishCollapseHandoff, map, measureMorphMetrics]);

  const collapseSheet = useCallback(() => {
    if (!expandedRef.current) return;
    draggingRef.current = false;
    if (selected || place) {
      setSelected(undefined);
      setPlace(undefined);
      return;
    }
    measureMorphMetrics();
    animateTo(false, true);
  }, [animateTo, measureMorphMetrics, place, selected]);

  useEffect(() => {
    if (!isSheetMode || !expanded || !focused) return;
    nav.setOptions({ onAndroidBackPress: collapseSheet });
    return () => nav.setOptions({ onAndroidBackPress: undefined });
  }, [isSheetMode, expanded, focused, collapseSheet, nav]);

  const setSheetTop = useCallback((toTop: boolean, withHaptic = true) => {
    if (sheetTopRef.current === toTop) return;
    sheetTopRef.current = toTop;
    if (withHaptic) haptic('soft');
    const targetY = toTop ? 52 : heroRestYRef.current;
    const sheetWrap = sheetWrapRef.current;
    const topScrim = topScrimRef.current;
    const chip = chipRef.current;
    if (topScrim) topScrim.opacity = toTop ? 0.94 : 0;
    if (chip) {
      chip.opacity = toTop ? 0 : 1;
      chip.setTranslation(0, toTop ? -24 : 0, 0);
    }
    if (sheetWrap && SystemPreferences.motionEnabled()) {
      sheetWrap.animateSpring(0.20, 0.90, () => {
        sheetWrap.setTranslation(0, targetY, 0);
      }).startAnimation();
    } else if (sheetWrap) {
      sheetWrap.setTranslation(0, targetY, 0);
    }
  }, []);

  const handleSheetScroll = useCallback((event: ScrollEvent) => {
    const y = Math.max(0, event.contentOffset.y);
    scrollYRef.current = y;
    atTopRef.current = y <= 1;
    if (morphActiveRef.current && !expandedRef.current && !draggingRef.current && y > 0.5) {
      activeAnimRef.current?.stopAnimation(true);
      activeAnimRef.current = undefined;
      finishCollapseHandoff();
    }
    if (!expandedRef.current && !draggingRef.current && y > 18 && !sheetTopRef.current) {
      setSheetTop(true, false);
    }
    externalOnScrollRef.current?.(event);
  }, [finishCollapseHandoff, setSheetTop]);

  const pullDownPan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    gesture.gestureRecognizerShouldBegin = (recognizer) => {
      if (expandedRef.current || !atTopRef.current) return false;
      const { x, y } = recognizer.translation(root.view);
      return Math.abs(y) > Math.abs(x) * 1.15 && (y > 0 || !sheetTopRef.current);
    };
    gesture.onPan = (recognizer) => {
      const dy = recognizer.translation(root.view).y;
      const distance = collapseDistanceRef.current;
      if (sheetTopRef.current) {
        const raw = Math.max(0, dy);
        if (recognizer.state === GestureRecognizerState.Began) {
          draggingRef.current = true;
          armed = false;
        }
        if (recognizer.state === GestureRecognizerState.Changed) {
          const sheetWrap = sheetWrapRef.current;
          if (sheetWrap) sheetWrap.setTranslation(0, Math.min(heroRestYRef.current + 28, 52 + raw), 0);
          const nextArmed = raw > EXPAND_DRAG_THRESHOLD;
          if (nextArmed !== armed) {
            armed = nextArmed;
            haptic(armed ? 'threshold' : 'thresholdReset');
          }
        }
        if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
          draggingRef.current = false;
          const vy = recognizer.velocity(root.view).y;
          const drop = recognizer.state === GestureRecognizerState.Ended
            && (raw > EXPAND_DRAG_THRESHOLD || vy > EXPAND_FLICK_VELOCITY);
          armed = false;
          if (drop) {
            setSheetTop(false, true);
          } else {
            const sheetWrap = sheetWrapRef.current;
            if (sheetWrap && SystemPreferences.motionEnabled()) {
              sheetWrap.animateSpring(0.19, 0.90, () => sheetWrap.setTranslation(0, 52, 0)).startAnimation();
            } else if (sheetWrap) {
              sheetWrap.setTranslation(0, 52, 0);
            }
          }
        }
        return;
      }
      if (dy < 0) {
        const up = -dy;
        if (recognizer.state === GestureRecognizerState.Began) {
          draggingRef.current = true;
          armed = false;
        }
        if (recognizer.state === GestureRecognizerState.Changed) {
          const sheetWrap = sheetWrapRef.current;
          if (sheetWrap) sheetWrap.setTranslation(0, Math.max(0, heroRestYRef.current - up), 0);
        }
        if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
          draggingRef.current = false;
          const vy = recognizer.velocity(root.view).y;
          const lift = recognizer.state === GestureRecognizerState.Ended
            && (up > 56 || vy < -EXPAND_FLICK_VELOCITY);
          setSheetTop(lift, lift);
        }
        return;
      }
      const raw = Math.max(0, dy);
      if (recognizer.state === GestureRecognizerState.Began) {
        clearTimeout(handoffTimerRef.current);
        handoffTimerRef.current = undefined;
        activeAnimRef.current?.stopAnimation(true);
        activeAnimRef.current = undefined;
        draggingRef.current = true;
        armed = false;
        measureMorphMetrics();
        morphActiveRef.current = true;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const p = Math.min(1, raw / distance);
        const extra = raw > distance ? 28 * (1 - Math.exp(-(raw - distance) / 90)) : 0;
        applyVisualState(p, extra);
        const nextArmed = raw > EXPAND_DRAG_THRESHOLD;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        draggingRef.current = false;
        const vy = recognizer.velocity(root.view).y;
        const commit = recognizer.state === GestureRecognizerState.Ended
          && (raw > EXPAND_DRAG_THRESHOLD || vy > EXPAND_FLICK_VELOCITY);
        armed = false;
        animateTo(commit, commit);
      }
    };
    return gesture;
  }, [root, measureMorphMetrics, applyVisualState, animateTo, setSheetTop]);

  const pullUpPan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    gesture.gestureRecognizerShouldBegin = (recognizer) => {
      if (!expandedRef.current) return false;
      const { x, y } = recognizer.translation(root.view);
      return y < 0 && Math.abs(y) > Math.abs(x) * 1.25;
    };
    gesture.onPan = (recognizer) => {
      const up = Math.max(0, -recognizer.translation(root.view).y);
      const distance = collapseDistanceRef.current;
      if (recognizer.state === GestureRecognizerState.Began) {
        clearTimeout(handoffTimerRef.current);
        handoffTimerRef.current = undefined;
        activeAnimRef.current?.stopAnimation(true);
        activeAnimRef.current = undefined;
        draggingRef.current = true;
        armed = false;
        measureMorphMetrics();
        morphActiveRef.current = true;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const p = Math.max(0, 1 - up / distance);
        applyVisualState(p);
        const nextArmed = up > COLLAPSE_DRAG_THRESHOLD;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        draggingRef.current = false;
        const vy = recognizer.velocity(root.view).y;
        const commit = recognizer.state === GestureRecognizerState.Ended
          && (up > COLLAPSE_DRAG_THRESHOLD || vy < -COLLAPSE_FLICK_VELOCITY);
        armed = false;
        animateTo(!commit, commit);
      }
    };
    return gesture;
  }, [root, measureMorphMetrics, applyVisualState, animateTo]);

  const cardHandleTap = useMemo(() => {
    const gesture = new TapGestureRecognizer();
    gesture.onTap = () => {
      if (expandedRef.current && !draggingRef.current) {
        measureMorphMetrics();
        animateTo(false, true);
      }
    };
    return gesture;
  }, [animateTo, measureMorphMetrics]);

  useEffect(() => () => {
    pullDownPan.dispose();
    pullUpPan.dispose();
    cardHandleTap.dispose();
  }, [pullDownPan, pullUpPan, cardHandleTap]);

  const sheetGestures = useMemo(() => [pullDownPan], [pullDownPan]);
  const cardPullUpGestures = useMemo(() => [pullUpPan], [pullUpPan]);
  const cardHandleGestures = useMemo(() => [cardHandleTap], [cardHandleTap]);

  useEffect(() => {
    if (warm?.ready) setReady(true);
    if (warm?.failed) setFailed(true);
    return () => warm?.lease?.release();
  }, [warm]);

  useEffect(() => {
    if (!resources) return;
    if (isSheetMode && loadedDocKeyRef.current === docKey) return;
    lastStageId.current = undefined;
    lastSentRouteKeyRef.current = key;
    hasShownInitialRouteRef.current = false;
    loadedDocKeyRef.current = docKey;
    setReady(false);
    setFailed(false);
    const startPreview = isSheetMode && !expandedRef.current;
    map.load(
      routeDocument(
        route, city, startPreview, paddingRef.current, resources.head, resources.base,
        false, initialCamera, isSheetMode,
      ),
      resources.base ?? undefined,
    );
  }, [map, resources, route, key, docKey, city, isSheetMode, initialCamera, theme]);

  const warmExpandSyncedRef = useRef(false);
  useLayoutEffect(() => {
    if (!isSheetMode || !ready) return;
    const routeChanged = lastSentRouteKeyRef.current !== key;
    if (routeChanged) {
      const animateSwap = hasShownInitialRouteRef.current && SystemPreferences.motionEnabled();
      if (hasShownInitialRouteRef.current) {
        setFollow(false);
        setUserPanned(false);
        setSelected(undefined);
        setPlace(undefined);
        setPicked(null);
      }
      mailMap(map, {
        t: 'route',
        route,
        fit: true,
        pad: expandedRef.current ? expandedPaddingRef.current : collapsedPaddingRef.current,
        animate: animateSwap,
      });
      lastSentRouteKeyRef.current = key;
      hasShownInitialRouteRef.current = true;
    } else if (!hasShownInitialRouteRef.current) {
      hasShownInitialRouteRef.current = true;
    }
    if (expandedRef.current && (routeChanged || (reuseWarmMap && !warmExpandSyncedRef.current))) {
      warmExpandSyncedRef.current = true;
      mailMap(map, { t: 'mode', expanded: true, pad: expandedPaddingRef.current, animate: false });
      mailMap(map, { t: 'poi', visible: poisRef.current });
    }
  }, [map, isSheetMode, ready, reuseWarmMap, route, key]);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    void resolveGeometry(route, (legId, coords) => {
      if (controller.signal.aborted) return;
      geometry.set(legId, coords);
      mailMap(map, { t: 'geometry', legId, coords: toGeoJson(coords), approx: false });
    }, controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, [map, ready, route, geometry]);

  useLayoutEffect(() => {
    if (!ready) return;
    const stageId = stage?.id ?? null;
    if (isSheetMode && !expanded) {
      lastStageId.current = stageId;
      return;
    }
    if (isSheetMode && lastStageId.current === stageId) return;
    const camera = lastStageId.current === undefined ? initialCamera : undefined;
    mailMap(map, {
      t: 'select',
      legId: stage?.legId ?? null,
      pad: paddingRef.current,
      focusCoords: stage?.focusCoords ? toGeoJson(stage.focusCoords) : null,
      stopRange: stage?.stopRange,
      maxZoom: stage?.focusMaxZoom,
      camera,
      preserveCamera: lastStageId.current === stageId,
    });
    lastStageId.current = stageId;
  }, [map, ready, stage, initialCamera, isSheetMode, expanded]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'poi', visible: expanded && pois });
    if (!pois || !expanded) setPlace(undefined);
  }, [map, ready, expanded, pois]);

  useEffect(() => {
    if (!ready) return;
    if (expanded) mailMap(map, { t: 'incidents', items: incidents });
  }, [map, ready, expanded, incidents]);

  useEffect(() => {
    if (ready && expanded) mailMap(map, { t: 'pois', pois: places, selectedPoiId: place?.id });
  }, [map, ready, expanded, places, place]);

  useEffect(() => {
    if (ready && expanded) mailMap(map, { t: 'user', lat: location?.lat ?? null, lon: location?.lon ?? null });
  }, [map, ready, expanded, location]);

  useEffect(() => {
    if (!ready) return;
    if (!vehicle) setFollow(false);
    mailMap(map, { t: 'vehicle', vehicle });
    if (follow && vehicle) mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: 15.6, follow: true });
  }, [map, ready, vehicle, follow]);

  const choose = useCallback((id: string | null) => {
    setFollow(false);
    setUserPanned(false);
    setSelected(undefined);
    setPlace(undefined);
    setPicked(id);
  }, []);

  const receive = useCallback((raw: string) => {
    const message = mapMessage(raw);
    if (!message) return;
    if (message.t === 'ready') setReady(true);
    if (message.t === 'tiles') setFailed(!message.ok);
    if (message.t === 'error') setFailed(true);
    if (!expandedRef.current) return;
    if (message.t === 'userDrag') {
      setFollow(false);
      setUserPanned(true);
    }
    if (message.t === 'legTap') choose(message.legId);
    if (message.t === 'viewport') setViewport(message);
    if (message.t === 'poiTap') {
      setFollow(false);
      setSelected(undefined);
      setPlace(places.find((item) => item.id === message.poiId));
    }
    if (message.t === 'stopTap') {
      setFollow(false);
      setPlace(undefined);
      setSelected(route.legs.flatMap(({ stops }) => stops).find((stop) => stop.id === message.stopId));
    }
  }, [route, choose, places]);

  const selectedNavParams = useMemo(() => {
    if (!expanded) return null;
    if (stage) {
      const idx = connection.legs.findIndex((item) => item.id === stage.legId);
      if (idx >= 0) return buildLegNavParams(connection, idx);
    }
    if (connection.legs.length === 1) {
      return buildLegNavParams(connection, 0);
    }
    return null;
  }, [connection, expanded, stage]);

  const canNavigate = Boolean(selectedNavParams && gpsState === 'ok' && isLegNearUserForNav(selectedNavParams.leg, location));
  const hasApproach = Boolean(vehicle?.approach && vehicle.approach.length > 1);

  const fitWholeRoute = useCallback(() => {
    choose(null);
    if (!stage && ready) mailMap(map, { t: 'fit', pad: paddingRef.current });
  }, [choose, map, ready, stage]);

  const mapCardElement = (
    <MapRouteCard
      connection={connection}
      stages={stages}
      stage={stage}
      city={city}
      ready={ready}
      failed={failed || resourceError}
      place={place}
      selected={selected}
      vehicle={vehicle}
      follow={follow}
      hasApproach={hasApproach}
      userPanned={userPanned}
      selectedNavParams={selectedNavParams}
      canNavigate={canNavigate}
      showHandle={isSheetMode}
      handleGestures={isSheetMode ? cardHandleGestures : undefined}
      onSelectStage={choose}
      onFitRoute={fitWholeRoute}
      onRetry={() => setRevision((value) => value + 1)}
      onClearPlace={() => setPlace(undefined)}
      onClearStop={() => setSelected(undefined)}
      onToggleFollow={() => setFollow((prev) => !prev)}
      onFitApproach={() => {
        setFollow(false);
        map.evaluate('if (typeof fitApproach === "function") fitApproach();true;');
      }}
      onNavigate={() => {
        if (selectedNavParams) nav.push('BikeNav', selectedNavParams);
      }}
    />
  );

  const controlsBottom = Math.max(insets.bottom, 12) + (stage && selectedNavParams && canNavigate ? 218 : 168);

  if (detailsSheet) {
    const sheetMinHeight = Math.max(460, Math.round(effectiveHeight - heroVisibleHeight) + 24);
    return (
      <View layout={{ flex: 1, overflow: 'hidden' }} style={{ background: scheme.surfaceContainerLowest }}>
        {/* Jedna pełnoekranowa mapa pod spodem: górna odsłonięta część pozostaje zawsze interaktywna bez przytrzymywania. */}
        <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
          <MapHost map={map} layout={{ flex: 1 }} onMessage={receive}
            isUserInteractionEnabled={canInteract} />
        </View>

        {ready && (
          <MapButtons containerRef={fsControlsRef} interactive={expanded} bottom={controlsBottom}
            send={(message) => mailMap(map, message)} onPan={() => { setFollow(false); setUserPanned(true); }}>
            <IconButton grouped icon="layers" label={s.map.togglePoiA11y} selected={pois} onPress={() => setPois(!pois)} />
          </MapButtons>
        )}

        {/* Dolny arkusz zaczyna się od insets.top i jest przesunięty przez translationY o heroRestY,
            więc górna mapa trasy jest fizycznie odsłonięta i przyjmuje pan/zoom natychmiast. */}
        <View ref={sheetWrapRef} isUserInteractionEnabled={!expanded}
          layout={{ position: 'absolute', top: insets.top, left: 0, right: 0, bottom: 0 }}
          style={{
            background: scheme.surface,
            cornerRadius: SHEET_CORNER_RADIUS,
            maskedCorners: ['topLeft', 'topRight'],
            cornerCurve: 'continuous',
            boxShadow: [SHEET_SHADOW],
          }}>
          <View isUserInteractionEnabled={false}
            layout={{ position: 'absolute', left: 0, right: 0, bottom: -420, height: 420 }}
            style={{ background: scheme.surface }} />
          {/* Uchwyt i górna karta podsumowania pełnią rolę stałego anchora podczas scrollowania listy odcinków. */}
          <View gestureRecognizers={sheetGestures} layout={{ flexShrink: 0, paddingBottom: 10 }}>
            <View layout={{ height: 28, justifyContent: 'center', alignItems: 'center' }}>
              <View layout={{ width: 42, height: 4 }}
                style={{ background: scheme.outlineVariant, cornerRadius: 2, opacity: 0.85 }} />
            </View>
            <View layout={detailsSheet.summaryFullBleed
              ? { gap: 4 }
              : { paddingLeft: insets.left + 14, paddingRight: insets.right + 14, gap: 4 }}>
              <View ref={summarySlotRef}>
                {detailsSheet.summaryCard}
              </View>
              {detailsSheet.summaryFooter}
            </View>
          </View>
          <View layout={{ height: 0.5, flexShrink: 0 }} style={{ background: scheme.outlineVariant, opacity: 0.5 }} />
          <View gestureRecognizers={sheetGestures} layout={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
            <ScrollView onScroll={handleSheetScroll} layout={{ flex: 1 }}
              showsVerticalScrollIndicator={false} contentInsetAdjustmentBehavior="never">
              <ScrollViewContent layout={{ minHeight: sheetMinHeight, paddingTop: 12, paddingBottom: detailsSheet.bottomInset + 52, gap: 12, paddingLeft: insets.left + 14, paddingRight: insets.right + 14 }}>
                {detailsSheet.children}
              </ScrollViewContent>
            </ScrollView>
          </View>
        </View>

        {/* Pływająca karta mapy morphująca bezpośrednio z górnej karty połączenia. */}
        <View ref={morphHostRef} isUserInteractionEnabled={expanded} gestureRecognizers={cardPullUpGestures}
          layout={{
            position: 'absolute',
            left: insets.left + 14,
            right: insets.right + 14,
            bottom: Math.max(insets.bottom, 12),
          }}>
          <View ref={morphBgRef} isUserInteractionEnabled={false}
            layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
            style={{
              background: scheme.surfaceContainer,
              cornerRadius: SUMMARY_CARD_RADIUS,
              cornerCurve: 'continuous',
              boxShadow: [MORPH_CARD_SHADOW],
            }} />
          <View ref={morphFromRef} isUserInteractionEnabled={false}
            layout={{ position: 'absolute', top: 0, left: 0, right: 0 }}>
            {detailsSheet.morphSummaryCard ?? detailsSheet.summaryCard}
          </View>
          <View ref={morphToRef}>
            {mapCardElement}
          </View>
        </View>

        {/* Scrim paska statusu pojawia się płynnie, gdy zaokrąglony sheet wjeżdża pod górną krawędź. */}
        {insets.top > 0 && (
          <View ref={topScrimRef} isUserInteractionEnabled={false}
            layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: insets.top }}
            style={{ background: scheme.surface }} />
        )}

        {(!ready || failed || resourceError) && !expanded && (
          <View isUserInteractionEnabled={failed || resourceError}
            layout={{ position: 'absolute', top: insets.top + 52, left: 16, right: 16,
              height: ROUTE_MAP_HERO_HEIGHT - 64, justifyContent: 'center' }}>
            {failed || resourceError
              ? <Action title={s.map.retryMap} detail={s.map.mapLoadFail} onPress={() => setRevision((value) => value + 1)} />
              : <Text textAlign="center" fontSize={13.5} color={scheme.onSurfaceVariant}>{s.map.assembling}</Text>}
          </View>
        )}

        {detailsSheet.centerChip && (
          <View ref={chipRef} isUserInteractionEnabled={false}
            layout={{
              position: 'absolute', top: insets.top + 8, left: insets.left + 64, right: insets.right + 64,
              alignItems: 'center',
            }}>
            <View layout={{ flexShrink: 1, paddingHorizontal: 12, paddingVertical: 8 }}
              style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [FLOATING_SHADOW] }}>
              <Text fontSize={12.5} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>
                {detailsSheet.centerChip}
              </Text>
            </View>
          </View>
        )}

        {/* Stały przycisk Wstecz pozostaje zawsze widoczny przy scrollu szczegółów i na pełnej mapie. */}
        <View layout={{ position: 'absolute', top: insets.top + 8, left: insets.left + 12 }}
          style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [FLOATING_SHADOW] }}>
          <IconButton grouped haptic={expanded ? 'none' : 'light'} icon="arrow-back"
            label={expanded ? s.map.backToDetails : s.map.backA11y}
            onPress={expanded ? collapseSheet : detailsSheet.onBack} />
        </View>

        {detailsSheet.bottomBar && (
          <View ref={bottomBarRef} isUserInteractionEnabled={!expanded}
            layout={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
            {detailsSheet.bottomBar}
          </View>
        )}
      </View>
    );
  }

  const mapContent = <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} />;

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surfaceContainerLowest }}>
      <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
        {sharedId ? <SharedElement id={sharedId} layout={{ flex: 1 }}>{mapContent}</SharedElement> : mapContent}
      </View>
      <View layout={{ position: 'absolute', top: insets.top + 8, left: insets.left + 12 }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [FLOATING_SHADOW] }}>
        <IconButton grouped icon="arrow-back" label={s.map.backToDetails} onPress={nav.goBack} />
      </View>
      {ready && (
        <MapButtons bottom={controlsBottom} send={(message) => mailMap(map, message)}
          onPan={() => { setFollow(false); setUserPanned(true); }}>
          <IconButton grouped icon="layers" label={s.map.togglePoiA11y} selected={pois} onPress={() => setPois(!pois)} />
        </MapButtons>
      )}
      <View ref={toolsEntrance}
        layout={{
          position: 'absolute',
          left: insets.left + 14,
          right: insets.right + 14,
          bottom: Math.max(insets.bottom, 12),
        }}
        style={{
          background: scheme.surfaceContainer,
          cornerRadius: SUMMARY_CARD_RADIUS,
          cornerCurve: 'continuous',
          boxShadow: [MORPH_CARD_SHADOW],
        }}>
        {mapCardElement}
      </View>
    </View>
  );
}

export const RouteDetailsMapLayout = memo(function RouteDetailsMapLayout({
  connection, onBack, centerChip, onScroll, bottomInset, bottomBar, summaryCard, summaryFooter, summaryFullBleed, morphSummaryCard, children,
}: {
  connection: Connection;
} & RouteDetailsSheetProps) {
  return (
    <RouteMapSurface
      connection={connection}
      detailsSheet={{ onBack, centerChip, onScroll, bottomInset, bottomBar, summaryCard, summaryFooter, summaryFullBleed, morphSummaryCard, children }}
    />
  );
});

export function LiveMap() {
  const { params } = useKilometrRoute<'LiveMap'>();
  const s = useStrings();
  const theme = useThemeSetting();
  const city = useActiveCityId();
  const notice = params?.notice;
  const focus = params?.focus;
  const center = notice ?? focus ?? getCity(city).center;
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const [map] = useState(() => new TransitMap());
  useEffect(() => () => { map.discardPreload(); }, [map]);
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [rendered, setRendered] = useState(false);
  const tileCacheRetriedRef = useRef(false);
  useEffect(() => { tileCacheRetriedRef.current = false; }, [city]);
  const [tilesAvailable, setTilesAvailable] = useState(true);
  const [failure, setFailure] = useState(false);
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [stopId, setStopId] = useState<string | null>(null);
  const [disruptionId, setDisruptionId] = useState<string | null>(notice?.id ?? null);
  const [poiId, setPoiId] = useState<number | null>(null);
  const [savedPlaces, setSavedPlaces] = useState<SavedPlace[]>([]);
  const [savedPlaceId, setSavedPlaceId] = useState<string | null>(null);
  const [droppedPin, setDroppedPin] = useState<DroppedPin | null>(null);
  const pinLookupRef = useRef(0);
  const [showStops, setShowStops] = useState(true);
  const [showPois, setShowPois] = useState(true);
  const [showDisruptions, setShowDisruptions] = useState(true);
  const [showDelays, setShowDelays] = useState(true);
  const [delayId, setDelayId] = useState<string | null>(null);
  const [delayHubs, setDelayHubs] = useState<Awaited<ReturnType<typeof fetchBackendDelayHubs>>>(null);
  const [delayTelemetryRev, setDelayTelemetryRev] = useState(0);
  const [delaySegments, setDelaySegments] = useState<LiveMapDelaySegmentItem[]>([]);
  const [disruptionGeoms, setDisruptionGeoms] = useState<
    Record<string, { coords: [number, number][]; lat: number; lon: number }>
  >({});
  const [resolvedRouteGeom, setResolvedRouteGeom] = useState<{ key: string; coords: Coord[] }>();
  const [viewport, setViewport] = useState<Viewport | undefined>();
  const pois = useViewportPois(city, showPois, viewport);
  const [news, setNews] = useState<MpkNewsItem[]>([]);
  const [schedule, setSchedule] = useState<Awaited<ReturnType<typeof loadLiveMapSchedule>>>(null);
  const [vehicles, setVehicles] = useState<TrackedVehicle[]>(() => liveTracker.snapshot());
  const [liveWaitExpired, setLiveWaitExpired] = useState(false);
  const [mode, setMode] = useState<LiveModeFilter>('all');
  const [lineFilter, setLineFilter] = useState<string | null>(null);
  const [follow, setFollow] = useState(false);
  const [boardExpanded, setBoardExpanded] = useState(false);
  const [dockOverlayOpen, setDockOverlayOpen] = useState(false);
  const [now, setNow] = useState(() => warsawNow().sec);
  const [routeStop, setRouteStop] = useState<LiveMapStopItem>();
  const [nationalRoute, setNationalRoute] = useState<{
    vehicleId: string;
    data: NonNullable<Awaited<ReturnType<typeof resolveNationalTrainVehicleRoute>>>;
  }>();
  const { resources, failed } = useMapResources(null, revision, false);
  const focused = useRef(false);

  useEffect(() => {
    function refresh() {
      if (!focused.current) return;
      setVehicles(liveTracker.snapshot());
      setNow(warsawNow().sec);
    }
    function focus() {
      if (focused.current) return;
      focused.current = true;
      liveTracker.acquire(true);
      void liveTracker.ensureFresh();
      refresh();
    }
    function blur() {
      if (!focused.current) return;
      focused.current = false;
      liveTracker.setMapViewport(null);
      liveTracker.release(true);
    }
    if (nav.isFocused()) focus();
    const unfocus = nav.addListener('focus', focus);
    const unblur = nav.addListener('blur', blur);
    const unsubscribe = liveTracker.subscribe(refresh);
    return () => { blur(); unfocus(); unblur(); unsubscribe(); };
  }, [city, nav]);

  useFocusEffect(useCallback(() => {
    if (!rendered) return;
    let active = true;
    setLiveWaitExpired(false);
    function refresh() {
      void loadLiveMapSchedule().then((value) => { if (active) setSchedule(value); }).catch(() => undefined);
    }
    refresh();
    const timer = setInterval(refresh, 120_000);
    const clock = setInterval(() => setNow(warsawNow().sec), 15_000);
    const wait = setTimeout(() => setLiveWaitExpired(true), 12_000);
    return () => { active = false; clearInterval(timer); clearInterval(clock); clearTimeout(wait); };
  }, [city, rendered]));

  const stops = useMemo(() => schedule ? buildLiveMapStops(gtfsStore, schedule.dayIndex, city) : [], [city, schedule]);
  const selectedStop = stopId ? stops.find((stop) => stop.id === stopId) ?? routeStop : undefined;
  const mapVehicles = useMemo<LiveMapVehicleItem[]>(() => vehicles
    .filter((vehicle) => matchesLiveMode(vehicle.type, mode) && (!lineFilter ||
      [vehicle.line, ...(vehicle.aliases ?? [])].some((line) => normalizeMapSearch(line) === normalizeMapSearch(lineFilter))))
    .map((vehicle) => ({
      id: vehicle.vehicleId, line: vehicle.line, mode: vehicle.type, lat: vehicle.lat, lon: vehicle.lon,
      delaySec: vehicle.delaySec, bearing: vehicle.bearing, updatedAt: vehicle.updatedAt,
      ...getLineColors(vehicle.line, vehicle.type, city),
    })), [city, lineFilter, mode, vehicles]);

  useFocusEffect(useCallback(() => {
    if (!rendered) return;
    let active = true;
    const controller = new AbortController();
    setNews([]);
    if (getCity(city).features.news) {
      void (async () => {
        const cached = await loadNewsCache(city);
        if (active && cached) setNews(cached);
        const next = await fetchCityNews(controller.signal);
        if (active) setNews(next);
      })().catch(() => undefined);
    }
    return () => { active = false; controller.abort(); };
  }, [city, rendered]));

  useFocusEffect(useCallback(() => {
    if (!rendered || !showDelays) return;
    const controller = new AbortController();
    setDelayHubs(null);
    function refresh() {
      void ensureDelayTelemetry(city, controller.signal).then(() => {
        if (!controller.signal.aborted) setDelayTelemetryRev((v) => v + 1);
      }).catch(() => undefined);
      void fetchBackendDelayHubs(city, null, controller.signal).then((value) => {
        if (!controller.signal.aborted) setDelayHubs(value);
      }).catch(() => undefined);
    }
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [city, rendered, showDelays]));

  const disruptions = useMemo(() => {
    const markers = buildLiveMapDisruptions(news, schedule ? gtfsStore : null, schedule?.dayIndex);
    if (!notice || markers.some((marker) => marker.id === notice.id)) return markers;
    const updated = news.find((item) => item.id === notice.itemId || item.disruption?.id === notice.id);
    if (!isDisruptionActiveForMap((updated ?? notice.newsItem).disruption)) return markers;
    return [notice, ...markers];
  }, [news, notice, schedule]);
  const disruption = showDisruptions ? disruptions.find((item) => item.id === disruptionId) : undefined;
  const poi = showPois ? pois.find((item) => item.id === poiId) : undefined;
  const corridors = useMemo(() => showDelays && schedule && vehicles.length
    ? buildLiveMapDelayCorridors(vehicles, gtfsStore, schedule.dayIndex, city, delayHubs)
    : [], [city, delayHubs, schedule, showDelays, vehicles]);
  const delay = showDelays ? corridors.find((item) => item.id === delayId) : undefined;
  const delayHeatmap = useMemo(() => showDelays
    ? buildHistoricalDelayHeatmapPoints(city, delayHubs)
    : [], [city, delayHubs, delayTelemetryRev, showDelays]);

  useEffect(() => {
    const targets = showDisruptions
      ? disruptions.filter((item) => item.corridorCoords.length >= 2)
      : [];
    if (!targets.length) {
      setDisruptionGeoms((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    const controller = new AbortController();
    void Promise.all(targets.map(async (item) => {
      const waypointsLatLon = item.corridorCoords.map(([lon, lat]) => [lat, lon] as [number, number]);
      const routed = await resolveRoadCorridorGeometry(waypointsLatLon, item.mode, controller.signal);
      if (!routed || routed.length < 2) return null;
      const mid = polylineMidpointLonLat(routed);
      return [item.id, { coords: routed, lat: mid.lat, lon: mid.lon }] as const;
    })).then((entries) => {
      if (controller.signal.aborted) return;
      const next: Record<string, { coords: [number, number][]; lat: number; lon: number }> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      setDisruptionGeoms(next);
    });
    return () => controller.abort();
  }, [disruptions, showDisruptions]);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all(corridors.map(async ({ id, avgDelaySec, mode, waypoints, severity }) => {
      const coords = await resolveRoadCorridorGeometry(waypoints, mode, controller.signal);
      if (!coords || coords.length < 2) return [];
      const { lat, lon } = polylineMidpointLonLat(coords);
      return [{ id, label: s.liveMap.delayBadge(Math.round(avgDelaySec / 60)), coords, severity, anchorLat: lat, anchorLon: lon }];
    })).then((rows) => { if (!controller.signal.aborted) setDelaySegments(rows.flat()); });
    return () => controller.abort();
  }, [corridors, s]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'stops', stops, selectedStopId: stopId });
  }, [map, ready, stopId, stops]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'stopsVisible', visible: showStops });
  }, [map, ready, showStops]);

  useEffect(() => {
    if (!ready) return;
    mailMap(map, {
      t: 'disruptions', visible: showDisruptions, selectedDisruptionId: disruptionId,
      disruptions: disruptions.map(({ id, shortLabel, severity, lat, lon, affectedStops, corridorCoords }) => {
        const routed = disruptionGeoms[id];
        return {
          id, label: shortLabel, severity,
          lat: routed?.lat ?? lat,
          lon: routed?.lon ?? lon,
          corridorCoords: routed?.coords ?? corridorCoords,
          stopPoints: affectedStops.map((stop) => [stop.lon, stop.lat]),
        };
      }),
    });
  }, [disruptionGeoms, disruptionId, disruptions, map, ready, showDisruptions]);

  useEffect(() => {
    if (ready && (notice || focus)) {
      const target = notice ?? focus!;
      mailMap(map, { t: 'center', lat: target.lat, lon: target.lon, zoom: focus?.zoom ?? 14.5 });
    }
  }, [focus, map, notice, ready]);

  useFocusEffect(useCallback(() => {
    let active = true;
    void FavoritesService.list().then((items) => { if (active) setSavedPlaces(items); }).catch(() => undefined);
    return () => { active = false; };
  }, [city]));

  const mapSavedPlaces = useMemo(() => toMapSavedPlaces(savedPlaces), [savedPlaces, theme]);
  const selectedSavedPlace = savedPlaceId ? savedPlaces.find((item) => item.id === savedPlaceId) : undefined;

  useEffect(() => {
    if (ready) mailMap(map, { t: 'savedPlaces', places: mapSavedPlaces, selectedPlaceId: savedPlaceId });
  }, [map, mapSavedPlaces, ready, savedPlaceId]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'pin', pin: droppedPin ? { lat: droppedPin.lat, lon: droppedPin.lon } : null });
  }, [droppedPin, map, ready]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'pois', pois, selectedPoiId: poiId, visible: showPois });
  }, [map, poiId, pois, ready, showPois]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'delaySegments', segments: delaySegments, selectedDelayId: delayId, visible: showDelays });
  }, [delayId, delaySegments, map, ready, showDelays]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'delayHeatmap', points: delayHeatmap, visible: showDelays });
  }, [delayHeatmap, map, ready, showDelays]);

  useEffect(() => {
    if (!resources) return;
    setReady(false);
    setRendered(false);
    setTilesAvailable(true);
    setFailure(false);
    map.load(liveMapDocument(center, resources.head, resources.base), resources.base ?? undefined);
  }, [center, map, resources, theme]);

  useEffect(() => {
    if (ready && rendered) mailMap(map, { t: 'vehicles', vehicles: mapVehicles, selectedId: vehicleId });
  }, [map, ready, rendered, mapVehicles, vehicleId]);

  const selected = vehicles.find((vehicle) => vehicle.vehicleId === vehicleId);
  const localRoute = useMemo(() => selected && schedule
    ? buildSelectedVehicleRoute(selected, gtfsStore, schedule.dayIndex, city, selected.bearing)
    : null, [city, schedule, selected]);
  const localRouteKey = localRoute
    ? `${localRoute.mode}:${localRoute.tripId ?? localRoute.line}:${localRoute.stops.map((st) => st.stopId).join(',')}`
    : null;
  const localRouteRef = useRef(localRoute);
  localRouteRef.current = localRoute;

  // Wyznaczamy geometrię po torach/drogach raz na stabilny zestaw przystanków,
  // aby co-kilkusekundowy tick GPS pojazdu nie resetował przebiegu na prostą kreskę.
  useEffect(() => {
    const route = localRouteRef.current;
    if (!localRouteKey || !route || route.mode === 'cable' || route.stops.length < 2) {
      return;
    }
    const memHit = getCachedLiveVehicleRouteGeometry({ mode: route.mode, stops: route.stops });
    if (memHit && memHit.length >= 2) {
      setResolvedRouteGeom((prev) => (prev?.key === localRouteKey && prev.coords === memHit ? prev : { key: localRouteKey, coords: memHit }));
      return;
    }
    const controller = new AbortController();
    void resolveLiveVehicleRouteGeometry({
      mode: route.mode,
      line: route.line,
      tripId: route.tripId,
      color: route.color,
      stops: route.stops.map((st) => ({ id: st.stopId, name: st.stopName, lat: st.lat, lon: st.lon })),
      signal: controller.signal,
    }).then((coords) => {
      if (!controller.signal.aborted && coords && coords.length >= 2) {
        setResolvedRouteGeom({ key: localRouteKey, coords });
      }
    }).catch(() => undefined);
    return () => controller.abort();
  }, [localRouteKey]);

  const railId = selected?.type === 'train' && !localRoute ? selected.vehicleId : undefined;
  const railCandidate = useRef(selected);
  railCandidate.current = selected;
  useEffect(() => {
    const vehicle = railCandidate.current;
    if (!railId || !vehicle) return;
    const controller = new AbortController();
    void resolveNationalTrainVehicleRoute(vehicle, city, warsawNow().sec, controller.signal).then((data) => {
      if (data && !controller.signal.aborted) setNationalRoute({ vehicleId: railId, data });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [city, railId]);
  const national = nationalRoute?.vehicleId === vehicleId ? nationalRoute?.data : undefined;
  const localResolvedCoords = localRoute
    ? (resolvedRouteGeom?.key === localRouteKey
        ? resolvedRouteGeom.coords
        : getCachedLiveVehicleRouteGeometry({ mode: localRoute.mode, stops: localRoute.stops }))
    : null;
  const vehicleRoute = useMemo(() => {
    if (localRoute) {
      return {
        ...localRoute,
        coords: localResolvedCoords ?? localRoute.coords,
        approx: localRoute.mode !== 'cable' && !localResolvedCoords,
      };
    }
    if (national?.route) {
      return { ...national.route, approx: false };
    }
    return undefined;
  }, [localResolvedCoords, localRoute, national]);
  const localUpcoming = useMemo(() => selected && schedule ? getVehicleUpcomingBoard(selected, gtfsStore, now) : [],
    [selected, schedule, now]);
  const upcoming = localUpcoming.length > 0 ? localUpcoming : national?.upcoming ?? [];
  const departures = useMemo(() => selectedStop && schedule ? getStopDepartureBoard(
    selectedStop.id, gtfsStore, schedule.dayIndex, schedule.offsets, vehicles,
    liveTracker.getTripDelays(), now, city, 20,
    liveTracker.getRoutingSnapshot(schedule.dayIndex, schedule.offsets),
  ) : [], [city, now, schedule, selectedStop, vehicles]);
  const stopDisruptions = useMemo(() => selectedStop && news.length
    ? matchDisruptionsToStop(news, {
        stop_id: selectedStop.id,
        stop_name: selectedStop.name,
        stop_code: selectedStop.code,
      })
    : [], [news, selectedStop]);
  const boarded = useMemo(() => selected && schedule ? buildBoardedOriginFromVehicle(selected, gtfsStore) : null,
    [selected, schedule]);
  const matchedTrip = selected?.matchedTripId ? gtfsStore.trips.get(selected.matchedTripId) : undefined;
  const selectedDirection = boarded?.direction ?? matchedTrip?.trip_headsign;
  const selectedStanding = useMemo(() => selected
    ? classifyLiveVehicleStanding(selected, schedule ? gtfsStore : null, now, selectedDirection)
    : undefined, [now, schedule, selected, selectedDirection]);
  const stopVehicleStandings = useMemo(() => {
    const out = new Map<string, LiveVehicleStanding>();
    if (!departures.length) return out;
    const byId = new Map(vehicles.map((item) => [item.vehicleId, item]));
    const storeRef = schedule ? gtfsStore : null;
    for (const dep of departures) {
      if (!dep.vehicleId || out.has(dep.vehicleId)) continue;
      const veh = byId.get(dep.vehicleId);
      if (!veh) continue;
      const standing = classifyLiveVehicleStanding(veh, storeRef, now, dep.headsign);
      if (standing.kind !== 'moving') out.set(dep.vehicleId, standing);
    }
    return out;
  }, [departures, now, schedule, vehicles]);
  const position = selected ? getCurrentLocationSnapshot().location : null;
  const vehicleDistance = position && selected
    ? Math.round(distanceMeters(position.lat, position.lon, selected.lat, selected.lon)) : undefined;
  const boardSize = {
    expanded: boardExpanded,
    onToggle: () => setBoardExpanded((value) => !value),
    windowHeight: ready ? map.getFrame().height || 800 : 800,
    bottomInset: insets.bottom,
  };
  const departureBoardOpen = Boolean(selected || selectedStop);
  const rowCount = selected ? upcoming.length : selectedStop ? departures.length : 0;
  const bodyHeight = rowCount ? liveBoardListHeight(rowCount, !!selected, boardExpanded, boardSize.windowHeight) + 8
    : 48;
  const noticeHeight = selectedStop ? Math.min(stopDisruptions.length, 2) * 62 : 0;
  const boardHeight = departureBoardOpen
    ? 92 + bodyHeight + noticeHeight + (selected ? 88 : 66) + Math.max(insets.bottom, 14) : 0;
  const overlayCardHeight = !departureBoardOpen && (disruption || delay || poi || selectedSavedPlace || droppedPin)
    ? (delay?.topLines.length || disruption?.lines.length ? 168 : 132) + insets.bottom
    : 0;
  const dockActive = !departureBoardOpen && !poi && !selectedSavedPlace && !droppedPin && !disruption && !delay;
  const dockHeight = dockActive ? 112 + Math.max(insets.bottom, 12) : 0;

  function planToPlace(place: Suggestion) {
    nav.popTo('Planner', { selection: { field: 'to', place } });
  }

  useEffect(() => {
    if (ready) mailMap(map, { t: 'pad', bottom: boardHeight || overlayCardHeight || dockHeight || insets.bottom });
  }, [boardHeight, dockHeight, insets.bottom, map, overlayCardHeight, ready]);

  const clearSelection = useCallback(() => {
    setVehicleId(null);
    setStopId(null);
    setDisruptionId(null);
    setPoiId(null);
    setSavedPlaceId(null);
    setDroppedPin(null);
    pinLookupRef.current += 1;
    setDelayId(null);
    setRouteStop(undefined);
    setFollow(false);
    setBoardExpanded(false);
    setNationalRoute(undefined);
  }, []);

  const hasSelection = !!(
    vehicleId ||
    stopId ||
    (disruption && disruption.id !== notice?.id) ||
    poiId !== null ||
    savedPlaceId ||
    droppedPin ||
    delayId
  );
  useEffect(() => {
    if (!hasSelection) return;
    nav.setOptions({ onAndroidBackPress: clearSelection });
    return () => nav.setOptions({ onAndroidBackPress: undefined });
  }, [clearSelection, hasSelection, nav]);

  function selectVehicle(id: string) {
    const vehicle = vehicles.find((item) => item.vehicleId === id);
    if (!vehicle) return;
    clearSelection();
    setVehicleId(id);
    mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: Math.max(viewport?.zoom ?? 14.5, 14.5) });
  }

  function selectStop(id: string) {
    let stop = stops.find((item) => item.id === id);
    const routeItem = vehicleRoute?.stops.find((item) => item.stopId === id);
    const gtfsStop = gtfsStore.stops.get(id);
    const stopMode = selected?.type ?? 'bus';
    if (!stop && routeItem) {
      stop = {
        id, name: routeItem.stopName, code: gtfsStop?.stop_code, lat: routeItem.lat, lon: routeItem.lon,
        mode: stopMode, ...getLineColors(selected?.line ?? '', stopMode, city),
      };
    } else if (!stop && gtfsStop) {
      stop = {
        id, name: gtfsStop.stop_name, code: gtfsStop.stop_code, lat: gtfsStop.stop_lat, lon: gtfsStop.stop_lon,
        mode: stopMode, ...getLineColors(selected?.line ?? '', stopMode, city),
      };
    }
    if (!stop) return;
    clearSelection();
    setStopId(id);
    setRouteStop(stop);
    mailMap(map, { t: 'center', lat: stop.lat, lon: stop.lon, zoom: Math.max(viewport?.zoom ?? 16, 16) });
  }

  function receive(raw: string) {
    try {
      const data = JSON.parse(raw) as LiveMapOutMessage;
      if (data.t === 'ready') setReady(true);
      if (data.t === 'rendered') setRendered(true);
      if (data.t === 'tileCacheExpired') {
        if (!tileCacheRetriedRef.current) {
          tileCacheRetriedRef.current = true;
          invalidateOnlineVectorSource();
          void prefetchOnlineVectorSource(MAP_SOURCE_URL, true)
            .finally(() => setRevision((value) => value + 1));
        }
        return;
      }
      if (data.t === 'tiles') setTilesAvailable(data.ok);
      if (data.t === 'error') setFailure(true);
      if (data.t === 'userDrag') setFollow(false);
      if (data.t === 'select') selectVehicle(data.vehicleId);
      if (data.t === 'selectStop') selectStop(data.stopId);
      if (data.t === 'clearSelect') clearSelection();
      if (data.t === 'selectDisruption') { clearSelection(); setDisruptionId(data.disruptionId); }
      if (data.t === 'selectPoi') { clearSelection(); setPoiId(data.poiId); }
      if (data.t === 'selectSavedPlace') {
        const hit = savedPlaces.find((item) => item.id === data.placeId);
        if (hit) {
          haptic('selection');
          clearSelection();
          setSavedPlaceId(hit.id);
          mailMap(map, { t: 'pad', bottom: 200 });
          mailMap(map, { t: 'center', lat: hit.lat, lon: hit.lon, zoom: Math.max(viewport?.zoom ?? 15.5, 15.5) });
        }
      }
      if (data.t === 'dropPin') {
        haptic(data.longPress ? 'medium' : 'selection');
        clearSelection();
        const nearest = gtfsStore.isLoaded ? gtfsStore.findNearestStops(data.lat, data.lon, 250, 1)[0] : undefined;
        const initialTitle = nearest
          ? s.liveMap.droppedPinNear(formatStopTitle(nearest.stop.stop_name))
          : s.liveMap.droppedPinTitle;
        const coordsLabel = formatPinCoords(data.lat, data.lon);
        const token = ++pinLookupRef.current;
        setDroppedPin({ lat: data.lat, lon: data.lon, title: initialTitle, subtitle: coordsLabel, resolving: true });
        mailMap(map, { t: 'pad', bottom: 200 });
        mailMap(map, { t: 'center', lat: data.lat, lon: data.lon, zoom: Math.max(viewport?.zoom ?? 15.5, 15.5) });
        void reverseNominatimDirect(data.lat, data.lon).then((rev) => {
          if (pinLookupRef.current !== token) return;
          if (rev) {
            setDroppedPin((prev) => prev ? { ...prev, title: rev.title, subtitle: rev.address || coordsLabel, resolving: false } : null);
          } else {
            setDroppedPin((prev) => prev ? { ...prev, resolving: false } : null);
          }
        }).catch(() => {
          if (pinLookupRef.current === token) setDroppedPin((prev) => prev ? { ...prev, resolving: false } : null);
        });
      }
      if (data.t === 'selectDelay') { clearSelection(); setDelayId(data.delayId); }
      if (data.t === 'viewport' && Array.isArray(data.bbox) && data.bbox.length === 4 &&
        data.bbox.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))) {
        if (focused.current) liveTracker.setMapViewport(data.bbox);
        if (typeof data.zoom === 'number' && Number.isFinite(data.zoom)) {
          setViewport({ bbox: data.bbox, zoom: data.zoom });
        }
      }
    } catch { }
  }

  useEffect(() => {
    if (ready && follow && selected) mailMap(map, { t: 'center', lat: selected.lat, lon: selected.lon });
  }, [follow, map, ready, selected]);

  const filterLine = useCallback((line: string) => {
    clearSelection();
    setMode('all');
    setLineFilter(line);
    const key = normalizeMapSearch(line);
    const vehicle = vehicles.find((item) => [item.line, ...(item.aliases ?? [])]
      .some((name) => normalizeMapSearch(name) === key));
    if (vehicle) mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: 14.5 });
  }, [clearSelection, map, vehicles]);

  useEffect(() => {
    if (!ready) return;
    if (!vehicleRoute) {
      mailMap(map, { t: 'selectedRoute', route: null });
      return;
    }
    const nextIdx = vehicleRoute.stops.findIndex((st) => st.isNext);
    const progressHint =
      nextIdx >= 0 && vehicleRoute.stops.length > 1
        ? nextIdx / (vehicleRoute.stops.length - 1)
        : undefined;
    const split =
      !vehicleRoute.approx && selected
        ? splitPolylineAtPoint(vehicleRoute.coords, selected.lat, selected.lon, progressHint)
        : { passed: [] as Coord[], upcoming: vehicleRoute.coords };
    mailMap(map, {
      t: 'selectedRoute',
      route: {
        color: vehicleRoute.color,
        coords: split.upcoming,
        passedCoords: split.passed,
        approx: vehicleRoute.approx,
        stops: vehicleRoute.stops.map(({ stopId: id, stopName: name, lat, lon, passed, isNext }) => ({
          id, name, lat, lon, passed, isNext,
        })),
      },
    });
  }, [map, ready, selected, vehicleRoute]);

  return (
    <View layout={{ flex: 1 }} style={{ background: MAP_COLORS.land }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} />
      {!rendered && !failure && !failed && (
        <MapLoadingBackdrop topInset={insets.top + 56} />
      )}
      {ready && dockActive && !dockOverlayOpen && (
        <MapButtons bottom={dockHeight + 12}
          send={(message) => mailMap(map, message)} onPan={() => setFollow(false)}>
          {selected && <IconButton grouped icon="center-focus-strong" label={s.liveMap.followVehicleA11y} selected={follow}
            onPress={() => setFollow(!follow)} />}
          {selected && vehicleRoute && <IconButton grouped icon="route" label={s.liveMap.fitRouteA11y}
            onPress={() => { setFollow(false); mailMap(map, { t: 'fitRoute' }); }} />}
        </MapButtons>
      )}
      {ready && departureBoardOpen && (
        <MapButtons bottom={boardHeight + 14}
          send={(message) => mailMap(map, message)} onPan={() => setFollow(false)}>
          {selected && <IconButton grouped icon="center-focus-strong" label={s.liveMap.followVehicleA11y} selected={follow}
            onPress={() => setFollow(!follow)} />}
          {selected && vehicleRoute && <IconButton grouped icon="route" label={s.liveMap.fitRouteA11y}
            onPress={() => { setFollow(false); mailMap(map, { t: 'fitRoute' }); }} />}
        </MapButtons>
      )}
      {/* Na pełnej mapie u góry zostaje tylko stały przycisk Wstecz; sterowanie żyje na dole pod kciukiem. */}
      <View layout={{ position: 'absolute', top: insets.top + 8, left: insets.left + 12 }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [FLOATING_SHADOW] }}>
        <IconButton grouped icon="arrow-back" label={s.liveMap.backA11y} onPress={nav.goBack} />
      </View>
      {(failed || failure) && (
        <View layout={{ position: 'absolute', top: insets.top + 60, left: insets.left + 14, right: insets.right + 14,
          padding: 12, gap: 8, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.map.mapLoadFail}</Text>
          <Button variant="tonal" icon="refresh" title={s.map.retryMap} onPress={() => setRevision((value) => value + 1)} />
        </View>
      )}
      {dockActive && (
        <View layout={{ position: 'absolute', bottom: Math.max(insets.bottom, 12), left: insets.left + 14, right: insets.right + 14 }}>
          <LiveMapBottomDock
            cityId={city}
            vehicles={vehicles}
            visibleCount={mapVehicles.length}
            stops={stops}
            mode={mode}
            line={lineFilter}
            selectedVehicleId={vehicleId}
            now={now}
            scheduleLoaded={Boolean(schedule)}
            windowHeight={boardSize.windowHeight}
            waiting={getCity(city).features.live && !liveWaitExpired && !vehicles.length}
            offline={!tilesAvailable}
            onMode={(value) => { clearSelection(); setMode(value); setLineFilter(null); }}
            onLine={filterLine}
            onVehicle={selectVehicle}
            onStop={selectStop}
            onOverlayChange={setDockOverlayOpen}
            layers={[
              { icon: 'directions-bus', title: s.liveMap.filterStops, active: showStops, toggle: () => setShowStops(!showStops) },
              { icon: 'place', title: s.liveMap.filterPois, active: showPois, toggle: () => setShowPois(!showPois) },
              { icon: 'traffic', title: s.liveMap.filterDelays, active: showDelays,
                count: corridors.length > 0 ? corridors.length : undefined,
                toggle: () => setShowDelays(!showDelays) },
              ...(getCity(city).features.news ? [{ icon: 'warning' as const, title: s.liveMap.filterDisruptions,
                active: showDisruptions,
                count: disruptions.length > 0 ? disruptions.length : undefined,
                toggle: () => setShowDisruptions(!showDisruptions) }] : []),
            ]}
          />
        </View>
      )}
      <View layout={{ position: 'absolute', bottom: insets.bottom + 14, left: insets.left + 12, right: insets.right + 12, gap: 8 }}>
        {disruption && (() => {
          const urgent = disruption.isEmergency || disruption.severity === 'blocking' || disruption.severity === 'major';
          const iconBg = urgent ? scheme.warningContainer : scheme.secondaryContainer;
          const iconFg = urgent ? scheme.onWarningContainer : scheme.onSecondaryContainer;
          const corridorLine = disruption.fromStop && disruption.toStop
            ? s.liveMap.disruptionCorridor(formatStopTitle(disruption.fromStop), formatStopTitle(disruption.toStop))
            : disruption.corridorLabel;
          return (
            <View layout={{ padding: 14, gap: 10 }} style={{
              background: scheme.surfaceContainerLow,
              cornerRadius: 24,
              cornerCurve: 'continuous',
              boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
            }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <View layout={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                  style={{ background: iconBg, cornerRadius: 14 }}>
                  <Icon name={urgent ? 'warning' : 'info'} size={20} color={iconFg} />
                </View>
                <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface} numberOfLines={2}>
                    {disruption.headline}
                  </Text>
                  {!!corridorLine && (
                    <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant} numberOfLines={1}>
                      {corridorLine}
                    </Text>
                  )}
                </View>
                <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                  <IconButton grouped icon="close" label={s.liveMap.closeSheetA11y} onPress={() => setDisruptionId(null)} />
                </View>
              </View>
              {disruption.lines.length > 0 && (
                <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  {disruption.lines.slice(0, 6).map((line) => (
                    <Pressable key={line} label={line} haptic="selection" onPress={() => filterLine(line)}>
                      <RouteLineBadge leg={{ mode: inferTransitMode(undefined, line, city), line }} cityId={city} compact />
                    </Pressable>
                  ))}
                  {disruption.lines.length > 6 && (
                    <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                      {`+${disruption.lines.length - 6}`}
                    </Text>
                  )}
                </View>
              )}
              {!!disruption.replacementLine && (
                <Text fontSize={type.bodySmall.fontSize} fontWeight="semibold" color={scheme.primary} numberOfLines={1}>
                  {s.liveMap.disruptionReplacement(disruption.replacementLine)}
                </Text>
              )}
              <Button variant="tonal" icon="article" title={s.liveMap.disruptionOpenArticleCta} onPress={() => {
                if (disruption.id === notice?.id) nav.goBack();
                else nav.push('Article', { item: disruption.newsItem, fromMap: true });
              }} />
            </View>
          );
        })()}
        {delay && (() => {
          const avgMin = Math.round(delay.avgDelaySec / 60);
          const typicalMin =
            delay.typicalDelaySec != null && delay.typicalDelaySec >= 60
              ? Math.round(delay.typicalDelaySec / 60)
              : null;
          const deltaSec =
            delay.deltaVsTypicalSec ??
            (delay.typicalDelaySec != null ? delay.avgDelaySec - delay.typicalDelaySec : null);
          const comparison =
            typicalMin != null
              ? deltaSec != null && deltaSec >= 120
                ? s.liveMap.delayVsTypicalHigher(Math.round(deltaSec / 60))
                : deltaSec != null && deltaSec <= -120
                  ? s.liveMap.delayVsTypicalLower(Math.round(-deltaSec / 60))
                  : s.liveMap.delayTypicalInline(typicalMin)
              : null;
          const severityLabel =
            delay.severity === 'severe'
              ? s.liveMap.delaySeveritySevere
              : delay.severity === 'heavy'
                ? s.liveMap.delaySeverityHeavy
                : s.liveMap.delaySeverityModerate;
          const sevBg = delay.severity === 'severe' ? scheme.errorContainer : scheme.warningContainer;
          const sevFg = delay.severity === 'severe' ? scheme.onErrorContainer : scheme.onWarningContainer;
          const summary = [
            s.liveMap.delayAvgNow(avgMin),
            comparison,
            s.liveMap.delayVehiclesAffected(delay.delayedCount, delay.vehicleCount),
          ].filter(Boolean).join(' · ');
          const badgeMode = delay.mode === 'rail' ? 'train' : delay.mode;
          return (
            <View layout={{ padding: 14, gap: 10 }} style={{
              background: scheme.surfaceContainerLow,
              cornerRadius: 24,
              cornerCurve: 'continuous',
              boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
            }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <View layout={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                  style={{ background: sevBg, cornerRadius: 14 }}>
                  <Icon name="traffic" size={20} color={sevFg} />
                </View>
                <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
                  <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Text layout={{ flexShrink: 1, minWidth: 0 }} fontSize={type.titleSmall.fontSize} fontWeight="bold"
                      color={scheme.onSurface} numberOfLines={1}>
                      {formatStopTitle(delay.title)}
                    </Text>
                    <View layout={{ paddingHorizontal: 8, paddingVertical: 2, flexShrink: 0 }}
                      style={{ background: sevBg, cornerRadius: shape.full }}>
                      <Text fontSize={11} fontWeight="bold" color={sevFg}>{severityLabel}</Text>
                    </View>
                  </View>
                  <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant} numberOfLines={2}>
                    {summary}
                  </Text>
                </View>
                <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                  <IconButton grouped icon="close" label={s.liveMap.closeSheetA11y} onPress={() => setDelayId(null)} />
                </View>
              </View>
              {delay.topLines.length > 0 && (
                <View layout={{ gap: 6 }}>
                  <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>
                    {s.liveMap.delayTapLineHint}
                  </Text>
                  <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {delay.topLines.slice(0, 6).map((line) => (
                      <Pressable key={line} label={line} haptic="selection" onPress={() => filterLine(line)}>
                        <RouteLineBadge leg={{ mode: badgeMode, line }} cityId={city} compact />
                      </Pressable>
                    ))}
                  </View>
                </View>
              )}
            </View>
          );
        })()}
        {poi && (
          <LivePointCard
            icon="place"
            iconBg={scheme.primaryContainer}
            iconFg={scheme.onPrimaryContainer}
            title={poi.name}
            subtitle={poi.address || undefined}
            onClose={() => setPoiId(null)}
            onNavigate={() => {
              planToPlace({
                id: `poi:${poi.id}`, title: poi.name, address: poi.address, lat: poi.lat, lon: poi.lon, kind: 'place',
              });
            }}
          />
        )}
        {selectedSavedPlace && (
          <LivePointCard
            icon={placeIcon(selectedSavedPlace.icon)}
            iconBg={savedPlaceMarkerColors(selectedSavedPlace.icon).containerBg}
            iconFg={savedPlaceMarkerColors(selectedSavedPlace.icon).containerFg}
            title={selectedSavedPlace.name}
            subtitle={selectedSavedPlace.address || undefined}
            onClose={() => setSavedPlaceId(null)}
            onNavigate={() => {
              planToPlace({
                id: selectedSavedPlace.placeId || `saved:${selectedSavedPlace.id}`,
                title: selectedSavedPlace.name,
                address: selectedSavedPlace.address,
                lat: selectedSavedPlace.lat,
                lon: selectedSavedPlace.lon,
                kind: 'place',
              });
            }}
          />
        )}
        {droppedPin && (
          <LivePointCard
            icon="place"
            iconBg={scheme.errorContainer}
            iconFg={scheme.onErrorContainer}
            title={droppedPin.title}
            subtitle={droppedPin.subtitle}
            onClose={() => { pinLookupRef.current += 1; setDroppedPin(null); }}
            onNavigate={() => {
              planToPlace({
                id: `pin:${droppedPin.lat.toFixed(5)},${droppedPin.lon.toFixed(5)}`,
                title: droppedPin.title,
                address: droppedPin.subtitle,
                lat: droppedPin.lat,
                lon: droppedPin.lon,
                kind: 'place',
              });
            }}
          />
        )}
      </View>
      {departureBoardOpen && <View layout={{ position: 'absolute', bottom: 0, left: 0, right: 0 }}>
        {selectedStop && (
          <LiveStopBoard key={selectedStop.id} stop={selectedStop} departures={departures} scheduleAvailable={!!schedule}
            now={now} onVehicle={selectVehicle} onClose={clearSelection} size={boardSize} cityId={city}
            stopDisruptions={stopDisruptions}
            vehicleStandings={stopVehicleStandings}
            onOpenDisruption={(item) => nav.push('Article', { item, fromMap: true })}
            onPlan={() => planToPlace({
              id: `stop-${selectedStop.id}`, title: selectedStop.name, address: '', kind: 'stop',
              lat: selectedStop.lat, lon: selectedStop.lon,
            })} />
        )}
        {selected && (
          <LiveVehicleBoard key={selected.vehicleId} vehicle={selected} direction={selectedDirection}
            standing={selectedStanding}
            nextStops={upcoming} now={now} onStop={selectStop} onClose={clearSelection}
            size={boardSize} distance={vehicleDistance} cityId={city}
            onTimetable={() => nav.push('Line', { routeId: matchedTrip?.route_id ?? '', line: selected.line,
              vehicle: { mode: selected.type, tripId: national?.route.tripId ?? selected.matchedTripId,
                direction: selectedDirection } })}
            onBoard={boarded ? () => {
              setPendingBoardedOrigin({ origin: boarded, target: params?.returnTo ?? 'home', openDestination: !params?.returnTo });
              nav.goBack();
            } : undefined} />
        )}
      </View>}
    </View>
  );
}

function mapCoord(lat: number | null | undefined, lon: number | null | undefined): Coord | null {
  return lat == null || lon == null || !Number.isFinite(lat) || !Number.isFinite(lon) ? null : [lat, lon];
}

export function Guide() {
  const s = useStrings();
  const theme = useThemeSetting();
  const guideNav = useKilometrNavigation();
  const { params } = useKilometrRoute<'Guide'>();
  const { trip } = useTrackedTrip();
  const tracked = trip?.id === params.connection.id ? trip : null;
  const connection = tracked?.connection ?? params.connection;
  const [map] = useState(() => new TransitMap());
  useEffect(() => () => { map.discardPreload(); }, [map]);
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [focused, setFocused] = useState(false);
  const [vehicles, setVehicles] = useState<VehiclePosition[]>([]);
  const [now, setNow] = useState(Date.now);
  const [reference] = useState(() => new Date());
  const [boarded, setBoarded] = useState<number>();
  const [completed, setCompleted] = useState<number>();
  const previous = useRef<NavigationTarget | null>(null);
  const [walkStart, setWalkStart] = useState<Coord | null>(null);
  const [walkPath, setWalkPath] = useState<{ to: string; coords: Coord[] }>();
  const insets = useSafeAreaInsets();
  const { location, state } = useCurrentLocation(focused, true);
  const city = useActiveCityId();
  const route = useMemo(() => buildMapRoute(connection), [connection]);
  const startingStop = route.legs[0]?.stops[0];
  const centerLat = startingStop?.lat;
  const centerLon = startingStop?.lon;
  const { resources, failed: resourceError } = useMapResources(route, revision);
  const timeline = computeLegTimeline(connection, reference);
  const departure = tracked?.plannedDepartureMs
    ?? (timeline.find(({ leg }) => leg.mode !== 'walk') ?? timeline[0])?.departMs ?? now;
  const target = navigationTarget(connection, departure, now, {
    location, vehicles, previous: previous.current, transfer: tracked?.transfer,
    boardedLegIndex: boarded, completedLegIndex: completed,
  });
  const riding = target?.phase === 'riding';
  const arrived = target?.phase === 'arrived';
  const stop = target ? target.end ? mapCoord(target.leg.toLat, target.leg.toLon)
    : mapCoord(target.leg.fromLat, target.leg.fromLon) : null;
  const stopLat = stop?.[0];
  const stopLon = stop?.[1];
  const stopKey = `${stopLat}:${stopLon}`;
  const wheelchairMode = connection.legs.some((leg) => leg.wheelchairPath);
  const targetCity = target?.leg.cityId ?? city;

  useFocusEffect(useCallback(() => {
    setFocused(true);
    setNow(Date.now());
    liveTracker.acquire();
    const refresh = () => setVehicles(liveTracker.snapshot());
    refresh();
    const unsubscribe = liveTracker.subscribe(refresh);
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => {
      setFocused(false);
      clearInterval(timer);
      unsubscribe();
      liveTracker.release();
    };
  }, []));

  useEffect(() => { previous.current = target; }, [target]);

  useEffect(() => {
    if (!resources) return;
    setReady(false);
    setFailed(false);
    map.load(buildNavMapDocument({
      mapLibreHead: resources.head, offlineBase: resources.base,
      center: centerLat == null || centerLon == null ? null : [centerLon, centerLat],
    }), resources.base ?? undefined);
  }, [centerLat, centerLon, map, resources, theme]);

  useEffect(() => {
    if (!location) return;
    if (!walkStart || distanceMeters(...walkStart, location.lat, location.lon) > 40) {
      setWalkStart([location.lat, location.lon]);
    }
  }, [location, walkStart]);

  useEffect(() => {
    if (!focused || riding || arrived || !walkStart || stopLat == null || stopLon == null) return;
    const controller = new AbortController();
    const points: Coord[] = [walkStart, [stopLat, stopLon]];
    const path = wheelchairMode
      ? routeWheelchairLocal(points, targetCity, controller.signal).then((result) => result.coords)
      : routeFootLocal(points, controller.signal);
    void path.then((coords) => {
      if (!controller.signal.aborted) setWalkPath(coords ? { to: stopKey, coords } : undefined);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [arrived, focused, riding, stopKey, stopLat, stopLon, targetCity, walkStart, wheelchairMode]);

  const ride = target && riding ? rideNavigation(target, now, vehicles, location) : null;
  useEffect(() => {
    if (!ready || !target) return;
    const colors = getLineColors(target.leg.line ?? '', target.leg.mode, city);
    map.evaluate(`window.__navRoute(${JSON.stringify({
      id: `${target.leg.id}:${target.phase}`, stop, riding,
      path: ride?.remainingPath ?? (walkPath?.to === stopKey ? walkPath.coords : []),
      traveled: ride?.traveledPath,
      stops: ride?.stops,
      accent: riding ? colors.bg : scheme.primary,
      badgeBackground: colors.bg,
      badgeForeground: colors.fg,
      label: target.leg.line,
    })});`);
    map.evaluate(`window.__navCamera(${JSON.stringify({
      user: location ? [location.lat, location.lon] : null,
      userHeading: location?.heading,
      vehicle: ride?.position,
      heading: ride?.heading ?? location?.heading,
    })});`);
  }, [city, location, map, ready, ride, riding, stop, stopKey, target, walkPath]);

  const stopName = formatStopTitle((target?.end ? target.leg.toStop : target?.leg.fromStop) ?? '');
  const title = arrived ? s.notification.arrivedTitle
    : riding ? s.compass.alightAt(stopName) : s.compass.boardAt(stopName);
  const distance = location && stop ? Math.round(distanceMeters(location.lat, location.lon, ...stop)) : null;

  function receive(raw: string) {
    try {
      const message = JSON.parse(raw);
      if (message.t === 'ready') setReady(true);
      if (message.t === 'tiles' && message.state === 'error') setFailed(true);
    } catch { }
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} />
      <View layout={{ position: 'absolute', top: insets.top + 10, left: 12 }}
        style={{
          background: scheme.surfaceContainerHigh,
          cornerRadius: 24,
          boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 12, color: '#00000055' }],
        }}>
        <IconButton grouped icon="chevron-left" label={s.map.backA11y} onPress={guideNav.goBack} />
      </View>
      <View layout={{ position: 'absolute', bottom: Math.max(insets.bottom, 12), left: 12, right: 12, gap: 10, padding: 16 }}
        style={{
          background: scheme.surfaceContainerLow,
          cornerRadius: 28,
          cornerCurve: 'continuous',
          boxShadow: [{ offsetX: 0, offsetY: -4, blurRadius: 22, color: '#00000066' }],
        }}>
        {target && <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{title}</Text>}
        {ride?.nextStop && <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{`${s.compass.nextStop} · ${formatStopTitle(ride.nextStop)}`}</Text>}
        {!riding && !arrived && distance != null && (
          <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{`${s.compass.distanceText(distance)} · ${s.compass.straight}`}</Text>
        )}
        {state === 'denied' && <Button variant="tonal" title={s.compass.openSettingsA11y} onPress={() => { void Linking.openSettings(); }} />}
        {(failed || resourceError) && <Button variant="tonal" icon="refresh" title={s.compass.mapRetry}
          onPress={() => setRevision((value) => value + 1)} />}
        {ready && (
          <View layout={{ flexDirection: 'row', gap: 8 }}>
            <View layout={{ flex: 1 }}>
              <Button variant="outlined" icon="my-location" title={s.compass.recenter}
                onPress={() => map.evaluate("window.__navControl('follow')")} />
            </View>
            {!riding && (
              <View layout={{ flex: 1 }}>
                <Button variant="outlined" icon="explore" title={s.compass.northUp}
                  onPress={() => map.evaluate("window.__navControl('north')")} />
              </View>
            )}
          </View>
        )}
        {target && (target.phase === 'approach' || target.phase === 'waiting' || target.phase === 'transfer')
          && <Button variant="filled" icon="directions-bus" title={s.compass.boarded} onPress={() => setBoarded(target.legIndex)} />}
        {target && riding && <Button variant="filled" icon="flag" title={s.compass.alighted}
          onPress={() => { setCompleted(target.legIndex); setBoarded(undefined); }} />}
      </View>
    </View>
  );
}

/**
 * Ekran główny połączony z jedną instancją mapy live (tryb peek i pełny ekran).
 * Unika przeładowania WebView i ogranicza polling oraz warstwy w trybie podglądu.
 */
export const HomeLiveMapSurface = memo(function HomeLiveMapSurface({
  userLocation,
  savedPlaces,
  departureStopIds,
  onPickDepartureStop,
  paused = false,
  header,
  bottomBar,
  extraBottom = 0,
  onSelectDestination,
  onSelectOrigin,
  onBoardedVehicle,
  children,
}: {
  userLocation?: { lat: number; lon: number };
  savedPlaces: SavedPlace[];
  departureStopIds?: string[];
  onPickDepartureStop?: (stopId: string) => void;
  paused?: boolean;
  header: ReactNode;
  bottomBar?: ReactNode;
  extraBottom?: number;
  onSelectDestination: (place: Suggestion) => void;
  onSelectOrigin?: (place: Suggestion) => void;
  onBoardedVehicle: (origin: BoardedTripOrigin) => void;
  children: ReactNode;
}) {
  const s = useStrings();
  const theme = useThemeSetting();
  const city = useActiveCityId();
  const cityCenter = getCity(city).center;
  const insets = useSafeAreaInsets();
  const nav = useKilometrNavigation();
  const root = useRootContext();
  const subscribeSize = useCallback((update: () => void) => root.addOnSizeChangedListener(update).remove, [root]);
  const windowHeight = useSyncExternalStore(subscribeSize, () => root.view.getFrame().height);
  const effectiveHeight = windowHeight > 0 ? windowHeight : 820;
  // ~38% widocznej mapy na górze (łącznie z paskiem statusu i pływającym top barem).
  const peekMapHeight = Math.max(240, Math.round(effectiveHeight * 0.38));
  const peekTopPad = insets.top + 54;
  const peekBottomPad = Math.max(260, effectiveHeight - peekMapHeight);
  const peekY = Math.max(150, peekMapHeight - insets.top);
  const dockHeight = 132;
  const fullBottomOffset = Math.max(insets.bottom, 12);
  const fullY = Math.max(peekY + 180, effectiveHeight - insets.top - fullBottomOffset - dockHeight);
  const peekYRef = useRef(peekY);
  peekYRef.current = peekY;
  const fullYRef = useRef(fullY);
  fullYRef.current = fullY;

  type SheetDetent = 'top' | 'peek' | 'full';
  const [detent, setDetent] = useState<SheetDetent>('peek');
  const detentRef = useRef<SheetDetent>('peek');
  detentRef.current = detent;
  const expanded = detent === 'full';
  const expandedRef = useRef(false);
  expandedRef.current = expanded;

  const [dockOverlayOpen, setDockOverlayOpen] = useState(false);
  const [topBarHidden, setTopBarHidden] = useState(false);
  const topBarHiddenRef = useRef(false);
  const [map] = useState(() => new TransitMap());
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [rendered, setRendered] = useState(false);
  const tileCacheRetriedRef = useRef(false);
  useEffect(() => { tileCacheRetriedRef.current = false; }, [city]);
  const [tilesAvailable, setTilesAvailable] = useState(true);
  const [failure, setFailure] = useState(false);
  const [vehicles, setVehicles] = useState<TrackedVehicle[]>(() => liveTracker.snapshot());
  const [viewport, setViewport] = useState<Viewport>();
  const [mode, setMode] = useState<LiveModeFilter>('all');
  const [lineFilter, setLineFilter] = useState<string | null>(null);
  const [showStops, setShowStops] = useState(true);
  const [showPois, setShowPois] = useState(true);
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [stopId, setStopId] = useState<string | null>(null);
  const [poiId, setPoiId] = useState<number | null>(null);
  const [savedPlaceId, setSavedPlaceId] = useState<string | null>(null);
  const [droppedPin, setDroppedPin] = useState<DroppedPin | null>(null);
  const pinLookupRef = useRef(0);
  const [routeStop, setRouteStop] = useState<LiveMapStopItem>();
  const [follow, setFollow] = useState(false);
  const [boardExpanded, setBoardExpanded] = useState(false);
  const [schedule, setSchedule] = useState<Awaited<ReturnType<typeof loadLiveMapSchedule>>>(null);
  const [now, setNow] = useState(() => warsawNow().sec);
  const [liveWaitExpired, setLiveWaitExpired] = useState(false);
  const [focused, setFocused] = useState(false);
  const { resources, failed } = useMapResources(null, revision, false);
  const pois = useViewportPois(city, expanded && showPois, viewport);

  const departureStopIdsRef = useRef(departureStopIds);
  departureStopIdsRef.current = departureStopIds;
  const onPickDepartureStopRef = useRef(onPickDepartureStop);
  onPickDepartureStopRef.current = onPickDepartureStop;

  useFocusEffect(useCallback(() => {
    setFocused(true);
    if (ready) map.evaluate('if (window.__mapRepaint) window.__mapRepaint(); window.dispatchEvent(new Event("resize")); true;');
    return () => setFocused(false);
  }, [map, ready]));

  // Delikatny poll 5 s w peek, szybki poll 1.5 s dopiero po rozwinięciu mapy.
  const activePoll = focused && !paused;
  useEffect(() => {
    if (!activePoll) return;
    const fast = expanded;
    liveTracker.acquire(fast);
    if (fast) void liveTracker.ensureFresh();
    const refresh = () => {
      setVehicles(liveTracker.snapshot());
      setNow(warsawNow().sec);
    };
    refresh();
    const unsub = liveTracker.subscribe(refresh);
    return () => {
      unsub();
      liveTracker.setMapViewport(null);
      liveTracker.release(fast);
    };
  }, [activePoll, expanded]);

  // Rozkład przystanków ładujemy po pierwszym wyrysowaniu mapy, żeby przystanki były klikalne już w peek.
  useEffect(() => {
    if (!rendered || !focused) return;
    let active = true;
    setLiveWaitExpired(false);
    const refresh = () => {
      void loadLiveMapSchedule().then((value) => { if (active) setSchedule(value); }).catch(() => undefined);
    };
    refresh();
    const timer = setInterval(refresh, 120_000);
    const clock = setInterval(() => setNow(warsawNow().sec), 15_000);
    const wait = setTimeout(() => setLiveWaitExpired(true), 12_000);
    return () => { active = false; clearInterval(timer); clearInterval(clock); clearTimeout(wait); };
  }, [city, focused, rendered]);

  const initialCenteredRef = useRef(false);
  const initialMapTargetRef = useRef<{ lat: number; lon: number; zoom: number; top: number; bottom: number } | null>(null);
  const lastCenteredRef = useRef<{ lat: number; lon: number } | null>(null);
  const userLocationRef = useRef(userLocation);
  userLocationRef.current = userLocation;
  const peekTopPadRef = useRef(peekTopPad);
  peekTopPadRef.current = peekTopPad;
  const peekBottomPadRef = useRef(peekBottomPad);
  peekBottomPadRef.current = peekBottomPad;
  const cityCenterLat = cityCenter.lat;
  const cityCenterLon = cityCenter.lon;

  useEffect(() => {
    if (!resources) return;
    setReady(false);
    setRendered(false);
    setTilesAvailable(true);
    setFailure(false);
    initialCenteredRef.current = false;
    lastCenteredRef.current = null;
    const target = userLocationRef.current ?? { lat: cityCenterLat, lon: cityCenterLon };
    const initialZoom = userLocationRef.current ? 14.3 : 13.6;
    initialMapTargetRef.current = {
      lat: target.lat,
      lon: target.lon,
      zoom: initialZoom,
      top: peekTopPadRef.current,
      bottom: peekBottomPadRef.current,
    };
    map.load(
      liveMapDocument(target, resources.head, resources.base, {
        initialPad: { top: peekTopPadRef.current, bottom: peekBottomPadRef.current },
        initialZoom,
        allowDropPin: false,
      }),
      resources.base ?? undefined,
    );
  }, [city, cityCenterLat, cityCenterLon, map, resources, theme]);

  // Po pierwszym `ready` aktualizujemy kamerę tylko gdy zmieniła się pozycja GPS lub padding.
  useEffect(() => {
    if (!ready) return;
    const lat = userLocation?.lat ?? null;
    const lon = userLocation?.lon ?? null;
    mailMap(map, { t: 'user', lat, lon });
    if (expanded) return;
    if (!initialCenteredRef.current) {
      initialCenteredRef.current = true;
      const target = lat != null && lon != null ? { lat, lon } : { lat: cityCenterLat, lon: cityCenterLon };
      const zoom = lat != null ? 14.3 : 13.6;
      lastCenteredRef.current = target;
      const initial = initialMapTargetRef.current;
      const padChanged = !initial || Math.abs(initial.bottom - peekBottomPad) > 4 || Math.abs(initial.top - peekTopPad) > 4;
      const targetChanged = !initial || Math.abs(initial.zoom - zoom) > 0.05 ||
        distanceMeters(initial.lat, initial.lon, target.lat, target.lon) > 20;
      if (padChanged) {
        mailMap(map, { t: 'pad', bottom: peekBottomPad, top: peekTopPad });
      }
      if (padChanged || targetChanged) {
        mailMap(map, {
          t: 'center',
          lat: target.lat,
          lon: target.lon,
          zoom,
          animate: false,
        });
      }
      return;
    }
    if (lat != null && lon != null) {
      const prev = lastCenteredRef.current;
      if (!prev || distanceMeters(prev.lat, prev.lon, lat, lon) > 120) {
        lastCenteredRef.current = { lat, lon };
        mailMap(map, { t: 'pad', bottom: peekBottomPad, top: peekTopPad });
        mailMap(map, { t: 'center', lat, lon, zoom: 14.3, animate: true });
      }
    }
  }, [cityCenterLat, cityCenterLon, expanded, map, peekBottomPad, peekTopPad, ready, userLocation?.lat, userLocation?.lon]);

  const mapVehicles = useMemo<LiveMapVehicleItem[]>(() => vehicles
    .filter((vehicle) => matchesLiveMode(vehicle.type, mode) && (!lineFilter ||
      [vehicle.line, ...(vehicle.aliases ?? [])].some((line) => normalizeMapSearch(line) === normalizeMapSearch(lineFilter))))
    .map((vehicle) => ({
      id: vehicle.vehicleId, line: vehicle.line, mode: vehicle.type, lat: vehicle.lat, lon: vehicle.lon,
      delaySec: vehicle.delaySec, bearing: vehicle.bearing, updatedAt: vehicle.updatedAt,
      ...getLineColors(vehicle.line, vehicle.type, city),
    })), [city, lineFilter, mode, vehicles]);

  const mapSavedPlaces = useMemo(() => toMapSavedPlaces(savedPlaces), [savedPlaces, theme]);
  const selectedSavedPlace = savedPlaceId ? savedPlaces.find((item) => item.id === savedPlaceId) : undefined;
  const selectedPoi = expanded && showPois && poiId !== null ? pois.find((item) => item.id === poiId) : undefined;
  const pointCardOpen = expanded && Boolean(selectedSavedPlace || selectedPoi || droppedPin);

  const stops = useMemo(
    () => (schedule ? buildLiveMapStops(gtfsStore, schedule.dayIndex, city) : []),
    [city, schedule],
  );
  const selectedStop = stopId ? stops.find((stop) => stop.id === stopId) ?? routeStop : undefined;
  const selected = vehicles.find((vehicle) => vehicle.vehicleId === vehicleId);
  const localRoute = useMemo(
    () => (expanded && selected && schedule ? buildSelectedVehicleRoute(selected, gtfsStore, schedule.dayIndex, city, selected.bearing) : null),
    [city, expanded, schedule, selected],
  );
  const upcoming = useMemo(
    () => (expanded && selected && schedule ? getVehicleUpcomingBoard(selected, gtfsStore, now) : []),
    [expanded, now, schedule, selected],
  );
  const departures = useMemo(
    () => (expanded && selectedStop && schedule ? getStopDepartureBoard(
      selectedStop.id, gtfsStore, schedule.dayIndex, schedule.offsets, vehicles,
      liveTracker.getTripDelays(), now, city, 20,
      liveTracker.getRoutingSnapshot(schedule.dayIndex, schedule.offsets),
    ) : []),
    [city, expanded, now, schedule, selectedStop, vehicles],
  );

  const departureBoardOpen = expanded && Boolean(selected || selectedStop);
  const rowCount = selected ? upcoming.length : selectedStop ? departures.length : 0;
  const bodyHeight = rowCount ? liveBoardListHeight(rowCount, Boolean(selected), boardExpanded, effectiveHeight) + 8 : 48;
  const boardHeight = departureBoardOpen ? 92 + bodyHeight + (selected ? 88 : 66) + Math.max(insets.bottom, 14) : 0;
  const fullDockVisible = expanded && !departureBoardOpen && !pointCardOpen;
  const fullDockPad = fullDockVisible ? dockHeight + fullBottomOffset + 12 : insets.bottom + 40;

  useEffect(() => {
    if (!ready) return;
    mailMap(map, { t: 'pinMode', enabled: expanded });
    mailMap(map, { t: 'savedPlaces', places: mapSavedPlaces, selectedPlaceId: expanded ? savedPlaceId : null });
  }, [expanded, map, mapSavedPlaces, ready, savedPlaceId]);

  useEffect(() => {
    if (!ready) return;
    mailMap(map, { t: 'pin', pin: expanded && droppedPin ? { lat: droppedPin.lat, lon: droppedPin.lon } : null });
  }, [droppedPin, expanded, map, ready]);

  useEffect(() => {
    if (!ready) return;
    if (expanded) {
      const bottomPad = boardHeight || (pointCardOpen ? insets.bottom + 188 : fullDockPad);
      mailMap(map, { t: 'pad', bottom: bottomPad, top: insets.top + 56, animate: true });
      mailMap(map, { t: 'stopsVisible', visible: showStops });
      mailMap(map, { t: 'pois', pois, selectedPoiId: poiId, visible: showPois });
    } else {
      mailMap(map, { t: 'pad', bottom: peekBottomPad, top: peekTopPad, animate: true });
      mailMap(map, { t: 'stopsVisible', visible: true });
      mailMap(map, { t: 'pois', pois: [], selectedPoiId: null, visible: false });
      mailMap(map, { t: 'selectedRoute', route: null });
    }
  }, [boardHeight, expanded, fullDockPad, insets.bottom, insets.top, map, peekBottomPad, peekTopPad, poiId, pointCardOpen, pois, ready, showPois, showStops]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'stops', stops, selectedStopId: expanded ? stopId : null });
  }, [expanded, map, ready, stopId, stops]);

  useEffect(() => {
    if (ready && rendered) mailMap(map, { t: 'vehicles', vehicles: mapVehicles, selectedId: expanded ? vehicleId : null });
  }, [expanded, map, mapVehicles, ready, rendered, vehicleId]);

  useEffect(() => {
    if (!ready || !expanded || !localRoute) {
      if (ready && expanded) mailMap(map, { t: 'selectedRoute', route: null });
      return;
    }
    mailMap(map, {
      t: 'selectedRoute',
      route: {
        color: localRoute.color,
        coords: localRoute.coords,
        approx: localRoute.mode !== 'cable',
        stops: localRoute.stops.map(({ stopId: id, stopName: name, lat, lon, passed, isNext }) => ({
          id, name, lat, lon, passed, isNext,
        })),
      },
    });
  }, [expanded, localRoute, map, ready]);

  const sheetWrapRef = useRef<ViewRef>(null);
  const topBarRef = useRef<ViewRef>(null);
  const bottomBarRef = useRef<ViewRef>(null);
  const fullBackRef = useRef<ViewRef>(null);
  const fullControlsRef = useRef<ViewRef>(null);
  const fullDockRef = useRef<ViewRef>(null);
  const topScrimRef = useRef<ViewRef>(null);
  const scrollYRef = useRef(0);
  const atTopRef = useRef(true);
  const currentYRef = useRef(peekY);
  const draggingRef = useRef(false);
  const activeAnimRef = useRef<ReturnType<ViewRef['animateSpring']> | undefined>(undefined);

  const detentToY = useCallback((d: SheetDetent) => {
    if (d === 'top') return 0;
    if (d === 'full') return fullYRef.current;
    return peekYRef.current;
  }, []);

  const applySheetY = useCallback((rawY: number) => {
    const pY = peekYRef.current;
    const fY = fullYRef.current;
    const y = Math.max(-18, Math.min(fY + 26, rawY));
    currentYRef.current = y;

    const p = Math.max(0, Math.min(1, (y - pY) / Math.max(1, fY - pY)));
    const up = Math.max(0, Math.min(1, (pY - y) / Math.max(1, pY)));
    const scrollY = scrollYRef.current;

    const sheet = sheetWrapRef.current;
    if (sheet) {
      sheet.setTranslation(0, y, 0);
      sheet.opacity = Math.max(0, 1 - p * 1.45);
    }

    const bar = bottomBarRef.current;
    if (bar) {
      bar.setTranslation(0, Math.min(120, p * 110), 0);
      bar.opacity = Math.max(0, 1 - p * 2.1);
    }

    const topBar = topBarRef.current;
    const scrollFade = Math.max(0, Math.min(1, (scrollY - 24) / 48));
    if (topBar) {
      const fade = Math.max(0, 1 - p * 2.4) * Math.max(0, 1 - up * 1.8) * (1 - scrollFade * 0.85);
      topBar.opacity = fade;
      topBar.setTranslation(0, -10 * p - 12 * up, 0);
    }

    const topScrim = topScrimRef.current;
    if (topScrim) {
      const ratio = Math.max(up, Math.max(0, Math.min(1, scrollY / 44)) * 0.45);
      topScrim.opacity = ratio * 0.96 * Math.max(0, 1 - p * 3);
    }

    const fullBack = fullBackRef.current;
    if (fullBack) {
      const bp = Math.max(0, Math.min(1, (p - 0.24) / 0.58));
      fullBack.opacity = bp;
      fullBack.setTranslation(0, -10 * (1 - bp), 0);
    }

    const fullControls = fullControlsRef.current;
    if (fullControls) {
      const cp = Math.max(0, Math.min(1, (p - 0.36) / 0.64));
      fullControls.opacity = cp;
      const cs = 0.92 + 0.08 * cp;
      fullControls.setScale(cs, cs, 1);
    }

    const fullDock = fullDockRef.current;
    if (fullDock) {
      const dp = Math.max(0, Math.min(1, (p - 0.28) / 0.72));
      fullDock.opacity = dp;
      fullDock.setTranslation(0, 26 * (1 - dp), 0);
    }
  }, []);

  useLayoutEffect(() => {
    if (draggingRef.current) return;
    applySheetY(detentToY(detentRef.current));
  }, [applySheetY, detent, detentToY, droppedPin, effectiveHeight, peekY, ready, selected, selectedPoi, selectedSavedPlace, selectedStop]);

  useEffect(() => () => {
    activeAnimRef.current?.stopAnimation(true);
    activeAnimRef.current = undefined;
  }, []);

  const clearSelection = useCallback(() => {
    setVehicleId(null);
    setStopId(null);
    setPoiId(null);
    setSavedPlaceId(null);
    setDroppedPin(null);
    pinLookupRef.current += 1;
    setRouteStop(undefined);
    setFollow(false);
    setBoardExpanded(false);
  }, []);

  const animateTo = useCallback((next: SheetDetent, withHaptic: boolean) => {
    activeAnimRef.current?.stopAnimation(true);
    activeAnimRef.current = undefined;
    if (withHaptic) haptic('soft');
    const wasFull = detentRef.current === 'full';
    const isFull = next === 'full';
    detentRef.current = next;
    expandedRef.current = isFull;
    setDetent(next);
    const hiddenTop = next === 'top' || next === 'full';
    if (hiddenTop !== topBarHiddenRef.current) {
      topBarHiddenRef.current = hiddenTop;
      setTopBarHidden(hiddenTop);
    }
    if (wasFull && !isFull) {
      setDockOverlayOpen(false);
      clearSelection();
      setLineFilter(null);
      setMode('all');
      const target = userLocationRef.current ?? cityCenter;
      if (ready) {
        mailMap(map, { t: 'pad', bottom: peekBottomPad, top: peekTopPad, animate: true });
        mailMap(map, { t: 'center', lat: target.lat, lon: target.lon, zoom: userLocationRef.current ? 14.3 : 13.6, animate: true });
      }
    }
    const targetY = detentToY(next);
    const driver = sheetWrapRef.current;
    if (driver && SystemPreferences.motionEnabled()) {
      const anim = driver.animateSpring(isFull ? 0.23 : 0.20, isFull ? 0.92 : 0.90, () => {
        applySheetY(targetY);
      });
      activeAnimRef.current = anim;
      anim.startAnimation();
    } else {
      applySheetY(targetY);
    }
  }, [applySheetY, cityCenter, clearSelection, detentToY, map, peekBottomPad, peekTopPad, ready]);

  const collapseMap = useCallback(() => {
    if (detentRef.current !== 'full' || draggingRef.current) return;
    animateTo('peek', true);
  }, [animateTo]);

  useEffect(() => {
    if (!focused || paused) return;
    const hasSelection = Boolean(vehicleId || stopId || poiId !== null || savedPlaceId || droppedPin);
    if (detent === 'peek' && !hasSelection) return;
    nav.setOptions({
      onAndroidBackPress: hasSelection
        ? clearSelection
        : () => animateTo('peek', true),
    });
    return () => nav.setOptions({ onAndroidBackPress: undefined });
  }, [animateTo, clearSelection, detent, droppedPin, focused, nav, paused, poiId, savedPlaceId, stopId, vehicleId]);

  const handleSheetScroll = useCallback((event: ScrollEvent) => {
    const y = Math.max(0, event.contentOffset.y);
    scrollYRef.current = y;
    atTopRef.current = y <= 1;
    if (!draggingRef.current && detentRef.current !== 'full') {
      applySheetY(currentYRef.current);
    }
  }, [applySheetY]);

  const sheetHandlePan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let startY = 0;
    let armed: SheetDetent | null = null;
    gesture.gestureRecognizerShouldBegin = (recognizer) => {
      if (expandedRef.current || paused) return false;
      const { x, y } = recognizer.translation(root.view);
      return Math.abs(y) > Math.abs(x) * 1.1;
    };
    gesture.onPan = (recognizer) => {
      const dy = recognizer.translation(root.view).y;
      if (recognizer.state === GestureRecognizerState.Began) {
        activeAnimRef.current?.stopAnimation(true);
        activeAnimRef.current = undefined;
        draggingRef.current = true;
        startY = currentYRef.current;
        armed = null;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const nextY = startY + dy;
        applySheetY(nextY);
        const target: SheetDetent | null = nextY > peekYRef.current + EXPAND_DRAG_THRESHOLD
          ? 'full'
          : nextY < peekYRef.current - EXPAND_DRAG_THRESHOLD
            ? 'top'
            : null;
        if (target !== armed) {
          armed = target;
          if (target) haptic('threshold');
          else haptic('thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        draggingRef.current = false;
        const vy = recognizer.velocity(root.view).y;
        const endY = startY + dy;
        let dest: SheetDetent = detentRef.current;
        if (recognizer.state === GestureRecognizerState.Ended) {
          if (endY > peekYRef.current + EXPAND_DRAG_THRESHOLD || (detentRef.current === 'peek' && vy > EXPAND_FLICK_VELOCITY)) {
            dest = 'full';
          } else if (endY < peekYRef.current - EXPAND_DRAG_THRESHOLD || (detentRef.current === 'peek' && vy < -EXPAND_FLICK_VELOCITY)) {
            dest = 'top';
          } else {
            dest = 'peek';
          }
        }
        armed = null;
        animateTo(dest, dest !== detentRef.current);
      }
    };
    return gesture;
  }, [animateTo, applySheetY, paused, root]);

  const pullDownPan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let startY = 0;
    let armed = false;
    gesture.gestureRecognizerShouldBegin = (recognizer) => {
      if (expandedRef.current || !atTopRef.current || paused) return false;
      const { x, y } = recognizer.translation(root.view);
      return y > 0 && y > Math.abs(x) * 1.2;
    };
    gesture.onPan = (recognizer) => {
      const dy = Math.max(0, recognizer.translation(root.view).y);
      if (recognizer.state === GestureRecognizerState.Began) {
        activeAnimRef.current?.stopAnimation(true);
        activeAnimRef.current = undefined;
        draggingRef.current = true;
        startY = currentYRef.current;
        armed = false;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const nextY = startY + dy;
        applySheetY(nextY);
        const nextArmed = dy > EXPAND_DRAG_THRESHOLD;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        draggingRef.current = false;
        const vy = recognizer.velocity(root.view).y;
        const commit = recognizer.state === GestureRecognizerState.Ended
          && (dy > EXPAND_DRAG_THRESHOLD || vy > EXPAND_FLICK_VELOCITY);
        armed = false;
        const dest: SheetDetent = commit
          ? (detentRef.current === 'top' && dy < 180 ? 'peek' : 'full')
          : detentRef.current;
        animateTo(dest, dest !== detentRef.current);
      }
    };
    return gesture;
  }, [animateTo, applySheetY, paused, root]);

  const dockPullUpPan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    gesture.gestureRecognizerShouldBegin = (recognizer) => {
      if (!expandedRef.current || paused) return false;
      const { x, y } = recognizer.translation(root.view);
      return y < 0 && Math.abs(y) > Math.abs(x) * 1.15;
    };
    gesture.onPan = (recognizer) => {
      const up = Math.max(0, -recognizer.translation(root.view).y);
      if (recognizer.state === GestureRecognizerState.Began) {
        activeAnimRef.current?.stopAnimation(true);
        activeAnimRef.current = undefined;
        draggingRef.current = true;
        armed = false;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        applySheetY(fullYRef.current - up);
        const nextArmed = up > EXPAND_DRAG_THRESHOLD;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        draggingRef.current = false;
        const vy = recognizer.velocity(root.view).y;
        const commit = recognizer.state === GestureRecognizerState.Ended
          && (up > EXPAND_DRAG_THRESHOLD || vy < -EXPAND_FLICK_VELOCITY);
        armed = false;
        animateTo(commit ? 'peek' : 'full', commit);
      }
    };
    return gesture;
  }, [animateTo, applySheetY, paused, root]);

  const grabberTap = useMemo(() => {
    const gesture = new TapGestureRecognizer();
    gesture.onTap = () => {
      if (draggingRef.current || paused) return;
      if (detentRef.current === 'full') animateTo('peek', true);
      else if (detentRef.current === 'peek') animateTo('top', true);
      else animateTo('peek', true);
    };
    return gesture;
  }, [animateTo, paused]);

  useEffect(() => () => {
    sheetHandlePan.dispose();
    pullDownPan.dispose();
    dockPullUpPan.dispose();
    grabberTap.dispose();
  }, [dockPullUpPan, grabberTap, pullDownPan, sheetHandlePan]);

  const sheetBodyGestures = useMemo(() => [pullDownPan], [pullDownPan]);
  const sheetHandleGestures = useMemo(() => [sheetHandlePan, grabberTap], [grabberTap, sheetHandlePan]);
  const dockGrabberGestures = useMemo(() => [dockPullUpPan, grabberTap], [dockPullUpPan, grabberTap]);

  const selectVehicle = useCallback((id: string) => {
    const vehicle = vehicles.find((item) => item.vehicleId === id);
    if (!vehicle) return;
    const openingFromPeek = !expandedRef.current;
    clearSelection();
    setVehicleId(id);
    if (openingFromPeek) animateTo('full', true);
    mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: Math.max(viewport?.zoom ?? 14.8, 14.8), animate: true });
  }, [animateTo, clearSelection, map, vehicles, viewport?.zoom]);

  const selectStop = useCallback((id: string) => {
    const stop = stops.find((item) => item.id === id);
    if (!stop) return;
    if (!expandedRef.current && departureStopIdsRef.current?.includes(id) && onPickDepartureStopRef.current) {
      haptic('selection');
      onPickDepartureStopRef.current(id);
      mailMap(map, { t: 'center', lat: stop.lat, lon: stop.lon, zoom: Math.max(viewport?.zoom ?? 15, 15), animate: true });
      return;
    }
    const openingFromPeek = !expandedRef.current;
    clearSelection();
    setStopId(id);
    setRouteStop(stop);
    if (openingFromPeek) animateTo('full', true);
    mailMap(map, { t: 'center', lat: stop.lat, lon: stop.lon, zoom: Math.max(viewport?.zoom ?? 16, 16), animate: true });
  }, [animateTo, clearSelection, map, stops, viewport?.zoom]);

  const filterLine = useCallback((line: string) => {
    clearSelection();
    setMode('all');
    setLineFilter(line);
    const key = normalizeMapSearch(line);
    const vehicle = vehicles.find((item) => [item.line, ...(item.aliases ?? [])]
      .some((name) => normalizeMapSearch(name) === key));
    if (vehicle) mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: 14.5 });
  }, [clearSelection, map, vehicles]);

  const selectSavedPlace = useCallback((id: string) => {
    const place = savedPlaces.find((item) => item.id === id);
    if (!place) return;
    const openingFromPeek = !expandedRef.current;
    haptic('selection');
    clearSelection();
    setSavedPlaceId(place.id);
    if (openingFromPeek) animateTo('full', true);
    mailMap(map, { t: 'pad', bottom: insets.bottom + 188, top: insets.top + 56, animate: true });
    mailMap(map, { t: 'center', lat: place.lat, lon: place.lon, zoom: Math.max(viewport?.zoom ?? 15.5, 15.5), animate: true });
  }, [animateTo, clearSelection, insets.bottom, insets.top, map, savedPlaces, viewport?.zoom]);

  const selectPoi = useCallback((id: number) => {
    const item = pois.find((poi) => poi.id === id);
    if (!item) return;
    haptic('selection');
    clearSelection();
    setPoiId(item.id);
    mailMap(map, { t: 'pad', bottom: insets.bottom + 188, top: insets.top + 56, animate: true });
    mailMap(map, { t: 'center', lat: item.lat, lon: item.lon, zoom: Math.max(viewport?.zoom ?? 16, 16), animate: true });
  }, [clearSelection, insets.bottom, insets.top, map, pois, viewport?.zoom]);

  const dropPinAt = useCallback((lat: number, lon: number, longPress: boolean) => {
    if (!longPress) {
      const nearbySaved = savedPlaces.find((item) => distanceMeters(lat, lon, item.lat, item.lon) <= 35);
      if (nearbySaved) {
        selectSavedPlace(nearbySaved.id);
        return;
      }
    }
    haptic(longPress ? 'medium' : 'selection');
    clearSelection();
    const nearest = gtfsStore.isLoaded ? gtfsStore.findNearestStops(lat, lon, 250, 1)[0] : undefined;
    const initialTitle = nearest
      ? s.liveMap.droppedPinNear(formatStopTitle(nearest.stop.stop_name))
      : s.liveMap.droppedPinTitle;
    const coordsLabel = formatPinCoords(lat, lon);
    const token = ++pinLookupRef.current;
    setDroppedPin({ lat, lon, title: initialTitle, subtitle: coordsLabel, resolving: true });
    mailMap(map, { t: 'pad', bottom: insets.bottom + 188, top: insets.top + 56, animate: true });
    mailMap(map, { t: 'center', lat, lon, zoom: Math.max(viewport?.zoom ?? 15.5, 15.5), animate: true });
    void reverseNominatimDirect(lat, lon).then((rev) => {
      if (pinLookupRef.current !== token) return;
      if (rev) {
        setDroppedPin((prev) => prev ? { ...prev, title: rev.title, subtitle: rev.address || coordsLabel, resolving: false } : null);
      } else {
        setDroppedPin((prev) => prev ? { ...prev, resolving: false } : null);
      }
    }).catch(() => {
      if (pinLookupRef.current === token) setDroppedPin((prev) => prev ? { ...prev, resolving: false } : null);
    });
  }, [clearSelection, insets.bottom, insets.top, map, s.liveMap, savedPlaces, selectSavedPlace, viewport?.zoom]);

  const receive = useCallback((raw: string) => {
    try {
      const data = JSON.parse(raw) as LiveMapOutMessage;
      if (data.t === 'ready') setReady(true);
      if (data.t === 'rendered') setRendered(true);
      if (data.t === 'tileCacheExpired') {
        if (!tileCacheRetriedRef.current) {
          tileCacheRetriedRef.current = true;
          invalidateOnlineVectorSource();
          void prefetchOnlineVectorSource(MAP_SOURCE_URL, true)
            .finally(() => setRevision((value) => value + 1));
        }
        return;
      }
      if (data.t === 'tiles') setTilesAvailable(data.ok);
      if (data.t === 'error') setFailure(true);
      if (data.t === 'select') { selectVehicle(data.vehicleId); return; }
      if (data.t === 'selectStop') { selectStop(data.stopId); return; }
      if (data.t === 'selectSavedPlace') { selectSavedPlace(data.placeId); return; }
      if (!expandedRef.current) return;
      if (data.t === 'userDrag') setFollow(false);
      if (data.t === 'selectPoi') selectPoi(data.poiId);
      if (data.t === 'dropPin') dropPinAt(data.lat, data.lon, Boolean(data.longPress));
      if (data.t === 'clearSelect') clearSelection();
      if (data.t === 'viewport' && Array.isArray(data.bbox) && data.bbox.length === 4 &&
        data.bbox.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))) {
        if (focused) liveTracker.setMapViewport(data.bbox);
        if (typeof data.zoom === 'number' && Number.isFinite(data.zoom)) {
          setViewport({ bbox: data.bbox, zoom: data.zoom });
        }
      }
    } catch { }
  }, [clearSelection, dropPinAt, focused, selectPoi, selectSavedPlace, selectStop, selectVehicle]);

  useEffect(() => {
    if (ready && follow && selected) mailMap(map, { t: 'center', lat: selected.lat, lon: selected.lon });
  }, [follow, map, ready, selected]);

  const boarded = useMemo(() => selected && schedule ? buildBoardedOriginFromVehicle(selected, gtfsStore) : null,
    [schedule, selected]);
  const matchedTrip = selected?.matchedTripId ? gtfsStore.trips.get(selected.matchedTripId) : undefined;
  const selectedDirection = boarded?.direction ?? matchedTrip?.trip_headsign;
  const standing = useMemo(
    () => (expanded && selected ? classifyLiveVehicleStanding(selected, schedule ? gtfsStore : null, now, selectedDirection) : undefined),
    [expanded, now, schedule, selected, selectedDirection],
  );
  const position = selected ? getCurrentLocationSnapshot().location : null;
  const vehicleDistance = position && selected
    ? Math.round(distanceMeters(position.lat, position.lon, selected.lat, selected.lon))
    : undefined;
  const boardSize = {
    expanded: boardExpanded,
    onToggle: () => setBoardExpanded((value) => !value),
    windowHeight: effectiveHeight,
    bottomInset: insets.bottom,
  };

  return (
    <View layout={{ flex: 1, overflow: 'hidden' }} style={{ background: MAP_COLORS.land }}>
      {/* Mapa jest zawsze interaktywna również w trybie podglądu: można ją przesuwać, zoomować i klikać pojazdy/przystanki. */}
      <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
        <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} isUserInteractionEnabled={!paused} />
      </View>
      {!rendered && !failure && !failed && tilesAvailable && (
        <MapLoadingBackdrop
          topInset={insets.top + 56}
          bottomHeight={expanded ? undefined : peekMapHeight}
        />
      )}

      {ready && fullDockVisible && !dockOverlayOpen && (
        <MapButtons containerRef={fullControlsRef} interactive={expanded}
          bottom={dockHeight + fullBottomOffset + 12}
          send={(message) => mailMap(map, message)} onPan={() => setFollow(false)}>
          {selected && <IconButton grouped icon="center-focus-strong" label={s.liveMap.followVehicleA11y}
            selected={follow} onPress={() => setFollow(!follow)} />}
        </MapButtons>
      )}
      {ready && departureBoardOpen && (
        <MapButtons interactive={expanded}
          bottom={boardHeight + 14}
          send={(message) => mailMap(map, message)} onPan={() => setFollow(false)}>
          {selected && <IconButton grouped icon="center-focus-strong" label={s.liveMap.followVehicleA11y}
            selected={follow} onPress={() => setFollow(!follow)} />}
        </MapButtons>
      )}

      {/* Na pełnej mapie u góry zostaje wyłącznie stały przycisk powrotu do ekranu głównego. */}
      <View ref={fullBackRef} isUserInteractionEnabled={expanded}
        layout={{ position: 'absolute', top: insets.top + 8, left: insets.left + 12 }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full, boxShadow: [FLOATING_SHADOW] }}>
        <IconButton grouped icon="arrow-back" label={s.liveMap.backA11y} onPress={collapseMap} />
      </View>

      {expanded && (failed || failure) && (
        <View layout={{ position: 'absolute', top: insets.top + 60, left: insets.left + 14, right: insets.right + 14,
          padding: 12, gap: 8, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.map.mapLoadFail}</Text>
          <Button variant="tonal" icon="refresh" title={s.map.retryMap} onPress={() => setRevision((value) => value + 1)} />
        </View>
      )}

      <View ref={fullDockRef} isUserInteractionEnabled={fullDockVisible}
        layout={{
          position: 'absolute',
          left: insets.left + 14,
          right: insets.right + 14,
          bottom: fullBottomOffset,
        }}>
        {fullDockVisible && (
          <LiveMapBottomDock
            cityId={city}
            vehicles={vehicles}
            visibleCount={mapVehicles.length}
            stops={stops}
            mode={mode}
            line={lineFilter}
            selectedVehicleId={vehicleId}
            now={now}
            scheduleLoaded={Boolean(schedule)}
            windowHeight={effectiveHeight}
            waiting={getCity(city).features.live && !liveWaitExpired && !vehicles.length}
            offline={!tilesAvailable}
            showGrabber
            grabberGestures={dockGrabberGestures}
            onOverlayChange={setDockOverlayOpen}
            onMode={(value) => { clearSelection(); setMode(value); setLineFilter(null); }}
            onLine={filterLine}
            onVehicle={selectVehicle}
            onStop={selectStop}
            layers={[
              { icon: 'directions-bus', title: s.liveMap.filterStops, active: showStops, toggle: () => setShowStops(!showStops) },
              { icon: 'place', title: s.liveMap.filterPois, active: showPois, toggle: () => setShowPois(!showPois) },
            ]}
          />
        )}
      </View>

      {pointCardOpen && (
        <View layout={{ position: 'absolute', bottom: insets.bottom + 14, left: insets.left + 12, right: insets.right + 12 }}>
          {selectedSavedPlace && (
            <LivePointCard
              icon={placeIcon(selectedSavedPlace.icon)}
              iconBg={savedPlaceMarkerColors(selectedSavedPlace.icon).containerBg}
              iconFg={savedPlaceMarkerColors(selectedSavedPlace.icon).containerFg}
              title={selectedSavedPlace.name}
              subtitle={selectedSavedPlace.address || undefined}
              distanceM={userLocation ? Math.round(distanceMeters(userLocation.lat, userLocation.lon, selectedSavedPlace.lat, selectedSavedPlace.lon)) : undefined}
              onClose={clearSelection}
              onNavigate={() => {
                collapseMap();
                onSelectDestination({
                  id: selectedSavedPlace.placeId || `saved:${selectedSavedPlace.id}`,
                  title: selectedSavedPlace.name,
                  address: selectedSavedPlace.address,
                  kind: 'place',
                  lat: selectedSavedPlace.lat,
                  lon: selectedSavedPlace.lon,
                });
              }}
              onOrigin={onSelectOrigin ? () => {
                collapseMap();
                onSelectOrigin({
                  id: selectedSavedPlace.placeId || `saved:${selectedSavedPlace.id}`,
                  title: selectedSavedPlace.name,
                  address: selectedSavedPlace.address,
                  kind: 'place',
                  lat: selectedSavedPlace.lat,
                  lon: selectedSavedPlace.lon,
                });
              } : undefined}
            />
          )}
          {selectedPoi && !selectedSavedPlace && (
            <LivePointCard
              icon="place"
              iconBg={scheme.primaryContainer}
              iconFg={scheme.onPrimaryContainer}
              title={selectedPoi.name}
              subtitle={selectedPoi.address || undefined}
              distanceM={userLocation ? Math.round(distanceMeters(userLocation.lat, userLocation.lon, selectedPoi.lat, selectedPoi.lon)) : undefined}
              onClose={clearSelection}
              onNavigate={() => {
                collapseMap();
                onSelectDestination({
                  id: `poi:${selectedPoi.id}`,
                  title: selectedPoi.name,
                  address: selectedPoi.address,
                  kind: 'place',
                  lat: selectedPoi.lat,
                  lon: selectedPoi.lon,
                });
              }}
              onOrigin={onSelectOrigin ? () => {
                collapseMap();
                onSelectOrigin({
                  id: `poi:${selectedPoi.id}`,
                  title: selectedPoi.name,
                  address: selectedPoi.address,
                  kind: 'place',
                  lat: selectedPoi.lat,
                  lon: selectedPoi.lon,
                });
              } : undefined}
            />
          )}
          {droppedPin && !selectedSavedPlace && !selectedPoi && (
            <LivePointCard
              icon="place"
              iconBg={scheme.errorContainer}
              iconFg={scheme.onErrorContainer}
              title={droppedPin.title}
              subtitle={droppedPin.subtitle}
              distanceM={userLocation ? Math.round(distanceMeters(userLocation.lat, userLocation.lon, droppedPin.lat, droppedPin.lon)) : undefined}
              onClose={clearSelection}
              onNavigate={() => {
                collapseMap();
                onSelectDestination({
                  id: `pin:${droppedPin.lat.toFixed(5)},${droppedPin.lon.toFixed(5)}`,
                  title: droppedPin.title,
                  address: droppedPin.subtitle,
                  kind: 'place',
                  lat: droppedPin.lat,
                  lon: droppedPin.lon,
                });
              }}
              onOrigin={onSelectOrigin ? () => {
                collapseMap();
                onSelectOrigin({
                  id: `pin:${droppedPin.lat.toFixed(5)},${droppedPin.lon.toFixed(5)}`,
                  title: droppedPin.title,
                  address: droppedPin.subtitle,
                  kind: 'place',
                  lat: droppedPin.lat,
                  lon: droppedPin.lon,
                });
              } : undefined}
            />
          )}
        </View>
      )}

      {expanded && (selected || selectedStop) && (
        <View layout={{ position: 'absolute', bottom: insets.bottom + 14, left: insets.left + 12, right: insets.right + 12 }}>
          {selected && (
            <LiveVehicleBoard
              vehicle={selected}
              direction={selectedDirection}
              standing={standing}
              nextStops={upcoming}
              now={now}
              size={boardSize}
              distance={vehicleDistance}
              cityId={city}
              onClose={clearSelection}
              onStop={selectStop}
              onBoard={boarded ? () => {
                onBoardedVehicle(boarded);
                collapseMap();
              } : undefined}
              onTimetable={() => {
                if (matchedTrip?.route_id) {
                  nav.push('Line', {
                    routeId: matchedTrip.route_id,
                    line: selected.line,
                    vehicle: { mode: selected.type, tripId: selected.matchedTripId, direction: selectedDirection },
                  });
                }
              }}
            />
          )}
          {selectedStop && !selected && (
            <LiveStopBoard
              stop={selectedStop}
              departures={departures}
              scheduleAvailable={Boolean(schedule)}
              now={now}
              size={boardSize}
              cityId={city}
              onVehicle={selectVehicle}
              onClose={clearSelection}
              onPlan={() => {
                collapseMap();
                onSelectDestination({
                  id: selectedStop.id, title: selectedStop.name, address: '',
                  kind: 'stop', lat: selectedStop.lat, lon: selectedStop.lon,
                });
              }}
            />
          )}
        </View>
      )}

      {/* Dolny sheet zaczyna się od y = insets.top i jest przesuwany w dół przez translationY,
          więc odsłonięte górne 38% mapy pozostaje fizycznie odkryte dla gestów MapLibre. */}
      <View ref={sheetWrapRef} isUserInteractionEnabled={!expanded && !paused}
        layout={{ position: 'absolute', top: insets.top, left: 0, right: 0, bottom: 0 }}
        style={{
          background: scheme.surface,
          cornerRadius: SHEET_CORNER_RADIUS,
          maskedCorners: ['topLeft', 'topRight'],
          cornerCurve: 'continuous',
          boxShadow: [SHEET_SHADOW],
        }}>
        <View isUserInteractionEnabled={false}
          layout={{ position: 'absolute', left: 0, right: 0, bottom: -420, height: 420 }}
          style={{ background: scheme.surface }} />
        <View gestureRecognizers={sheetHandleGestures}
          layout={{ height: 28, justifyContent: 'center', alignItems: 'center', flexShrink: 0 }}>
          <View layout={{ width: 38, height: 4 }}
            style={{ background: scheme.outlineVariant, cornerRadius: 2, opacity: 0.78 }} />
        </View>
        <View gestureRecognizers={sheetBodyGestures} layout={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <ScrollView onScroll={handleSheetScroll} layout={{ flex: 1 }}
            showsVerticalScrollIndicator={false} contentInsetAdjustmentBehavior="never">
            <ScrollViewContent
              layout={{
                paddingLeft: insets.left + PLANNER_GUTTER,
                paddingRight: insets.right + PLANNER_GUTTER,
                paddingBottom: Math.max(insets.bottom, 14) + peekY + 28 + extraBottom,
                gap: 10,
              }}>
              {children}
            </ScrollViewContent>
          </ScrollView>
        </View>
      </View>

      {insets.top > 0 && (
        <View ref={topScrimRef} isUserInteractionEnabled={false}
          layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: insets.top }}
          style={{ background: scheme.surface }} />
      )}

      <View ref={topBarRef} isUserInteractionEnabled={!expanded && !paused && !topBarHidden}
        layout={{
          position: 'absolute', top: insets.top + PLANNER_TOP,
          left: insets.left + PLANNER_GUTTER, right: insets.right + PLANNER_GUTTER,
        }}>
        {header}
      </View>

      {bottomBar && (
        <View ref={bottomBarRef} isUserInteractionEnabled={!expanded && !paused}
          layout={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
          {bottomBar}
        </View>
      )}
    </View>
  );
});
