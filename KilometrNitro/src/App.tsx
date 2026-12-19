import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { JourneyLinks } from 'app-journeylinks';
import { Linking } from 'nitro-links';
import {
  createStackNavigator,
  NavigationContainer,
} from 'nitro-ui-navigation';
import { Text, View } from 'nitro-ui-renderer';
import { LANGUAGE_OPTIONS } from '../../src/i18n/locale';
import { PRIVACY_CONTACT_URL, PRIVACY_SECTIONS } from '../../src/privacy';
import { loadActiveCity, useActiveCityId } from '../../src/services/cityStore';
import { hasSeenOnboarding } from '../../src/services/onboarding';
import { loadSettings, useRoutingSettings } from '../../src/services/settings';
import { loadNotificationPreferences, useNotificationPreferences } from '../../src/services/notifications/preferences';
import { ensureNotificationPermission, openNotificationSettings } from '../../src/services/notifications/permissions';
import { useCurrentLocation } from '../../src/services/currentLocation';
import { usesNativeTransferProtection } from '../../src/services/notifications/module';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { setupNotifications } from '../../src/services/notifications/setup';
import { restoreTrackedTrip, startTrackedTripListener, stopTracking } from '../../src/services/notifications/tripMonitor';
import { getThemePresets, getWallpaperScheme, initTheme, setThemeSetting, THEME_SEEDS, useThemeSetting } from '../../src/theme/personalization';
import { sharedTripPath } from '../../src/sharing/links';
import { scheme } from '../../src/theme/scheme';
import { type } from '../../src/theme/material';
import { DataSources } from './DataSources';
import { Action, Page } from './layout';
import { initializeLocale, selectLocale, useSelectedLocale, useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute, type Routes } from './navigation';
import { CityPicker, ConnectionDetails, Connections, OnboardingPermissions, Planner, PlannerSearch, SavedTrips, Timetable, Welcome } from './Planner';
import { Departures, Lines, LineTimetable } from './Timetables';
import { DepartureAlarm } from './DepartureAlarm';
import { Article, News } from './News';
import { EditPlace, Places } from './Places';
import { TripMap, LiveMap, Guide, StopBoard } from './Maps';
import { SharedJourney } from './SharedJourney';
import { RoutingPreferences } from './RoutingSettings';
import { registerTrackedTripCleanup } from './platform/tracking';
import { NativeRoute } from './NativeRoute';
import { Backup } from './Backup';
import { RailTicket } from './RailTicket';
import { TravelStats } from './TravelStats';
import { SettingsGroup, SupportCard, SwatchOption } from './SettingsVisuals';
import { ScreenHeader } from './ConnectionVisuals';

type LinkError = Routes['LinkError'];

const Stack = createStackNavigator<Routes>();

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
  const setting = useSelectedLocale();
  const theme = useThemeSetting();
  const { settings } = useRoutingSettings();
  const language = LANGUAGE_OPTIONS.find((option) => option.value === setting)?.label ?? 'langSystem';
  const pace = { slow: s.settings.paceSlow, normal: s.settings.paceNormal, fast: s.settings.paceFast };
  const open = useOpenLink();

  return (
    <View layout={{ flex: 1 }}>
      <ScreenHeader title={s.settings.title} back={navigation.goBack} />
      <Page>
        <Action icon="location-on" title={s.city.name(city)} detail={s.city.operator(city)}
          onPress={() => navigation.push('City', { onboarding: false })} />
        <SupportCard title={s.settings.supportTitle} detail={s.settings.supportHint}
          onPress={() => open('https://buycoffee.to/sioodmy', { title: s.settings.supportTitle, message: s.dataSources.openErrorBody })} />
        <SettingsGroup rows={[
          { icon: 'navigation', title: s.settings.planningTitle, detail: s.settings.planningSummary(pace[settings.walkPace]),
            onPress: () => navigation.push('RoutingSettings') },
          { icon: 'notifications-active', title: s.notificationPrefs.title, detail: s.settings.notificationsSummary,
            onPress: () => navigation.push('Notifications') },
          { icon: 'tune', title: s.settings.sectionApp, detail: s.settings.appSummary(s.settings[language], s.personalization[theme]),
            onPress: () => navigation.push('AppSettings') },
        ]} />
        <SettingsGroup rows={[
          { icon: 'download', title: s.settings.offlineTitle, onPress: () => navigation.push('Timetable') },
          { icon: 'backup', title: s.settings.backupTitle, detail: s.settings.backupSummary, onPress: () => navigation.push('TravelStats') },
          { icon: 'account-balance', title: s.dataSources.title, detail: `${s.dataSources.menuDetail} · ${s.city.portal(city)}`,
            onPress: () => navigation.push('DataSources') },
          { icon: 'verified-user', title: s.landing.privacy.linkLabel, detail: s.landing.privacy.locationTitle,
            onPress: () => navigation.push('Privacy') },
        ]} />
      </Page>
    </View>
  );
}

function Notifications() {
  const s = useStrings().notificationPrefs;
  const { prefs: preferences, update } = useNotificationPreferences();
  return (
    <Page>
      <Action title={s.trackTitle} detail={s.trackHint} selected={preferences.trackingEnabled}
        onPress={() => {
          void (async () => {
            if (!preferences.trackingEnabled && !(await ensureNotificationPermission())) {
              await openNotificationSettings();
              return;
            }
            await update({ trackingEnabled: !preferences.trackingEnabled });
          })().catch(console.error);
        }} />
      <Action title={s.liveTitle} detail={s.liveHint} selected={preferences.liveProgressEnabled}
        onPress={() => { void update({ liveProgressEnabled: !preferences.liveProgressEnabled }); }} />
      <Action title={s.disruptionTitle} detail={s.disruptionHint} selected={preferences.disruptionAlertsEnabled}
        onPress={() => { void update({ disruptionAlertsEnabled: !preferences.disruptionAlertsEnabled }); }} />
      <Action title={s.openNotificationSettings} onPress={() => { void openNotificationSettings(); }} />
    </Page>
  );
}

function TripLocation() {
  const { trip } = useTrackedTrip();
  useCurrentLocation(Boolean(trip?.protectionEnabled) && !usesNativeTransferProtection(), true);
  return null;
}

function AppSettings() {
  const s = useStrings();
  const setting = useSelectedLocale();
  const theme = useThemeSetting();
  const presets = getThemePresets();
  const wallpaper = getWallpaperScheme();
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.settings.langTitle}</Text>
      <View layout={{ gap: 8 }}>
        {LANGUAGE_OPTIONS.map((option) => (
          <Action
            key={option.value}
            title={s.settings[option.label]}
            selected={option.value === setting}
            onPress={() => {
              if (option.value !== setting) void selectLocale(option.value);
            }}
          />
        ))}
      </View>
      <View layout={{ gap: 8 }}>
        <SwatchOption title={s.personalization.system} selected={theme === 'system'}
          colors={[wallpaper.primary, wallpaper.secondary, wallpaper.surfaceContainerHigh]}
          onPress={() => { void setThemeSetting('system').catch(console.error); }} />
        {(Object.keys(presets) as (keyof typeof THEME_SEEDS)[]).map((preset) => (
          <SwatchOption key={preset} title={s.personalization[preset]} selected={theme === preset}
            colors={[presets[preset].primary, presets[preset].secondary, presets[preset].surfaceContainerHigh]}
            onPress={() => { void setThemeSetting(preset).catch(console.error); }} />
        ))}
      </View>
    </Page>
  );
}

function Privacy() {
  const privacy = useStrings().landing.privacy;
  const openLink = useOpenLink();
  return (
    <Page>
      <Text fontSize={32} lineHeight={40} fontWeight="semibold" color={scheme.onSurface}>
        {privacy.title}
      </Text>
      <Text fontSize={16} lineHeight={26} color={scheme.onSurfaceVariant}>{privacy.intro}</Text>
      {PRIVACY_SECTIONS.map((section) => (
        <View key={section} layout={{ gap: 12, marginTop: 12 }}>
          <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>
            {privacy[`${section}Title`]}
          </Text>
          <Text fontSize={16} lineHeight={26} color={scheme.onSurfaceVariant}>
            {privacy[`${section}Body`]}
          </Text>
        </View>
      ))}
      <Action title={privacy.contact} onPress={() => openLink(PRIVACY_CONTACT_URL, {
        title: privacy.linkLabel,
        message: privacy.linkError,
      })} />
    </Page>
  );
}

function Sources() {
  const d = useStrings().dataSources;
  const city = useActiveCityId();
  const openLink = useOpenLink();
  const open = useCallback((url: string) => {
    openLink(url, { title: d.openErrorTitle, message: d.openErrorBody });
  }, [d, openLink]);
  return <DataSources cityId={city} onOpen={open} />;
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

export function App() {
  const [initialRoute, setInitialRoute] = useState<'Welcome' | 'Planner'>();
  const [navigatorReady, setNavigatorReady] = useState(false);
  const navigator = useRef<ComponentRef<typeof NavigationContainer>>(null);
  const s = useStrings();

  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      hasSeenOnboarding(),
      loadActiveCity({ skipStoreSwap: true }),
      initializeLocale(),
      loadSettings(),
      initTheme(),
      loadNotificationPreferences(),
    ]).then(([onboarding]) => {
      if (active) setInitialRoute(onboarding.status === 'fulfilled' && onboarding.value ? 'Planner' : 'Welcome');
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!initialRoute) return;
    registerTrackedTripCleanup(stopTracking);
    startTrackedTripListener();
    void setupNotifications().catch(console.error);
    void restoreTrackedTrip().catch(console.error);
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
        else if (link.searchParams.get('search') === '1') navigator.current?.navigate('Planner');
      } catch {
        // System może przekazać URI o schemacie nieobsługiwanym przez aplikację.
      }
    });
  }, [initialRoute, navigatorReady]);

  if (!initialRoute) return <View layout={{ flex: 1 }} style={{ background: scheme.surface }} />;
  return (
    <NavigationContainer ref={navigator} onReady={() => setNavigatorReady(true)}>
      <TripLocation />
      <Stack.Navigator initialRouteName={initialRoute}>
        <Stack.Screen name="Welcome" component={Welcome} options={{ headerShown: false }} />
        <Stack.Screen name="City" component={CityPicker} options={({ route }) => ({
          title: s.onboarding.cityTitle, headerShown: !route.params.onboarding,
        })} />
        <Stack.Screen name="OnboardingPermissions" component={OnboardingPermissions} options={{ headerShown: false }} />
        <Stack.Screen name="Planner" component={Planner} options={{ headerShown: false }} />
        <Stack.Screen name="PlannerSearch" component={PlannerSearch} options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="Connections" component={Connections} options={{ headerShown: false }} />
        <Stack.Screen name="Connection" component={ConnectionDetails} options={{ headerShown: false }} />
        <Stack.Screen name="DepartureAlarm" component={DepartureAlarm} options={{
          headerShown: false, presentation: 'modal', sheetAllowedDetents: [0.9], sheetGrabberVisible: true, sheetCornerRadius: 28,
        }} />
        <Stack.Screen name="RailTicket" component={RailTicket} options={{ title: s.railTickets.attachedTitle }} />
        <Stack.Screen name="Timetable" component={Timetable} options={{ title: s.settings.offlineTitle }} />
        <Stack.Screen name="SavedTrips" component={SavedTrips} options={{ title: s.home.tabSaved }} />
        <Stack.Screen name="Places" component={Places} options={{ title: s.places.manageTitle }} />
        <Stack.Screen name="Place" component={EditPlace} options={{ title: s.places.manageTitle }} />
        <Stack.Screen name="Lines" component={Lines} options={{ title: s.lineTimetable.title }} />
        <Stack.Screen name="Line" component={LineTimetable} options={{ headerShown: false }} />
        <Stack.Screen name="Departures" component={Departures} options={{ headerShown: false }} />
        <Stack.Screen name="News" component={News} options={{ headerShown: false }} />
        <Stack.Screen name="Article" component={Article} options={{ title: s.news.title }} />
        <Stack.Screen name="TripMap" component={TripMap} options={{ title: s.map.title }} />
        <Stack.Screen name="Guide" component={Guide} options={{ title: s.compass.journeyTitle }} />
        <Stack.Screen name="LiveMap" component={LiveMap} options={{ title: s.home.liveMapA11y }} />
        <Stack.Screen name="StopBoard" component={StopBoard} options={{ title: s.liveMap.stopBoardTitle }} />
        <Stack.Screen name="Shared" component={SharedJourney} options={{ headerShown: false }} />
        <Stack.Screen name="NativeRoute" component={NativeRoute} options={{ title: s.routes.title }} />
        <Stack.Screen name="Settings" component={Settings} options={{ headerShown: false }} />
        <Stack.Screen name="RoutingSettings" component={RoutingPreferences} options={{ title: s.settings.planningTitle }} />
        <Stack.Screen name="AppSettings" component={AppSettings} options={{ title: s.settings.sectionApp }} />
        <Stack.Screen name="Backup" component={Backup} options={{ title: s.settings.backupTitle }} />
        <Stack.Screen name="TravelStats" component={TravelStats} options={{ title: s.settings.backupTitle }} />
        <Stack.Screen name="Notifications" component={Notifications} options={{ title: s.notificationPrefs.title }} />
        <Stack.Screen name="DataSources" component={Sources} options={{ title: s.dataSources.title }} />
        <Stack.Screen name="Privacy" component={Privacy} options={{ title: s.landing.privacy.linkLabel }} />
        <Stack.Screen name="LinkError" component={LinkErrorScreen}
          options={{ headerShown: false, presentation: 'modal' }} />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
