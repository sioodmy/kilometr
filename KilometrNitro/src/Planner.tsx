import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from 'react';
import { Image, List, ListDataSource, Text, TextInput, View, useKeyboardInset, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { suggestCityForCoords, type CityId } from '../../src/cities';
import { secondsToTimeString } from '../../src/gtfs/geo';
import { useLegAlternatives, type LegSwapSlotState, type SwapDirection } from '../../src/hooks/useLegAlternatives';
import { useActiveCityId, setActiveCityId } from '../../src/services/cityStore';
import { checkTimetableForUpdates, ensureActiveCityTimetable, getDataStatus, importGtfsFromNetwork, subscribeDataStatus } from '../../src/services/dataManager';
import { setOnboardingSeen } from '../../src/services/onboarding';
import { filterCityEntries, getCityEntries, POPULAR_CITY_IDS } from '../../src/services/citySearch';
import { consumePendingBoardedOrigin } from '../../src/services/boardedOriginSelection';
import { isDepartureAlarmSupported, useDepartureAlarm } from '../../src/services/departureAlarm';
import { hasNationalDb } from '../../src/services/gtfsDatabase';
import { liveTracker } from '../../src/services/liveTracker';
import { ensureNotificationPermission, hasNotificationPermission } from '../../src/services/notifications/permissions';
import { updateTrackedConnection } from '../../src/services/notifications/tripMonitor';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { isTrainLeg } from '../../src/services/railIdentity';
import { getSmartDestinationsForLocation, loadCachedSmartDestinations, recordTripSearch, saveCachedSmartDestinations } from '../../src/services/smartRanker';
import { mergeConnections, normalizeConnectionId } from '../../src/services/routing/connectionIdentity';
import { groupConnections, type ConnectionGroup } from '../../src/services/routing/connectionGroups';
import { loadEarlierConnections } from '../../src/services/routing/earlierConnections';
import { useTransferThresholds, useWalkSpeedMps } from '../../src/services/settings';
import { useRailLiveConnections } from '../../src/services/useRailLiveConnections';
import { buildRoutesLink, mergeWidgetSnapshot } from '../../src/services/widgetSnapshot';
import { deleteOfflineMap, downloadOfflineMap, getOfflineMapState } from '../../src/services/offlineMap';
import { FavoritesService, LocationService, RoutingService, SearchService, isIntercityRouteQuery, rememberPlannedConnection } from '../../src/services/api';
import type { SavedPlace, SavedRoute, SmartDestination } from '../../src/types/models';
import type { BoardedTripOrigin, Connection, RouteQuery, Suggestion } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { defaultScheme, shape, type } from '../../src/theme/material';
import { Action, IconButton, Page, Pressable } from './layout';
import { Button, Card, IconWell } from './Controls';
import { Toggle } from './Controls';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { getCurrentPositionAsync, getForegroundPermissionsAsync, requestForegroundPermissionsAsync } from './platform/location';
import { useFocusEffect } from './platform/focus';
import { ShareTrip } from './SharedJourney';
import { TripTracking } from './TripTracking';
import { routeQuery } from './routeQuery';
import { TripTime } from './TripTime';
import { RouteReliability } from './RouteReliability';
import { ConnectionCard, ConnectionSummary, ConnectionVariants, LegCard, RouteControls, ScreenHeader } from './ConnectionVisuals';
import { RouteMapCard } from './Maps';
import { HomeDock, HomeTabs, HomeTopBar, RecentPlacesList, SavedPlacesStrip } from './HomeVisuals';
import { SearchSheet } from './SearchSheet';
import { Icon, modeIcons, type IconName } from './icons';
import brand from '../../assets/android-icon-monochrome.png';
import routeArrow from './assets/route-arrow.svg';

function Caption({ text }: { text: string }) {
  return <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{text}</Text>;
}

export function SearchField({
  label,
  value,
  onChange,
  autoFocus,
}: {
  label: string;
  value?: string;
  onChange: (text: string) => void;
  autoFocus?: boolean;
}) {
  const s = useStrings();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  useFocusEffect(useCallback(() => {
    if (!autoFocus) return;
    const handle = requestAnimationFrame(() => { input.current?.focus(); });
    return () => cancelAnimationFrame(handle);
  }, [autoFocus]));

  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, borderWidth: 0.5, gap: 8 }}
      style={{ background: scheme.surfaceContainerHigh, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
      <Icon name="search" color={scheme.primary} />
      <TextInput ref={input} defaultValue={value} placeholder={label} onTextChanged={({ text }) => onChange(text)}
        layout={{ minHeight: 52, flex: 1 }} />
      {value && <IconButton icon="close" label={s.search.clearA11y} onPress={() => {
        input.current?.setText('');
        onChange('');
        input.current?.focus();
      }} />}
    </View>
  );
}

function OnboardingProgress({ step, branded = false }: { step: number; branded?: boolean }) {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const colors = branded ? defaultScheme : scheme;
  return (
    <View layout={{ height: 56, flexDirection: 'row', alignItems: 'center', paddingTop: 8, paddingBottom: 4, gap: 12 }}>
      <View layout={{ width: 44 }}>
        {step > 0 && <IconButton icon="chevron-left" label={s.onboarding.backA11y} onPress={nav.goBack} />}
      </View>
      <View layout={{ flex: 1, alignItems: 'center' }}>
        <View layout={{ width: '100%', maxWidth: 112, flexDirection: 'row', gap: 6 }}>
          {s.onboarding.steps.map((name, index) => <View key={name} layout={{ flex: index === step ? 2.2 : 1, height: 4 }}
            style={{ background: index === step ? colors.primary : index < step ? colors.primaryContainer
              : colors.surfaceContainerHighest, cornerRadius: shape.full }} />)}
        </View>
      </View>
      <View layout={{ width: 44 }} />
    </View>
  );
}

function OnboardingButton({ label, onPress, disabled, branded = false }: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  branded?: boolean;
}) {
  const colors = branded ? defaultScheme : scheme;
  return (
    <Pressable label={label} onPress={onPress} disabled={disabled}
      layout={{ minHeight: 56, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 8, paddingHorizontal: 24 }}
      style={{ background: disabled ? colors.surfaceContainerHigh : colors.primary, cornerRadius: shape.full }}>
      <Text fontSize={16} fontWeight="bold" layout={{ flexShrink: 1 }}
        color={disabled ? colors.onSurfaceVariant : colors.onPrimary} textAlign="center">{label}</Text>
      {!disabled && <Image image={routeArrow} layout={{ width: 24, height: 18 }} style={{ tintColor: colors.onPrimary }} />}
    </Pressable>
  );
}

function OnboardingPrivacy({ branded = false }: { branded?: boolean }) {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const label = s.landing.privacy.linkLabel;
  return (
    <Pressable label={label} onPress={() => nav.push('Privacy')}
      layout={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}>
      <Text fontSize={type.labelMedium.fontSize} color={(branded ? defaultScheme : scheme).onSurfaceVariant}>{label}</Text>
    </Pressable>
  );
}

export function Welcome() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  return (
    <View layout={{ flex: 1, paddingTop: insets.top, paddingBottom: insets.bottom + 14,
      paddingHorizontal: 20, gap: 10 }} style={{ background: defaultScheme.surface }}>
      <OnboardingProgress step={0} branded />
      <View layout={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 28 }}>
        <View layout={{ width: 132, height: 132, alignItems: 'center', justifyContent: 'center', borderWidth: 0.5 }}
          style={{ background: defaultScheme.surfaceContainerLow, cornerRadius: 36, borderColor: defaultScheme.outlineVariant }}>
          <View layout={{ width: 104, height: 104, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: defaultScheme.primary, cornerRadius: 28 }}>
            <Image image={brand} layout={{ width: 90, height: 90 }} style={{ tintColor: defaultScheme.onPrimary }} />
          </View>
        </View>
        <View layout={{ alignItems: 'center', gap: 6 }}>
          <Text fontSize={40} lineHeight={56} fontWeight="bold" textAlign="center" color={defaultScheme.onSurface}>{s.onboarding.brand}</Text>
          <Text fontSize={19} lineHeight={26} fontWeight="semibold" textAlign="center" color={defaultScheme.primary}>{s.onboarding.tagline}</Text>
          <Text fontSize={15} lineHeight={22} layout={{ maxWidth: 320, marginTop: 6 }}
            textAlign="center" color={defaultScheme.onSurfaceVariant}>{s.onboarding.intro}</Text>
        </View>
      </View>
      <OnboardingButton branded label={s.onboarding.start} onPress={() => navigation.push('City', { onboarding: true })} />
      <OnboardingPrivacy branded />
    </View>
  );
}

export function OnboardingPermissions() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const [location, setLocation] = useState<boolean>();
  const [notifications, setNotifications] = useState<boolean>();
  const [requested, setRequested] = useState<'location' | 'notifications'>();
  const [finishing, setFinishing] = useState(false);

  useFocusEffect(useCallback(() => {
    let active = true;
    void Promise.all([getForegroundPermissionsAsync(), hasNotificationPermission()]).then(([position, alerts]) => {
      if (active) {
        setLocation(position.granted);
        setNotifications(alerts);
      }
    }).catch(() => undefined);
    return () => { active = false; };
  }, []));

  return (
    <View layout={{ flex: 1, paddingTop: insets.top + 16 }} style={{ background: scheme.surface }}>
      <View layout={{ marginHorizontal: 20 }}><OnboardingProgress step={2} /></View>
      <Page horizontal={20} gap={12}>
        <Text fontSize={28} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.permTitle}</Text>
        <Caption text={s.onboarding.permSub} />
        <Action icon="my-location" title={s.onboarding.locTitle}
          detail={location ? s.onboarding.locOn : s.onboarding.locShortBody} selected={location}
          disabled={location || requested !== undefined} onPress={() => {
            setRequested('location');
            void requestForegroundPermissionsAsync().then(({ granted }) => setLocation(granted)).catch(() => undefined)
              .finally(() => setRequested(undefined));
          }} />
        <Action icon="notifications" title={s.onboarding.notifTitle}
          detail={notifications ? s.onboarding.notifOn : s.onboarding.notifShortBody} selected={notifications}
          disabled={notifications || requested !== undefined} onPress={() => {
            setRequested('notifications');
            void ensureNotificationPermission().then(setNotifications).finally(() => setRequested(undefined));
          }} />
        <Caption text={s.onboarding.locDisclosure} />
        <OnboardingPrivacy />
      </Page>
      <View layout={{ paddingHorizontal: 20, paddingTop: 10, paddingBottom: insets.bottom + 14 }}>
        <OnboardingButton label={s.onboarding.startUsing} disabled={finishing} onPress={() => {
          setFinishing(true);
          void setOnboardingSeen().then(() => nav.reset({ index: 0, routes: [{ name: 'Planner' }] }))
            .catch(() => setFinishing(false));
        }} />
      </View>
    </View>
  );
}

type CityRows = { city: { id: CityId; name: string; feeds: string }; popular: readonly CityId[] };

export function CityPicker() {
  const { params } = useKilometrRoute<'City'>();
  const nav = useKilometrNavigation();
  const s = useStrings();
  const active = useActiveCityId();
  const keyboardInset = useKeyboardInset();
  const insets = useSafeAreaInsets();
  const [picked, setPicked] = useState<CityId | null>(params.onboarding ? null : active);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [gps, setGps] = useState<'idle' | 'locating' | 'denied' | 'missing'>('idle');
  const [rows] = useState(() => new ListDataSource<CityRows>());

  const search = query.trim();
  const entries = useMemo(() => filterCityEntries(getCityEntries(s), search, [active]), [active, s, search]);
  const showPopular = params.onboarding && !search;
  useEffect(() => {
    const cityRows = entries
      .filter(({ city }) => !showPopular || !POPULAR_CITY_IDS.includes(city.id))
      .map(({ city, name, feeds }) => ({ type: 'city' as const, key: city.id, data: { id: city.id, name, feeds } }));
    rows.replaceData(showPopular ? [{ type: 'popular', key: 'popular', data: POPULAR_CITY_IDS }, ...cityRows] : cityRows);
  }, [entries, rows, showPopular]);

  const renderers: ListRenderers<CityRows> = {
    popular: ({ item }) => (
      <View layout={{ gap: 10, paddingBottom: 8 }}>
        <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.onboarding.cityPopularSection}</Text>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {item.data.map((id) => {
            const selected = picked === id;
            const name = s.city.name(id);
            return (
              <Pressable key={id} label={s.onboarding.cityPickA11y(name)} selected={selected} onPress={() => setPicked(id)}
                layout={{ width: '48%', flexGrow: 1, minHeight: 52, paddingHorizontal: 16, paddingVertical: 8,
                  gap: 6, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1.5 }}
                style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainerLow, cornerRadius: 16,
                  borderColor: selected ? scheme.primary : 'transparent' }}>
                <Text fontSize={15} fontWeight={selected ? 'bold' : 'semibold'} numberOfLines={1} layout={{ flexShrink: 1 }}
                  color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>{name}</Text>
                {selected && <Icon name="check" size={16} color={scheme.onPrimaryContainer} />}
              </Pressable>
            );
          })}
        </View>
        <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.onboarding.cityAllSection}</Text>
      </View>
    ),
    city: ({ item }) => {
      const { id, name, feeds } = item.data;
      const selected = picked === id;
      return (
        <Pressable label={s.onboarding.cityPickA11y(name)} selected={selected} onPress={() => setPicked(id)}
          layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 52, gap: 12, padding: 14, marginBottom: 1 }}
          style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainerLow, cornerRadius: 12 }}>
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={15} fontWeight={selected ? 'bold' : 'medium'}
              color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>{name}</Text>
            {feeds && <Text fontSize={type.bodySmall.fontSize}
              color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{feeds}</Text>}
          </View>
          {selected && <Icon name="check" size={16} color={scheme.onPrimaryContainer} />}
        </Pressable>
      );
    },
  };

  async function choose(id: CityId) {
    await setActiveCityId(id);
    if (params.onboarding) nav.push('OnboardingPermissions');
    else nav.goBack();
    void ensureActiveCityTimetable({ checkUpdates: true });
  }

  function confirm() {
    if (!picked || busy) return;
    setBusy(true);
    void choose(picked).catch(() => undefined).finally(() => setBusy(false));
  }

  async function locateCity() {
    setGps('locating');
    try {
      if (!(await requestForegroundPermissionsAsync()).granted) {
        setGps('denied');
        return;
      }
      const { coords } = await getCurrentPositionAsync();
      const city = suggestCityForCoords(coords.latitude, coords.longitude);
      if (city) setPicked(city.id);
      setGps(city ? 'idle' : 'missing');
    } catch {
      setGps('missing');
    }
  }

  return (
    <View layout={{
      flex: 1, paddingTop: insets.top + 8, paddingLeft: insets.left + 16,
      paddingRight: insets.right + 16, paddingBottom: Math.max(insets.bottom, keyboardInset) + 8, gap: 8,
    }} style={{ background: scheme.surface }}>
      {params.onboarding && <OnboardingProgress step={1} />}
      {params.onboarding && <Text fontSize={28} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.cityTitle}</Text>}
      <Action icon="my-location" title={gps === 'locating' ? s.onboarding.cityLocating : s.onboarding.detectGpsAction}
        detail={gps === 'denied' ? s.onboarding.cityNoGps : gps === 'missing' ? s.onboarding.cityNoMatch : undefined}
        onPress={() => { if (gps !== 'locating') void locateCity(); }} />
      <SearchField label={s.onboarding.citySearchPlaceholder} onChange={setQuery} value={query} />
      {entries.length === 0 && <Caption text={s.onboarding.cityNoSearchMatch(search)} />}
      <List layout={{ flex: 1 }} dataSource={rows} renderers={renderers} estimatedItemSize={60} />
      {params.onboarding ? (
        <OnboardingButton label={picked ? s.onboarding.cityNextWith(s.city.name(picked)) : s.onboarding.cityPickPrompt}
          disabled={!picked || busy} onPress={confirm} />
      ) : picked && (
        <Action title={s.city.name(picked)} selected disabled={busy} onPress={confirm} />
      )}
    </View>
  );
}

type SearchState = {
  items: Suggestion[];
  status: 'loading' | 'ready' | 'failed';
};

export function LocationPicker({
  label, selected, onSelect, scope, cityId, autoFocus,
}: {
  label: string;
  selected: Suggestion | undefined;
  onSelect: (item: Suggestion | undefined) => void;
  scope: string;
  cityId: CityId;
  autoFocus?: boolean;
}) {
  const s = useStrings();
  const [query, setQuery] = useState('');
  const [state, setState] = useState<SearchState>({ items: [], status: 'loading' });
  useEffect(() => {
    if (selected) return;
    let active = true;
    const search = query.trim();
    setState({ items: [], status: 'loading' });
    const update = (items: Suggestion[]) => {
      if (active) setState({ items, status: 'ready' });
    };
    void (search ? SearchService.search(search, undefined, scope, (items) => {
      if (items.length) update(items);
    }) : SearchService.recent())
      .then(update)
      .catch(() => { if (active) setState({ items: [], status: 'failed' }); });
    return () => {
      active = false;
      SearchService.cancel(scope);
    };
  }, [cityId, query, scope, selected]);

  if (selected) {
    return <Action icon="location-on" title={selected.title} detail={selected.address} onPress={() => onSelect(undefined)} />;
  }
  const trimmed = query.trim();
  return (
    <View layout={{ gap: 8 }}>
      <SearchField label={label} value={query} onChange={setQuery} autoFocus={autoFocus} />
      {state.status !== 'loading' && state.items.length === 0 && (
        <View layout={{ paddingHorizontal: 22, paddingVertical: 28, gap: 12, alignItems: 'center', borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
          <View layout={{ width: 56, height: 56, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
            <Icon name="search" size={26} color={scheme.onPrimaryContainer} />
          </View>
          <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" textAlign="center" color={scheme.onSurface}>
            {state.status === 'failed' ? s.search.errorTitle : trimmed ? s.search.noResultsFor(trimmed) : s.search.emptyTitle}
          </Text>
          <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} textAlign="center" color={scheme.onSurfaceVariant}>
            {state.status === 'failed' ? s.search.errorHint : trimmed ? s.search.noResultsHint(cityId) : s.search.emptyHint}
          </Text>
        </View>
      )}
      {!trimmed && state.items.length > 0 &&
        <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.home.historyTitle}</Text>}
      {state.items.slice(0, 20).map((item) => (
        <Action key={item.id} icon={item.kind === 'stop' ? 'directions-bus' : item.kind === 'history' ? 'history' : 'location-on'}
          title={item.title} detail={item.address} onPress={() => {
          void SearchService.recordRecent(item).catch(() => undefined);
          onSelect(item);
        }} />
      ))}
    </View>
  );
}

export function Planner() {
  const { params } = useKilometrRoute<'Planner'>();
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const city = useActiveCityId();
  const [from, setFrom] = useState<Suggestion & { source: 'manual' | 'gps' }>();
  const [boarded, setBoarded] = useState<BoardedTripOrigin>();
  const [to, setTo] = useState<Suggestion | undefined>(params?.destination);
  const [places, setPlaces] = useState<SavedPlace[]>([]);
  const [savedRoutes, setSavedRoutes] = useState<SavedRoute[]>([]);
  const [savedTab, setSavedTab] = useState(false);
  const [smart, setSmart] = useState<SmartDestination[]>([]);
  const { trip } = useTrackedTrip();
  const [gps, setGps] = useState<'idle' | 'locating' | 'failed'>('idle');
  const [sheet, setSheet] = useState<'from' | 'to' | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Suggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [history, setHistory] = useState<Suggestion[]>([]);
  const customStart = useRef(false);
  const data = useSyncExternalStore(subscribeDataStatus, getDataStatus);
  const consumed = useRef<typeof params>(undefined);

  useEffect(() => {
    if (params?.destination) setTo(params.destination);
  }, [params?.destination]);

  useEffect(() => {
    void ensureActiveCityTimetable({ checkUpdates: true });
    const refresh = () => {
      void FavoritesService.list().then(setPlaces).catch(() => undefined);
      void RoutingService.getSavedRoutes().then(setSavedRoutes).catch(() => undefined);
      const origin = consumePendingBoardedOrigin('home')?.origin;
      if (origin && origin.currentLat != null && origin.currentLon != null) {
        setBoarded(origin);
        setFrom({
          id: origin.tripId, title: s.routes.boardedOriginLabel(origin.line, origin.direction ?? ''),
          address: '', kind: 'place', source: 'manual', lat: origin.currentLat, lon: origin.currentLon,
        });
      }
    };
    refresh();
    return navigation.addListener('focus', refresh);
  }, [city, navigation, s]);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      const request = from ? getSmartDestinationsForLocation(from.lat, from.lon) : loadCachedSmartDestinations();
      void request.then((items) => {
        if (!active) return;
        setSmart(items);
        if (from) void saveCachedSmartDestinations(items);
      }).catch(() => undefined);
    };
    refresh();
    const unsubscribe = navigation.addListener('focus', refresh);
    return () => { active = false; unsubscribe(); };
  }, [city, from, navigation]);

  useEffect(() => {
    let cancelled = false;
    const apply = (fix: { title: string; lat: number; lon: number; stopId?: string | null }) => {
      if (cancelled || customStart.current) return;
      setFrom({
        id: fix.stopId ? `stop-${fix.stopId}` : 'gps', title: fix.title, address: '', kind: 'place',
        lat: fix.lat, lon: fix.lon, source: 'gps',
      });
      setGps('idle');
    };
    if (!customStart.current) {
      setGps('locating');
      void LocationService.getCurrentLocation().then(apply).catch(() => { if (!cancelled) setGps('failed'); });
    }
    const unsubscribe = LocationService.subscribe(apply);
    return () => { cancelled = true; unsubscribe(); };
  }, [city]);

  useEffect(() => {
    if (!sheet) return;
    void SearchService.recent().then(setHistory).catch(() => undefined);
  }, [sheet, city]);

  useEffect(() => {
    if (!sheet) return;
    const seq = query.trim();
    if (!seq) {
      setResults([]);
      setSearching(false);
      setSearchError(false);
      return;
    }
    let active = true;
    setSearching(true);
    setSearchError(false);
    const coords = from ? { lat: from.lat, lon: from.lon } : undefined;
    void SearchService.search(seq, coords, 'nitro-home-sheet', (partial) => {
      if (active && partial.length) setResults(partial);
    }).then((items) => {
      if (!active) return;
      setResults(items);
      setSearching(false);
    }).catch(() => {
      if (!active) return;
      setSearchError(true);
      setSearching(false);
    });
    return () => {
      active = false;
      SearchService.cancel('nitro-home-sheet');
    };
  }, [sheet, query, from, city]);

  useEffect(() => {
    navigation.setOptions({
      onAndroidBackPress: sheet ? () => { setSheet(null); setQuery(''); } : undefined,
    });
  }, [navigation, sheet]);

  useEffect(() => {
    const origin = from ? { fromTitle: from.title, fromLat: from.lat, fromLon: from.lon } : { fromGps: true };
    const widgetPlaces = places.slice(0, 12).map(({ id, name, icon, placeId, lat, lon }) => ({
      id, name, icon,
      deepLink: buildRoutesLink({ ...origin, toId: placeId, toTitle: name, toLat: lat, toLon: lon }),
    }));
    void mergeWidgetSnapshot({
      origin: from?.title ?? '',
      places: widgetPlaces,
      quick: smart.slice(0, 4).map(({ id, title, lat, lon }) => ({
        id, title, icon: places.find((place) => place.placeId === id)?.icon ?? 'history',
        deepLink: buildRoutesLink({ ...origin, toId: id, toTitle: title, toLat: lat, toLon: lon }),
      })),
    });
  }, [from, places, s, smart]);

  async function setStartFromGps(destination?: Suggestion) {
    customStart.current = false;
    setGps('locating');
    setBoarded(undefined);
    try {
      if (!(await requestForegroundPermissionsAsync()).granted) {
        setGps('failed');
        return;
      }
      const loc = await LocationService.getCurrentLocation({ force: true });
      const start: Suggestion = {
        id: loc.stopId ? `stop-${loc.stopId}` : 'gps', title: loc.title, address: '', kind: 'place',
        lat: loc.lat, lon: loc.lon,
      };
      setFrom({ ...start, source: 'gps' });
      setGps('idle');
      if (destination) openRoutes(start, destination);
    } catch {
      setGps('failed');
    }
  }

  function openRoutes(origin: Suggestion, destination: Suggestion) {
    const query = routeQuery(origin, destination);
    navigation.push('Connections', {
      ...query,
      boardedTrip: origin.id === boarded?.tripId ? boarded : undefined,
    });
  }

  function selectDestination(destination: Suggestion) {
    setTo(destination);
    setSheet(null);
    setQuery('');
    if (from) openRoutes(from, destination);
    else setSheet('from');
  }

  function openSheet(field: 'from' | 'to') {
    setQuery('');
    setResults([]);
    setSheet(field);
  }

  useEffect(() => {
    if (!params?.selection || consumed.current === params) return;
    consumed.current = params;
    const selection = params.selection;
    if ('gps' in selection) {
      void setStartFromGps(to);
    } else if (selection.field === 'to') {
      selectDestination(selection.place);
    } else {
      customStart.current = true;
      setBoarded(undefined);
      setFrom({ ...selection.place, source: 'manual' });
      setGps('idle');
      if (to) openRoutes(selection.place, to);
    }
  }, [params, from, to]);

  const recent = smart.filter((item) => !places.some((place) => place.placeId === item.id));
  const updating = data.state === 'downloading' || data.state === 'importing'
    ? s.settings.dataDownloading(Math.round(data.progress * 100)) : undefined;

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <Page standalone gap={12}>
        <HomeTopBar city={city} onCity={() => navigation.push('City', { onboarding: false })}
          onMap={() => navigation.push('LiveMap')} onNews={() => navigation.push('News')}
          onSettings={() => navigation.push('Settings')} />
        <Text fontSize={36} lineHeight={42} fontWeight="bold" color={scheme.onSurface}>{s.home.title}</Text>
        {trip && (
          <Action icon="near-me" title={s.widgets.trackingTitle} detail={trip.toTitle} selected
            onPress={() => navigation.push('Connection', { connection: trip.connection })} />
        )}
        {data.state !== 'ready' && !updating && <TimetableStatus />}
        {gps === 'failed' && <Action icon="my-location" title={s.routes.gpsFailTitle} detail={s.routes.gpsFailBody}
          onPress={() => openSheet('from')} />}
        <SavedPlacesStrip places={places} onManage={() => navigation.push('Places')}
          onAdd={() => navigation.push('Place', {})} onOpen={(place) => selectDestination({ ...place, title: place.name, kind: 'place' })} />
        <HomeTabs saved={savedTab} count={savedRoutes.length} onChange={setSavedTab} />
        {savedTab ? (
          savedRoutes.length ? savedRoutes.map(({ id, connection }) => (
            <ConnectionCard key={id} connection={connection} onPress={() => navigation.push('Connection', { connection })} />
          )) : <HomeEmpty icon="map" title={s.home.savedRoutesEmptyTitle} body={s.home.savedRoutesEmptyBody} />
        ) : (
          recent.length ? <RecentPlacesList items={recent} places={places}
            onSelect={(item) => selectDestination({ ...item, kind: 'place' })} />
            : <HomeEmpty icon="history" title={s.home.historyEmptyTitle} body={s.home.historyEmptyBody} />
        )}
      </Page>
      <HomeDock origin={from?.title ?? (gps === 'locating' ? s.onboarding.cityLocating : s.home.locationFallback)}
        customOrigin={from?.source === 'manual'} needsOrigin={gps === 'failed'} updating={updating}
        onSearch={() => openSheet('to')}
        onOrigin={() => openSheet('from')}
        onReset={() => { void setStartFromGps(); }} />
      {sheet && (
        <SearchSheet
          query={query}
          loading={searching}
          error={searchError}
          results={results}
          recent={sheet === 'from'
            ? [{ id: '__gps', title: s.home.gpsTitle, address: s.home.gpsAddressHome, kind: 'history', lat: 0, lon: 0 }, ...history]
            : history}
          savedQuick={places.map((place) => ({
            id: place.placeId || `saved:${place.id}`, title: place.name, address: place.address, kind: 'place' as const,
            savedIcon: place.icon, lat: place.lat, lon: place.lon,
          }))}
          placeholder={sheet === 'from' ? s.home.searchPlaceholderFrom : s.home.searchPlaceholderTo}
          originTitle={sheet === 'to' ? from?.title : undefined}
          onChangeOrigin={sheet === 'to' ? () => openSheet('from') : undefined}
          onOpenLiveMap={sheet === 'from' ? () => { setSheet(null); navigation.push('LiveMap'); } : undefined}
          onSelectLine={(line) => { setSheet(null); navigation.push('Line', { routeId: line.routeId, line: line.shortName }); }}
          onQuery={setQuery}
          onClose={() => { setSheet(null); setQuery(''); }}
          onSelect={(place) => {
            void SearchService.recordRecent(place).catch(() => undefined);
            if (place.id === '__gps') {
              setSheet(null);
              void setStartFromGps(to);
              return;
            }
            if (sheet === 'from') {
              customStart.current = true;
              setBoarded(undefined);
              setFrom({ ...place, source: 'manual' });
              setGps('idle');
              setQuery('');
              if (to) {
                setSheet(null);
                openRoutes(place, to);
              } else setSheet('to');
              return;
            }
            selectDestination(place);
          }}
        />
      )}
    </View>
  );
}

function HomeEmpty({ icon, title, body }: { icon: IconName; title: string; body: string }) {
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', padding: 18, gap: 14, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: scheme.secondaryContainer, cornerRadius: 22, maskedCorners: ['topLeft', 'bottomRight'] }}>
        <Icon name={icon} size={22} color={scheme.onSecondaryContainer} />
      </View>
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{title}</Text>
        <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{body}</Text>
      </View>
    </View>
  );
}

export function PlannerSearch() {
  const { params: { field } } = useKilometrRoute<'PlannerSearch'>();
  const navigation = useKilometrNavigation();
  const s = useStrings();
  const city = useActiveCityId();
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={field === 'from' ? s.search.fromPrefix : s.home.searchLabel} back={navigation.goBack} />
      <Page horizontal={14} gap={10}>
        <LocationPicker label={field === 'from' ? s.home.searchPlaceholderFrom : s.search.defaultPlaceholder(s.city.name(city))}
          cityId={city} scope={`nitro-${field}`} selected={undefined} autoFocus onSelect={(place) => {
            if (place) navigation.popTo('Planner', { selection: { field, place } });
          }} />
        {field === 'from' && <Action icon="my-location" title={s.routes.gpsAddress}
          onPress={() => navigation.popTo('Planner', { selection: { field: 'from', gps: true } })} />}
        <Action icon="departure-board" title={s.lineTimetable.title} onPress={() => navigation.push('Lines')} />
      </Page>
    </View>
  );
}

function TimetableStatus() {
  const s = useStrings();
  const data = useSyncExternalStore(subscribeDataStatus, getDataStatus);
  if (data.state === 'ready') return <Caption text={s.settings.dataReady(data.stops, data.trips)} />;
  if (data.state === 'importing') return <Caption text={s.settings.dataStep(data.step, Math.round(data.progress * 100))} />;
  if (data.state === 'downloading') return <Caption text={s.settings.dataDownloading(Math.round(data.progress * 100))} />;
  return (
    <Action
      title={data.state === 'error' ? s.common.retry : s.routes.downloadAction}
      detail={data.state === 'error' ? data.message : s.settings.dataEmpty}
      onPress={() => { void importGtfsFromNetwork().catch(() => undefined); }}
    />
  );
}

export function Timetable() {
  const s = useStrings();
  const city = useActiveCityId();
  const [rail, setRail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => { void hasNationalDb().then(setRail); }, []);

  async function syncRail() {
    setBusy(true);
    setError(false);
    try {
      const { downloadNationalDb, fetchNationalManifest } = await import('../../src/services/timetableSync');
      const manifest = await fetchNationalManifest();
      await downloadNationalDb(manifest);
      setRail(await hasNationalDb());
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.settings.dataTitle(s.city.operator(city))}</Text>
      <TimetableStatus />
      <Action title={s.settings.downloadReady} onPress={() => { void checkTimetableForUpdates().catch(() => undefined); }} />
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.settings.railTitle}</Text>
      {busy && <Caption text={s.routes.downloadingPlain} />}
      {error && <Caption text={s.settings.downloadFailTitle} />}
      <Action title={rail ? s.settings.downloadReady : s.routes.downloadAction} detail={s.settings.railHint}
        onPress={() => { if (!busy) void syncRail(); }} />
      <OfflineMaps cityId={city} />
    </Page>
  );
}

function OfflineMaps({ cityId }: { cityId: CityId }) {
  const s = useStrings();
  const [state, setState] = useState<'missing' | 'ready' | 'invalid'>('missing');
  const [progress, setProgress] = useState<number>();
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const city = s.city.name(cityId);
  useEffect(() => {
    let active = true;
    void getOfflineMapState(cityId).then((value) => { if (active) setState(value); });
    return () => { active = false; };
  }, [cityId]);
  async function download() {
    setFailed(false);
    setProgress(0);
    try {
      const result = await downloadOfflineMap((event) => setProgress(event.progress), cityId);
      setFailed(!result.ok);
      setState(await getOfflineMapState(cityId));
    } catch {
      setFailed(true);
    } finally {
      setProgress(undefined);
    }
  }
  return (
    <View layout={{ gap: 8 }}>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.settings.offlineMapTitle(city)}</Text>
      {failed && <Caption text={s.map.offlineTitle} />}
      {progress !== undefined ? (
        <Caption text={s.settings.offlineMapDownloading(Math.round(progress * 100))} />
      ) : state === 'ready' ? (
        <>
          <Caption text={s.settings.offlineMapReady(city)} />
          <Action title={confirm ? s.settings.offlineMapDeleteTitle : s.settings.offlineMapDelete}
            onPress={() => {
              if (!confirm) setConfirm(true);
              else void deleteOfflineMap(cityId).then(() => setState('missing')).catch(() => setFailed(true));
            }} />
          {confirm && <Action title={s.common.cancel} onPress={() => setConfirm(false)} />}
        </>
      ) : (
        <Action title={s.settings.offlineMapDownload} onPress={() => { void download(); }} />
      )}
    </View>
  );
}

type ResultState = { connections: Connection[]; loading: boolean; issue?: 'rail' | 'local' | 'failed' };

export function Connections() {
  const { params } = useKilometrRoute<'Connections'>();
  const route = useRef<RouteQuery>(params);
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<ResultState>({ connections: [], loading: true });
  const [more, setMore] = useState<'idle' | 'loading' | 'failed' | 'empty'>('idle');
  const [older, setOlder] = useState<'idle' | 'loading' | 'failed' | 'empty'>('idle');
  const [filters, setFilters] = useState(false);
  const [choosingTime, setChoosingTime] = useState(false);
  const [editing, setEditing] = useState<'from' | 'to'>();
  const [editQuery, setEditQuery] = useState('');
  const [editResults, setEditResults] = useState<Suggestion[]>([]);
  const [editLoading, setEditLoading] = useState(false);
  const [editRecent, setEditRecent] = useState<Suggestion[]>([]);
  const [liveOnly, setLiveOnly] = useState(false);
  const revision = useRef(0);
  const recorded = useRef(false);

  useEffect(() => {
    if (!editing) return;
    void SearchService.recent().then(setEditRecent).catch(() => undefined);
  }, [editing]);

  useEffect(() => {
    if (!editing) return;
    const seq = editQuery.trim();
    if (!seq) {
      setEditResults([]);
      setEditLoading(false);
      return;
    }
    let active = true;
    setEditLoading(true);
    void SearchService.search(seq, { lat: route.current.fromLat, lon: route.current.fromLon }, 'nitro-route-sheet', (partial) => {
      if (active && partial.length) setEditResults(partial);
    }).then((items) => {
      if (!active) return;
      setEditResults(items);
      setEditLoading(false);
    }).catch(() => { if (active) setEditLoading(false); });
    return () => {
      active = false;
      SearchService.cancel('nitro-route-sheet');
    };
  }, [editing, editQuery]);

  useEffect(() => {
    let active = true;
    revision.current++;
    setMore('idle');
    setOlder('idle');
    const query = route.current;
    const update = (value: ResultState) => { if (active) setResult(value); };
    function finish(connections: Connection[]) {
      if (!active) return;
      update({ connections, loading: false });
      if (!recorded.current && connections.length) {
        recorded.current = true;
        void recordTripSearch(query.fromLat, query.fromLon, query.fromTitle, {
          id: query.toId, title: query.toTitle, lat: query.toLat, lon: query.toLon,
        }, connections[0].durationMin);
      }
    }
    update({ connections: [], loading: true });
    void (async () => {
      if (isIntercityRouteQuery(query)) {
        if (!(await hasNationalDb())) {
          update({ connections: [], loading: false, issue: 'rail' });
          return;
        }
        const connections = await RoutingService.getConnections(query);
        finish(connections);
      } else {
        const { hasCityDb } = await import('../../src/services/gtfsDatabase');
        const { getActiveCityIdSync } = await import('../../src/services/cityStore');
        if (!(await hasCityDb(getActiveCityIdSync()))) {
          update({ connections: [], loading: false, issue: 'local' });
          return;
        }
        const connections = await RoutingService.getConnections(query, (partial) => {
          update({ connections: partial, loading: true });
        });
        finish(connections);
      }
    })().catch(() => update({ connections: [], loading: false, issue: 'failed' }));
    return () => { active = false; revision.current++; };
  }, [retry]);

  function changeQuery(value: Partial<RouteQuery>) {
    route.current = { ...route.current, ...value };
    setRetry((count) => count + 1);
  }

  async function loadMore(earlier: boolean) {
    const { connections, loading } = result;
    if (loading || !connections.length || more === 'loading' || older === 'loading') return;
    const ticket = revision.current;
    const setStatus = earlier ? setOlder : setMore;
    const query = route.current;
    setStatus('loading');
    try {
      const result = earlier && query.arriveBySec === undefined
        ? await loadEarlierConnections(connections, (departureTimeSec, searchAheadSec) =>
          RoutingService.getConnections({ ...query, departureTimeSec, searchAheadSec }), () => revision.current !== ticket)
        : mergeConnections(connections, await RoutingService.getConnections({
          ...query,
          departureTimeSec: query.arriveBySec === undefined ? connections.at(-1)!.departureSec + 60 : undefined,
          arriveBySec: query.arriveBySec === undefined ? undefined
            : Math.min(...connections.map((connection) => connection.arrivalSec ?? connection.departureSec + connection.durationMin * 60)) - 1,
        }));
      if (ticket !== revision.current) return;
      setStatus(result?.added ? 'idle' : 'empty');
      if (result?.added) setResult({ connections: result.list, loading: false });
    } catch {
      if (ticket === revision.current) setStatus('failed');
    }
  }

  const walkMps = useWalkSpeedMps();
  const thresholds = useTransferThresholds();
  const groups = useMemo(() => groupConnections(
    result.connections.filter((connection) => !liveOnly || connection.live), walkMps, thresholds,
  ), [result.connections, liveOnly, walkMps, thresholds]);

  function openConnection(group: ConnectionGroup, connection: Connection) {
    rememberPlannedConnection(connection);
    navigation.push('Connection', { connection, options: group.options });
  }

  const query = route.current;
  const filterCount = Number(query.modes !== undefined && query.modes !== 'all') +
    Number(query.maxTransfers !== undefined && query.maxTransfers !== params.maxTransfers) + Number(liveOnly);

  function reverse() {
    recorded.current = false;
    setEditing(undefined);
    changeQuery({
      fromId: query.toId, fromTitle: query.toTitle, fromLat: query.toLat, fromLon: query.toLon,
      toId: query.fromId, toTitle: query.fromTitle, toLat: query.fromLat, toLon: query.fromLon,
      boardedTrip: undefined,
    });
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={s.routes.title} back={navigation.goBack}>
        {result.connections.length > 0 && !result.loading && (
          <View layout={{ paddingHorizontal: 12, paddingVertical: 8 }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>
              {s.connection.connections(result.connections.length)}
            </Text>
          </View>
        )}
      </ScreenHeader>
      <Page horizontal={14} gap={10}>
        <RouteControls query={query} filterCount={filterCount} onReverse={reverse}
          onEdit={(field) => {
            setChoosingTime(false);
            setFilters(false);
            setEditQuery('');
            setEditResults([]);
            setEditing(editing === field ? undefined : field);
          }}
          onTime={() => {
            setEditing(undefined);
            setFilters(false);
            setChoosingTime(!choosingTime);
          }}
          onFilters={() => {
            setEditing(undefined);
            setChoosingTime(false);
            setFilters(!filters);
          }} />
        {choosingTime && <TripTime onCancel={() => setChoosingTime(false)}
          selected={query.arriveBySec !== undefined ? { mode: 'arrival', seconds: query.arriveBySec }
            : query.departureTimeSec !== undefined ? { mode: 'departure', seconds: query.departureTimeSec } : undefined}
          onConfirm={({ mode, seconds }) => {
            setChoosingTime(false);
            changeQuery({ departureTimeSec: mode === 'departure' ? seconds : undefined,
              arriveBySec: mode === 'arrival' ? seconds : undefined });
          }} />}
        {filters && <RouteFiltersPanel
          mode={route.current.modes ?? 'all'}
          maxTransfers={route.current.maxTransfers}
          liveOnly={liveOnly}
          resultCount={result.connections.length}
          onMode={(modes) => changeQuery({ modes })}
          onTransfers={(value) => changeQuery({ maxTransfers: value === 'all' ? params.maxTransfers : value === 'max1' ? 1 : 0 })}
          onLiveOnly={setLiveOnly}
          onReset={() => { setLiveOnly(false); changeQuery({ modes: 'all', maxTransfers: params.maxTransfers }); }}
          onClose={() => setFilters(false)} />}
        {result.loading && <Caption text={s.routes.searching} />}
        {result.issue === 'failed' && <Action title={s.common.retry} detail={s.routes.calcFail} onPress={() => setRetry(retry + 1)} />}
        {(result.issue === 'local' || result.issue === 'rail') && (
          <Action title={s.routes.downloadAction}
            detail={result.issue === 'rail' ? s.settings.railTitle : s.routes.noTimetable}
            onPress={() => navigation.push('Timetable')} />
        )}
        {!result.loading && !result.issue && !result.connections.length && <Caption text={s.routes.emptyNone} />}
        {liveOnly && result.connections.length > 0 && !groups.length && <Caption text={s.routes.emptyFiltered} />}
        {result.connections.length > 0 && !result.loading && route.current.arriveBySec === undefined && older !== 'empty' && (
          <LoadMorePill icon="expand-less"
            title={older === 'loading' ? s.routes.earlierLoading
              : older === 'failed' ? s.routes.earlierRetry : s.routes.earlierAction}
            disabled={older === 'loading' || more === 'loading'} onPress={() => { void loadMore(true); }} />
        )}
        {groups.map((group) => (
          <View key={group.key} layout={{ gap: 3 }}>
            <ConnectionCard connection={group.primary} onPress={() => openConnection(group, group.primary)} />
            {group.alternatives.length > 0 &&
              <ConnectionVariants options={group.alternatives} onSelect={(connection) => openConnection(group, connection)} />}
          </View>
        ))}
        {result.connections.length > 0 && !result.loading && more !== 'empty' && (
          <LoadMorePill icon="expand-more"
            title={more === 'loading' ? s.routes.loadingMore : route.current.arriveBySec === undefined ? s.leg.swapLater : s.routes.earlierAction}
            disabled={more === 'loading' || older === 'loading'} onPress={() => { void loadMore(false); }} />
        )}
      </Page>
      {editing && (
        <SearchSheet
          query={editQuery}
          loading={editLoading}
          results={editResults}
          recent={editRecent}
          savedQuick={[]}
          placeholder={editing === 'from' ? s.home.searchPlaceholderFrom : s.home.searchPlaceholderTo}
          originTitle={editing === 'to' ? query.fromTitle : undefined}
          onQuery={setEditQuery}
          onClose={() => { setEditing(undefined); setEditQuery(''); setEditResults([]); }}
          onSelect={(place) => {
            recorded.current = false;
            void SearchService.recordRecent(place).catch(() => undefined);
            changeQuery(editing === 'from'
              ? { fromId: place.id, fromTitle: place.title, fromLat: place.lat, fromLon: place.lon, boardedTrip: undefined }
              : { toId: place.id, toTitle: place.title, toLat: place.lat, toLon: place.lon });
            setEditing(undefined);
            setEditQuery('');
            setEditResults([]);
          }}
        />
      )}
    </View>
  );
}

function LoadMorePill({ icon, title, disabled, onPress }: {
  icon: IconName;
  title: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable label={title} disabled={disabled} onPress={onPress}
      layout={{ alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 46, paddingHorizontal: 18, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: shape.full, opacity: disabled ? 0.6 : 1 }}>
      <Icon name={icon} size={18} color={scheme.onSurfaceVariant} />
      <Text fontSize={15} fontWeight="semibold" color={scheme.onSurface}>{title}</Text>
    </Pressable>
  );
}

function RouteFiltersPanel({ mode, maxTransfers, liveOnly, resultCount, onMode, onTransfers, onLiveOnly, onReset, onClose }: {
  mode: 'all' | 'tram' | 'bus';
  maxTransfers: number | undefined;
  liveOnly: boolean;
  resultCount: number;
  onMode: (mode: 'all' | 'tram' | 'bus') => void;
  onTransfers: (value: 'all' | 'max1' | 'direct') => void;
  onLiveOnly: (value: boolean) => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const s = useStrings();
  const transfer = maxTransfers === 0 ? 'direct' : maxTransfers === 1 ? 'max1' : 'all';
  const activeCount = Number(mode !== 'all') + Number(transfer !== 'all') + Number(liveOnly);
  const done = `${s.routesFilters.done} · ${s.connection.connections(resultCount)}`;
  return (
    <View layout={{ gap: 10, padding: 14, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <IconWell icon="tune" size={32} iconSize={17} background={scheme.primaryContainer} color={scheme.onPrimaryContainer} />
        <Text fontSize={20} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{s.routesFilters.title}</Text>
        {activeCount > 0 && (
          <Pressable label={s.routesFilters.resetA11y} onPress={onReset}
            layout={{ minHeight: 38, justifyContent: 'center', paddingHorizontal: 12 }}
            style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
            <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.onSecondaryContainer}>{s.routesFilters.reset}</Text>
          </Pressable>
        )}
        <IconButton icon="close" label={s.routesFilters.closeA11y} onPress={onClose} />
      </View>
      <Card gap={12} padding={14}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <IconWell icon="layers" size={28} iconSize={15} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
          <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.routesFilters.vehiclesSection}</Text>
        </View>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {(['all', 'tram', 'bus'] as const).map((value) => {
            const active = mode === value;
            const label = value === 'all' ? s.routesFilters.allVehicles : value === 'tram' ? s.settings.modeTram : s.settings.modeBus;
            return (
              <Pressable key={value} label={label} selected={active} onPress={() => onMode(active ? 'all' : value)}
                layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14 }}
                style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                <Icon name={value === 'all' ? 'layers' : modeIcons[value]} size={16}
                  color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                <Text fontSize={type.labelLarge.fontSize} fontWeight={active ? 'bold' : 'medium'}
                  color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
                {active && <Icon name="check" size={15} color={scheme.onPrimaryContainer} />}
              </Pressable>
            );
          })}
        </View>
      </Card>
      <Card gap={12} padding={14}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <IconWell icon="swap-vert" size={28} iconSize={15} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
          <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.routesFilters.transfersSection}</Text>
        </View>
        <View layout={{ flexDirection: 'row', padding: 4, gap: 2 }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full }}>
          {(['all', 'max1', 'direct'] as const).map((value) => {
            const active = transfer === value;
            const label = value === 'all' ? s.routesFilters.transfersAll
              : value === 'max1' ? s.routesFilters.transfersMax1 : s.routesFilters.transfersDirect;
            return (
              <Pressable key={value} label={label} selected={active} onPress={() => onTransfers(value)}
                layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 }}
                style={{ background: active ? scheme.secondaryContainer : 'transparent', cornerRadius: shape.full }}>
                <Text fontSize={type.labelMedium.fontSize} fontWeight={active ? 'bold' : 'semibold'} numberOfLines={1}
                  color={active ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      </Card>
      <Card gap={10} padding={14}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.routesFilters.liveOnly}</Text>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.routesFilters.liveOnlyHint}</Text>
          </View>
          <Toggle value={liveOnly} label={s.routesFilters.liveOnly} onChange={onLiveOnly} />
        </View>
      </Card>
      <Button variant="filled" title={done} onPress={onClose} />
    </View>
  );
}

export function ConnectionDetails() {
  const { params } = useKilometrRoute<'Connection'>();
  const { trip } = useTrackedTrip();
  const [selected, setSelected] = useState(params.connection);
  const [swapped, setSwapped] = useState<Connection>();
  const [delays, setDelays] = useState(() => liveTracker.getTripDelays());
  const [focused, setFocused] = useState(false);
  const base = useMemo(() => [swapped ?? selected], [selected, swapped]);
  const [live] = useRailLiveConnections(base, delays, focused);
  const isTracked = trip && (trip.id === selected.id || trip.id === swapped?.id);
  const connection = isTracked ? trip.connection : live ?? base[0];
  const { swapStates, swapLeg, retryLeg } = useLegAlternatives({
    connection, routeKey: selected.id, tripDelays: delays, ready: focused,
    onApplySwap: (next) => {
      rememberPlannedConnection(next);
      setSwapped(next);
      if (isTracked) void updateTrackedConnection(next, { reason: 'legSwap' }).catch(() => undefined);
    },
  });
  const s = useStrings();
  const nav = useKilometrNavigation();
  const city = useActiveCityId();
  const [saved, setSaved] = useState(false);
  const alarm = useDepartureAlarm();
  const currentAlarm = alarm?.connectionId === connection.id ? alarm : null;
  useFocusEffect(useCallback(() => {
    setFocused(true);
    liveTracker.acquire();
    const refresh = () => setDelays(liveTracker.getTripDelays());
    const unsubscribe = liveTracker.subscribe(refresh);
    refresh();
    return () => { setFocused(false); unsubscribe(); liveTracker.release(); };
  }, []));
  useEffect(() => {
    let active = true;
    setSaved(false);
    void RoutingService.isRouteSaved(connection.id).then((value) => {
      if (active) setSaved(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [connection.id]);
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={s.routeDetails.title} back={nav.goBack}>
        <ShareTrip connection={connection} city={city} />
        {isDepartureAlarmSupported() && connection.legs.some((leg) => leg.mode !== 'walk') &&
          <IconButton icon="alarm" label={currentAlarm ? s.alarm.edit : s.alarm.set} selected={Boolean(currentAlarm)}
            onPress={() => nav.push('DepartureAlarm', { connection })} />}
        <IconButton icon="push-pin" label={saved ? s.home.unpinRouteA11y(connection.toTitle) : s.home.pinRouteA11y(connection.toTitle)}
          selected={saved} onPress={() => {
            const toggle = saved ? RoutingService.deleteSavedRoute(connection.id) : RoutingService.saveRoute(connection);
            void toggle.then(() => setSaved(!saved)).catch(() => undefined);
          }} />
      </ScreenHeader>
      <Page horizontal={14} gap={14}>
        <ConnectionSummary connection={connection} />
        {currentAlarm && <Action icon="alarm" title={s.alarm.title} detail={s.alarm.ringsAt(currentAlarm.time)} selected
          onPress={() => nav.push('DepartureAlarm', { connection })} />}
        {params.options && params.options.length > 1 && <ConnectionVariants options={params.options} selectedId={selected.id}
          onSelect={(next) => {
            if (normalizeConnectionId(next.id) === normalizeConnectionId(selected.id)) return;
            rememberPlannedConnection(next);
            setSwapped(undefined);
            setSelected(next);
          }} />}
        {connection.legs.some(isTrainLeg) &&
          <Action icon="confirmation-number" title={s.railTickets.attachedTitle}
            onPress={() => nav.push('RailTicket', { connection })} />}
        {connection.legs.map((leg) => (
          <LegCard key={leg.id} leg={leg}
            onHeaderPress={leg.line && leg.routeId
              ? () => nav.push('Line', { routeId: leg.routeId!, line: leg.line!, leg }) : undefined}>
            <LegAlternatives slot={swapStates.get(leg.id)}
              onSwap={(direction) => swapLeg(leg.id, direction)} retry={() => retryLeg(leg.id)} />
          </LegCard>
        ))}
        {focused && <RouteMapCard connection={connection} onOpenMap={() => nav.push('TripMap', { connection })} />}
        <TripTracking connection={connection} trackedId={isTracked ? trip.id : undefined} />
        {focused && <RouteReliability connection={connection} city={city} />}
      </Page>
    </View>
  );
}

function LegAlternatives({ slot, onSwap, retry }: {
  slot: LegSwapSlotState | undefined;
  onSwap: (direction: SwapDirection) => void;
  retry: () => void;
}) {
  const s = useStrings();
  const t = s.leg;
  if (slot?.status === 'error') {
    return (
      <View>
        <View layout={{ height: 1 }} style={{ background: scheme.outlineVariant }} />
        <View layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
          style={{ background: scheme.surfaceContainerLow }}>
          <Pressable label={t.swapRetry} onPress={retry} layout={{ minHeight: 44, justifyContent: 'center' }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.primary}>{t.swapRetry}</Text>
          </Pressable>
        </View>
      </View>
    );
  }
  if (slot?.status !== 'ready' && slot?.status !== 'loading') return null;
  const earlier = Boolean(slot?.hasEarlier || slot?.canLoadMoreEarlier);
  const later = Boolean(slot?.hasLater || slot?.canLoadMoreLater);
  if (slot?.status === 'ready' && !earlier && !later) return null;
  const earlierTime = slot?.earlierAlt ? secondsToTimeString(slot.earlierAlt.effectiveDepartureSec) : undefined;
  const laterTime = slot?.laterAlt ? secondsToTimeString(slot.laterAlt.effectiveDepartureSec) : undefined;
  return (
    <View>
      <View layout={{ height: 1 }} style={{ background: scheme.outlineVariant }} />
      <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingHorizontal: 8 }}
        style={{ background: scheme.surfaceContainerLow }}>
        <Pressable label={t.swapEarlier} disabled={!earlier || Boolean(slot?.loadingDirection)} onPress={() => onSwap('earlier')}
          layout={{ flex: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 6 }}
          style={{ opacity: earlier ? 1 : 0.36 }}>
          <Icon name="chevron-left" size={15} color={scheme.onSurfaceVariant} />
          <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{t.swapEarlier}</Text>
          {earlierTime && <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{earlierTime}</Text>}
        </Pressable>
        <View layout={{ width: 1, height: 18 }} style={{ background: scheme.outlineVariant }} />
        <Pressable label={t.swapLater} disabled={!later || Boolean(slot?.loadingDirection)} onPress={() => onSwap('later')}
          layout={{ flex: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 5, paddingHorizontal: 6 }}
          style={{ opacity: later ? 1 : 0.36 }}>
          {laterTime && <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{laterTime}</Text>}
          <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{t.swapLater}</Text>
          <Icon name="chevron-right" size={15} color={scheme.onSurfaceVariant} />
        </Pressable>
      </View>
    </View>
  );
}

export function SavedTrips() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const [items, setItems] = useState<SavedRoute[]>([]);
  useEffect(() => {
    const refresh = () => { void RoutingService.getSavedRoutes().then(setItems).catch(() => undefined); };
    refresh();
    return nav.addListener('focus', refresh);
  }, [nav]);
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.home.tabSaved} back={nav.goBack} />
      <Page horizontal={14} gap={10}>
        {!items.length && <HomeEmpty icon="map" title={s.home.savedRoutesEmptyTitle} body={s.home.savedRoutesEmptyBody} />}
        {items.map(({ id, connection }) => (
          <ConnectionCard key={id} connection={connection} onPress={() => nav.push('Connection', { connection })} />
        ))}
      </Page>
    </View>
  );
}
