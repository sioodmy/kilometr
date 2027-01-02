import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentRef } from 'react';
import { JourneyLinks } from 'app-journeylinks';
import { Linking } from 'nitro-links';
import { Platform } from 'nitro-ui-core';
import {
  AndroidBackSwipeEdge,
  createStackNavigator,
  NavigationContainer,
  type AndroidBackTransition,
} from 'nitro-ui-navigation';
import { Text, View } from 'nitro-ui-renderer';
import { PRIVACY_CONTACT_URL, PRIVACY_SECTIONS } from '../../src/privacy';
import { MAP_SOURCE_URL } from '../../src/config';
import { LOCALE_STORE_KEY } from '../../src/i18n/locale';
import { loadBundledMapLibreHead } from '../../src/map/bundledMapLibre';
import {
  hydrateOnlineVectorSource,
  MAP_TILE_SOURCE_STORAGE_KEY,
  prefetchOnlineVectorSource,
} from '../../src/map/mapTileSource';
import { ACTIVE_CITY_KEY, loadActiveCity, useActiveCityId } from '../../src/services/cityStore';
import { getDataStatus, subscribeDataStatus } from '../../src/services/dataManager';
import { hasSeenOnboarding, ONBOARDING_SEEN_KEY } from '../../src/services/onboarding';
import { ensureNationalTimetable, getNationalTimetableState, subscribeNationalTimetable, type NationalTimetableState } from '../../src/services/nationalTimetable';
import { getOfflineMapState, type OfflineMapState } from '../../src/services/offlineMap';
import { kvGet, kvPreload } from '../../src/services/storage';
import { AppState } from './platform/runtime';
import { loadSettings, ROUTING_SETTINGS_STORAGE_KEY, useRoutingSettings } from '../../src/services/settings';
import {
  loadNotificationPreferences,
  NOTIFICATION_PREFS_STORAGE_KEY,
  useNotificationPreferences,
} from '../../src/services/notifications/preferences';
import {
  canShowLiveUpdates,
  ensureNotificationPermission,
  isLiveUpdatesSupported,
  openNotificationSettings,
  permissionDeniedMessage,
} from '../../src/services/notifications/permissions';
import { useCurrentLocation } from '../../src/services/currentLocation';
import {
  areNotificationsSupported,
  isNativeTrackingSupported,
  usesNativeTransferProtection,
} from '../../src/services/notifications/module';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { setupNotifications } from '../../src/services/notifications/setup';
import { restoreTrackedTrip, startTrackedTripListener, stopTracking } from '../../src/services/notifications/tripMonitor';
import { ensureWilgaDownloaded, hasDownloadedWilga } from '../../src/services/bikeNavigation/wilgaVoiceEngine';
import { initTheme, THEME_STORAGE_KEY, useThemeSetting } from '../../src/theme/personalization';
import { sharedTripPath } from '../../src/sharing/links';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { DataSources } from './DataSources';
import { Card, CardTitle, Divider, IconWell, ToggleRow } from './Controls';
import { CityIcon } from './CityIcon';
import { Icon } from './icons';
import { Action, Page, Pressable } from './layout';
import { initializeLocale, useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute, type Routes } from './navigation';
import { CityPicker, OnboardingPermissions, Welcome } from './Onboarding';
import { ConnectionDetails, Connections, Planner } from './Planner';
import { Timetable } from './Offline';
import { TransferAlert, TransferProtection } from './TransferProtection';
import { Departures, Lines, LineTimetable } from './Timetables';
import { DepartureAlarm } from './DepartureAlarm';
import { Article, News } from './News';
import { DelaySummary } from './DelaySummary';
import { EditPlace, Places } from './Places';
import { TripMap, LiveMap, Guide } from './Maps';
import { BikeNav } from './BikeNav';
import { StopHub3D } from './StopHub3D';
import { SharedJourney } from './SharedJourney';
import { RoutingPreferences } from './RoutingSettings';
import { registerTrackedTripCleanup } from './platform/tracking';
import { NativeRoute } from './NativeRoute';
import { Backup } from './Backup';
import { RailTicket } from './RailTicket';
import { RailTicketJourney } from './RailTicketJourney';
import { TravelStats } from './TravelStats';
import { LanguagePillStrip, SettingsGroup, SupportCard, ThemeSwatchStrip } from './SettingsVisuals';
import { AnimatedSegment } from './Motion';
import { ScreenHeader } from './ConnectionVisuals';

type LinkError = Routes['LinkError'];

const Stack = createStackNavigator<Routes>();
const slideBackTransition: AndroidBackTransition = ({ progress, completion, swipeEdge, touchOffsetY, width, height }) => {
  const direction = swipeEdge === AndroidBackSwipeEdge.Left ? 1 : -1;
  const eased = 1 - (1 - progress) ** 3;
  const maxY = height * 0.055 * eased;
  return {
    outgoing: {
      scale: 1 - 0.1 * eased - 0.04 * completion,
      translateX: direction * width * (0.14 * eased + 0.24 * completion),
      translateY: Math.max(-maxY, Math.min(maxY, touchOffsetY * 0.22)),
      cornerRadius: 28 * Math.min(1, eased * 1.4),
      opacity: 1 - completion * 0.95,
    },
    incoming: { scale: 1, translateX: 0, opacity: 1 },
  };
};

function useOpenLink() {
  const navigation = useKilometrNavigation();
  return useCallback((url: string, error: LinkError) => {
    void Linking.openURL(url).catch(() => navigation.navigate('LinkError', error));
  }, [navigation]);
}

function Settings() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const city = useActiveCityId();
  useThemeSetting();
  const { settings, update } = useRoutingSettings();
  const open = useOpenLink();
  const dataStatus = useSyncExternalStore(subscribeDataStatus, getDataStatus);
  const [railState, setRailState] = useState<NationalTimetableState>(getNationalTimetableState());
  const [mapState, setMapState] = useState<OfflineMapState | null>(null);
  const [themeError, setThemeError] = useState(false);

  useEffect(() => subscribeNationalTimetable(setRailState), []);
  useEffect(() => {
    let active = true;
    void getOfflineMapState(city).then((next) => { if (active) setMapState(next); }).catch(() => undefined);
    return () => { active = false; };
  }, [city]);

  const offlineDetail = dataStatus.state === 'ready' ? s.settings.dataReady(dataStatus.stops, dataStatus.trips)
    : dataStatus.state === 'error' ? s.settings.dataError(dataStatus.message)
      : dataStatus.state === 'downloading' ? s.settings.dataDownloading(Math.round(dataStatus.progress * 100))
        : dataStatus.state === 'importing' ? s.settings.dataStep(dataStatus.step, Math.round(dataStatus.progress * 100))
          : s.settings.dataEmpty;

  const readiness = [
    { label: s.settings.offlineTimetableShort, ready: dataStatus.state === 'ready' },
    { label: s.settings.offlineMapShort, ready: mapState === 'ready' },
    { label: s.settings.offlineRailShort, ready: railState.phase === 'ready' },
  ];

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.settings.title} back={navigation.goBack} />
      <Page horizontal={14} gap={12}>
        <View style={{ background: scheme.surfaceContainerLow, cornerRadius: 24, cornerCurve: 'continuous' }}>
          <Pressable label={`${s.city.name(city)}, ${s.city.changeAction}`}
            onPress={() => navigation.push('City', { onboarding: false })}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 14, minHeight: 68 }}>
            <View layout={{ width: 42, height: 42, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
              style={{ background: scheme.primaryContainer, cornerRadius: 14, cornerCurve: 'continuous' }}>
              <CityIcon cityId={city} color={scheme.onPrimaryContainer} />
            </View>
            <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
              <Text fontSize={20} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>{s.city.name(city)}</Text>
              <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>{s.city.operatorShort(city)}</Text>
            </View>
            <View layout={{ paddingHorizontal: 12, paddingVertical: 7 }}
              style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
              <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.onSecondaryContainer}>
                {s.city.changeAction}
              </Text>
            </View>
          </Pressable>
          <View layout={{ height: 0.5, marginHorizontal: 16 }}
            style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
          <Pressable label={s.settings.offlineTitle} onPress={() => navigation.push('Timetable')}
            layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 10, minHeight: 48, gap: 8 }}>
            {readiness.map((item) => (
              <View key={item.label} layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                <Icon name={item.ready ? 'check-circle' : 'download'} size={15}
                  color={item.ready ? scheme.success : scheme.onSurfaceVariant} />
                <Text fontSize={12} fontWeight="semibold" numberOfLines={1}
                  color={item.ready ? scheme.onSurface : scheme.onSurfaceVariant}>
                  {item.label}
                </Text>
              </View>
            ))}
          </Pressable>
        </View>

        <View layout={{ padding: 16, gap: 12 }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: 24, cornerCurve: 'continuous' }}>
          <View layout={{ gap: 6 }}>
            <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
              {s.personalization.colors}
            </Text>
            <ThemeSwatchStrip onError={setThemeError} />
            {themeError && <Text fontSize={type.bodySmall.fontSize} color={scheme.error}>{s.personalization.saveError}</Text>}
          </View>
          <Divider />
          <View layout={{ gap: 8 }}>
            <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
              {s.settings.speedTitle}
            </Text>
            <AnimatedSegment<'slow' | 'normal' | 'fast'>
              value={settings.walkPace}
              compact
              onChange={(walkPace) => { void update({ walkPace }); }}
              options={[
                { value: 'slow', label: s.settings.paceSlow },
                { value: 'normal', label: s.settings.paceNormal },
                { value: 'fast', label: s.settings.paceFast },
              ]}
            />
          </View>
          <Divider />
          <View layout={{ gap: 8 }}>
            <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
              {s.settings.languageShort}
            </Text>
            <LanguagePillStrip />
          </View>
        </View>

        <SettingsGroup rows={[
          { icon: 'navigation', title: s.settings.planningTitle, onPress: () => navigation.push('RoutingSettings') },
          { icon: 'download', title: s.settings.offlineTitle, detail: offlineDetail, onPress: () => navigation.push('Timetable') },
          { icon: 'notifications-active', title: s.notificationPrefs.title, detail: s.settings.notificationsSummary,
            onPress: () => navigation.push('Notifications') },
        ]} />
        <SettingsGroup rows={[
          { icon: 'backup', title: s.settings.backupTitle, detail: s.settings.backupSummary, onPress: () => navigation.push('TravelStats') },
          { icon: 'account-balance', title: s.dataSources.title, detail: s.city.portal(city),
            onPress: () => navigation.push('DataSources') },
          { icon: 'verified-user', title: s.landing.privacy.linkLabel, detail: s.landing.privacy.locationTitle,
            onPress: () => navigation.push('Privacy') },
        ]} />
        {Platform.OS !== 'ios' && (
          <SupportCard title={s.settings.supportTitle} detail={s.settings.supportHint}
            onPress={() => open('https://buycoffee.to/sioodmy', { title: s.settings.supportTitle, message: s.dataSources.openErrorBody })} />
        )}
      </Page>
    </View>
  );
}

function Notifications() {
  const strings = useStrings();
  const s = strings.notificationPrefs;
  const ios = strings.ios;
  const { prefs: preferences, update } = useNotificationPreferences();
  const supported = areNotificationsSupported();
  const nativeTracking = isNativeTrackingSupported();
  const liveUpdates = isLiveUpdatesSupported();
  const [promotable, setPromotable] = useState<boolean | null>(null);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!liveUpdates) {
      setPromotable(null);
      return;
    }
    let alive = true;
    void canShowLiveUpdates().then((ok) => { if (alive) setPromotable(ok); }).catch(() => undefined);
    return () => { alive = false; };
  }, [liveUpdates]);

  async function toggle(makePatch: (next: boolean) => Parameters<typeof update>[0], next: boolean) {
    setMessage('');
    if (next) {
      if (!supported) {
        setMessage(`${s.unsupportedTitle}: ${s.unsupportedBody}`);
        return;
      }
      if (!(await ensureNotificationPermission())) {
        setMessage(permissionDeniedMessage());
        return;
      }
    }
    await update(makePatch(next));
  }

  const liveTitle = Platform.OS === 'ios' ? ios.liveTitle : s.liveTitle;
  const liveHint = Platform.OS === 'ios' ? ios.liveHint : s.liveHint;
  const livePromote = Platform.OS === 'ios' ? ios.liveDisabled : s.livePromoteHint;

  const nav = useKilometrNavigation();
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.title} back={nav.goBack} />
      <Page horizontal={16} gap={14}>
      <Card gap={12}>
        {!supported && <Text fontSize={type.bodyMedium.fontSize} color={scheme.warning}>{s.devBuildWarn}</Text>}
        <ToggleRow icon="navigation" title={s.trackTitle} hint={s.trackHint}
          value={preferences.trackingEnabled} disabled={!supported}
          onChange={(next) => { void toggle((value) => ({ trackingEnabled: value }), next).catch(console.error); }} />
        {nativeTracking ? (
          <View layout={{ padding: 10 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
            <ToggleRow icon="navigation" title={liveTitle} hint={liveHint}
              value={preferences.liveProgressEnabled}
              disabled={!supported || !preferences.trackingEnabled}
              onChange={(next) => { void toggle((value) => ({ liveProgressEnabled: value }), next).catch(console.error); }} />
          </View>
        ) : (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 }}>
            <IconWell icon="navigation" background={scheme.surfaceContainerHigh} color={scheme.onSurfaceVariant} />
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" color={scheme.onSurface}>{liveTitle}</Text>
              <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.liveHintBasic}</Text>
            </View>
          </View>
        )}
        {liveUpdates && promotable === false && (
          <View layout={{ gap: 6, padding: 12 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{livePromote}</Text>
            <Pressable label={s.openNotificationSettings} onPress={() => { void openNotificationSettings(); }}
              layout={{ minHeight: 44, justifyContent: 'center' }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.primary}>{s.openNotificationSettings}</Text>
            </Pressable>
          </View>
        )}
        <Divider />
        <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.alertsTitle}</Text>
        <ToggleRow icon="notifications-active" title={s.disruptionTitle} hint={s.disruptionHint}
          value={preferences.disruptionAlertsEnabled} disabled={!supported}
          onChange={(next) => { void toggle((value) => ({ disruptionAlertsEnabled: value }), next).catch(console.error); }} />
      </Card>
      {message && <Text fontSize={type.bodyMedium.fontSize} color={scheme.error}>{message}</Text>}
      </Page>
    </View>
  );
}

function TripLocation() {
  const { trip } = useTrackedTrip();
  useCurrentLocation(Boolean(trip?.protectionEnabled) && !usesNativeTransferProtection(), true);
  return null;
}

function AppSettings() {
  const s = useStrings();
  useThemeSetting();
  const [error, setError] = useState(false);
  const nav = useKilometrNavigation();
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.settings.sectionApp} back={nav.goBack} />
      <Page horizontal={16} gap={14}>
        <Card gap={14}>
          <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>
            {s.personalization.colors}
          </Text>
          <ThemeSwatchStrip onError={setError} />
          {error && <Text fontSize={type.bodyMedium.fontSize} color={scheme.error}>{s.personalization.saveError}</Text>}
        </Card>
        <Card gap={12}>
          <CardTitle>{s.settings.langTitle}</CardTitle>
          <LanguagePillStrip />
        </Card>
      </Page>
    </View>
  );
}

function Privacy() {
  const strings = useStrings();
  const privacy = strings.landing.privacy;
  const openLink = useOpenLink();
  const nav = useKilometrNavigation();
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={privacy.linkLabel} back={nav.goBack} />
    <Page horizontal={24} gap={28}>
      <Text fontSize={32} lineHeight={40} fontWeight="semibold" color={scheme.onSurface}>
        {privacy.title}
      </Text>
      <Text fontSize={16} lineHeight={26} color={scheme.onSurfaceVariant}>{privacy.intro}</Text>
      {PRIVACY_SECTIONS.map((section) => (
        <View key={section} layout={{ gap: 12 }}>
          <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>
            {privacy[`${section}Title`]}
          </Text>
          <Text fontSize={16} lineHeight={26} color={scheme.onSurfaceVariant}>
            {privacy[`${section}Body`]}
          </Text>
        </View>
      ))}
      <Pressable label={privacy.contact}
        onPress={() => openLink(PRIVACY_CONTACT_URL, {
          title: privacy.linkLabel,
          message: privacy.linkError,
        })}
        layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12,
          minHeight: 56, padding: 16 }}
        style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
        <Text fontSize={type.labelLarge.fontSize} fontWeight="medium" textAlign="center"
          layout={{ flexShrink: 1 }} color={scheme.onSecondaryContainer}>{privacy.contact}</Text>
        <Icon name="open-in-new" size={20} color={scheme.onSecondaryContainer} />
      </Pressable>
    </Page>
    </View>
  );
}

function Sources() {
  const d = useStrings().dataSources;
  const city = useActiveCityId();
  const openLink = useOpenLink();
  const nav = useKilometrNavigation();
  const open = useCallback((url: string) => {
    openLink(url, { title: d.openErrorTitle, message: d.openErrorBody });
  }, [d, openLink]);
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={d.title} back={nav.goBack} />
      <DataSources cityId={city} onOpen={open} />
    </View>
  );
}

function LinkErrorScreen() {
  const { params: { title, message } } = useKilometrRoute<'LinkError'>();
  const navigation = useKilometrNavigation();
  const s = useStrings();
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{title}</Text>
      <Text fontSize={type.bodyLarge.fontSize} color={scheme.onSurfaceVariant}>{message}</Text>
      <Action title={s.common.close} onPress={navigation.goBack} />
    </Page>
  );
}

const STARTUP_KV_KEYS = [
  ONBOARDING_SEEN_KEY,
  ACTIVE_CITY_KEY,
  LOCALE_STORE_KEY,
  ROUTING_SETTINGS_STORAGE_KEY,
  THEME_STORAGE_KEY,
  NOTIFICATION_PREFS_STORAGE_KEY,
  MAP_TILE_SOURCE_STORAGE_KEY,
] as const;

export function App() {
  const [initialRoute, setInitialRoute] = useState<'Welcome' | 'Planner'>();
  const [navigatorReady, setNavigatorReady] = useState(false);
  const navigator = useRef<ComponentRef<typeof NavigationContainer>>(null);
  const s = useStrings();

  useEffect(() => {
    let active = true;
    // Wczytujemy silnik MapLibre równolegle z jednorazowym preloadem kluczy KV.
    void loadBundledMapLibreHead().catch(() => undefined);
    void (async () => {
      await kvPreload(STARTUP_KV_KEYS).catch(() => undefined);
      const cachedTileSource = await kvGet(MAP_TILE_SOURCE_STORAGE_KEY).catch(() => null);
      if (cachedTileSource) hydrateOnlineVectorSource(cachedTileSource, MAP_SOURCE_URL);
      void prefetchOnlineVectorSource(MAP_SOURCE_URL).catch(() => undefined);
      const [onboarding] = await Promise.allSettled([
        hasSeenOnboarding(),
        loadActiveCity({ skipStoreSwap: true }),
        initializeLocale(),
        loadSettings(),
        initTheme({ initialPalette: 'brand' }),
      ]);
      if (active) setInitialRoute(onboarding.status === 'fulfilled' && onboarding.value ? 'Planner' : 'Welcome');
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!initialRoute) return;
    registerTrackedTripCleanup(stopTracking);
    startTrackedTripListener();
    void loadNotificationPreferences().catch(() => undefined);
    void setupNotifications().catch(console.error);
    void restoreTrackedTrip().catch(console.error);
    // Odkładamy sync bazy kolejowej, aby nie konkurował z pierwszym renderem mapy.
    const railTimer = setTimeout(() => {
      void ensureNationalTimetable();
    }, 1500);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void ensureNationalTimetable();
    });
    // Automatyczne pobranie głosu nawigacji Marta w tle po ustabilizowaniu startu aplikacji.
    const wilgaTimer = initialRoute === 'Planner' ? setTimeout(() => {
      void hasDownloadedWilga()
        .then((cached) => { if (!cached) return ensureWilgaDownloaded(); return null; })
        .catch(() => undefined);
    }, 2500) : undefined;
    return () => {
      clearTimeout(railTimer);
      if (wilgaTimer !== undefined) clearTimeout(wilgaTimer);
      subscription.remove();
    };
  }, [initialRoute]);

  useEffect(() => {
    if (!navigatorReady || !initialRoute) return;
    return JourneyLinks.observe((url) => {
      const path = sharedTripPath(url);
      if (path) {
        const token = new URL(path, 'https://kilometr.app').searchParams.get('trip') ?? '';
        navigator.current?.resetRoot({
          index: 1,
          routes: [{ name: initialRoute }, { name: 'Shared', params: { token } }],
        });
        return;
      }
      try {
        const link = new URL(url);
        if (link.protocol !== 'kilometr:') return;
        if (link.hostname === 'routes') navigator.current?.navigate('NativeRoute', { url });
        else if (link.searchParams.get('places') === '1') navigator.current?.navigate('Places');
        else if (link.searchParams.get('search') === '1') navigator.current?.navigate('Planner', { openSearch: Date.now() });
      } catch {
        // System może przekazać URI o schemacie nieobsługiwanym przez aplikację.
      }
    });
  }, [initialRoute, navigatorReady]);

  if (!initialRoute) return <View layout={{ flex: 1 }} style={{ background: scheme.surface }} />;
  return (
    <NavigationContainer ref={navigator} onReady={() => setNavigatorReady(true)}>
      <TripLocation />
      <Stack.Navigator initialRouteName={initialRoute} screenOptions={{ androidBackTransition: slideBackTransition }}>
        <Stack.Screen name="Welcome" component={Welcome} options={{ headerShown: false }} />
        <Stack.Screen name="City" component={CityPicker} options={({ route }) => ({
          title: s.onboarding.cityTitle, headerShown: !route.params.onboarding,
        })} />
        <Stack.Screen name="OnboardingPermissions" component={OnboardingPermissions} options={{ headerShown: false }} />
        <Stack.Screen name="Planner" component={Planner} options={{ headerShown: false }} />
        <Stack.Screen name="Connections" component={Connections} options={({ route }) => ({
          headerShown: false, sharedElementId: route.params.sharedHeaderId,
        })} />
        <Stack.Screen name="Connection" component={ConnectionDetails} options={({ route }) => ({
          headerShown: false, sharedElementId: route.params.sharedId,
        })} />
        <Stack.Screen name="DepartureAlarm" component={DepartureAlarm} options={{
          headerShown: false, presentation: 'modal', sheetAllowedDetents: [0.9], sheetGrabberVisible: true, sheetCornerRadius: 28,
        }} />
        <Stack.Screen name="RailTicket" component={RailTicket} options={{ headerShown: false }} />
        <Stack.Screen name="TicketJourney" component={RailTicketJourney} options={{ headerShown: false }} />
        <Stack.Screen name="Timetable" component={Timetable} options={{ headerShown: false }} />
        <Stack.Screen name="Places" component={Places} options={{
          headerShown: false, presentation: 'modal', sheetAllowedDetents: [0.9], sheetGrabberVisible: true, sheetCornerRadius: 28,
        }} />
        <Stack.Screen name="Place" component={EditPlace} options={{
          headerShown: false, presentation: 'modal', sheetAllowedDetents: [0.9], sheetGrabberVisible: true, sheetCornerRadius: 28,
        }} />
        <Stack.Screen name="Lines" component={Lines} options={{ headerShown: false }} />
        <Stack.Screen name="Line" component={LineTimetable} options={{ headerShown: false }} />
        <Stack.Screen name="TransferProtection" component={TransferProtection} options={{
          headerShown: false, presentation: 'modal', sheetAllowedDetents: [0.85],
          sheetGrabberVisible: false, sheetCornerRadius: 28,
        }} />
        <Stack.Screen name="Departures" component={Departures} options={({ route }) => ({
          headerShown: false, presentation: 'modal', sheetAllowedDetents: [route.params.fullscreen ? 1 : 0.77],
          sheetGrabberVisible: false, sheetCornerRadius: route.params.fullscreen ? 0 : 28,
        })} />
        <Stack.Screen name="News" component={News} options={{ headerShown: false }} />
        <Stack.Screen name="DelaySummary" component={DelaySummary} options={{
          headerShown: false, presentation: 'modal', sheetAllowedDetents: [0.88],
          sheetGrabberVisible: true, sheetCornerRadius: 28,
        }} />
        <Stack.Screen name="Article" component={Article} options={{ headerShown: false }} />
        <Stack.Screen name="TripMap" component={TripMap} options={({ route }) => ({
          headerShown: false, sharedElementId: route.params.sharedId,
        })} />
        <Stack.Screen name="Guide" component={Guide} options={{ headerShown: false }} />
        <Stack.Screen name="BikeNav" component={BikeNav} options={{ headerShown: false }} />
        <Stack.Screen name="StopHub3D" component={StopHub3D} options={{ headerShown: false }} />
        <Stack.Screen name="LiveMap" component={LiveMap} options={({ route }) => ({
          headerShown: false, sharedElementId: route.params?.sharedId,
        })} />
        <Stack.Screen name="Shared" component={SharedJourney} options={{ headerShown: false }} />
        <Stack.Screen name="NativeRoute" component={NativeRoute} options={{ title: s.routes.title }} />
        <Stack.Screen name="Settings" component={Settings} options={{ headerShown: false }} />
        <Stack.Screen name="RoutingSettings" component={RoutingPreferences} options={{ headerShown: false }} />
        <Stack.Screen name="AppSettings" component={AppSettings} options={{ headerShown: false }} />
        <Stack.Screen name="Backup" component={Backup} options={{ headerShown: false }} />
        <Stack.Screen name="TravelStats" component={TravelStats} options={{ headerShown: false }} />
        <Stack.Screen name="Notifications" component={Notifications} options={{ headerShown: false }} />
        <Stack.Screen name="DataSources" component={Sources} options={{ headerShown: false }} />
        <Stack.Screen name="Privacy" component={Privacy} options={{ headerShown: false }} />
        <Stack.Screen name="LinkError" component={LinkErrorScreen}
          options={{ headerShown: false, presentation: 'modal' }} />
      </Stack.Navigator>
      <TransferAlert onOpen={() => navigator.current?.navigate('TransferProtection')} />
    </NavigationContainer>
  );
}
