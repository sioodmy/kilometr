import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TransitMap } from 'app-transitmap';
import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { distanceMeters } from '../../src/gtfs/geo';
import {
  buildHub3DDocument,
  type Hub3DOutMessage,
  type Hub3DThemeTokens,
  type Hub3DUserState,
} from '../../src/map/hub3dDocument';
import { useCurrentLocation } from '../../src/services/currentLocation';
import {
  isPointInHub3DBounds,
  loadHub3DManifest,
  loadHub3DModelBase64,
  projectLatLonToHubLocal,
  resolveTargetStopInHub,
  type Hub3DEntry,
  type Hub3DStop,
} from '../../src/services/hub3d';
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
import { Button } from './Controls';
import { IconButton, Pressable } from './layout';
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
  const [webReady, setWebReady] = useState(false);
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
    map.load(buildHub3DDocument(themeTokens));
  }, [map, themeTokens]);

  // Pobiera manifest miasta oraz plik GLB (offline-first z cache dyskowego).
  useEffect(() => {
    let active = true;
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
    });
  }, [hub, params.mode, params.stopCode, params.stopId, params.stopLat, params.stopLon, params.stopName]);

  // Przekazuje załadowany model GLB i metadane węzła do WebView, gdy oba są gotowe.
  const injectedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!webReady || !hub || !glbBase64) return;
    const key = `${hub.key}:${targetStop?.key ?? ''}:${themeTokens.dark ? 'd' : 'l'}`;
    if (injectedKeyRef.current === key) return;
    injectedKeyRef.current = key;
    setSelectedStopKey(targetStop?.key ?? null);
    const payload = JSON.stringify({
      glbBase64,
      hub,
      targetStopKey: targetStop?.key ?? null,
    });
    map.evaluate(`window.__hub3dLoad(${payload});true;`);
  }, [glbBase64, hub, map, targetStop, themeTokens.dark, webReady]);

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
  const displayPole = viewingOtherStop
    ? activeStop?.pole
    : (params.platformLabel || activeStop?.pole);
  const displayHint = viewingOtherStop
    ? activeStop?.hint
    : (params.stopHint || activeStop?.hint);

  const distanceM = useMemo(() => {
    if (!userInBounds || !location || !activeStop) return null;
    return Math.round(distanceMeters(location.lat, location.lon, activeStop.lat, activeStop.lon));
  }, [activeStop, location, userInBounds]);

  const controlShadow = { offsetX: 0, offsetY: 4, blurRadius: 12, color: '#00000044' };

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <MapHost map={map} layout={{ flex: 1 }} onMessage={handleMessage} />

      {/* Lewy górny róg: powrót */}
      <View
        layout={{ position: 'absolute', top: insets.top + 10, left: 12 }}
        style={{
          background: scheme.surfaceContainerHigh,
          cornerRadius: shape.full,
          boxShadow: [controlShadow],
        }}
      >
        <IconButton grouped icon="chevron-left" label={s.map.backA11y} onPress={navigation.goBack} />
      </View>

      {/* Subtelny komunikat tylko przy próbie włączenia słabo skalibrowanego kompasu */}
      {compassNotice && (
        <View
          layout={{
            position: 'absolute',
            top: insets.top + 14,
            left: 68,
            right: 68,
            alignItems: 'center',
          }}
        >
          <View
            layout={{ paddingHorizontal: 14, paddingVertical: 8 }}
            style={{
              background: scheme.surfaceContainerHigh,
              cornerRadius: shape.full,
              boxShadow: [controlShadow],
            }}
          >
            <Text fontSize={12.5} fontWeight="semibold" color={scheme.onSurface} numberOfLines={1}>
              {s.hub3d.compassLowAccuracy}
            </Text>
          </View>
        </View>
      )}

      {/* Prawy górny róg: kompaktowe przyciski sterowania widokiem */}
      {loadState === 'ready' && (
        <View
          layout={{
            position: 'absolute',
            top: insets.top + 10,
            right: 12,
            gap: 8,
          }}
        >
          <View style={{ cornerRadius: shape.full, boxShadow: [controlShadow] }}>
            <IconButton
              icon="center-focus-strong"
              label={s.hub3d.focusStopA11y}
              onPress={handleFocusStop}
            />
          </View>
          {userInBounds && (
            <View style={{ cornerRadius: shape.full, boxShadow: [controlShadow] }}>
              <IconButton
                icon="my-location"
                label={s.hub3d.focusUserA11y}
                onPress={handleFocusUser}
              />
            </View>
          )}
          <View style={{ cornerRadius: shape.full, boxShadow: [controlShadow] }}>
            <IconButton
              icon="explore"
              selected={compassFollow}
              label={compassFollow ? s.hub3d.compassOffA11y : s.hub3d.compassOnA11y}
              onPress={handleToggleCompass}
            />
          </View>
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

      {/* Minimalistyczna dolna karta z nazwą, słupkiem i opisem przystanku */}
      <View
        layout={{
          position: 'absolute',
          bottom: Math.max(insets.bottom, 12),
          left: 12,
          right: 12,
          paddingHorizontal: 16,
          paddingVertical: 14,
          gap: 6,
        }}
        style={{
          background: scheme.surfaceContainerLow,
          cornerRadius: 26,
          cornerCurve: 'continuous',
          boxShadow: [{ offsetX: 0, offsetY: -4, blurRadius: 20, color: '#00000055' }],
        }}
      >
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View layout={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <Text fontSize={16} lineHeight={21} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>
              {displayName}
            </Text>
            {displayPole ? (
              <View
                layout={{ paddingHorizontal: 8, paddingVertical: 2 }}
                style={{ background: scheme.secondaryContainer, cornerRadius: 8 }}
              >
                <Text fontSize={12} fontWeight="bold" color={scheme.onSecondaryContainer} numberOfLines={1}>
                  {displayPole}
                </Text>
              </View>
            ) : null}
          </View>
          {distanceM != null && (
            <Text fontSize={13} fontWeight="bold" color={scheme.primary} numberOfLines={1}>
              {s.compass.distanceText(distanceM)}
            </Text>
          )}
        </View>

        {displayHint ? (
          <Text fontSize={13} lineHeight={18} color={scheme.onSurfaceVariant}>
            {displayHint}
          </Text>
        ) : null}

        {viewingOtherStop && (
          <Pressable
            label={s.hub3d.backToStop}
            onPress={handleFocusStop}
            layout={{
              alignSelf: 'flex-start',
              minHeight: 36,
              paddingHorizontal: 12,
              paddingVertical: 6,
              marginTop: 2,
              justifyContent: 'center',
            }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}
          >
            <Text fontSize={12.5} fontWeight="bold" color={scheme.onPrimaryContainer}>
              {s.hub3d.backToStop}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}
