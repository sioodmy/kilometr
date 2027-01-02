import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { TransitMap } from 'app-transitmap';
import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { distanceMeters } from '../../src/gtfs/geo';
import {
  buildHub3DDocument,
  formatHub3DStop,
  type Hub3DOutMessage,
  type Hub3DThemeTokens,
  type Hub3DUserState,
} from '../../src/map/hub3dDocument';
import { RoutingService } from '../../src/services/api';
import { useCurrentLocation } from '../../src/services/currentLocation';
import {
  isPointInHub3DBounds,
  loadHub3DManifest,
  loadHub3DModelBase64,
  projectLatLonToHubLocal,
  resolveStopDepartureDir,
  resolveTargetStopInHub,
  type Hub3DEntry,
  type Hub3DStop,
} from '../../src/services/hub3d';
import { resolveLiveVehicleRouteGeometry } from '../../src/services/routeGeometry';
import {
  createHeadingFilter,
  stepHeadingFilter,
  type CompassQuality,
  type FusedHeading,
  type RawCompassSample,
} from '../../src/services/hub3dHeading';
import { shape, type } from '../../src/theme/material';
import { useThemeSetting } from '../../src/theme/personalization';
import { scheme } from '../../src/theme/scheme';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { RouteLineBadge } from './ConnectionVisuals';
import { Button } from './Controls';
import { IconButton } from './layout';
import { Icon, modeIcons } from './icons';
import { useStrings } from './locale';
import { MapHost } from './MapHost';
import { haptic } from './Motion';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { useFocusEffect } from './platform/focus';
import { watchHeadingAsync } from './platform/location';
import { formatStopTitle } from './textFormat';

type LoadState = 'loading' | 'ready' | 'error';

function isDarkHex(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return true;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 115;
}

export function StopHub3D() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const { params } = useKilometrRoute<'StopHub3D'>();
  const insets = useSafeAreaInsets();
  const theme = useThemeSetting();

  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  const [map] = useState(() => new TransitMap());
  useEffect(() => () => { map.discardPreload(); }, [map]);
  const [webReady, setWebReady] = useState(false);
  const injectedKeyRef = useRef<string | null>(null);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [attempt, setAttempt] = useState(0);
  const [hub, setHub] = useState<Hub3DEntry | null>(null);
  const [glbBase64, setGlbBase64] = useState<string | null>(null);
  const [selectedStopKey, setSelectedStopKey] = useState<string | null>(null);
  const [compassFollow, setCompassFollow] = useState(false);
  const [compassNotice, setCompassNotice] = useState(false);

  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterRef = useRef(createHeadingFilter());
  const latestCompassRef = useRef<RawCompassSample | null>(null);
  const [fusedHeading, setFusedHeading] = useState<FusedHeading | null>(null);
  const [compassQuality, setCompassQuality] = useState<CompassQuality>('uncalibrated');

  const { location } = useCurrentLocation(focused, true);

  const locationRef = useRef(location);
  locationRef.current = location;

  const themeTokens = useMemo<Hub3DThemeTokens>(() => {
    void theme;
    return {
      dark: isDarkHex(scheme.surface),
      surface: scheme.surface,
      surfaceContainer: scheme.surfaceContainerLow,
      onSurface: scheme.onSurface,
      onSurfaceVariant: scheme.onSurfaceVariant,
      primary: scheme.primary,
      onPrimary: scheme.onPrimary,
      outlineVariant: scheme.outlineVariant,
    };
  }, [theme]);

  // Ładuje samowystarczalny dokument HTML silnika 3D przy otwarciu lub zmianie motywu.
  useEffect(() => {
    setWebReady(false);
    map.load(buildHub3DDocument(themeTokens, SystemPreferences.motionEnabled()));
  }, [map, themeTokens]);

  // Pobiera manifest miasta oraz plik GLB (offline-first z cache dyskowego).
  useEffect(() => {
    let active = true;
    injectedKeyRef.current = null;
    setLoadState('loading');
    setHub(null);
    setGlbBase64(null);

    void (async () => {
      const [manifest, b64] = await Promise.all([
        loadHub3DManifest(params.cityId),
        loadHub3DModelBase64(params.cityId, params.hubKey),
      ]);
      if (!active) return;
      const entry = manifest?.hubs?.[params.hubKey];
      if (!entry || !b64) {
        setLoadState('error');
        return;
      }
      setHub(entry);
      setGlbBase64(b64);
    })().catch(() => {
      if (active) setLoadState('error');
    });

    return () => {
      active = false;
    };
  }, [params.cityId, params.hubKey, attempt]);

  const targetStop = useMemo<Hub3DStop | null>(() => {
    if (!hub) return null;
    return resolveTargetStopInHub(hub, {
      stopCode: params.stopCode,
      stopId: params.stopId,
      stopName: params.stopName,
      lat: params.stopLat,
      lon: params.stopLon,
      mode: params.mode,
    }) ?? hub.stops[0] ?? null;
  }, [hub, params.mode, params.stopCode, params.stopId, params.stopLat, params.stopLon, params.stopName]);

  const stopLabels = useMemo(() => Object.fromEntries((hub?.stops ?? []).map((stop) => [
    stop.key,
    formatHub3DStop(stop, s, stop.key === targetStop?.key ? params : undefined),
  ])), [hub, params, s, targetStop?.key]);

  const [resolvedTargetDir, setResolvedTargetDir] = useState<[number, number] | null>(
    params.departureDir ?? null,
  );
  const resolvedTargetDirRef = useRef<[number, number] | null>(params.departureDir ?? null);
  resolvedTargetDirRef.current = resolvedTargetDir;

  // Wyznacza dokładny kierunek wyjazdu z przebiegu linii (offline dla tramwajów, metra i kolei).
  useEffect(() => {
    const initial = params.departureDir ?? null;
    setResolvedTargetDir(initial);
    if (
      initial ||
      !params.tripId ||
      !params.mode ||
      params.mode === 'walk' ||
      params.mode === 'cable' ||
      params.stopLat == null ||
      params.stopLon == null
    ) {
      return;
    }
    const stopLat = params.stopLat;
    const stopLon = params.stopLon;
    const mode = params.mode;
    const tripId = params.tripId;
    const controller = new AbortController();

    void (async () => {
      const tripStops = await RoutingService.getTripStops(tripId);
      if (controller.signal.aborted || tripStops.length < 2) return;
      let startIdx = params.stopId
        ? tripStops.findIndex((st) => st.stopId === params.stopId)
        : -1;
      if (startIdx < 0) {
        let bestD = Infinity;
        for (let i = 0; i < tripStops.length; i++) {
          const st = tripStops[i];
          if (st.lat == null || st.lon == null) continue;
          const d = distanceMeters(stopLat, stopLon, st.lat, st.lon);
          if (d < bestD && d <= 60) {
            bestD = d;
            startIdx = i;
          }
        }
      }
      if (startIdx < 0 || startIdx >= tripStops.length - 1) return;
      const slice = tripStops
        .slice(startIdx, startIdx + 3)
        .filter((st): st is typeof st & { lat: number; lon: number } => st.lat != null && st.lon != null)
        .map((st) => ({ id: st.stopId, name: st.name, lat: st.lat, lon: st.lon }));
      if (slice.length < 2) return;

      const coords = await resolveLiveVehicleRouteGeometry({
        mode,
        line: params.line ?? '',
        tripId,
        color: scheme.primary,
        stops: slice,
        signal: controller.signal,
      });
      if (controller.signal.aborted || !coords) return;
      const dir = resolveStopDepartureDir(coords, stopLat, stopLon);
      if (dir) setResolvedTargetDir(dir);
    })().catch(() => undefined);

    return () => {
      controller.abort();
    };
  }, [params.departureDir, params.line, params.mode, params.stopId, params.stopLat, params.stopLon, params.tripId]);

  // Przekazuje dane węzła dopiero po odebraniu sygnału gotowości z WebView.
  useEffect(() => {
    if (!webReady || !hub || !glbBase64) return;
    const key = JSON.stringify([hub.key, targetStop?.key, stopLabels]);
    if (injectedKeyRef.current === key) return;
    injectedKeyRef.current = key;
    setSelectedStopKey(targetStop?.key ?? null);
    const payload = JSON.stringify({
      glbBase64,
      hub,
      targetStopKey: targetStop?.key ?? null,
      targetDir: resolvedTargetDirRef.current,
      stopLabels,
    });
    map.evaluate(`window.__hub3dLoad(${payload});true;`);
  }, [glbBase64, hub, map, stopLabels, targetStop?.key, webReady]);

  useEffect(() => {
    if (loadState !== 'ready' || !targetStop || !resolvedTargetDir) return;
    map.evaluate(
      `window.__hub3dSetDir(${JSON.stringify(targetStop.key)},${JSON.stringify(resolvedTargetDir)});true;`,
    );
  }, [loadState, map, resolvedTargetDir, targetStop]);

  // Nasłuch kompasu i bezpieczna fuzja z kursem GPS (wyłącznie gdy ekran jest aktywny).
  useEffect(() => {
    if (!focused) return;
    let active = true;
    let remove: (() => void) | undefined;

    const recompute = () => {
      const now = Date.now();
      const loc = locationRef.current;
      const gpsSample = loc
        ? {
            heading: loc.heading,
            speed: loc.speed,
            accuracy: loc.accuracy,
            timestamp: loc.timestamp,
          }
        : null;
      const next = stepHeadingFilter(filterRef.current, latestCompassRef.current, gpsSample, now);
      setCompassQuality(next ? next.quality : filterRef.current.lastQuality);
      setFusedHeading((prev) => {
        if (!next && !prev) return prev;
        if (!next || !prev) return next;
        const delta = Math.abs(((next.heading - prev.heading + 540) % 360) - 180);
        if (delta < 0.8 && next.quality === prev.quality && next.coneDeg === prev.coneDeg) return prev;
        return next;
      });
    };

    void watchHeadingAsync((sample) => {
      if (!active) return;
      latestCompassRef.current = {
        heading: sample.trueHeading >= 0 ? sample.trueHeading : sample.magHeading,
        accuracyDeg: sample.accuracyDeg,
        trueNorth: sample.trueNorth,
        timestamp: Date.now(),
      };
      recompute();
    }).then((sub) => {
      if (!active) sub.remove();
      else remove = sub.remove;
    }).catch(() => undefined);

    return () => {
      active = false;
      remove?.();
    };
  }, [focused]);

  // Odświeża fuzję kierunku także przy nowym fixie GPS (np. podczas marszu przy słabym magnetometrze).
  useEffect(() => {
    if (!focused || !location) return;
    const next = stepHeadingFilter(
      filterRef.current,
      latestCompassRef.current,
      {
        heading: location.heading,
        speed: location.speed,
        accuracy: location.accuracy,
        timestamp: location.timestamp,
      },
      Date.now(),
    );
    setCompassQuality(next ? next.quality : filterRef.current.lastQuality);
    setFusedHeading(next);
  }, [focused, location]);

  // Sprawdza czy GPS użytkownika znajduje się w granicach tego modelu 3D.
  const userInBounds = useMemo(() => {
    if (!hub || !location) return false;
    // Bardzo nieprecyzyjny fix (> 80 m) mógłby wylądować w błędnym kwartale.
    if (location.accuracy != null && location.accuracy > 80) return false;
    return isPointInHub3DBounds(location.lat, location.lon, hub.bbox, 25);
  }, [hub, location]);

  const user3D = useMemo<Hub3DUserState | null>(() => {
    if (!hub || !location || !userInBounds) return null;
    const [x, z] = projectLatLonToHubLocal(location.lat, location.lon, hub.center[0], hub.center[1]);
    return {
      x: +x.toFixed(2),
      z: +z.toFixed(2),
      accuracyM: location.accuracy != null && Number.isFinite(location.accuracy) ? location.accuracy : 12,
      headingDeg: fusedHeading ? +fusedHeading.heading.toFixed(1) : null,
      coneDeg: fusedHeading?.coneDeg ?? 48,
      quality: fusedHeading?.quality ?? 'uncalibrated',
    };
  }, [fusedHeading, hub, location, userInBounds]);

  // Wysyła na żywo pozycję GPS (lub null poza obszarem) i kierunek kompasu do WebView.
  useEffect(() => {
    if (loadState !== 'ready') return;
    map.evaluate(`window.__hub3dUser(${JSON.stringify(user3D)});true;`);
  }, [loadState, map, user3D]);

  useEffect(() => {
    if (loadState !== 'ready') return;
    const deg = fusedHeading ? +fusedHeading.heading.toFixed(1) : null;
    map.evaluate(`window.__hub3dHeading(${JSON.stringify(deg)});true;`);
  }, [fusedHeading, loadState, map]);

  // Automatycznie wyłącza obracanie kamerą jeśli kalibracja spadnie do uncalibrated.
  useEffect(() => {
    if (compassFollow && !fusedHeading) {
      setCompassFollow(false);
      map.evaluate(`window.__hub3dControl(${JSON.stringify({ action: 'compass', enabled: false })});true;`);
    }
  }, [compassFollow, fusedHeading, map]);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
  }, []);

  const showLowCalibrationNotice = useCallback(() => {
    setCompassNotice(true);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setCompassNotice(false), 3200);
  }, []);

  const handleToggleCompass = useCallback(() => {
    if (compassFollow) {
      setCompassFollow(false);
      map.evaluate(`window.__hub3dControl(${JSON.stringify({ action: 'compass', enabled: false })});true;`);
      return;
    }
    if (!fusedHeading || compassQuality === 'uncalibrated') {
      haptic('warning');
      showLowCalibrationNotice();
      return;
    }
    haptic('light');
    setCompassNotice(false);
    setCompassFollow(true);
    map.evaluate(`window.__hub3dControl(${JSON.stringify({ action: 'compass', enabled: true })});true;`);
  }, [compassFollow, compassQuality, fusedHeading, map, showLowCalibrationNotice]);

  const handleFocusStop = useCallback(() => {
    setSelectedStopKey(targetStop?.key ?? null);
    map.evaluate(`window.__hub3dControl(${JSON.stringify({ action: 'focusStop' })});true;`);
  }, [map, targetStop]);

  const handleFocusUser = useCallback(() => {
    if (!userInBounds) return;
    map.evaluate(`window.__hub3dControl(${JSON.stringify({ action: 'focusUser' })});true;`);
  }, [map, userInBounds]);

  const handleMessage = useCallback((raw: string) => {
    try {
      const msg = JSON.parse(raw) as Hub3DOutMessage;
      if (msg.t === 'ready') {
        injectedKeyRef.current = null;
        setWebReady(true);
      } else if (msg.t === 'loaded') {
        setLoadState('ready');
      } else if (msg.t === 'stopTap') {
        haptic('soft');
        setSelectedStopKey(msg.key);
      } else if (msg.t === 'compassManualOff') {
        setCompassFollow(false);
      } else if (msg.t === 'error') {
        setLoadState('error');
      }
    } catch {
      // ignoruj nieznany komunikat
    }
  }, []);

  const activeStop = useMemo(() => {
    if (!hub) return null;
    if (selectedStopKey) {
      const found = hub.stops.find((st) => st.key === selectedStopKey);
      if (found) return found;
    }
    return targetStop;
  }, [hub, selectedStopKey, targetStop]);

  const viewingOtherStop = Boolean(
    activeStop && targetStop && activeStop.key !== targetStop.key,
  );

  const displayName = formatStopTitle(activeStop?.name || params.stopName);
  const activeLabel = activeStop ? stopLabels[activeStop.key] : undefined;
  const displayPole = activeLabel?.full ?? (viewingOtherStop ? undefined : params.platformLabel);
  const displayLine = viewingOtherStop ? undefined : params.line;
  const displayMode = activeLabel?.mode ?? params.mode ?? 'bus';
  const displayHint = viewingOtherStop
    ? activeStop?.hint
    : (params.stopHint || activeStop?.hint);
  const badgeLine =
    displayLine ??
    (displayMode === 'subway' ? activeStop?.lines.find((line) => /^M[1-4]$/i.test(line)) : undefined);
  const subwayBadge = displayMode === 'subway'
    ? resolveLineBadgeIdentity({
        mode: 'subway',
        line: badgeLine,
        cityId: params.cityId,
      })
    : null;

  const distanceM = useMemo(() => {
    if (!userInBounds || !location || !activeStop) return null;
    return Math.round(distanceMeters(location.lat, location.lon, activeStop.lat, activeStop.lon));
  }, [activeStop, location, userInBounds]);

  const controlShadow = { offsetX: 0, offsetY: 4, blurRadius: 12, color: '#00000044' };

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={handleMessage} />

      <View layout={{ position: 'absolute', top: insets.top + 10, left: 12, right: 12,
        flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={{ cornerRadius: shape.full, boxShadow: [controlShadow] }}>
          <IconButton icon="chevron-left" grouped label={s.map.backA11y} onPress={navigation.goBack} />
        </View>
        {hub && (
          <View layout={{ flex: 1, minWidth: 0, minHeight: 44, paddingHorizontal: 12, paddingVertical: 6,
            justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 16, cornerCurve: 'continuous', boxShadow: [controlShadow] }}>
            <Text fontSize={14} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>
              {formatStopTitle(hub.shortTitle || hub.title)}
            </Text>
          </View>
        )}
        {loadState === 'ready' && (
          <View style={{ cornerRadius: shape.full, boxShadow: [controlShadow] }}>
            <IconButton icon="explore" grouped selected={compassFollow}
              label={compassFollow ? s.hub3d.compassOffA11y : s.hub3d.compassOnA11y}
              onPress={handleToggleCompass} />
          </View>
        )}
      </View>

      {compassNotice && (
        <View layout={{ position: 'absolute', top: insets.top + 68, left: 12, right: 68, alignItems: 'flex-start' }}>
          <View layout={{ paddingHorizontal: 12, paddingVertical: 8 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 12, cornerCurve: 'continuous', boxShadow: [controlShadow] }}>
            <Text fontSize={12.5} fontWeight="semibold" color={scheme.onSurface}>
              {s.hub3d.compassLowAccuracy}
            </Text>
          </View>
        </View>
      )}

      {loadState === 'ready' && (targetStop || userInBounds) && (
        <View layout={{ position: 'absolute', top: insets.top + 68, right: 12, gap: 4, padding: 3 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: 25, cornerCurve: 'continuous', boxShadow: [controlShadow] }}>
          {targetStop && <IconButton icon="center-focus-strong" grouped label={s.hub3d.focusStopA11y} onPress={handleFocusStop} />}
          {userInBounds && <IconButton icon="my-location" grouped label={s.hub3d.focusUserA11y} onPress={handleFocusUser} />}
        </View>
      )}

      {/* Stan ładowania / błędu */}
      {loadState !== 'ready' && (
        <View
          layout={{
            position: 'absolute',
            top: 0,
            left: 24,
            right: 24,
            bottom: 120,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <View
            layout={{ paddingHorizontal: 20, paddingVertical: 16, gap: 10, alignItems: 'center' }}
            style={{
              background: scheme.surfaceContainerLow,
              cornerRadius: 24,
              cornerCurve: 'continuous',
              boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 20, color: '#00000044' }],
            }}
          >
            <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" color={scheme.onSurface} textAlign="center">
              {loadState === 'loading' ? s.hub3d.loading : s.hub3d.failed}
            </Text>
            {loadState === 'error' && (
              <>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant} textAlign="center">
                  {s.hub3d.offline}
                </Text>
                <Button
                  variant="tonal"
                  icon="refresh"
                  title={s.hub3d.retry}
                  onPress={() => setAttempt((v) => v + 1)}
                />
              </>
            )}
          </View>
        </View>
      )}

      <View layout={{ position: 'absolute', bottom: Math.max(insets.bottom, 12), left: 12, right: 12,
        padding: 16, gap: 12 }}
        style={{ background: scheme.surfaceContainerLow, cornerRadius: 24, cornerCurve: 'continuous',
          boxShadow: [controlShadow] }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View layout={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: subwayBadge?.bg ?? scheme.primaryContainer, cornerRadius: 13, cornerCurve: 'continuous' }}>
            <Icon name={modeIcons[displayMode]} size={21} color={subwayBadge?.fg ?? scheme.onPrimaryContainer} />
          </View>
          <Text fontSize={18} lineHeight={23} fontWeight="bold" color={scheme.onSurface}
            layout={{ flex: 1, minWidth: 0 }} numberOfLines={2}>
            {displayName}
          </Text>
        </View>

        {(displayPole || badgeLine || distanceM != null) && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            {badgeLine && (
              <RouteLineBadge leg={{ mode: displayMode, line: badgeLine }} compact cityId={params.cityId} />
            )}
            {displayPole && (
              <View layout={{ paddingHorizontal: 8, paddingVertical: 4 }}
                style={{ background: scheme.secondaryContainer, cornerRadius: 8 }}>
                <Text fontSize={12.5} fontWeight="bold" color={scheme.onSecondaryContainer}>{displayPole}</Text>
              </View>
            )}
            {distanceM != null && (
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 4 }}>
                <Icon name="directions-walk" size={16} color={scheme.onSurfaceVariant} />
                <Text fontSize={12.5} fontWeight="medium" color={scheme.onSurfaceVariant}>
                  {s.compass.distanceText(distanceM)}
                </Text>
              </View>
            )}
          </View>
        )}

        {displayHint && <Text fontSize={13.5} lineHeight={19} color={scheme.onSurfaceVariant}>{displayHint}</Text>}

        {viewingOtherStop && (
          <Button variant="tonal" icon="center-focus-strong" title={s.hub3d.backToStop} onPress={handleFocusStop} />
        )}
      </View>
    </View>
  );
}
