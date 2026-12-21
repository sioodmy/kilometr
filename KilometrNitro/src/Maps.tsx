import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { TransitMap } from 'app-transitmap';
import { registerView, ScrollView, ScrollViewContent, Text, View, viewPropsSetters, useSafeAreaInsets, type SharedViewProps, type ViewRef } from 'nitro-ui-renderer';
import { getCity, type CityId } from '../../src/cities';
import { distanceMeters, warsawNow } from '../../src/gtfs/geo';
import { loadBundledMapLibreHead } from '../../src/map/bundledMapLibre';
import { routeBridgeKey, routeCenter, toGeoJson } from '../../src/map/routeViewport';
import { buildNavMapDocument } from '../../src/map/navMapDocument';
import { buildRouteMapDocument } from '../../src/map/routeMapDocument';
import { buildLiveVehiclesMapDocument, type LiveMapDelaySegmentItem, type LiveMapInMessage, type LiveMapOutMessage, type LiveMapStopItem, type LiveMapVehicleItem } from '../../src/map/liveVehiclesMapDocument';
import type { MapInMessage, MapOutMessage, MapRoute, MapStop } from '../../src/map/types';
import { useActiveCityId } from '../../src/services/cityStore';
import { setPendingBoardedOrigin } from '../../src/services/boardedOriginSelection';
import { getCurrentLocationSnapshot, useCurrentLocation } from '../../src/services/currentLocation';
import { routeFootLocal } from '../../src/services/footRouter';
import { fetchBackendDelayHubs } from '../../src/services/kilometrApi';
import { getLineColors } from '../../src/services/lineIdentity';
import { buildLiveMapStops, buildSelectedVehicleRoute, getStopDepartureBoard, getVehicleUpcomingBoard, loadLiveMapSchedule, resolveNationalTrainVehicleRoute } from '../../src/services/liveMapBoard';
import { buildLiveMapDisruptions } from '../../src/services/liveMapDisruptions';
import { buildLiveMapDelayCorridors, polylineMidpointLonLat, resolveRoadCorridorGeometry } from '../../src/services/liveMapDelays';
import { liveTracker, type TrackedVehicle } from '../../src/services/liveTracker';
import { acquireMapServerForRoute, type MapServerLease } from '../../src/services/mapServerLease';
import { fetchCityNews, loadNewsCache, type MpkNewsItem } from '../../src/services/mpkNews';
import { navigationTarget, rideNavigation, type NavigationTarget } from '../../src/services/navigationTarget';
import { computeLegTimeline } from '../../src/services/notifications/tripProgress';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { buildBoardedOriginFromVehicle } from '../../src/services/onboardDetector';
import { queryPoisInViewport, type MapPoiItem } from '../../src/services/poiDatabase';
import { ensureCityPoiDb } from '../../src/services/poiSync';
import { buildMapRoute, resolveGeometry, type Coord } from '../../src/services/routeGeometry';
import { buildMapStages, resolveStageSelection, useEnrichedConnection } from '../../src/map/stages';
import { formatWalkDistance } from '../../src/services/settings';
import { RouteLineBadge } from './ConnectionVisuals';
import { normalizeConnectionId } from '../../src/services/routing/connectionIdentity';
import { gtfsStore } from '../../src/services/routing/store';
import { useThemeSetting } from '../../src/theme/personalization';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { Connection, VehiclePosition } from '../../src/types/models';
import { Action, IconButton, Pressable } from './layout';
import { Icon } from './icons';
import { Button } from './Controls';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { useFocusEffect } from './platform/focus';
import { Linking } from './platform/runtime';
import { useRouteLive } from '../../src/map/useRouteLive';
import { MapButtons, StageDeck } from './MapTools';
import { LiveStopBoard, LiveVehicleBoard, liveBoardListHeight } from './LiveMapBoards';
import { LiveMapControls, type LiveModeFilter, normalizeMapSearch, matchesLiveMode } from './LiveMapControls';
import { formatStopTitle } from './textFormat';

type MapHostProps = SharedViewProps & { map: TransitMap; onMessage: (message: string) => void };

declare module 'nitro-ui-renderer' {
  interface ViewDefinitionMap {
    KilometrMap: { view: TransitMap; props: MapHostProps };
  }
}

const MapHost = registerView('KilometrMap', ({ map }) => map, {
  ...viewPropsSetters,
  onMessage: (map, listener) => { map.onMessage = listener; },
});

function useMapResources(route: MapRoute | null, revision: number, preloaded = false) {
  const [resources, setResources] = useState<{ head: string; base: string | null }>();
  const [failed, setFailed] = useState(false);
  const city = useActiveCityId();
  useEffect(() => {
    let active = true;
    let lease: MapServerLease | undefined;
    setResources(undefined);
    setFailed(false);
    if (preloaded) return;
    void (async () => {
      const head = await loadBundledMapLibreHead();
      lease = await acquireMapServerForRoute(route);
      if (!active) {
        lease.release();
        return;
      }
      setResources({ head, base: lease.base });
    })().catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      lease?.release();
    };
  }, [route, city, revision, preloaded]);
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

function routeDocument(
  route: MapRoute, city: CityId, preview: boolean, head: string, base: string | null,
) {
  const center = getCity(city).center;
  return buildRouteMapDocument({
    route, center: routeCenter(route) ?? [center.lon, center.lat],
    padding: preview ? [32, 28, 32, 28] : [126, 72, 196, 32], showPoi: !preview, useCustomPoi: !preview,
    maxZoom: preview ? 16 : 17, fitOnGeometry: true,
    mapLibreHead: head, offlineBase: base,
  });
}

type PreloadedRoutePreview = {
  key: string;
  city: CityId;
  map?: TransitMap;
  lease?: MapServerLease;
  ready: boolean;
  failed: boolean;
  expiry?: ReturnType<typeof setTimeout>;
};

let preloadedPreview: PreloadedRoutePreview | undefined;

function discardRoutePreview(entry: PreloadedRoutePreview | undefined) {
  if (!entry || entry !== preloadedPreview) return;
  preloadedPreview = undefined;
  clearTimeout(entry.expiry);
  entry.map?.discardPreload();
  entry.lease?.release();
}

export function preloadRoutePreview(connection: Connection, city: CityId, width: number) {
  const route = buildMapRoute(connection);
  const key = routeBridgeKey(route);
  if (!route.legs.length || width <= 0 || (preloadedPreview?.key === key && preloadedPreview.city === city)) return;
  discardRoutePreview(preloadedPreview);
  const entry: PreloadedRoutePreview = { key, city, ready: false, failed: false };
  preloadedPreview = entry;
  entry.expiry = setTimeout(() => discardRoutePreview(entry), 25_000);
  void (async () => {
    const head = await loadBundledMapLibreHead();
    if (entry !== preloadedPreview) return;
    const lease = await acquireMapServerForRoute(route);
    if (entry !== preloadedPreview) {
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
    map.preload(routeDocument(route, city, true, head, lease.base), width, 256, lease.base ?? undefined);
  })().catch(() => discardRoutePreview(entry));
}

export function hasPreloadedRoutePreview(connection: Connection, city: CityId): boolean {
  return Boolean(preloadedPreview?.map && preloadedPreview.city === city &&
    preloadedPreview.key === routeBridgeKey(buildMapRoute(connection)));
}

function takeRoutePreview(key: string, city: CityId) {
  const entry = preloadedPreview;
  if (entry?.key !== key || entry.city !== city || !entry.map || entry.failed) return;
  preloadedPreview = undefined;
  clearTimeout(entry.expiry);
  return entry;
}

type Viewport = { bbox: [number, number, number, number]; zoom: number };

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
  return <RouteMapSurface connection={connection ?? params.connection} selectedLegId={params.stageId} />;
}

export function RouteMapSurface({ connection, preview = false, selectedLegId = null, previewHeight = 256 }: {
  connection: Connection; preview?: boolean; selectedLegId?: string | null; previewHeight?: number;
}) {
  const s = useStrings();
  const current = useMemo(() => buildMapRoute(connection), [connection]);
  const key = routeBridgeKey(current);
  const stable = useRef({ key, route: current });
  if (stable.current.key !== key) stable.current = { key, route: current };
  const route = stable.current.route;
  const [picked, setPicked] = useState(selectedLegId);
  const [collapsed, setCollapsed] = useState(false);
  const [pois, setPois] = useState(true);
  const [follow, setFollow] = useState(false);
  const stages = useMemo(() => buildMapStages(route), [route]);
  const stage = resolveStageSelection(stages, preview ? selectedLegId : picked);
  const geometry = useMemo(() => new Map<string, Coord[]>(), [route]);
  const city = useActiveCityId();
  const insets = useSafeAreaInsets();
  const nav = useKilometrNavigation();
  const [warm] = useState(() => preview ? takeRoutePreview(key, city) : undefined);
  const [map] = useState(() => warm?.map ?? new TransitMap());
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<MapStop>();
  const [ready, setReady] = useState(() => warm?.ready ?? false);
  const { trip } = useTrackedTrip();
  const isTracked = Boolean(trip && normalizeConnectionId(trip.id) === normalizeConnectionId(connection.id));
  const [focused, setFocused] = useState(false);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => setFocused(false);
  }, []));
  const { location } = useCurrentLocation(focused && !preview);
  const { vehicle, incidents } = useRouteLive(route, connection, geometry, city, ready && focused, isTracked, preview);
  const [viewport, setViewport] = useState<Viewport>();
  const places = useViewportPois(city, !preview && focused && pois, viewport);
  const [place, setPlace] = useState<MapPoiItem>();
  const [failed, setFailed] = useState(false);
  const { resources, failed: resourceError } = useMapResources(route, revision, warm?.key === key && warm.city === city && revision === 0);
  const showVehicleCtx = Boolean(vehicle && !selected && !place && !failed);
  const hasContext = Boolean(failed || resourceError || showVehicleCtx || place || selected);
  const deckHeight = (collapsed ? 66 : 138) + (hasContext ? 68 : 0) + insets.bottom;
  const padding = useMemo<[number, number, number, number]>(() => preview ? [32, 28, 32, 28]
    : [insets.top + 74, 72, deckHeight + 18, 28], [preview, deckHeight, insets.top]);

  useEffect(() => {
    if (warm?.ready) setReady(true);
    if (warm?.failed) setFailed(true);
    return () => warm?.lease?.release();
  }, [warm]);

  useEffect(() => {
    if (!resources) return;
    setReady(false);
    setFailed(false);
    map.load(routeDocument(route, city, preview, resources.head, resources.base), resources.base ?? undefined);
  }, [map, resources, route, city, preview]);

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

  useEffect(() => {
    if (!ready) return;
    mailMap(map, { t: 'select', legId: stage?.legId ?? null, pad: padding,
      focusCoords: stage?.focusCoords ? toGeoJson(stage.focusCoords) : null,
      stopRange: stage?.stopRange, maxZoom: stage?.focusMaxZoom });
  }, [map, ready, stage, padding]);

  useEffect(() => {
    if (ready && !preview) mailMap(map, { t: 'poi', visible: pois });
    if (!pois) setPlace(undefined);
  }, [map, ready, preview, pois]);

  useEffect(() => {
    if (!ready) return;
    if (!preview) mailMap(map, { t: 'incidents', items: incidents });
  }, [map, ready, preview, incidents]);

  useEffect(() => {
    if (ready && !preview) mailMap(map, { t: 'pois', pois: places, selectedPoiId: place?.id });
  }, [map, ready, preview, places, place]);

  useEffect(() => {
    if (ready && !preview) mailMap(map, { t: 'user', lat: location?.lat ?? null, lon: location?.lon ?? null });
  }, [map, ready, preview, location]);

  useEffect(() => {
    if (!ready) return;
    if (!vehicle) setFollow(false);
    mailMap(map, { t: 'vehicle', vehicle });
    if (follow && vehicle) mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: 15.6, follow: true });
  }, [map, ready, vehicle, follow]);

  const choose = useCallback((id: string | null) => {
    setFollow(false);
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
    if (message.t === 'userDrag') setFollow(false);
    if (message.t === 'legTap') choose(message.legId);
    if (message.t === 'viewport' && !preview) setViewport(message);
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
  }, [route, choose, preview, places]);

  if (preview) {
    return (
      <View layout={{ height: previewHeight, overflow: 'hidden' }} style={{ background: scheme.surfaceContainerLowest }}>
        <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} isUserInteractionEnabled={false} />
        {(!ready || failed || resourceError) && (
          <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 12, right: 12, justifyContent: 'center' }}>
            {failed || resourceError ? <Action title={s.map.retryMap} detail={s.map.mapLoadFail} onPress={() => setRevision((value) => value + 1)} />
              : <Text textAlign="center" fontSize={13.5} color={scheme.onSurfaceVariant}>{s.map.assembling}</Text>}
          </View>
        )}
      </View>
    );
  }
  const hasApproach = Boolean(vehicle?.approach && vehicle.approach.length > 1);
  const headerContext = (failed || resourceError) ? (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 10 }}
      style={{ background: scheme.surfaceContainerHigh, cornerRadius: 18 }}>
      <Icon name="warning" size={18} color={scheme.error} />
      <Text fontSize={12.5} color={scheme.onSurfaceVariant} layout={{ flex: 1 }} numberOfLines={2}>{s.map.mapLoadFail}</Text>
      <Pressable label={s.map.retryMap} onPress={() => setRevision((value) => value + 1)}
        layout={{ minHeight: 40, paddingHorizontal: 12, justifyContent: 'center' }}
        style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
        <Text fontSize={12.5} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.map.retryMap}</Text>
      </Pressable>
    </View>
  ) : place ? (
    <Pressable label={s.map.closePoiA11y} onPress={() => setPlace(undefined)}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 10, minHeight: 52 }}
      style={{ background: scheme.surfaceContainerHigh, cornerRadius: 18 }}>
      <Icon name="place" size={19} color={scheme.primary} />
      <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text fontSize={14} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>{place.name}</Text>
        {!!place.address && <Text fontSize={12} color={scheme.onSurfaceVariant} numberOfLines={1}>{place.address}</Text>}
      </View>
      <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
    </Pressable>
  ) : selected ? (
    <Pressable label={formatStopTitle(selected.name)} onPress={() => setSelected(undefined)}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 10, minHeight: 52 }}
      style={{ background: scheme.surfaceContainerHigh, cornerRadius: 18 }}>
      <Icon name="directions-bus" size={19} color={scheme.primary} />
      <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text fontSize={14} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>{formatStopTitle(selected.name)}</Text>
        <Text fontSize={12} color={scheme.onSurfaceVariant}>{s.map.closeStopA11y}</Text>
      </View>
      <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
    </Pressable>
  ) : showVehicleCtx && vehicle ? (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8, minHeight: 52 }}
      style={{ background: scheme.surfaceContainerHigh, cornerRadius: 18 }}>
      <RouteLineBadge compact leg={vehicle} />
      <Pressable label={s.map.followVehicleA11y} selected={follow} onPress={() => setFollow(!follow)} haptic="selection"
        layout={{ flex: 1, minWidth: 0, gap: 1, minHeight: 40, justifyContent: 'center' }}>
        <Text fontSize={13.5} numberOfLines={1} fontWeight="bold" color={scheme.onSurface}>
          {vehicle.approach ? s.map.approaching : formatStopTitle(vehicle.nextStopName ?? vehicle.line)}
        </Text>
        {vehicle.nextStopName && (
          <Text fontSize={12} numberOfLines={1} color={follow ? scheme.primary : scheme.onSurfaceVariant}>
            {s.liveMap.nextStop(formatStopTitle(vehicle.nextStopName))}
          </Text>
        )}
      </Pressable>
      {hasApproach && (
        <IconButton grouped icon="route" label={s.map.focusApproachA11y}
          onPress={() => { setFollow(false); map.evaluate('if (typeof fitApproach === "function") fitApproach();true;'); }} />
      )}
      <IconButton grouped icon="navigation" selected={follow} label={s.map.followVehicleA11y}
        onPress={() => setFollow(!follow)} />
    </View>
  ) : undefined;

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} />
      <View layout={{ position: 'absolute', top: insets.top + 8, left: insets.left + 12, right: insets.right + 12,
        flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={{
          background: scheme.surfaceContainerHigh,
          cornerRadius: 24,
          boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 16, color: '#00000055' }],
        }}>
          <IconButton grouped icon="arrow-back" label={s.map.backA11y} onPress={nav.goBack} />
        </View>
        <View layout={{ flex: 1 }} style={{
          background: scheme.surfaceContainerHigh,
          cornerRadius: shape.full,
          boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 16, color: '#00000055' }],
        }}>
          <Pressable label={s.map.fitRouteA11y}
            onPress={() => { choose(null); if (!stage) mailMap(map, { t: 'fit', pad: padding }); }}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 46, paddingHorizontal: 14 }}>
            <Text fontSize={14} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>
              {`${connection.departAt} → ${connection.arriveAt}`}
            </Text>
            <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1} layout={{ flex: 1 }}>
              {`· ${ready ? s.common.durMin(connection.durationMin) : s.map.assembling} · ${formatStopTitle(connection.toTitle)}`}
            </Text>
          </Pressable>
        </View>
      </View>
      {ready && (
        <MapButtons bottom={deckHeight + 16} send={(message) => mailMap(map, message)} onPan={() => setFollow(false)}>
          <IconButton grouped icon="center-focus-strong" label={s.map.fitRouteA11y} selected={!stage && !follow}
            onPress={() => { choose(null); if (!stage) mailMap(map, { t: 'fit', pad: padding }); }} />
          <IconButton grouped icon="layers" label={s.map.togglePoiA11y} selected={pois} onPress={() => setPois(!pois)} />
        </MapButtons>
      )}
      <StageDeck stages={stages} selected={stage} onSelect={choose}
        collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} headerContext={headerContext} />
    </View>
  );
}

export const RouteMapHero = memo(function RouteMapHero({ connection, onBack, onOpenMap, previewRef, previewReady, actions, centerChip }: {
  connection: Connection;
  onBack: () => void;
  onOpenMap: (stageId?: string) => void;
  previewRef?: Ref<ViewRef>;
  previewReady: boolean;
  actions?: ReactNode;
  centerChip?: string;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const route = useMemo(() => buildMapRoute(connection), [connection]);
  const stages = useMemo(() => buildMapStages(route), [route]);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const selected = stages.find((stage) => stage.id === selectedStageId) ?? null;
  const heroHeight = (expanded ? 340 : 210) + insets.top;

  return (
    <View layout={{ gap: 8 }}>
      <View ref={previewRef} layout={{ height: heroHeight, width: '100%', overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainerLowest }}>
        {previewReady ? (
          <RouteMapSurface connection={connection} preview selectedLegId={selected?.legId ?? null} previewHeight={heroHeight} />
        ) : (
          <View layout={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="map" size={30} color={scheme.onSurfaceVariant} />
          </View>
        )}
        <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: insets.top + 64 }}
          isUserInteractionEnabled={false}
          style={{
            background: {
              type: 'linear-gradient',
              colors: ['#00000099', '#00000000'],
              start: { x: 0.5, y: 0 },
              end: { x: 0.5, y: 1 },
            },
          }} />
        <View layout={{ position: 'absolute', top: insets.top + 8, left: insets.left + 12, right: insets.right + 12,
          flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <View style={{
            background: scheme.surfaceContainerHigh,
            cornerRadius: 24,
            boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 12, color: '#00000055' }],
          }}>
            <IconButton grouped icon="arrow-back" label={s.map.backA11y} onPress={onBack} />
          </View>
          {centerChip ? (
            <View layout={{ flexShrink: 1, paddingHorizontal: 12, paddingVertical: 8 }}
              style={{
                background: scheme.surfaceContainerHigh,
                cornerRadius: shape.full,
                boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 12, color: '#00000055' }],
              }}>
              <Text fontSize={12.5} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>
                {centerChip}
              </Text>
            </View>
          ) : null}
          <View layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 2 }}
            style={{
              background: scheme.surfaceContainerHigh,
              cornerRadius: shape.full,
              boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 12, color: '#00000055' }],
            }}>
            {actions}
            <IconButton grouped icon="open-in-full" label={s.map.openFullscreen} onPress={() => onOpenMap(selected?.id)} />
          </View>
        </View>
        <View layout={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 42 }}
          isUserInteractionEnabled={false}
          style={{
            background: {
              type: 'linear-gradient',
              colors: ['#00000000', scheme.surface],
              start: { x: 0.5, y: 0 },
              end: { x: 0.5, y: 1 },
            },
          }} />
        <Pressable label={s.map.expandHeroA11y} haptic="selection" onPress={() => setExpanded((prev) => !prev)}
          layout={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 44, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 6 }}>
          <View layout={{ width: 38, height: 4 }} style={{ background: scheme.outline, opacity: 0.65, cornerRadius: 2 }} />
        </Pressable>
      </View>
      {stages.length > 1 && (
        <ScrollView layout={{ height: 44, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
          <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14 }}>
            <Pressable label={s.map.showWholeRoute} selected={!selected} haptic="selection"
              onPress={() => setSelectedStageId(null)}
              layout={{ minHeight: 40, paddingHorizontal: 13, justifyContent: 'center' }}
              style={{
                background: selected ? scheme.surfaceContainer : scheme.primaryContainer,
                cornerRadius: shape.full,
              }}>
              <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
                color={selected ? scheme.onSurfaceVariant : scheme.onPrimaryContainer}>
                {s.map.showWholeRoute}
              </Text>
            </Pressable>
            {stages.map((stage) => {
              const active = selected?.id === stage.id;
              const walk = stage.leg.mode === 'walk';
              const stopLabel = formatStopTitle(stage.toStop);
              return (
                <Pressable key={stage.id} label={`${stage.stageNumber}. ${stopLabel}`} selected={active} haptic="selection"
                  onPress={() => setSelectedStageId(active ? null : stage.id)}
                  layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 12, maxWidth: 210 }}
                  style={{
                    background: active ? scheme.primaryContainer : scheme.surfaceContainer,
                    cornerRadius: shape.full,
                  }}>
                  {walk ? (
                    <>
                      <Icon name="directions-walk" size={14}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                      <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" numberOfLines={1}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {formatWalkDistance(stage.walkM ?? 0)}
                      </Text>
                    </>
                  ) : (
                    <>
                      <RouteLineBadge compact leg={{ mode: stage.leg.mode, line: stage.leg.line }} />
                      <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" numberOfLines={1}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {stopLabel}
                      </Text>
                    </>
                  )}
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      )}
    </View>
  );
});

export function LiveMap() {
  const { params } = useKilometrRoute<'LiveMap'>();
  const s = useStrings();
  useThemeSetting();
  const city = useActiveCityId();
  const center = getCity(city).center;
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const [map] = useState(() => new TransitMap());
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [tilesAvailable, setTilesAvailable] = useState(true);
  const [failure, setFailure] = useState(false);
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [stopId, setStopId] = useState<string | null>(null);
  const [disruptionId, setDisruptionId] = useState<string | null>(null);
  const [poiId, setPoiId] = useState<number | null>(null);
  const [showStops, setShowStops] = useState(true);
  const [showPois, setShowPois] = useState(true);
  const [showDisruptions, setShowDisruptions] = useState(true);
  const [showDelays, setShowDelays] = useState(true);
  const [delayId, setDelayId] = useState<string | null>(null);
  const [delayHubs, setDelayHubs] = useState<Awaited<ReturnType<typeof fetchBackendDelayHubs>>>(null);
  const [delaySegments, setDelaySegments] = useState<LiveMapDelaySegmentItem[]>([]);
  const [viewport, setViewport] = useState<Viewport>();
  const pois = useViewportPois(city, showPois, viewport);
  const [news, setNews] = useState<MpkNewsItem[]>([]);
  const [schedule, setSchedule] = useState<Awaited<ReturnType<typeof loadLiveMapSchedule>>>(null);
  const [vehicles, setVehicles] = useState<TrackedVehicle[]>([]);
  const [liveWaitExpired, setLiveWaitExpired] = useState(false);
  const [mode, setMode] = useState<LiveModeFilter>('all');
  const [lineFilter, setLineFilter] = useState<string | null>(null);
  const [follow, setFollow] = useState(false);
  const [boardExpanded, setBoardExpanded] = useState(false);
  const [now, setNow] = useState(() => warsawNow().sec);
  const [routeStop, setRouteStop] = useState<LiveMapStopItem>();
  const [nationalRoute, setNationalRoute] = useState<{
    vehicleId: string;
    data: NonNullable<Awaited<ReturnType<typeof resolveNationalTrainVehicleRoute>>>;
  }>();
  const { resources, failed } = useMapResources(null, revision);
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
  }, [city]));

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
  }, [city]));

  useFocusEffect(useCallback(() => {
    if (!showDelays) return;
    const controller = new AbortController();
    setDelayHubs(null);
    function refresh() {
      void fetchBackendDelayHubs(city, null, controller.signal).then((value) => {
        if (!controller.signal.aborted) setDelayHubs(value);
      }).catch(() => undefined);
    }
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [city, showDelays]));

  const disruptions = useMemo(() => buildLiveMapDisruptions(news, schedule ? gtfsStore : null, schedule?.dayIndex),
    [news, schedule]);
  const disruption = showDisruptions ? disruptions.find((item) => item.id === disruptionId) : undefined;
  const poi = showPois ? pois.find((item) => item.id === poiId) : undefined;
  const corridors = useMemo(() => showDelays && schedule && vehicles.length
    ? buildLiveMapDelayCorridors(vehicles, gtfsStore, schedule.dayIndex, city, delayHubs)
    : [], [city, delayHubs, schedule, showDelays, vehicles]);
  const delay = showDelays ? corridors.find((item) => item.id === delayId) : undefined;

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
      disruptions: disruptions.map(({ id, shortLabel, severity, lat, lon, affectedStops, corridorCoords }) => ({
        id, label: shortLabel, severity, lat, lon, corridorCoords,
        stopPoints: affectedStops.map((stop) => [stop.lon, stop.lat]),
      })),
    });
  }, [disruptionId, disruptions, map, ready, showDisruptions]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'pois', pois, selectedPoiId: poiId, visible: showPois });
  }, [map, poiId, pois, ready, showPois]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'delaySegments', segments: delaySegments, selectedDelayId: delayId, visible: showDelays });
  }, [delayId, delaySegments, map, ready, showDelays]);

  useEffect(() => {
    if (!resources) return;
    setReady(false);
    setRendered(false);
    setTilesAvailable(true);
    setFailure(false);
    const html = buildLiveVehiclesMapDocument({
      center: [center.lon, center.lat], offlineBase: resources.base, mapLibreHead: resources.head,
      vehicles: [], stops: [], selectedId: null, selectedStopId: null, userPos: null,
    });
    map.load(html, resources.base ?? undefined);
  }, [center, map, resources]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'vehicles', vehicles: mapVehicles, selectedId: vehicleId });
  }, [map, ready, mapVehicles, vehicleId]);

  const selected = vehicles.find((vehicle) => vehicle.vehicleId === vehicleId);
  const localRoute = useMemo(() => selected && schedule
    ? buildSelectedVehicleRoute(selected, gtfsStore, schedule.dayIndex, city, selected.bearing)
    : null, [city, schedule, selected]);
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
  const vehicleRoute = localRoute ?? national?.route;
  const localUpcoming = useMemo(() => selected && schedule ? getVehicleUpcomingBoard(selected, gtfsStore, now) : [],
    [selected, schedule, now]);
  const upcoming = localUpcoming.length > 0 ? localUpcoming : national?.upcoming ?? [];
  const departures = useMemo(() => selectedStop && schedule ? getStopDepartureBoard(
    selectedStop.id, gtfsStore, schedule.dayIndex, schedule.offsets, vehicles, liveTracker.getTripDelays(), now, city,
  ) : [], [city, now, schedule, selectedStop, vehicles]);
  const boarded = useMemo(() => selected && schedule ? buildBoardedOriginFromVehicle(selected, gtfsStore) : null,
    [selected, schedule]);
  const matchedTrip = selected?.matchedTripId ? gtfsStore.trips.get(selected.matchedTripId) : undefined;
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
  const bodyHeight = rowCount ? liveBoardListHeight(rowCount, !!selected, boardExpanded, boardSize.windowHeight)
    : selected ? 36 : 44;
  const boardHeight = departureBoardOpen
    ? 104 + bodyHeight + (selected ? 84 : 0) + Math.max(insets.bottom, 16) : 0;

  useEffect(() => {
    if (ready) mailMap(map, { t: 'pad', bottom: boardHeight || insets.bottom });
  }, [boardHeight, insets.bottom, map, ready]);

  const clearSelection = useCallback(() => {
    setVehicleId(null);
    setStopId(null);
    setDisruptionId(null);
    setPoiId(null);
    setDelayId(null);
    setRouteStop(undefined);
    setFollow(false);
    setBoardExpanded(false);
    setNationalRoute(undefined);
  }, []);

  const hasSelection = !!(vehicleId || stopId || disruptionId || poiId !== null || delayId);
  useEffect(() => {
    nav.setOptions({ onAndroidBackPress: hasSelection ? clearSelection : undefined });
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
      if (data.t === 'tiles') setTilesAvailable(data.ok);
      if (data.t === 'error') setFailure(true);
      if (data.t === 'userDrag') setFollow(false);
      if (data.t === 'select') selectVehicle(data.vehicleId);
      if (data.t === 'selectStop') selectStop(data.stopId);
      if (data.t === 'clearSelect') clearSelection();
      if (data.t === 'selectDisruption') { clearSelection(); setDisruptionId(data.disruptionId); }
      if (data.t === 'selectPoi') { clearSelection(); setPoiId(data.poiId); }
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

  useEffect(() => {
    if (!ready) return;
    mailMap(map, { t: 'selectedRoute', route: vehicleRoute ? {
      color: vehicleRoute.color, coords: vehicleRoute.coords,
      stops: vehicleRoute.stops.map(({ stopId: id, stopName: name, lat, lon, passed, isNext }) =>
        ({ id, name, lat, lon, passed, isNext })),
    } : null });
  }, [map, ready, vehicleRoute]);

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} />
      {!rendered && !failure && !failed && (
        <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: scheme.surface }}>
          <Text color={scheme.onSurfaceVariant}>{s.compass.mapLoading}</Text>
        </View>
      )}
      {ready && !poi && !disruption && !delay &&
        <MapButtons bottom={departureBoardOpen ? boardHeight + 14 : insets.bottom + 28}
          send={(message) => mailMap(map, message)} onPan={() => setFollow(false)}>
          {selected && <IconButton icon="my-location" label={s.liveMap.followVehicleA11y} selected={follow}
            onPress={() => setFollow(!follow)} />}
          {selected && vehicleRoute && <IconButton icon="route" label={s.liveMap.fitRouteA11y}
            onPress={() => { setFollow(false); mailMap(map, { t: 'fitRoute' }); }} />}
        </MapButtons>}
      <View layout={{ position: 'absolute', top: insets.top + 10, left: insets.left + 12, right: insets.right + 12, gap: 8 }}>
        <LiveMapControls vehicles={vehicles} visibleCount={mapVehicles.length} stops={stops} mode={mode} line={lineFilter}
          waiting={getCity(city).features.live && !liveWaitExpired && !vehicles.length}
          offline={!tilesAvailable} onBack={nav.goBack} onMode={(value) => { clearSelection(); setMode(value); setLineFilter(null); }}
          onLine={(line) => {
            clearSelection();
            setMode('all');
            setLineFilter(line);
            const key = normalizeMapSearch(line);
            const vehicle = vehicles.find((item) => [item.line, ...(item.aliases ?? [])]
              .some((name) => normalizeMapSearch(name) === key));
            if (vehicle) mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: 14.5 });
          }}
          onStop={selectStop} layers={[
            { icon: 'directions-bus', title: s.liveMap.filterStops, active: showStops, toggle: () => setShowStops(!showStops) },
            { icon: 'place', title: s.liveMap.filterPois, active: showPois, toggle: () => setShowPois(!showPois) },
            { icon: 'traffic', title: s.liveMap.filterDelays, active: showDelays, toggle: () => setShowDelays(!showDelays) },
            ...(getCity(city).features.news ? [{ icon: 'warning' as const, title: s.liveMap.filterDisruptions,
              active: showDisruptions, toggle: () => setShowDisruptions(!showDisruptions) }] : []),
          ]} />
        {failed || failure ? (
          <View layout={{ padding: 12, gap: 8, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
            <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.map.mapLoadFail}</Text>
            <Button variant="tonal" icon="refresh" title={s.map.retryMap} onPress={() => setRevision((value) => value + 1)} />
          </View>
        ) : null}
      </View>
      <View layout={{ position: 'absolute', bottom: insets.bottom + 14, left: insets.left + 12, right: insets.right + 12, gap: 8 }}>
        {disruption && (
          <View style={{
            background: scheme.surfaceContainerLow,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
          }}>
            <Pressable label={disruption.headline} onPress={() => nav.push('Article', { item: disruption.newsItem })}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}>
              <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                style={{ background: scheme.warningContainer, cornerRadius: 13 }}>
                <Icon name="warning" size={19} color={scheme.onWarningContainer} />
              </View>
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{disruption.headline}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.warning}>{s.liveMap.disruptionOpenArticleCta}</Text>
              </View>
              <IconButton grouped icon="close" label={s.liveMap.closeSheetA11y} onPress={() => setDisruptionId(null)} />
            </Pressable>
          </View>
        )}
        {delay && (
          <View style={{
            background: scheme.surfaceContainerLow,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
          }}>
            <Pressable label={delay.title} onPress={() => setDelayId(null)}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}>
              <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                style={{ background: scheme.surfaceContainerHigh, cornerRadius: 13 }}>
                <Icon name="traffic" size={19} color={scheme.warning} />
              </View>
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{formatStopTitle(delay.title)}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.warning}>{s.liveMap.delayAvgNow(Math.round(delay.avgDelaySec / 60))}</Text>
              </View>
              <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
            </Pressable>
          </View>
        )}
        {poi && (
          <View style={{
            background: scheme.surfaceContainerLow,
            cornerRadius: 24,
            cornerCurve: 'continuous',
            boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 22, color: '#00000066' }],
          }}>
            <Pressable label={poi.name} onPress={() => {
              nav.navigate('Planner', { destination: {
                id: `poi:${poi.id}`, title: poi.name, address: poi.address, lat: poi.lat, lon: poi.lon, kind: 'place',
              } });
            }}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}>
              <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                style={{ background: scheme.primaryContainer, cornerRadius: 13 }}>
                <Icon name="place" size={19} color={scheme.onPrimaryContainer} />
              </View>
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{poi.name}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.primary}>{s.liveMap.poiRouteCta}</Text>
              </View>
              <IconButton grouped icon="close" label={s.liveMap.poiCloseA11y} onPress={() => setPoiId(null)} />
            </Pressable>
          </View>
        )}
      </View>
      {departureBoardOpen && <View layout={{ position: 'absolute', bottom: 0, left: 0, right: 0 }}>
        {selectedStop && (
          <LiveStopBoard key={selectedStop.id} stop={selectedStop} departures={departures} scheduleAvailable={!!schedule}
            now={now} onVehicle={selectVehicle} onClose={clearSelection} size={boardSize} cityId={city} />
        )}
        {selected && (
          <>
            <LiveVehicleBoard key={selected.vehicleId} vehicle={selected} direction={boarded?.direction ?? matchedTrip?.trip_headsign}
              nextStops={upcoming} now={now} onStop={selectStop} onClose={clearSelection}
              size={boardSize} distance={vehicleDistance} cityId={city}
              onTimetable={() => nav.push('Line', { routeId: matchedTrip?.route_id ?? '', line: selected.line,
                vehicle: { mode: selected.type, tripId: national?.route.tripId ?? selected.matchedTripId,
                  direction: boarded?.direction ?? matchedTrip?.trip_headsign } })}
              onBoard={boarded ? () => {
                setPendingBoardedOrigin({ origin: boarded, target: params?.returnTo ?? 'home', openDestination: !params?.returnTo });
                nav.goBack();
              } : undefined} />
          </>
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
  const route = useMemo(() => buildMapRoute(params.connection), [params.connection]);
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
    void routeFootLocal([walkStart, [stopLat, stopLon]], controller.signal).then((coords) => {
      if (!controller.signal.aborted) setWalkPath(coords ? { to: stopKey, coords } : undefined);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [arrived, focused, riding, stopKey, stopLat, stopLon, walkStart]);

  const ride = target && riding ? rideNavigation(target, now, vehicles, location) : null;
  useEffect(() => {
    if (!ready || !target) return;
    const colors = getLineColors(target.leg.line ?? '', target.leg.mode);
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
  }, [location, map, ready, ride, riding, stop, stopKey, target, walkPath]);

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
