import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TransitMap } from 'app-transitmap';
import { registerView, ScrollView, ScrollViewContent, Text, View, viewPropsSetters, useSafeAreaInsets, type SharedViewProps } from 'nitro-ui-renderer';
import { getCity } from '../../src/cities';
import { distanceMeters, secondsToTimeString, warsawNow } from '../../src/gtfs/geo';
import { loadBundledMapLibreHead } from '../../src/map/bundledMapLibre';
import { routeBridgeKey, routeCenter, toGeoJson } from '../../src/map/routeViewport';
import { buildNavMapDocument } from '../../src/map/navMapDocument';
import { buildRouteMapDocument } from '../../src/map/routeMapDocument';
import { buildLiveVehiclesMapDocument, type LiveMapDelaySegmentItem, type LiveMapInMessage, type LiveMapVehicleItem } from '../../src/map/liveVehiclesMapDocument';
import type { MapInMessage, MapOutMessage, MapRoute, MapStop } from '../../src/map/types';
import { useActiveCityId } from '../../src/services/cityStore';
import { setPendingBoardedOrigin } from '../../src/services/boardedOriginSelection';
import { useCurrentLocation } from '../../src/services/currentLocation';
import { routeFootLocal } from '../../src/services/footRouter';
import { fetchBackendDelayHubs } from '../../src/services/kilometrApi';
import { getLineColors } from '../../src/services/lineIdentity';
import { buildLiveMapStops, buildSelectedVehicleRoute, getStopDepartureBoard, getVehicleUpcomingBoard, loadLiveMapSchedule } from '../../src/services/liveMapBoard';
import { buildLiveMapDisruptions } from '../../src/services/liveMapDisruptions';
import { buildLiveMapDelayCorridors, polylineMidpointLonLat, resolveRoadCorridorGeometry } from '../../src/services/liveMapDelays';
import { liveTracker } from '../../src/services/liveTracker';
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
import { gtfsStore } from '../../src/services/routing/store';
import { useThemeSetting } from '../../src/theme/personalization';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { Connection, VehiclePosition } from '../../src/types/models';
import { Action, IconButton, Page, Pressable } from './layout';
import { ScreenHeader } from './ConnectionVisuals';
import { Icon, type IconName } from './icons';
import { Button } from './Controls';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { useFocusEffect } from './platform/focus';
import { Linking } from './platform/runtime';
import { MapButtons, StageDeck, useMapVehicle } from './MapTools';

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

function useMapResources(route: MapRoute | null, revision: number) {
  const [resources, setResources] = useState<{ head: string; base: string | null }>();
  const [failed, setFailed] = useState(false);
  const city = useActiveCityId();
  useEffect(() => {
    let active = true;
    let lease: MapServerLease | undefined;
    setResources(undefined);
    setFailed(false);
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
  }, [route, city, revision]);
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

export function TripMap() {
  const { params } = useKilometrRoute<'TripMap'>();
  const connection = useEnrichedConnection(params.connection);
  return <RouteMapSurface connection={connection ?? params.connection} selectedLegId={params.stageId} />;
}

export function RouteMapSurface({ connection, preview = false, selectedLegId = null }: {
  connection: Connection; preview?: boolean; selectedLegId?: string | null;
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
  const vehicle = useMapVehicle(route, geometry);
  const city = useActiveCityId();
  const insets = useSafeAreaInsets();
  const nav = useKilometrNavigation();
  const [map] = useState(() => new TransitMap());
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<MapStop>();
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const { resources, failed: resourceError } = useMapResources(route, revision);
  const deckHeight = (collapsed ? 70 : 150) + insets.bottom;
  const padding = useMemo<[number, number, number, number]>(() => preview ? [32, 28, 32, 28]
    : [insets.top + 88, 72, deckHeight + 20, 32], [preview, deckHeight, insets.top]);

  useEffect(() => {
    if (!resources) return;
    setReady(false);
    setFailed(false);
    const center = getCity(city).center;
    const html = buildRouteMapDocument({
      route, center: routeCenter(route) ?? [center.lon, center.lat],
      padding: preview ? [32, 28, 32, 28] : [126, 72, 196, 32], showPoi: !preview,
      maxZoom: preview ? 16 : 17, fitOnGeometry: true,
      mapLibreHead: resources.head, offlineBase: resources.base,
    });
    map.load(html, resources.base ?? undefined);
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
  }, [map, ready, preview, pois]);

  useEffect(() => {
    if (!ready) return;
    mailMap(map, { t: 'vehicle', vehicle });
    if (follow && vehicle) mailMap(map, { t: 'center', lat: vehicle.lat, lon: vehicle.lon, zoom: 15.6 });
  }, [map, ready, vehicle, follow]);

  const choose = useCallback((id: string | null) => {
    setFollow(false);
    setSelected(undefined);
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
    if (message.t === 'stopTap') {
      setSelected(route.legs.flatMap(({ stops }) => stops).find((stop) => stop.id === message.stopId));
    }
  }, [route, choose]);

  if (preview) {
    return (
      <View layout={{ height: 256, overflow: 'hidden' }} style={{ background: scheme.surfaceContainerLowest }}>
        <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} isUserInteractionEnabled={false} />
        {(!ready || failed || resourceError) && (
          <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 12, right: 12, justifyContent: 'center' }}>
            {failed || resourceError ? <Action title={s.map.retryMap} detail={s.map.mapLoadFail} onPress={() => setRevision((value) => value + 1)} />
              : <Text textAlign="center" fontSize={14} color={scheme.onSurfaceVariant}>{s.map.assembling}</Text>}
          </View>
        )}
      </View>
    );
  }
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} />
      <View layout={{ position: 'absolute', top: insets.top + 10, left: insets.left + 12, right: insets.right + 12,
        flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <IconButton icon="arrow-back" label={s.map.backA11y} onPress={nav.goBack} />
        <View layout={{ flex: 1, gap: 4, paddingHorizontal: 16, paddingVertical: 10 }}
          style={{ background: scheme.surfaceContainerHigh, cornerRadius: 22 }}>
          <Text fontSize={14} numberOfLines={1} fontWeight="bold" color={scheme.onSurface}>{connection.fromTitle} → {connection.toTitle}</Text>
          <Text fontSize={12} color={scheme.onSurfaceVariant}>{ready
            ? connection.departAt + ' → ' + connection.arriveAt + ' · ' + s.common.durMin(connection.durationMin) : s.map.assembling}</Text>
        </View>
      </View>
      {ready && <MapButtons bottom={deckHeight + 14} send={(message) => mailMap(map, message)} onPan={() => setFollow(false)}>
        {vehicle && <IconButton icon="navigation" label={s.map.followVehicleA11y} selected={follow} onPress={() => setFollow(!follow)} />}
        <IconButton icon="center-focus-strong" label={s.map.fitRouteA11y} selected={!stage && !follow}
          onPress={() => { choose(null); if (!stage) mailMap(map, { t: 'fit', pad: padding }); }} />
        <IconButton icon="layers" label={s.map.togglePoiA11y} selected={pois} onPress={() => setPois(!pois)} />
      </MapButtons>}
      <StageDeck stages={stages} selected={stage} onSelect={choose} collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} />
      <View layout={{ position: 'absolute', bottom: deckHeight + 12, left: insets.left + 12, right: insets.right + 66, gap: 8 }}>
        {(failed || resourceError) && (
          <View layout={{ padding: 12, gap: 8 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
            <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.map.mapLoadFail}</Text>
            <Button variant="tonal" icon="refresh" title={s.map.retryMap} onPress={() => setRevision((value) => value + 1)} />
          </View>
        )}
        {selected && (
          <Pressable label={selected.name} onPress={() => setSelected(undefined)}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}>
            <Icon name="place" size={20} color={scheme.primary} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{selected.name}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.map.closeStopA11y}</Text>
            </View>
          </Pressable>
        )}
      </View>
    </View>
  );
}

export function RouteMapCard({ connection, onOpenMap }: { connection: Connection; onOpenMap: (stageId?: string) => void }) {
  const s = useStrings();
  const route = useMemo(() => buildMapRoute(connection), [connection]);
  const stages = useMemo(() => buildMapStages(route), [route]);
  const [mounted, setMounted] = useState(false);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const selected = stages.find((stage) => stage.id === selectedStageId) ?? null;
  const subtitle = `${connection.departAt} → ${connection.arriveAt} • ${s.common.durMin(connection.durationMin)}`;
  return (
    <View layout={{ padding: 14, gap: 12, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
          <View layout={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.primaryContainer, cornerRadius: 14 }}>
            <Icon name="map" size={19} color={scheme.onPrimaryContainer} />
          </View>
          <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text fontSize={16} lineHeight={20} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{s.map.title}</Text>
            <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{subtitle}</Text>
          </View>
        </View>
        <Pressable label={s.map.openFullscreen} onPress={() => onOpenMap(selected?.id)}
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14, borderWidth: 0.5 }}
          style={{ background: scheme.secondaryContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
          <Icon name="fullscreen" size={16} color={scheme.onSecondaryContainer} />
          <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.onSecondaryContainer}>{s.map.openFullscreen}</Text>
        </Pressable>
      </View>
      <View layout={{ overflow: 'hidden', borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: 22 }}>
        {mounted ? <RouteMapSurface connection={connection} preview selectedLegId={selected?.legId ?? null} />
          : <Pressable label={s.compass.mapTapToLoad} onPress={() => setMounted(true)}
              layout={{ height: 256, gap: 12, justifyContent: 'center', alignItems: 'center' }}>
              <View layout={{ width: 52, height: 52, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: scheme.primaryContainer, cornerRadius: 18 }}>
                <Icon name="place" color={scheme.onPrimaryContainer} size={24} />
              </View>
              <Text fontWeight="bold" color={scheme.onSurface}>{s.compass.mapTapToLoad}</Text>
            </Pressable>}
      </View>
      {stages.length > 1 && (
        <ScrollView layout={{ height: 48, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
          <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Pressable label={s.map.showWholeRoute} selected={!selected} onPress={() => { setMounted(true); setSelectedStageId(null); }}
              layout={{ minHeight: 44, paddingHorizontal: 14, justifyContent: 'center', borderWidth: selected ? 0.5 : 1.5 }}
              style={{ background: selected ? scheme.surfaceContainerLow : scheme.primaryContainer,
                borderColor: selected ? scheme.outlineVariant : scheme.primary, cornerRadius: selected ? 16 : shape.full }}>
              <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
                color={selected ? scheme.onSurfaceVariant : scheme.onPrimaryContainer}>{s.map.showWholeRoute}</Text>
            </Pressable>
            {stages.map((stage) => {
              const active = selected?.id === stage.id;
              const walk = stage.leg.mode === 'walk';
              return (
                <Pressable key={stage.id} label={`${stage.stageNumber}. ${stage.toStop}`} selected={active}
                  onPress={() => { setMounted(true); setSelectedStageId(active ? null : stage.id); }}
                  layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14,
                    borderWidth: active ? 1.5 : 0.5, maxWidth: 236 }}
                  style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerLow,
                    borderColor: active ? scheme.primary : scheme.outlineVariant, cornerRadius: active ? shape.full : 16 }}>
                  <Text fontSize={type.labelSmall.fontSize} fontWeight="bold"
                    color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{`${stage.stageNumber}.`}</Text>
                  {walk ? (
                    <>
                      <Icon name="directions-walk" size={14} color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                      <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" numberOfLines={1}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {formatWalkDistance(stage.walkM ?? 0)}
                      </Text>
                    </>
                  ) : (
                    <>
                      <RouteLineBadge compact leg={{ mode: stage.leg.mode, line: stage.leg.line }} />
                      <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" numberOfLines={1}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{stage.toStop}</Text>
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
}

export function LiveMap() {
  const { params } = useKilometrRoute<'LiveMap'>();
  const s = useStrings();
  const city = useActiveCityId();
  const center = getCity(city).center;
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const [map] = useState(() => new TransitMap());
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState(false);
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [stopId, setStopId] = useState<string | null>(null);
  const [disruptionId, setDisruptionId] = useState<string | null>(null);
  const [poiId, setPoiId] = useState<number | null>(null);
  const [showPois, setShowPois] = useState(false);
  const [showDisruptions, setShowDisruptions] = useState(true);
  const [showDelays, setShowDelays] = useState(false);
  const [delayId, setDelayId] = useState<string | null>(null);
  const [delayHubs, setDelayHubs] = useState<Awaited<ReturnType<typeof fetchBackendDelayHubs>>>(null);
  const [delaySegments, setDelaySegments] = useState<LiveMapDelaySegmentItem[]>([]);
  const [viewport, setViewport] = useState<{ bbox: [number, number, number, number]; zoom: number }>();
  const [pois, setPois] = useState<MapPoiItem[]>([]);
  const [news, setNews] = useState<MpkNewsItem[]>([]);
  const [schedule, setSchedule] = useState<Awaited<ReturnType<typeof loadLiveMapSchedule>>>(null);
  const [vehicles, setVehicles] = useState<LiveMapVehicleItem[]>([]);
  const { resources, failed } = useMapResources(null, revision);
  const focused = useRef(false);

  useEffect(() => {
    function refresh() {
      if (!focused.current) return;
      setVehicles(liveTracker.snapshot().map((vehicle) => ({
        id: vehicle.vehicleId, line: vehicle.line, mode: vehicle.type, lat: vehicle.lat, lon: vehicle.lon,
        delaySec: vehicle.delaySec, bearing: vehicle.bearing, updatedAt: vehicle.updatedAt,
        ...getLineColors(vehicle.line, vehicle.type, city),
      })));
    }
    function focus() {
      if (focused.current) return;
      focused.current = true;
      liveTracker.acquire(true);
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
    function refresh() {
      void loadLiveMapSchedule().then((value) => { if (active) setSchedule(value); }).catch(() => undefined);
    }
    refresh();
    const timer = setInterval(refresh, 120_000);
    return () => { active = false; clearInterval(timer); };
  }, [city]));

  const stops = useMemo(() => schedule ? buildLiveMapStops(gtfsStore, schedule.dayIndex, city) : [], [city, schedule]);
  const selectedStop = stops.find((stop) => stop.id === stopId);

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

  const disruptions = useMemo(() => buildLiveMapDisruptions(news, schedule ? gtfsStore : null, schedule?.dayIndex),
    [news, schedule]);
  const disruption = showDisruptions ? disruptions.find((item) => item.id === disruptionId) : undefined;
  const poi = showPois ? pois.find((item) => item.id === poiId) : undefined;
  const corridors = useMemo(() => showDelays && schedule && vehicles.length
    ? buildLiveMapDelayCorridors(liveTracker.snapshot(), gtfsStore, schedule.dayIndex, city, delayHubs)
    : [], [city, delayHubs, schedule, showDelays, vehicles]);
  const delay = showDelays ? corridors.find((item) => item.id === delayId) : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all(corridors.map(async ({ id, title, mode, waypoints, severity }) => {
      const coords = await resolveRoadCorridorGeometry(waypoints, mode, controller.signal);
      if (!coords || coords.length < 2) return [];
      const { lat, lon } = polylineMidpointLonLat(coords);
      return [{ id, label: title, coords, severity, anchorLat: lat, anchorLon: lon }];
    })).then((rows) => { if (!controller.signal.aborted) setDelaySegments(rows.flat()); });
    return () => controller.abort();
  }, [corridors]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'stops', stops, selectedStopId: stopId });
  }, [map, ready, stopId, stops]);

  useEffect(() => {
    if (!ready) return;
    mailMap(map, {
      t: 'disruptions', visible: showDisruptions, selectedDisruptionId: disruptionId,
      disruptions: disruptions.map(({ id, shortLabel, severity, lat, lon, affectedStops }) => ({
        id, label: shortLabel, severity, lat, lon,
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
    setFailure(false);
    const html = buildLiveVehiclesMapDocument({
      center: [center.lon, center.lat], offlineBase: resources.base, mapLibreHead: resources.head,
      vehicles: [], stops: [], selectedId: null, selectedStopId: null, userPos: null,
    });
    map.load(html, resources.base ?? undefined);
  }, [center, map, resources]);

  useEffect(() => {
    if (ready) mailMap(map, { t: 'vehicles', vehicles, selectedId: vehicleId });
  }, [map, ready, vehicles, vehicleId]);

  function receive(raw: string) {
    try {
      const data = JSON.parse(raw);
      if (data.t === 'ready') setReady(true);
      if (data.t === 'error') setFailure(true);
      if (['select', 'selectStop', 'selectDisruption', 'selectPoi', 'selectDelay', 'clearSelect'].includes(data.t)) {
        setVehicleId(null);
        setStopId(null);
        setDisruptionId(null);
        setPoiId(null);
        setDelayId(null);
      }
      if (data.t === 'select' && typeof data.vehicleId === 'string') {
        setVehicleId(data.vehicleId);
      }
      if (data.t === 'selectStop' && typeof data.stopId === 'string') {
        setStopId(data.stopId);
      }
      if (data.t === 'selectDisruption' && typeof data.disruptionId === 'string') setDisruptionId(data.disruptionId);
      if (data.t === 'selectPoi' && typeof data.poiId === 'number') setPoiId(data.poiId);
      if (data.t === 'selectDelay' && typeof data.delayId === 'string') setDelayId(data.delayId);
      if (data.t === 'viewport' && Array.isArray(data.bbox) && data.bbox.length === 4 &&
        data.bbox.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))) {
        liveTracker.setMapViewport(data.bbox);
        if (typeof data.zoom === 'number' && Number.isFinite(data.zoom)) {
          setViewport({ bbox: data.bbox, zoom: data.zoom });
        }
      }
    } catch { }
  }

  const selected = vehicleId ? liveTracker.snapshot().find((vehicle) => vehicle.vehicleId === vehicleId) : undefined;
  const vehicleRoute = useMemo(() => selected && schedule
    ? buildSelectedVehicleRoute(selected, gtfsStore, schedule.dayIndex, city, selected.bearing)
    : null, [city, schedule, selected]);
  const nextStop = selected && getVehicleUpcomingBoard(selected, gtfsStore, warsawNow().sec)[0];
  const boarded = selected && schedule ? buildBoardedOriginFromVehicle(selected, gtfsStore) : null;

  useEffect(() => {
    if (!ready) return;
    mailMap(map, { t: 'selectedRoute', route: vehicleRoute ? {
      color: vehicleRoute.color, coords: vehicleRoute.coords,
      stops: vehicleRoute.stops.map(({ stopId: id, stopName: name, lat, lon, passed, isNext }) =>
        ({ id, name, lat, lon, passed, isNext })),
    } : null });
  }, [map, ready, vehicleRoute]);

  const filterChip = (icon: IconName, title: string, active: boolean, onPress: () => void) => (
    <Pressable key={title} label={title} selected={active} onPress={onPress}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 42, paddingHorizontal: 12, borderWidth: 0.5 }}
      style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer,
        borderColor: active ? scheme.primary : scheme.outlineVariant, cornerRadius: shape.full }}>
      <Icon name={icon} size={16} color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
      <Text fontSize={type.labelMedium.fontSize} fontWeight={active ? 'bold' : 'semibold'}
        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{title}</Text>
    </Pressable>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={receive} />
      {ready && !selectedStop && !poi && !disruption && !vehicleId && !delayId &&
        <MapButtons bottom={insets.bottom + 28} send={(message) => mailMap(map, message)} />}
      <View layout={{ position: 'absolute', top: insets.top + 10, left: insets.left + 12, right: insets.right + 12, gap: 8 }}>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <IconButton icon="chevron-left" label={s.liveMap.backA11y} onPress={nav.goBack} />
          {filterChip('place', s.liveMap.filterPois, showPois, () => setShowPois(!showPois))}
          {filterChip('traffic', s.liveMap.filterDelays, showDelays, () => setShowDelays(!showDelays))}
          {getCity(city).features.news && filterChip('warning', s.liveMap.filterDisruptions, showDisruptions,
            () => setShowDisruptions(!showDisruptions))}
        </View>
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
          <Pressable label={disruption.headline} onPress={() => nav.push('Article', { item: disruption.newsItem })}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.warning, cornerRadius: shape.extraLarge }}>
            <Icon name="warning" size={20} color={scheme.warning} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{disruption.headline}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.liveMap.disruptionOpenArticleCta}</Text>
            </View>
            <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
          </Pressable>
        )}
        {delay && (
          <Pressable label={delay.title} onPress={() => setDelayId(null)}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
            <Icon name="traffic" size={20} color={scheme.warning} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{delay.title}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.liveMap.delayAvgNow(Math.round(delay.avgDelaySec / 60))}</Text>
            </View>
          </Pressable>
        )}
        {poi && (
          <Pressable label={poi.name} onPress={() => {
            nav.navigate('Planner', { destination: {
              id: `poi:${poi.id}`, title: poi.name, address: poi.address, lat: poi.lat, lon: poi.lon, kind: 'place',
            } });
          }}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
            <Icon name="place" size={20} color={scheme.primary} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{poi.name}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.liveMap.poiRouteCta}</Text>
            </View>
            <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
          </Pressable>
        )}
        {selectedStop && (
          <Pressable label={selectedStop.name} onPress={() => nav.push('StopBoard', { id: selectedStop.id, name: selectedStop.name })}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
            <Icon name="directions-bus" size={20} color={scheme.primary} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{selectedStop.name}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.liveMap.stopBoardTitle}</Text>
            </View>
            <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
          </Pressable>
        )}
        {selected && (
          <View layout={{ gap: 10, padding: 14, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Icon name="sensors" size={20} color={scheme.primary} />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.map.liveVehiclePill(selected.line)}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                  {nextStop ? s.liveMap.nextStop(nextStop.stopName) : s.liveMap.vehicleNoStops}
                </Text>
              </View>
            </View>
            {boarded && <Button variant="filled" icon="directions" title={s.liveMap.boardCta} onPress={() => {
              setPendingBoardedOrigin({ origin: boarded, target: params?.returnTo ?? 'home', openDestination: !params?.returnTo });
              nav.goBack();
            }} />}
          </View>
        )}
      </View>
    </View>
  );
}

export function StopBoard() {
  const s = useStrings();
  const city = useActiveCityId();
  const navigation = useKilometrNavigation();
  const { params } = useKilometrRoute<'StopBoard'>();
  const [schedule, setSchedule] = useState<Awaited<ReturnType<typeof loadLiveMapSchedule>>>();
  const [current, setCurrent] = useState(() => warsawNow().sec);
  const [, refreshLive] = useState(0);

  useFocusEffect(useCallback(() => {
    let active = true;
    liveTracker.acquire();
    function refreshSchedule() {
      void loadLiveMapSchedule().then((value) => { if (active) setSchedule(value); }).catch(() => {
        if (active) setSchedule(null);
      });
    }
    refreshSchedule();
    const timer = setInterval(() => setCurrent(warsawNow().sec), 15_000);
    const reload = setInterval(refreshSchedule, 120_000);
    const unsubscribe = liveTracker.subscribe(() => refreshLive((value) => value + 1));
    return () => {
      active = false;
      clearInterval(timer);
      clearInterval(reload);
      unsubscribe();
      liveTracker.release();
    };
  }, []));

  const departures = schedule ? getStopDepartureBoard(
    params.id, gtfsStore, schedule.dayIndex, schedule.offsets, liveTracker.snapshot(),
    liveTracker.getTripDelays(), current, city,
  ) : [];
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.liveMap.stopBoardTitle} back={navigation.goBack} />
    <Page horizontal={14} gap={10}>
      <Text fontSize={type.headlineSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{params.name}</Text>
      {schedule === undefined && <Text color={scheme.onSurfaceVariant}>{s.lineTimetable.loading}</Text>}
      {schedule === null && <Button variant="tonal" icon="download" title={s.routes.downloadAction}
        onPress={() => navigation.push('Timetable')} />}
      {schedule === null && <Text color={scheme.onSurfaceVariant}>{s.liveMap.stopBoardUnavailable}</Text>}
      {schedule && !departures.length && <Text color={scheme.onSurfaceVariant}>{s.liveMap.stopNoDepartures}</Text>}
      {departures.length > 0 && (
        <View style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }} layout={{ paddingHorizontal: 14 }}>
          {departures.map((item, index) => (
            <View key={item.tripId}>
              {index > 0 && <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant }} />}
              <Pressable label={`${item.line} · ${item.headsign}`}
                onPress={() => navigation.push('Line', { routeId: item.routeId, line: item.line })}
                layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, paddingVertical: 10 }}>
                <View layout={{ minWidth: 54, minHeight: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 }}
                  style={{ background: scheme.surfaceContainerHigh, cornerRadius: 10 }}>
                  <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{item.line}</Text>
                </View>
                <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" numberOfLines={1} color={scheme.onSurface}>{item.headsign}</Text>
                  <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                    {item.live ? s.liveMap.departInMin(Math.max(0, Math.ceil((item.expectedSec - current) / 60))) : s.liveMap.scheduledOnly}
                  </Text>
                </View>
                <View layout={{ alignItems: 'flex-end', gap: 1 }}>
                  <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={item.live ? scheme.primary : scheme.onSurface}>
                    {secondsToTimeString(item.expectedSec)}
                  </Text>
                </View>
                <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
              </Pressable>
            </View>
          ))}
        </View>
      )}
    </Page>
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

  const stopName = target?.end ? target.leg.toStop : target?.leg.fromStop;
  const title = arrived ? s.notification.arrivedTitle
    : riding ? s.compass.alightAt(stopName ?? '') : s.compass.boardAt(stopName ?? '');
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
      <View layout={{ position: 'absolute', top: insets.top + 10, left: 12 }}>
        <IconButton icon="chevron-left" label={s.map.backA11y} onPress={guideNav.goBack} />
      </View>
      <View layout={{ position: 'absolute', bottom: insets.bottom + 14, left: 12, right: 12, gap: 10, padding: 16, borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
        {target && <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{title}</Text>}
        {ride?.nextStop && <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{`${s.compass.nextStop} · ${ride.nextStop}`}</Text>}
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
