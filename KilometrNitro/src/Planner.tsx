import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { Keyboard, ScrollView, ScrollViewContent, Text, TextInput, View, useRootContext, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { type CityId } from '../../src/cities';
import { defaultLocationForCity } from '../../src/config';
import { secondsToTimeString } from '../../src/gtfs/geo';
import { describeRequestStop } from '../../src/gtfs/requestStop';
import { useLegAlternatives, type LegSwapSlotState, type SwapDirection } from '../../src/hooks/useLegAlternatives';
import { useActiveCityId } from '../../src/services/cityStore';
import { isLegNearUserForNav } from '../../src/services/bikeNavigation/eligibility';
import { getWilgaState, subscribeWilgaState } from '../../src/services/bikeNavigation/wilgaVoiceEngine';
import { useCurrentLocation } from '../../src/services/currentLocation';
import { isDisruptionActiveForMap } from '../../src/services/liveMapDisruptions';
import {
  extractCitywideNotices,
  matchDisruptionsToConnection,
  type MatchedConnectionDisruption,
} from '../../src/services/disruptionMatching';
import { toAbsoluteMs } from '../../src/services/notifications/format';
import { findAnchorForLocation } from '../../src/services/anchorService';
import { ensureActiveCityTimetable, getDataStatus, importGtfsFromNetwork, subscribeDataStatus } from '../../src/services/dataManager';
import { consumePendingBoardedOrigin } from '../../src/services/boardedOriginSelection';
import { isDepartureAlarmSupported, useDepartureAlarm } from '../../src/services/departureAlarm';
import { ensureNationalTimetable, nationalTimetableReady } from '../../src/services/nationalTimetable';
import { RailDownload } from './RailInfo';
import { RailTicketPanel, TicketTile, useRailTicket } from './RailTicket';
import { AddRailTicketButton, RailTicketCard } from './RailTicketCard';
import { SmartStationAccessCard } from './StationAccessSection';
import {
  getStandaloneTickets,
  importStandaloneTicketPdf,
  subscribeTickets,
  type AttachedRailTicket,
} from '../../src/services/ticketStorage';
import {
  prependStationAccessToConnection,
  shouldOfferStationAccess,
  type StationAccessOption,
} from '../../src/services/stationAccess';
import { liveTracker } from '../../src/services/liveTracker';
import { fetchCityNews, getCachedNews, loadNewsCache, subscribeNewsCache, type MpkNewsItem } from '../../src/services/mpkNews';
import { ONBOARD_MIN_SPEED_MPS, detectBoardedVehicles } from '../../src/services/onboardDetector';
import { ensureNotificationPermission, openNotificationSettings } from '../../src/services/notifications/permissions';
import { getTrackedTripSync, stopTracking, updateTrackedConnection } from '../../src/services/notifications/tripMonitor';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { isTrainLeg } from '../../src/services/railIdentity';
import { getSmartDestinationsForLocation, loadCachedSmartDestinations, recordTripSearch, saveCachedSmartDestinations } from '../../src/services/smartRanker';
import { deduplicateConnections, mergeConnections, normalizeConnectionId } from '../../src/services/routing/connectionIdentity';
import { groupConnections, type ConnectionGroup } from '../../src/services/routing/connectionGroups';
import { loadEarlierConnections } from '../../src/services/routing/earlierConnections';
import { isSwappableUrbanLeg } from '../../src/services/routing/legAlternatives';
import { gtfsStore } from '../../src/services/routing/store';
import { beginUiScroll, endUiScroll } from '../../src/services/routing/yieldFrame';
import { isOutsideServiceArea } from '../../src/services/serviceArea';
import { useRoutingSettings, useTransferThresholds, useWalkSpeedMps } from '../../src/services/settings';
import { useRailLiveConnections } from '../../src/services/useRailLiveConnections';
import { buildRoutesLink, mergeWidgetSnapshot } from '../../src/services/widgetSnapshot';
import { FavoritesService, LocationService, RoutingService, SearchService, isIntercityRouteQuery, rememberPlannedConnection, subscribeSavedRoutes } from '../../src/services/api';
import type { SavedPlace, SavedRoute, SmartDestination } from '../../src/types/models';
import type { BoardedTripOrigin, Connection, RouteQuery, Suggestion } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Action, IconButton, Page, Pressable } from './layout';
import { Card, IconWell } from './Controls';
import { Toggle } from './Controls';
import { useStrings } from './locale';
import { buildLegNavParams, useKilometrNavigation, useKilometrRoute } from './navigation';
import { getForegroundPermissionsAsync, requestForegroundPermissionsAsync } from './platform/location';
import { useFocusEffect } from './platform/focus';
import { AppState } from './platform/runtime';
import { ShareSheet } from './ShareSheet';
import { createSharedConnection, type SharedConnection } from '../../src/sharing/connection';
import { hasTransfer } from '../../src/services/notifications/transferTypes';
import { startConnectionTracking, TripTracking } from './TripTracking';
import { routeQuery } from './routeQuery';
import { departurePreview, getDeparturePreviews, refreshDeparturePreview, rememberDeparturePreviews, subscribeDepartureClock } from './departurePreview';
import { boardingDepartureMs } from '../../src/services/routing/connectionTimes';
import { availableTransitModes, filterConnections, type ModeFilter, type TransferFilter } from '../../src/services/routing/routeFilters';
import { RouteSheet } from './RouteSheet';
import { TripTime } from './TripTime';
import { RouteReliability } from './RouteReliability';
import { ConnectionCard, ConnectionSkeletonList, ConnectionSummary, ConnectionVariants, LegCard, RouteControls, RouteLineBadge, ScreenHeader } from './ConnectionVisuals';
import { discardMapPreloads, preloadLiveMap, preloadRouteMap, ROUTE_MAP_HERO_HEIGHT, RouteMapHero } from './Maps';
import { ConnectionPeek } from './ConnectionPeek';
import { ConnectionPagination } from './ConnectionPagination';
import { HomePull } from './HomePull';
import { AnimatedSegment, DisclosureIcon, haptic, Reveal } from './Motion';
import { HOME_SAVED_PLACE_LIMIT, HomeDownloadStatus, HomePlanner, HomeTabs, HomeTopBar, HomeTrackedTrip, RecentPlacesList, SavedPlacesStrip } from './HomeVisuals';
import { SearchSheet } from './SearchSheet';
import { CityTimetableDownload, searchCityScope, useSearchCityReady } from './CityTimetableDownload';
import { scopedRouteCities } from '../../src/services/routing/query';
import { Icon, modeIcons, type IconName } from './icons';
import { formatStopTitle } from './textFormat';
import { PLANNER_GUTTER, PLANNER_TOP } from './plannerLayout';

function Caption({ text }: { text: string }) {
  return <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{text}</Text>;
}

const EMPTY_SUGGESTIONS: Suggestion[] = [];

function useSheetSearch(
  scope: string, field: 'from' | 'to' | null | undefined, query: string, city: CityId,
  lat?: number, lon?: number,
) {
  const text = field ? query.trim() : '';
  const targetReady = useSearchCityReady(text, city);
  const request = useMemo(() => ({
    text, field, city, targetReady, targetCity: searchCityScope(text, city),
    coords: lat != null && lon != null ? { lat, lon } : undefined,
  }), [text, field, city, targetReady, lat, lon]);
  const [response, setResponse] = useState<{
    request: typeof request; results: Suggestion[]; status: 'loading' | 'ready' | 'error';
  }>();

  useEffect(() => {
    if (!request.text) {
      setResponse(undefined);
      return;
    }
    let active = true;
    let results = EMPTY_SUGGESTIONS;
    void SearchService.search(request.text, request.coords, scope, (partial) => {
      if (!active || !partial.length) return;
      const firstPartial = results === EMPTY_SUGGESTIONS;
      results = partial;
      if (firstPartial) setResponse((prev) => (
        prev && prev.request.field === request.field && prev.request.city === request.city &&
        prev.request.targetCity === request.targetCity && prev.results.length
          ? prev : { request, results: partial, status: 'loading' }
      ));
    }).then((matches) => {
      if (active) setResponse({ request, results: matches, status: 'ready' });
    }).catch(() => {
      if (active) setResponse({ request, results, status: 'error' });
    });
    return () => {
      active = false;
      SearchService.cancel(scope);
    };
  }, [request, scope]);

  const current = response?.request === request ? response : undefined;
  const held = text && response && response.request.field === field && response.request.city === city &&
    response.request.targetCity === request.targetCity ? response : undefined;
  const shown = current ?? held;
  return {
    results: shown?.results ?? EMPTY_SUGGESTIONS,
    resultsQuery: shown?.request.text ?? text,
    loading: Boolean(text) && (!current || current.status === 'loading'),
    error: current?.status === 'error',
  };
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

type SearchState = {
  items: Suggestion[];
  status: 'loading' | 'ready' | 'failed';
};

function LocationPicker({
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
  const targetCity = searchCityScope(query, cityId);
  const targetReady = useSearchCityReady(query, cityId);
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
  }, [cityId, query, scope, selected, targetReady]);

  if (selected) {
    return <Action icon="location-on" title={selected.title} detail={selected.address} onPress={() => onSelect(undefined)} />;
  }
  const trimmed = query.trim();
  return (
    <View layout={{ gap: 8 }}>
      <SearchField label={label} value={query} onChange={setQuery} autoFocus={autoFocus} />
      {targetCity && state.items.length === 0 && <CityTimetableDownload key={targetCity} cityId={targetCity} onlyMissing />}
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
            {state.status === 'failed' ? s.search.errorHint : trimmed ? s.search.noResultsHint(targetCity ?? cityId) : s.search.emptyHint}
          </Text>
        </View>
      )}
      {!trimmed && state.items.length > 0 &&
        <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.home.historyTitle}</Text>}
      {state.items.slice(0, 20).map((item) => {
        const stop = item.kind === 'stop' ? describeRequestStop(item.title, item.requestStop)
          : { name: item.title, onRequest: false };
        const icon = stop.onRequest ? 'front-hand'
          : item.kind === 'stop' ? 'directions-bus' : item.kind === 'history' ? 'history' : 'location-on';
        return <Action key={item.id} icon={icon} title={stop.name}
          detail={stop.onRequest ? s.suggestion.requestStop : item.address} onPress={() => {
            void SearchService.recordRecent(item).catch(() => undefined);
            onSelect(item);
          }} />;
      })}
    </View>
  );
}

function isDefaultLocation(fix: { title: string; lat: number; lon: number }, city: CityId) {
  const fallback = defaultLocationForCity(city);
  return fix.lat === fallback.lat && fix.lon === fallback.lon && fix.title === fallback.title;
}

function savedSuggestion(place: SavedPlace): Suggestion {
  return {
    id: place.placeId || 'saved:' + place.id, title: place.name, address: place.address,
    kind: 'place', savedIcon: place.icon, lat: place.lat, lon: place.lon,
  };
}

function useStandaloneTickets(onImported?: (ticket: AttachedRailTicket) => void) {
  const s = useStrings();
  const [tickets, setTickets] = useState<AttachedRailTicket[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  const refresh = useCallback(() => {
    void getStandaloneTickets().then(setTickets).catch(() => undefined);
  }, []);

  useEffect(() => {
    refresh();
    return subscribeTickets(refresh);
  }, [refresh]);

  const importTicket = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await importStandaloneTicketPdf();
      if (result.status === 'cancelled') return;
      if (result.status === 'attached') {
        haptic('success');
        refresh();
        onImported?.(result.ticket);
        return;
      }
      haptic('warning');
      const rt = s.railTickets;
      setError(result.reason === 'tooLarge' ? rt.rejectTooLargeBody : rt.rejectNotTicketBody);
    } catch {
      setError(s.railTickets.importError);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }, [onImported, refresh, s.railTickets]);

  return { tickets, busy, error, importTicket, refresh };
}

export function Planner() {
  const { params } = useKilometrRoute<'Planner'>();
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const root = useRootContext();
  const city = useActiveCityId();
  const [from, setFrom] = useState<Suggestion & { source: 'manual' | 'gps' }>();
  const [boarded, setBoarded] = useState<BoardedTripOrigin>();
  const [to, setTo] = useState<Suggestion>();
  const [places, setPlaces] = useState<SavedPlace[]>([]);
  const [savedRoutes, setSavedRoutes] = useState<SavedRoute[]>([]);
  const openImportedTicket = useCallback((ticket: AttachedRailTicket) => {
    setSavedTab(true);
    navigation.push('TicketJourney', { ticket });
  }, [navigation]);
  const railTickets = useStandaloneTickets(openImportedTicket);
  const [savedTab, setSavedTab] = useState(false);
  const [departureClockActive, setDepartureClockActive] = useState(false);
  const [smart, setSmart] = useState<SmartDestination[]>([]);
  const { trip, progress } = useTrackedTrip();
  const [gps, setGps] = useState<'idle' | 'locating' | 'failed'>('idle');
  const [sheet, setSheet] = useState<'from' | 'to' | null>(null);
  const [query, setQuery] = useState('');
  const search = useSheetSearch('nitro-home-sheet', sheet, query, city, from?.lat, from?.lon);
  const [history, setHistory] = useState<Suggestion[]>([]);
  const [dismissedOnboardKey, setDismissedOnboardKey] = useState<string | null>(null);
  const [liveVersion, setLiveVersion] = useState(0);
  const [hasUrgentNews, setHasUrgentNews] = useState(false);
  const [gtfsLoaded, setGtfsLoaded] = useState(() => gtfsStore.isLoaded);
  const customStart = useRef(false);
  const destinationDraft = useRef<string>(undefined);
  const data = useSyncExternalStore(subscribeDataStatus, getDataStatus);
  const consumed = useRef<typeof params>(undefined);
  const consumedOpenSearch = useRef<number>(undefined);
  const searchHandoff = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sharedHeaderId = 'planner-search-header';

  const closeSearch = useCallback(() => {
    clearTimeout(searchHandoff.current);
    searchHandoff.current = undefined;
    destinationDraft.current = undefined;
    setSheet(null);
    setQuery('');
  }, []);

  const dismissSearch = useCallback(() => {
    const draft = destinationDraft.current;
    if (sheet === 'from' && draft !== undefined && searchHandoff.current === undefined) {
      destinationDraft.current = undefined;
      setTo(undefined);
      setQuery(draft);
      setSheet('to');
    } else {
      closeSearch();
    }
  }, [closeSearch, sheet]);

  useFocusEffect(useCallback(() => {
    if (searchHandoff.current !== undefined) closeSearch();
    setDepartureClockActive(true);
    return () => setDepartureClockActive(false);
  }, [closeSearch]));
  useEffect(() => () => clearTimeout(searchHandoff.current), []);

  useFocusEffect(useCallback(() => {
    if (sheet) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const prepare = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (AppState.currentState === 'background') return;
        const { width, height } = root.view.getFrame();
        preloadLiveMap(city, width, height);
      }, 700);
    };
    prepare();
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active') prepare();
      if (state === 'background') clearTimeout(timer);
    });
    return () => { clearTimeout(timer); listener.remove(); };
  }, [city, root, sheet]));
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'background') discardMapPreloads();
    });
    return () => { listener.remove(); discardMapPreloads(); };
  }, [city]);

  useEffect(() => {
    let active = true;
    const apply = (items: ReturnType<typeof getCachedNews>) => {
      if (!active) return;
      setHasUrgentNews(Boolean(items?.some((item) =>
        item.urgent && (!item.disruption || isDisruptionActiveForMap(item.disruption)))));
    };
    apply(getCachedNews());
    void loadNewsCache(city).then((items) => { if (items) apply(items); }).catch(() => undefined);
    const unsubscribe = subscribeNewsCache(() => apply(getCachedNews()));
    return () => { active = false; unsubscribe(); };
  }, [city]);

  useEffect(() => {
    if (!params?.openSearch || consumedOpenSearch.current === params.openSearch) return;
    consumedOpenSearch.current = params.openSearch;
    setQuery('');
    setSheet('to');
  }, [params?.openSearch]);

  const isCustomOrigin = from?.source === 'manual';
  const { location: motionLocation } = useCurrentLocation(
    departureClockActive && !boarded && from?.source === 'gps',
    false,
  );
  const shouldWatchLive =
    departureClockActive &&
    !isCustomOrigin &&
    !boarded &&
    motionLocation?.speed != null &&
    motionLocation.speed >= ONBOARD_MIN_SPEED_MPS;

  useEffect(() => {
    if (!shouldWatchLive) return;
    liveTracker.acquire();
    if (gtfsStore.isLoaded) {
      setGtfsLoaded(true);
    } else if (getDataStatus().state === 'ready') {
      void gtfsStore.load().then(() => setGtfsLoaded(gtfsStore.isLoaded)).catch(() => undefined);
    }
    setLiveVersion((value) => value + 1);
    const unsub = liveTracker.subscribe(() => setLiveVersion((value) => value + 1));
    return () => {
      unsub();
      liveTracker.release();
    };
  }, [shouldWatchLive]);

  const onboardCandidates = useMemo(() => {
    if (isCustomOrigin || boarded || gps === 'failed' || !gtfsLoaded) return [];
    const list = detectBoardedVehicles(motionLocation, liveTracker.snapshot(), gtfsStore);
    const key = list.map((item) => item.vehicle.vehicleId).join(',');
    if (dismissedOnboardKey && key === dismissedOnboardKey) return [];
    return list;
  }, [boarded, dismissedOnboardKey, gps, gtfsLoaded, isCustomOrigin, liveVersion, motionLocation]);

  const refreshRailTickets = railTickets.refresh;
  useEffect(() => {
    void ensureActiveCityTimetable({ checkUpdates: true });
    const refresh = () => {
      void FavoritesService.list().then(setPlaces).catch(() => undefined);
      void RoutingService.getSavedRoutes().then(setSavedRoutes).catch(() => undefined);
      refreshRailTickets();
      void SearchService.recent().then(setHistory).catch(() => undefined);
      const pending = consumePendingBoardedOrigin('home');
      const origin = pending?.origin;
      if (origin && origin.currentLat != null && origin.currentLon != null) {
        customStart.current = true;
        setGps('idle');
        setBoarded(origin);
        if (pending?.openDestination) {
          setQuery('');
          setSheet('to');
        }
        setFrom({
          id: origin.tripId, title: s.routes.boardedOriginLabel(origin.line, origin.direction ?? ''),
          address: '', kind: 'place', source: 'manual', lat: origin.currentLat, lon: origin.currentLon,
        });
      }
    };
    refresh();
    return navigation.addListener('focus', refresh);
  }, [city, navigation, refreshRailTickets, s]);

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
      if (isDefaultLocation(fix, city) || isOutsideServiceArea(fix.lat, fix.lon, city)) {
        setFrom(undefined);
        setGps('failed');
        return;
      }
      setFrom({
        id: fix.stopId ? `stop-${fix.stopId}` : 'gps', title: fix.title, address: '', kind: 'place',
        lat: fix.lat, lon: fix.lon, source: 'gps',
      });
      setGps('idle');
    };
    if (!customStart.current) {
      setGps('locating');
      void getForegroundPermissionsAsync().then(async ({ granted }) => {
        if (cancelled || customStart.current) return;
        if (!granted) {
          setFrom(undefined);
          setGps('idle');
          return;
        }
        apply(await LocationService.getCurrentLocation());
      }).catch(() => { if (!cancelled && !customStart.current) setGps('failed'); });
    }
    const unsubscribe = LocationService.subscribe(apply);
    return () => { cancelled = true; unsubscribe(); };
  }, [city]);

  useEffect(() => {
    if (!sheet) return;
    void SearchService.recent().then(setHistory).catch(() => undefined);
  }, [sheet, city]);

  useEffect(() => {
    navigation.setOptions({ onAndroidBackPress: sheet ? dismissSearch : undefined });
  }, [dismissSearch, navigation, sheet]);

  useEffect(() => {
    if (from?.source === 'manual' || boarded) return;
    const origin = from
      ? { fromTitle: from.title, fromLat: from.lat, fromLon: from.lon, fromGps: true }
      : { fromGps: true };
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
  }, [boarded, from, places, s, smart]);

  async function setStartFromGps(destination?: Suggestion) {
    customStart.current = false;
    setGps('locating');
    setBoarded(undefined);
    setDismissedOnboardKey(null);
    try {
      if (!(await requestForegroundPermissionsAsync()).granted) {
        setGps('failed');
        return;
      }
      const loc = await LocationService.getCurrentLocation({ force: true });
      if (customStart.current) return;
      if (isDefaultLocation(loc, city) || isOutsideServiceArea(loc.lat, loc.lon, city)) {
        setFrom(undefined);
        setGps('failed');
        return;
      }
      const start: Suggestion = {
        id: loc.stopId ? `stop-${loc.stopId}` : 'gps', title: loc.title, address: '', kind: 'place',
        lat: loc.lat, lon: loc.lon,
      };
      setFrom({ ...start, source: 'gps' });
      setGps('idle');
      if (destination) openRoutes(start, destination, true);
    } catch {
      setGps('failed');
    }
  }

  const { settings } = useRoutingSettings();
  const planFrom = useCallback((origin: Suggestion, destination: Pick<Suggestion, 'id' | 'title' | 'lat' | 'lon'>, gpsOrigin: boolean) => {
    const query = routeQuery(origin, destination);
    const anchor = gpsOrigin
      ? findAnchorForLocation(origin.lat, origin.lon, origin.title, places, settings.anchorRadiusM)
      : null;
    return anchor ? { ...query, anchorStopId: anchor.stopId, anchorStopLat: anchor.lat, anchorStopLon: anchor.lon } : query;
  }, [places, settings.anchorRadiusM]);

  function openRoutes(origin: Suggestion, destination: Suggestion, gpsOrigin = false, fromSearch = false) {
    if (searchHandoff.current !== undefined) return;
    const query = planFrom(origin, destination, gpsOrigin);
    if (fromSearch) {
      // Nagłówek pozostaje dostępny do końca natywnego przejścia między ekranami.
      searchHandoff.current = setTimeout(closeSearch, 420);
      void Keyboard.dismiss().catch(() => undefined);
    }
    navigation.push('Connections', {
      ...query,
      sharedHeaderId,
      boardedTrip: origin.id === boarded?.tripId ? boarded : undefined,
    });
  }

  function selectDestination(destination: Suggestion) {
    setTo(from ? undefined : destination);
    if (from) openRoutes(from, destination, from.source === 'gps', sheet !== null);
    else {
      destinationDraft.current = sheet === 'to' ? query : undefined;
      setQuery('');
      setSheet('from');
    }
  }

  function openSheet(field: 'from' | 'to', draft?: string) {
    destinationDraft.current = draft;
    setTo(undefined);
    setQuery('');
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

  const recent = useMemo(() => smart.filter((item) => !places.some((place) => place.placeId === item.id)), [places, smart]);
  const [, updatePreviews] = useState(0);
  useEffect(() => {
    if (!departureClockActive || sheet || boarded || !from || data.state !== 'ready') return;
    const destinations = [...places.slice(0, HOME_SAVED_PLACE_LIMIT).map((place) => ({ ...place, title: place.name })),
      ...(savedTab ? [] : recent.slice(0, 3))];
    if (!destinations.length) return;
    let active = true;
    let running = false;
    const canRefresh = () => active && AppState.currentState === 'active';
    const refresh = async () => {
      if (running || !canRefresh()) return;
      running = true;
      try {
        for (const destination of destinations) {
          if (!canRefresh()) return;
          const query = planFrom(from, destination, from.source === 'gps');
          await refreshDeparturePreview(city, query, canRefresh).catch(() => undefined);
          if (canRefresh()) startTransition(() => updatePreviews((value) => value + 1));
        }
      } finally {
        running = false;
      }
    };
    const start = setTimeout(() => { void refresh(); }, 600);
    const periodic = setInterval(() => { void refresh(); }, 180_000);
    const foreground = AppState.addEventListener('change', (state) => { if (state === 'active') void refresh(); });
    return () => { active = false; clearTimeout(start); clearInterval(periodic); foreground.remove(); };
  }, [boarded, city, data.state, departureClockActive, from, places, planFrom, recent, savedTab, settings, sheet]);
  const placeDepartures = {
    active: departureClockActive,
    previews: (item: Pick<Suggestion, 'id' | 'title' | 'lat' | 'lon'>) =>
      from && !boarded ? getDeparturePreviews(city, planFrom(from, item, from.source === 'gps')) : undefined,
  };
  const timetableBusy = data.state === 'downloading' || data.state === 'importing';
  const voice = useSyncExternalStore(subscribeWilgaState, getWilgaState);
  const cityTimetable = s.settings.dataTitle(s.city.operatorShort(city));

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <HomePull enabled={!sheet} extraBottom={trip ? 72 : 0} header={
        <>
          <HomeTopBar city={city} onCity={() => navigation.push('City', { onboarding: false })}
            onMap={(sharedId) => navigation.push('LiveMap', { sharedId })}
            onNews={(sharedId) => navigation.push('News', { sharedId })} hasUrgentNews={hasUrgentNews}
            onSettings={() => navigation.push('Settings')} />
          <HomePlanner origin={from?.title ?? (gps === 'locating' ? s.onboarding.cityLocating : s.home.locationFallback)}
            customOrigin={from?.source === 'manual'} originRequestStop={from?.requestStop}
            needsOrigin={!from && gps !== 'locating'}
            sharedHeaderId={sheet ? 'home-search-header' : sharedHeaderId}
            onSearch={() => openSheet('to')} onOrigin={() => openSheet('from')}
            onReset={() => { void setStartFromGps(); }} />
          {timetableBusy && (
            <HomeDownloadStatus icon="train" title={cityTimetable}
              detail={data.state === 'importing' ? data.step : s.home.timetableDownloading}
              progress={data.progress} />
          )}
          {voice.phase === 'downloading' && (
            <HomeDownloadStatus icon="volume-up" title={s.bike.navVoiceOfflineTitle}
              progress={voice.progress} />
          )}
        </>
      }>
        {data.state !== 'ready' && !timetableBusy && <TimetableStatus />}
        {onboardCandidates.length > 0 && !boarded && (
          <View layout={{ padding: 14, gap: 10, borderWidth: 0.5 }}
            style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.home.boardedDetectedTitle}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.home.boardedDetectedSub}</Text>
              </View>
              <IconButton icon="close" label={s.home.boardedDismissA11y}
                onPress={() => setDismissedOnboardKey(onboardCandidates.map((item) => item.vehicle.vehicleId).join(','))} />
            </View>
            <ScrollView layout={{ height: 48, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
              <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                {onboardCandidates.map((cand) => (
                  <Pressable key={cand.vehicle.vehicleId}
                    label={cand.direction ? `${cand.line} ${s.search.vehicleDirectionTo(cand.direction)}` : cand.line}
                    onPress={() => {
                      const origin = cand.origin;
                      if (origin.currentLat == null || origin.currentLon == null) return;
                      customStart.current = true;
                      setGps('idle');
                      setBoarded(origin);
                      setFrom({
                        id: origin.tripId,
                        title: s.routes.boardedOriginLabel(origin.line, origin.direction ?? ''),
                        address: '',
                        kind: 'place',
                        source: 'manual',
                        lat: origin.currentLat,
                        lon: origin.currentLon,
                      });
                    }}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 12, maxWidth: 240 }}
                    style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                    <RouteLineBadge compact leg={{ mode: cand.mode, line: cand.line }} />
                    <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" numberOfLines={1}
                      color={scheme.onSurface}>{cand.direction || cand.nextStopName || cand.line}</Text>
                  </Pressable>
                ))}
                <Pressable label={s.home.boardedPickOnMap} onPress={() => navigation.push('LiveMap')}
                  layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14 }}
                  style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
                  <Icon name="map" size={16} color={scheme.onSecondaryContainer} />
                  <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold"
                    color={scheme.onSecondaryContainer}>{s.home.boardedPickOnMap}</Text>
                </Pressable>
              </ScrollViewContent>
            </ScrollView>
          </View>
        )}
        <SavedPlacesStrip places={places} onManage={() => navigation.push('Places')} departures={placeDepartures}
          onAdd={() => navigation.push('Place', {})} onOpen={(place) => selectDestination({ ...place, title: place.name, kind: 'place' })} />
        <HomeTabs saved={savedTab} count={savedRoutes.length + railTickets.tickets.length} onChange={setSavedTab} />
        {savedTab ? (
          <View layout={{ gap: 10 }}>
            <Reveal key="add-rail-ticket" y={8}>
              <AddRailTicketButton
                busy={railTickets.busy}
                error={railTickets.error}
                prominent={railTickets.tickets.length === 0 && savedRoutes.length === 0}
                onPress={() => { void railTickets.importTicket(); }}
              />
            </Reveal>
            {railTickets.tickets.map((ticket, index) => (
              <Reveal key={ticket.id} index={index} y={10}>
                <RailTicketCard
                  ticket={ticket}
                  onPress={() => navigation.push('TicketJourney', { ticket })}
                />
              </Reveal>
            ))}
            {savedRoutes.map((item, index) => (
              <Reveal key={item.id} index={index + railTickets.tickets.length} y={12}>
                <SavedTripCard item={item} active={departureClockActive} sharedPrefix="saved-home" />
              </Reveal>
            ))}
            {railTickets.tickets.length === 0 && savedRoutes.length === 0 && (
              <Reveal key="saved-empty" y={10}>
                <HomeEmpty icon="map" title={s.home.savedRoutesEmptyTitle} body={s.home.savedRoutesEmptyBody} />
              </Reveal>
            )}
          </View>
        ) : (
          recent.length ? <RecentPlacesList items={recent} history={history} departures={placeDepartures}
            onSelect={(item) => selectDestination({ ...item, kind: 'place' })} />
            : <Reveal key="recent-empty" y={10}>
              <HomeEmpty icon="history" title={s.home.historyEmptyTitle} body={s.home.historyEmptyBody} />
            </Reveal>
        )}
      </HomePull>
      {trip && (
        <HomeTrackedTrip trip={trip} progress={progress}
          onOpen={() => navigation.push('Connection', { connection: trip.connection })}
          onProtection={trip.protectionEnabled ? () => navigation.push('TransferProtection') : undefined} />
      )}
      {sheet && (
        <SearchSheet key={sheet}
          sharedHeaderId={sharedHeaderId}
          query={query}
          {...search}
          recent={sheet === 'from'
            ? [{ id: '__gps', title: s.home.gpsTitle, address: s.home.gpsAddressHome, kind: 'history', lat: 0, lon: 0 },
              ...history.filter((place) => place.id !== to?.id)]
            : history}
          savedQuick={places.map(savedSuggestion)}
          placeholder={sheet === 'from' ? s.home.searchPlaceholderFrom : s.home.searchPlaceholderTo}
          field={sheet}
          otherTitle={sheet === 'to' ? from?.title : to?.title}
          onChangeOrigin={sheet === 'to' ? (draft) => openSheet('from', draft) : undefined}
          returnsToDestination={sheet === 'from' && destinationDraft.current !== undefined}
          onOpenLiveMap={sheet === 'from' ? () => { setSheet(null); navigation.push('LiveMap'); } : undefined}
          onSelectLine={(line) => { setSheet(null); navigation.push('Line', { routeId: line.routeId, line: line.shortName }); }}
          onQuery={setQuery}
          onClose={dismissSearch}
          onSelect={(place) => {
            if (place.id === '__gps') {
              if (to) closeSearch();
              else dismissSearch();
              void setStartFromGps(to);
              return;
            }
            void SearchService.recordRecent(place).then(() => SearchService.recent()).then(setHistory).catch(() => undefined);
            if (sheet === 'from') {
              customStart.current = true;
              setBoarded(undefined);
              setFrom({ ...place, source: 'manual' });
              setGps('idle');
              if (to) {
                openRoutes(place, to, false, true);
                setTo(undefined);
              } else {
                dismissSearch();
              }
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
    <View layout={{ flexDirection: 'row', alignItems: 'center', padding: 18, gap: 14, borderWidth: 0.5, minHeight: 98 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: scheme.secondaryContainer, cornerRadius: 16 }}>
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

const EMPTY_DELAYS: ReturnType<typeof liveTracker.getTripDelays> = new Map();

type ResultState = { connections: Connection[]; loading: boolean; issue?: 'rail' | 'local' | 'failed' | 'trains'; missingCities?: CityId[] };

function stopActionLabel(action: string, news: ReturnType<typeof useStrings>['news']): string {
  switch (action) {
    case 'omitted': return news.stopActionOmitted;
    case 'relocated': return news.stopActionRelocated;
    case 'temporary': return news.stopActionTemporary;
    case 'board_opposite': return news.stopActionOpposite;
    case 'restored': return news.detail.stopRestored;
    case 'transfer': return news.detail.transferAtLabel;
    default: return news.stopActionOmitted;
  }
}

function useCachedCityNews(city: CityId): MpkNewsItem[] {
  const [news, setNews] = useState<MpkNewsItem[]>(() => getCachedNews() ?? []);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const apply = (items: MpkNewsItem[] | null) => {
      if (active && items) setNews(items);
    };
    const initial = getCachedNews();
    if (initial) apply(initial);
    void loadNewsCache(city).then((disk) => {
      apply(disk);
      if (!active || (initial?.length ?? 0) > 0 || (disk?.length ?? 0) > 0) return;
      void fetchCityNews(controller.signal).then(apply).catch(() => undefined);
    }).catch(() => undefined);
    const unsubscribe = subscribeNewsCache(() => apply(getCachedNews()));
    return () => { active = false; controller.abort(); unsubscribe(); };
  }, [city]);
  return news;
}

export function Connections() {
  const { params } = useKilometrRoute<'Connections'>();
  const route = useRef<RouteQuery>({ ...params, modes: 'all' });
  const [modeFilter, setModeFilter] = useState<ModeFilter>(params.modes ?? 'all');
  const [transferFilter, setTransferFilter] = useState<TransferFilter>('all');
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const [retry, setRetry] = useState(0);
  const cityTimetableReady = useSyncExternalStore(subscribeDataStatus, () => getDataStatus().state === 'ready');
  const [result, setResult] = useState<ResultState>({ connections: [], loading: true });
  const [more, setMore] = useState<'idle' | 'loading' | 'failed' | 'empty'>('idle');
  const [older, setOlder] = useState<'idle' | 'loading' | 'failed' | 'empty'>('idle');
  const [filters, setFilters] = useState(false);
  const [preview, setPreview] = useState<{ connection: Connection; armed: boolean }>();
  const [choosingTime, setChoosingTime] = useState(false);
  const [editing, setEditing] = useState<'from' | 'to'>();
  const [editQuery, setEditQuery] = useState('');
  const [editSaved, setEditSaved] = useState<Suggestion[]>([]);
  const [gpsIssue, setGpsIssue] = useState<'outside' | 'unavailable'>();
  const gpsTicket = useRef(0);
  const city = useActiveCityId();
  const news = useCachedCityNews(city);
  const editSearch = useSheetSearch(
    'nitro-route-sheet', editing, editQuery, city, route.current.fromLat, route.current.fromLon,
  );
  const [editRecent, setEditRecent] = useState<Suggestion[]>([]);
  const [liveOnly, setLiveOnly] = useState(false);
  const [bikeMode, setBikeMode] = useState(false);
  const [bikeConnections, setBikeConnections] = useState<Connection[]>([]);
  const [bikeLoading, setBikeLoading] = useState(false);
  const [bikeNotice, setBikeNotice] = useState<'none' | 'offline' | 'limit' | null>(null);
  const { settings: routingSettings } = useRoutingSettings();
  const maxBikeM = routingSettings.maxBikeM;
  const revision = useRef(0);
  const paginationInFlight = useRef<number | undefined>(undefined);
  const recorded = useRef(false);

  useEffect(() => {
    if (!editing) return;
    let valid = true;
    void SearchService.recent().then((items) => { if (valid) setEditRecent(items); }).catch(() => undefined);
    void FavoritesService.list().then((items) => { if (valid) setEditSaved(items.map(savedSuggestion)); }).catch(() => undefined);
    return () => { valid = false; };
  }, [editing]);

  useEffect(() => {
    navigation.setOptions({ onAndroidBackPress: filters ? () => setFilters(false)
      : choosingTime ? () => setChoosingTime(false) : editing ? () => {
      setEditing(undefined); setEditQuery('');
    } : undefined });
  }, [navigation, editing, choosingTime, filters]);

  useEffect(() => {
    let active = true;
    revision.current++;
    setMore('idle');
    setOlder('idle');
    const query = route.current;
    const update = (value: ResultState) => {
      if (active) startTransition(() => setResult(value));
    };
    function finish(connections: Connection[]) {
      if (!active) return;
      update({ connections, loading: false });
      rememberDeparturePreviews(city, query, connections);
      if (!recorded.current && connections.length) {
        recorded.current = true;
        void recordTripSearch(query.fromLat, query.fromLon, query.fromTitle, {
          id: query.toId, title: query.toTitle, lat: query.toLat, lon: query.toLon,
        }, connections[0].durationMin);
      }
    }
    setResult({ connections: [], loading: true });
    void (async () => {
      const scoped = scopedRouteCities(query);
      if (scoped) {
        const ids = [...new Set([scoped.from, scoped.to])].filter((id): id is CityId => id !== undefined);
        const { hasCityDb } = await import('../../src/services/gtfsDatabase');
        const ready = await Promise.all(ids.map(hasCityDb));
        const missingCities = ids.filter((_, index) => !ready[index]);
        if (missingCities.length) {
          update({ connections: [], loading: false, issue: 'local', missingCities });
          return;
        }
        if (query.trainsEnabled === false && isIntercityRouteQuery(query)) {
          update({ connections: [], loading: false, issue: 'trains' });
          return;
        }
      }
      if (isIntercityRouteQuery(query)) {
        if (!(await nationalTimetableReady())) {
          if (!active) return;
          void ensureNationalTimetable();
          update({ connections: [], loading: false, issue: 'rail' });
          return;
        }
        const connections = await RoutingService.getConnections(query, (partial) => {
          update({ connections: partial, loading: true });
        });
        finish(connections);
      } else {
        const { hasCityDb } = await import('../../src/services/gtfsDatabase');
        const { getActiveCityIdSync } = await import('../../src/services/cityStore');
        if (!scoped && !(await hasCityDb(getActiveCityIdSync()))) {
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
  }, [retry, cityTimetableReady]);

  async function selectGpsOrigin() {
    const ticket = ++gpsTicket.current;
    try {
      if (!(await requestForegroundPermissionsAsync()).granted) {
        if (ticket === gpsTicket.current) setGpsIssue('unavailable');
        return;
      }
      const fix = await LocationService.getCurrentLocation({ force: true });
      if (ticket !== gpsTicket.current) return;
      if (isDefaultLocation(fix, city)) {
        setGpsIssue('unavailable');
        return;
      }
      if (isOutsideServiceArea(fix.lat, fix.lon)) {
        setGpsIssue('outside');
        return;
      }
      recorded.current = false;
      changeQuery({ fromId: fix.stopId ? 'stop-' + fix.stopId : 'gps', fromTitle: fix.title,
        fromLat: fix.lat, fromLon: fix.lon, boardedTrip: undefined });
    } catch {
      if (ticket === gpsTicket.current) setGpsIssue('unavailable');
    }
  }

  function changeQuery(value: Partial<RouteQuery>) {
    gpsTicket.current++;
    setGpsIssue(undefined);
    route.current = { ...route.current, ...value };
    setRetry((count) => count + 1);
  }

  async function loadMore(earlier: boolean) {
    const { connections, loading } = result;
    if (loading || !connections.length || more === 'loading' || older === 'loading' ||
      paginationInFlight.current === revision.current) return;
    const ticket = revision.current;
    paginationInFlight.current = ticket;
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
    } finally {
      if (paginationInFlight.current === ticket) paginationInFlight.current = undefined;
    }
  }

  const [focused, setFocused] = useState(false);
  const [delays, setDelays] = useState(() => liveTracker.getTripDelays());
  const [showSkeleton, setShowSkeleton] = useState(false);
  const { trip } = useTrackedTrip();
  const insets = useSafeAreaInsets();
  useEffect(() => {
    if (!result.loading || result.connections.length > 0) {
      setShowSkeleton(false);
      return;
    }
    // Opóźnienie 150 ms eliminuje migotanie skeletona przy szybkich wynikach z cache/lokalnego SQLite.
    const tSkeleton = setTimeout(() => setShowSkeleton(true), 150);
    return () => clearTimeout(tSkeleton);
  }, [result.loading, result.connections.length]);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    const origin = consumePendingBoardedOrigin('routes')?.origin;
    if (origin && origin.currentLat != null && origin.currentLon != null) {
      recorded.current = false;
      changeQuery({ fromId: origin.tripId, fromTitle: s.routes.boardedOriginLabel(origin.line, origin.direction ?? ''),
        fromLat: origin.currentLat, fromLon: origin.currentLon, boardedTrip: origin });
    }
    liveTracker.acquire();
    const refresh = () => {
      if (liveTracker.getLiveState() === 'stale') {
        setDelays((prev) => (prev.size === 0 ? prev : EMPTY_DELAYS));
        return;
      }
      setDelays(liveTracker.getTripDelays());
    };
    const unsubscribe = liveTracker.subscribe(refresh);
    refresh();
    return () => { gpsTicket.current++; setFocused(false); unsubscribe(); liveTracker.release(); };
  }, [s]));
  const query = route.current;
  const queryTimeMs = useMemo(() => {
    const sec = query.departureTimeSec ?? query.arriveBySec;
    return sec !== undefined ? toAbsoluteMs(sec) : Date.now();
  }, [query.arriveBySec, query.departureTimeSec]);
  const citywideNotices = useMemo(() => extractCitywideNotices(news, queryTimeMs), [news, queryTimeMs]);
  const topCitywideNotice = citywideNotices[0];
  const bikeEligible = !query.boardedTrip;
  const bikeBaselineKey = result.connections.length > 0 ? `${result.connections.length}:${result.connections[0].id}` : '0';
  const transitConnectionsRef = useRef(result.connections);
  transitConnectionsRef.current = result.connections;

  const waitingForRailBaseline = isIntercityRouteQuery(query) && result.loading && result.connections.length === 0;
  useEffect(() => {
    if (!bikeMode || !bikeEligible || waitingForRailBaseline) {
      setBikeConnections([]);
      setBikeLoading(bikeMode && bikeEligible && waitingForRailBaseline);
      setBikeNotice(null);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setBikeLoading(true);
    setBikeNotice(null);
    void RoutingService.getBikeConnections(
      { ...route.current, bikeMode: true, maxBikeM },
      transitConnectionsRef.current,
      controller.signal,
    ).then((res) => {
      if (!active || controller.signal.aborted) return;
      setBikeConnections(res.connections);
      setBikeLoading(false);
      if (res.status === 'offline') setBikeNotice('offline');
      else if (res.status === 'limit') setBikeNotice('limit');
      else if (res.status === 'none' || res.connections.length === 0) setBikeNotice('none');
      else setBikeNotice(null);
    }).catch(() => {
      if (!active || controller.signal.aborted) return;
      setBikeConnections([]);
      setBikeLoading(false);
      setBikeNotice('offline');
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bikeMode, bikeEligible, waitingForRailBaseline, retry, bikeBaselineKey, maxBikeM]);

  const combinedConnections = useMemo(
    () => (bikeMode && bikeEligible && bikeConnections.length
      ? deduplicateConnections([...bikeConnections, ...result.connections])
      : result.connections),
    [bikeConnections, bikeEligible, bikeMode, result.connections],
  );
  const liveConnections = useRailLiveConnections(combinedConnections, delays, focused);
  const walkMps = useWalkSpeedMps();
  const thresholds = useTransferThresholds();
  const modes = useMemo(() => availableTransitModes(combinedConnections), [combinedConnections]);
  useEffect(() => {
    if (modeFilter !== 'all' && modes.length && !modes.includes(modeFilter)) setModeFilter('all');
  }, [modes, modeFilter]);
  const groups = useMemo(() => groupConnections(
    filterConnections(liveConnections, transferFilter, liveOnly, modeFilter), walkMps, thresholds,
  ), [liveConnections, transferFilter, liveOnly, modeFilter, walkMps, thresholds]);
  const [departureNow, setDepartureNow] = useState(Date.now);
  const notifiedDepartures = useRef(new Set<string>());
  const resultsScrollY = useRef(0);
  useFocusEffect(useCallback(() => {
    const refresh = () => setDepartureNow(Date.now());
    refresh();
    return subscribeDepartureClock(refresh);
  }, []));
  const nextDeparture = groups.slice(0, 2).reduce<{ id: string; at: number } | undefined>((earliest, group) => {
    const { primary } = group;
    if (primary.boarded || primary.departureSec < 0 ||
      !primary.legs.some((leg) => leg.mode !== 'walk' && leg.mode !== 'bike')) return earliest;
    const at = boardingDepartureMs(primary);
    if (at <= departureNow || (earliest && earliest.at <= at)) return earliest;
    return { id: normalizeConnectionId(primary.id), at };
  }, undefined);
  const nextDepartureId = nextDeparture?.id;
  const nextDepartureAt = nextDeparture?.at;
  useEffect(() => {
    if (!focused || editing || choosingTime || filters || preview || nextDepartureId === undefined ||
      nextDepartureAt === undefined) return;
    const left = nextDepartureAt - Date.now();
    if (left <= 0) return;
    if (left < 60_000 && resultsScrollY.current <= 48 && AppState.currentState === 'active' &&
      !notifiedDepartures.current.has(nextDepartureId)) {
      notifiedDepartures.current.add(nextDepartureId);
      haptic('light');
    }
    if (left > 75_000) return;
    const timer = setTimeout(() => setDepartureNow(Date.now()), left >= 60_000 ? left - 59_999 : left);
    return () => clearTimeout(timer);
  }, [choosingTime, departureNow, editing, filters, focused, nextDepartureAt, nextDepartureId, preview]);

  const resultsView = useRef<ViewRef>(null);
  const nextPreview = groups[0]?.primary;
  const nextPreviewRef = useRef(nextPreview);
  nextPreviewRef.current = nextPreview;
  const nextPreviewId = nextPreview?.id;
  const warmPreview = useCallback((connection: Connection) => {
    const width = resultsView.current?.getFrame().width ?? 0;
    preloadRouteMap(connection, city, width, ROUTE_MAP_HERO_HEIGHT + insets.top, insets.top, true);
  }, [city, insets.top]);
  useEffect(() => {
    if (!focused || !nextPreviewId) return;
    const timer = setTimeout(() => {
      const first = nextPreviewRef.current;
      if (first) warmPreview(first);
    }, 120);
    return () => clearTimeout(timer);
  }, [focused, nextPreviewId, warmPreview]);

  function openConnection(group: ConnectionGroup, connection: Connection) {
    rememberPlannedConnection(connection);
    navigation.push('Connection', { connection, options: group.options, sharedId: `conn:${group.key}` });
  }

  const railReady = useCallback(() => setRetry((value) => value + 1), []);
  const filterCount = Number(modeFilter !== 'all') + Number(transferFilter !== 'all') + Number(liveOnly);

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
    <View ref={resultsView} layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <View layout={{ paddingTop: insets.top + PLANNER_TOP, paddingBottom: 8,
        paddingLeft: insets.left + PLANNER_GUTTER, paddingRight: insets.right + PLANNER_GUTTER }}>
        <RouteControls query={query} filterCount={filterCount} onReverse={reverse}
          sharedHeaderId={params.sharedHeaderId}
          onBack={navigation.goBack}
          loading={result.loading}
          directOnly={transferFilter === 'direct'}
          onToggleDirect={() => setTransferFilter((prev) => prev === 'direct' ? 'all' : 'direct')}
          bikeMode={bikeMode}
          bikeLoading={bikeLoading}
          onToggleBike={bikeEligible ? () => setBikeMode((prev) => !prev) : undefined}
          onEdit={(field) => {
            setChoosingTime(false);
            setFilters(false);
            setEditQuery('');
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
      </View>
      <ConnectionPagination enabled={focused && !result.loading && !preview && !choosingTime && !filters && !editing}
        earlier={!result.loading && result.connections.length > 0 && query.arriveBySec === undefined && older !== 'empty' ? older : undefined}
        later={!result.loading && result.connections.length > 0 && more !== 'empty' ? more : undefined}
        arriveBy={query.arriveBySec !== undefined}
        onLoad={(edge) => { void loadMore(edge === 'earlier'); }}
        onScroll={(offset) => { resultsScrollY.current = offset; }}>
        {gpsIssue && <Action icon="location-off" onPress={() => setEditing('from')}
          title={gpsIssue === 'outside' ? s.home.gpsBlockedTitle : s.routes.gpsFailTitle}
          detail={gpsIssue === 'outside' ? s.home.gpsBlockedBodyUnknown(s.city.gen(city)) : s.routes.gpsFailBody} />}
        {topCitywideNotice && (() => {
          const isFree = Boolean(topCitywideNotice.freeTransit?.active);
          const bg = isFree ? scheme.primaryContainer : scheme.surfaceContainer;
          const fg = isFree ? scheme.onPrimaryContainer : scheme.onSurface;
          const subFg = isFree ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
          const heading = [
            isFree ? s.news.freeTransitTitle : s.news.citywideNoticeLabel,
            topCitywideNotice.timeframe || undefined,
          ].filter(Boolean).join(' · ');
          const summary = topCitywideNotice.freeTransit?.summary || topCitywideNotice.headline;
          return (
            <Pressable
              label={[heading, summary].filter(Boolean).join('. ')}
              onPress={() => navigation.push('Article', { item: topCitywideNotice.item })}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingHorizontal: 14, paddingVertical: 10 }}
              style={{ background: bg, cornerRadius: shape.large }}
            >
              <Icon name={isFree ? 'confirmation-number' : 'info'} size={19} color={fg} />
              <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text fontSize={13} fontWeight="bold" color={fg} numberOfLines={1}>{heading}</Text>
                <Text fontSize={12.5} lineHeight={17} color={subFg} numberOfLines={2}>{summary}</Text>
              </View>
              <Icon name="chevron-right" size={18} color={subFg} />
            </Pressable>
          );
        })()}
        {result.loading && (result.connections.length > 0 || showSkeleton) && (
          <View layout={{ minHeight: 44, justifyContent: 'center', alignItems: 'center' }}>
            <Text fontSize={12.5} fontWeight="medium" color={scheme.onSurfaceVariant}>
              {s.routes.loadingConnections}
            </Text>
          </View>
        )}
        {result.loading && !result.connections.length && showSkeleton && <ConnectionSkeletonList />}
        {result.issue === 'failed' && <Action title={s.common.retry} detail={s.routes.calcFail} onPress={() => setRetry(retry + 1)} />}
        {result.issue === 'rail' && <RailDownload onReady={railReady} />}
        {result.issue === 'trains' && <Caption text={s.settings.cityTrainsRequired} />}
        {result.missingCities?.map((id) => <CityTimetableDownload key={id} cityId={id} onReady={railReady} />)}
        {result.issue === 'local' && !result.missingCities && (
          <Action title={s.routes.downloadAction}
            detail={s.routes.noTimetable}
            onPress={() => navigation.push('Timetable')} />
        )}
        {bikeMode && bikeEligible && !bikeLoading && bikeNotice && (
          <Caption text={
            bikeNotice === 'offline'
              ? s.bike.noticeOffline
              : bikeNotice === 'limit'
                ? s.bike.noticeLimit(Math.round(maxBikeM / 1000))
                : s.bike.noticeUnavailable
          } />
        )}
        {!result.loading && !result.issue && !combinedConnections.length && (isIntercityRouteQuery(query)
          ? <Action icon="train" title={s.intercity.noTrainsTitle} detail={s.intercity.noTrainsHint} onPress={() => setChoosingTime(true)} />
          : <Caption text={s.routes.emptyNone} />)}
        {filterCount > 0 && combinedConnections.length > 0 && !groups.length && <Caption text={s.routes.emptyFiltered} />}
        {groups.map((group, index) => {
          const isTracked = Boolean(trip && normalizeConnectionId(trip.id) === normalizeConnectionId(group.primary.id));
          return (
            <Reveal key={group.key} index={index} y={14}>
              <ConnectionCard connection={group.primary} sharedId={`conn:${group.key}`} tracked={isTracked} now={departureNow}
                onPress={() => openConnection(group, group.primary)}
                onPreview={(phase) => {
                  if (phase === 'show') warmPreview(group.primary);
                  if (phase === 'show' || phase === 'arm') setPreview({ connection: group.primary, armed: phase === 'arm' });
                  else {
                    setPreview(undefined);
                    if (phase === 'open') openConnection(group, group.primary);
                  }
                }}
                alternatives={group.alternatives} onSelect={(connection) => openConnection(group, connection)} />
            </Reveal>
          );
        })}
      </ConnectionPagination>
      {preview && <ConnectionPeek connection={preview.connection} armed={preview.armed} />}
      {choosingTime && <TripTime onCancel={() => setChoosingTime(false)}
        selected={query.arriveBySec !== undefined ? { mode: 'arrival', seconds: query.arriveBySec }
          : query.departureTimeSec !== undefined ? { mode: 'departure', seconds: query.departureTimeSec } : undefined}
        onConfirm={({ mode, seconds }) => {
          setChoosingTime(false);
          changeQuery({ departureTimeSec: mode === 'departure' ? seconds : undefined,
            arriveBySec: mode === 'arrival' ? seconds : undefined });
        }} />}
      {filters && <RouteFiltersPanel
        mode={modeFilter} modes={modes} transfer={transferFilter} liveOnly={liveOnly}
        resultCount={groups.length} onMode={setModeFilter} onTransfers={setTransferFilter} onLiveOnly={setLiveOnly}
        onReset={() => { setLiveOnly(false); setModeFilter('all'); setTransferFilter('all'); }}
        onClose={() => setFilters(false)} />}
      {editing && (
        <SearchSheet key={editing}
          query={editQuery}
          {...editSearch}
          recent={editing === 'from' && gpsIssue !== 'outside' ? [
            { id: '__gps', title: s.home.gpsTitle, address: s.routes.gpsAddress, kind: 'history', lat: 0, lon: 0 }, ...editRecent,
          ] : editRecent}
          savedQuick={editSaved}
          onOpenLiveMap={editing === 'from' ? () => {
            setEditing(undefined);
            navigation.push('LiveMap', { returnTo: 'routes' });
          } : undefined}
          placeholder={editing === 'from' ? s.home.searchPlaceholderFrom : s.home.searchPlaceholderTo}
          field={editing}
          otherTitle={editing === 'to' ? query.fromTitle : query.toTitle}
          onQuery={setEditQuery}
          onClose={() => { setEditing(undefined); setEditQuery(''); }}
          onSelect={(place) => {
            if (place.id === '__gps') {
              setEditing(undefined);
              setEditQuery('');
              void selectGpsOrigin();
              return;
            }
            recorded.current = false;
            void SearchService.recordRecent(place).catch(() => undefined);
            changeQuery(editing === 'from'
              ? { fromId: place.id, fromTitle: place.title, fromLat: place.lat, fromLon: place.lon, boardedTrip: undefined }
              : { toId: place.id, toTitle: place.title, toLat: place.lat, toLon: place.lon });
            setEditing(undefined);
            setEditQuery('');
          }}
        />
      )}
    </View>
  );
}

function RouteFiltersPanel({ mode, modes, transfer, liveOnly, resultCount, onMode, onTransfers, onLiveOnly, onReset, onClose }: {
  mode: ModeFilter;
  modes: ModeFilter[];
  transfer: TransferFilter;
  liveOnly: boolean;
  resultCount: number;
  onMode: (mode: ModeFilter) => void;
  onTransfers: (value: TransferFilter) => void;
  onLiveOnly: (value: boolean) => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const s = useStrings();
  const labels = { all: s.routesFilters.allVehicles, tram: s.settings.modeTram, bus: s.settings.modeBus,
    train: s.settings.modeTrain, cable: s.settings.modeCable, trolleybus: s.settings.modeTrolleybus,
    subway: s.settings.modeSubway, bike: s.bike.modeLabel, walk: s.connection.walkLeg };
  const activeCount = Number(mode !== 'all') + Number(transfer !== 'all') + Number(liveOnly);
  const done = `${s.routesFilters.done} · ${s.connection.connections(resultCount)}`;
  return (
    <RouteSheet height={526 + Math.max(0, Math.ceil((modes.length - 2) / 2)) * 52}
      action={done} onClose={onClose} onConfirm={onClose} header={
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <IconWell icon="tune" size={32} iconSize={17} background={scheme.primaryContainer} color={scheme.onPrimaryContainer} />
        <Text fontSize={20} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{s.routesFilters.title}</Text>
        {activeCount > 0 && (
          <Pressable label={s.routesFilters.resetA11y} haptic="selection" onPress={onReset}
            layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
            style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
            <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.onSecondaryContainer}>{s.routesFilters.reset}</Text>
          </Pressable>
        )}
        <IconButton icon="close" label={s.routesFilters.closeA11y} onPress={onClose} />
      </View>}>
      <Card gap={12} padding={14}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <IconWell icon="layers" size={28} iconSize={15} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
          <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.routesFilters.vehiclesSection}</Text>
        </View>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {(['all' as const, ...modes]).map((value) => {
            const active = mode === value;
            const label = labels[value];
            return (
              <Pressable key={value} label={label} selected={active} haptic="selection" onPress={() => onMode(active ? 'all' : value)}
                layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 14 }}
                style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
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
        <AnimatedSegment<TransferFilter>
          value={transfer}
          onChange={onTransfers}
          options={[
            { value: 'all', label: s.routesFilters.transfersAll },
            { value: 'max1', label: s.routesFilters.transfersMax1 },
            { value: 'direct', label: s.routesFilters.transfersDirect },
          ]}
        />
      </Card>
      <Card gap={10} padding={14}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <IconWell icon="my-location" size={38} iconSize={18} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.routesFilters.liveOnly}</Text>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.routesFilters.liveOnlyHint}</Text>
          </View>
          <Toggle value={liveOnly} label={s.routesFilters.liveOnly} onChange={onLiveOnly} />
        </View>
      </Card>
    </RouteSheet>
  );
}

export function ConnectionDetails() {
  const { params } = useKilometrRoute<'Connection'>();
  const { trip } = useTrackedTrip();
  const [sharing, setSharing] = useState<SharedConnection>();
  const [ticketConnection, setTicketConnection] = useState<Connection>();
  const closeTicket = useCallback(() => setTicketConnection(undefined), []);
  const [selected, setSelected] = useState(params.connection);
  const [swapped, setSwapped] = useState<Connection>();
  const [appliedAccess, setAppliedAccess] = useState<StationAccessOption | null>(null);
  const [delays, setDelays] = useState(() => liveTracker.getTripDelays());
  const [focused, setFocused] = useState(false);
  const [settled, setSettled] = useState(false);
  const city = useActiveCityId();
  const scrollIdleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingLiveRefresh = useRef(false);
  const base = useMemo(() => [swapped ?? selected], [selected, swapped]);
  const [live] = useRailLiveConnections(base, delays, focused);
  const isTracked = trip && (trip.id === selected.id || trip.id === swapped?.id);
  const baseConnection = isTracked ? trip.connection : live ?? base[0];
  const hasTrain = baseConnection.legs.some(isTrainLeg);
  const hasActiveLeg = baseConnection.legs.some((leg) => leg.mode === 'bike' || leg.mode === 'walk');
  const { location, state: gpsState } = useCurrentLocation(focused && (hasActiveLeg || hasTrain));
  const smartAccessTarget = useMemo(
    () => (isTracked ? null : shouldOfferStationAccess(baseConnection, location)),
    [baseConnection, isTracked, location],
  );
  const connection = useMemo(
    () => (appliedAccess && !isTracked ? prependStationAccessToConnection(baseConnection, appliedAccess.connection) : baseConnection),
    [appliedAccess, baseConnection, isTracked],
  );
  const showTicket = connection.legs.some(isTrainLeg);
  const showProtection = hasTransfer(connection) && !(trip?.sharedJourney && (isTracked || trip.id === connection.id));
  const railTicket = useRailTicket(ticketConnection ?? (showTicket ? connection : undefined));
  const { swapStates, swapLeg, retryLeg } = useLegAlternatives({
    connection, routeKey: selected.id, tripDelays: delays, ready: focused && settled,
    onApplySwap: (next) => {
      rememberPlannedConnection(next);
      setAppliedAccess(null);
      setSwapped(next);
      haptic('confirm');
      if (isTracked) void updateTrackedConnection(next, { reason: 'legSwap' }).catch(() => undefined);
    },
  });
  const s = useStrings();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const [saved, setSaved] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState<'storage' | 'notification' | 'tracking'>();
  const [expandLineAlerts, setExpandLineAlerts] = useState(false);
  const news = useCachedCityNews(city);
  const tripStartMs = useMemo(() => boardingDepartureMs(connection), [connection]);
  const matchedDisruptions = useMemo(
    () => matchDisruptionsToConnection(
      news,
      connection,
      tripStartMs,
      gtfsStore.cityId === city ? gtfsStore : null,
    ),
    [city, connection, news, tripStartMs],
  );
  const priorityDisruptions = useMemo(
    () => matchedDisruptions.filter((m) => m.level === 'direct_stop' || m.isEmergency || m.level === 'corridor'),
    [matchedDisruptions],
  );
  const lineDisruptions = useMemo(
    () => matchedDisruptions.filter((m) => m.level === 'line' && !m.isEmergency),
    [matchedDisruptions],
  );
  const pinInFlight = useRef(false);
  const pinButton = useRef<ViewRef>(null);
  const pinned = saved || Boolean(isTracked);
  const previousPinned = useRef(pinned);
  useLayoutEffect(() => {
    const changed = previousPinned.current !== pinned;
    previousPinned.current = pinned;
    const view = pinButton.current;
    if (!changed || !view || !SystemPreferences.motionEnabled()) return;
    view.setScale(pinned ? 1.18 : 0.88, pinned ? 1.18 : 0.88, 1);
    view.setRotation(pinned ? -24 : 14);
    const animation = view.animateSpring(0.28, 0.65, () => {
      view.setScale(1, 1, 1);
      view.setRotation(0);
    });
    animation.startAnimation();
    return () => animation.stopAnimation(false);
  }, [pinned]);
  const alarm = useDepartureAlarm();
  const currentAlarm = alarm?.connectionId === connection.id ? alarm : null;
  const openMap = useCallback((stageId?: string) => nav.push('TripMap', {
    connection, stageId, sharedId: 'connection-map',
  }), [connection, nav]);
  const stopScrolling = useCallback(() => {
    if (scrollIdleTimer.current === undefined) return;
    clearTimeout(scrollIdleTimer.current);
    scrollIdleTimer.current = undefined;
    endUiScroll();
  }, []);
  const onDetailsScroll = useCallback(() => {
    if (scrollIdleTimer.current === undefined) beginUiScroll();
    else clearTimeout(scrollIdleTimer.current);
    scrollIdleTimer.current = setTimeout(() => {
      stopScrolling();
      if (pendingLiveRefresh.current) {
        pendingLiveRefresh.current = false;
        const nextDelays = liveTracker.getTripDelays();
        startTransition(() => setDelays(nextDelays));
      }
    }, 110);
  }, [stopScrolling]);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    // Pierwsze klatki należą do przejścia, zanim ruszy skan rozkładu.
    const timer = setTimeout(() => setSettled(true), 250);
    liveTracker.acquire();
    const refresh = () => {
      if (scrollIdleTimer.current !== undefined) {
        pendingLiveRefresh.current = true;
        return;
      }
      const next = liveTracker.getTripDelays();
      startTransition(() => setDelays(next));
    };
    const unsubscribe = liveTracker.subscribe(refresh);
    refresh();
    return () => {
      clearTimeout(timer);
      setFocused(false);
      stopScrolling();
      pendingLiveRefresh.current = false;
      unsubscribe();
      liveTracker.release();
    };
  }, [stopScrolling]));
  useEffect(() => {
    let active = true;
    setSaved(false);
    const refresh = () => {
      void RoutingService.isRouteSaved(connection.id).then((value) => {
        if (active) setSaved(value);
      }).catch(() => undefined);
    };
    refresh();
    const unsubscribe = subscribeSavedRoutes(refresh);
    return () => { active = false; unsubscribe(); };
  }, [connection.id]);

  async function togglePin() {
    if (pinInFlight.current) return;
    pinInFlight.current = true;
    setPinBusy(true);
    setPinError(undefined);
    try {
      try {
        if (pinned) await RoutingService.deleteSavedRoute(connection.id);
        else await RoutingService.saveRoute(connection);
      } catch {
        setPinError('storage');
        haptic('error');
        return;
      }
      if (pinned) {
        if (isTracked && getTrackedTripSync()?.id === trip.id) await stopTracking();
        haptic('light');
      } else if (await ensureNotificationPermission()) {
        await startConnectionTracking(connection);
        haptic('success');
      } else {
        setPinError('notification');
        haptic('warning');
      }
    } catch {
      setPinError('tracking');
      haptic('error');
    } finally {
      pinInFlight.current = false;
      setPinBusy(false);
    }
  }

  const hasShared = Boolean(params.sharedId);
  const sectionDelay = hasShared ? 0.055 : 0.015;
  const hasTransit = connection.legs.some((leg) => leg.mode !== 'walk');
  const hasStops = connection.legs.some((leg) => (leg.intermediateStops?.length ?? 0) > 0 || leg.fromLat != null);
  let revealSlot = 0;

  async function toggleTracking() {
    if (pinInFlight.current) return;
    pinInFlight.current = true;
    setPinBusy(true);
    setPinError(undefined);
    try {
      if (isTracked) {
        await stopTracking();
        haptic('light');
      } else if (await ensureNotificationPermission()) {
        await startConnectionTracking(connection);
        haptic('success');
      } else {
        setPinError('notification');
        haptic('warning');
      }
    } catch {
      setPinError('tracking');
      haptic('error');
    } finally {
      pinInFlight.current = false;
      setPinBusy(false);
    }
  }

  const heroActions = (
    <>
      <IconButton grouped icon="share" label={s.share.title} onPress={() => {
        try { setSharing(createSharedConnection(connection, city)); }
        catch { nav.push('LinkError', { title: s.share.title, message: s.share.error }); }
      }} />
      {connection.legs.length > 0 && (
        <View ref={pinButton}>
          <IconButton grouped icon="push-pin" haptic="none"
            label={pinned ? s.home.unpinRouteA11y(formatStopTitle(connection.toTitle)) : s.home.pinRouteA11y(formatStopTitle(connection.toTitle))}
            selected={pinned} disabled={pinBusy} onPress={() => { void togglePin(); }} />
        </View>
      )}
    </>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <Page onScroll={focused ? onDetailsScroll : undefined} showsVerticalScrollIndicator={false}
        horizontal={0} gap={0} top={0} bottom={88 + insets.bottom}>
        {connection.legs.length > 0 ? (
          <RouteMapHero connection={connection} onBack={nav.goBack} onOpenMap={openMap}
            sharedId="connection-map" actions={heroActions} />
        ) : (
          <ScreenHeader title={s.routeDetails.title} back={nav.goBack}>{heroActions}</ScreenHeader>
        )}
        <View layout={{ paddingHorizontal: 14, paddingTop: 12, gap: 12 }}>
          {hasShared
            ? <ConnectionSummary connection={connection} sharedId={params.sharedId} />
            : <Reveal key={selected.id} y={8}><ConnectionSummary connection={connection} /></Reveal>}
          {pinError === 'notification' &&
            <Action icon="notifications" title={s.routes.notifOffTitle} detail={s.compass.openSettingsA11y}
              onPress={() => { void openNotificationSettings(); }} />}
          {pinError === 'storage' && <Caption text={s.common.storageFailTitle} />}
          {pinError === 'tracking' && <Caption text={s.routes.trackFailTitle} />}
          {currentAlarm && <Action icon="alarm" title={s.alarm.title} detail={s.alarm.ringsAt(currentAlarm.time)} selected
            onPress={() => nav.push('DepartureAlarm', { connection })} />}
          {priorityDisruptions.length > 0 && (
            <Reveal key="priority-disruptions" y={8} delay={sectionDelay}>
              <View layout={{ gap: 8 }}>
                {priorityDisruptions.slice(0, 3).map((m: MatchedConnectionDisruption) => {
                  const urgent = m.isEmergency;
                  const bg = urgent ? scheme.warningContainer : scheme.surfaceContainer;
                  const fg = urgent ? scheme.onWarningContainer : scheme.onSurface;
                  const subFg = urgent ? scheme.onWarningContainer : scheme.onSurfaceVariant;
                  const stopAction = m.directStopAction;
                  const heading = stopAction
                    ? [
                        formatStopTitle(stopAction.stopName),
                        stopAction.platformCode ? s.news.stopPlatformBadge(stopAction.platformCode) : undefined,
                      ].filter(Boolean).join(' · ')
                    : m.level === 'corridor'
                      ? s.news.corridorImpact
                      : m.item.disruption?.headline || m.item.title;
                  const actionText = stopAction
                    ? stopAction.action === 'replaced_by' && stopAction.replacedBy
                      ? s.news.stopActionReplacedBy(formatStopTitle(stopAction.replacedBy))
                      : stopActionLabel(stopAction.action, s.news)
                    : undefined;
                  const detail = stopAction?.details || m.item.disruption?.glance?.problem || m.item.disruption?.headline || m.item.title;
                  const replacement = stopAction?.replacedBy && stopAction.action !== 'replaced_by'
                    ? stopAction.replacedBy
                    : m.replacementLine || m.item.disruption?.glance?.solution;
                  return (
                    <Pressable
                      key={m.item.id}
                      label={[heading, actionText, detail, replacement].filter(Boolean).join('. ')}
                      onPress={() => nav.push('Article', { item: m.item })}
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 11, minHeight: 52, paddingHorizontal: 14, paddingVertical: 11 }}
                      style={{ background: bg, cornerRadius: shape.large }}
                    >
                      <Icon name={urgent ? 'warning' : 'info'} size={20} color={fg} />
                      <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
                        <Text fontSize={14} fontWeight="bold" color={fg} numberOfLines={2}>{heading}</Text>
                        {!!actionText && <Text fontSize={12.5} fontWeight="semibold" color={fg} numberOfLines={1}>{actionText}</Text>}
                        {!!detail && detail !== heading && (
                          <Text fontSize={13} lineHeight={18} color={subFg} numberOfLines={3}>{detail}</Text>
                        )}
                        {!!replacement && (
                          <Text fontSize={12.5} fontWeight="semibold" color={fg} numberOfLines={2}>
                            {s.news.stopActionReplacedBy(replacement)}
                          </Text>
                        )}
                      </View>
                      <Icon name="chevron-right" size={18} color={subFg} />
                    </Pressable>
                  );
                })}
              </View>
            </Reveal>
          )}
          {priorityDisruptions.length === 0 && lineDisruptions.length > 0 && (
            <Reveal key="line-disruptions" y={8} delay={sectionDelay}>
              <View style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}
                layout={{ paddingHorizontal: 12, paddingVertical: 4 }}>
                <Pressable
                  label={s.routeDetails.lineAlertsCount(lineDisruptions.length)}
                  selected={expandLineAlerts}
                  onPress={() => setExpandLineAlerts((prev) => !prev)}
                  layout={{ flexDirection: 'row', alignItems: 'center', gap: 9, minHeight: 48 }}
                >
                  <Icon name="info" size={18} color={scheme.primary} />
                  <Text fontSize={13.5} fontWeight="semibold" color={scheme.onSurface} layout={{ flex: 1, minWidth: 0 }} numberOfLines={1}>
                    {s.routeDetails.lineAlertsCount(lineDisruptions.length)}
                  </Text>
                  <DisclosureIcon expanded={expandLineAlerts} size={18} />
                </Pressable>
                {expandLineAlerts && (
                  <View layout={{ gap: 4, paddingBottom: 8 }}>
                    {lineDisruptions.slice(0, 4).map((m) => (
                      <Pressable
                        key={m.item.id}
                        label={m.item.disruption?.headline || m.item.title}
                        onPress={() => nav.push('Article', { item: m.item })}
                        layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingVertical: 6, paddingHorizontal: 4 }}
                      >
                        <View layout={{ flexDirection: 'row', gap: 4, flexShrink: 0 }}>
                          {m.matchedLines.slice(0, 2).map((l) => (
                            <RouteLineBadge key={l} leg={{ mode: 'bus', line: l }} cityId={city} compact />
                          ))}
                        </View>
                        <Text fontSize={13} lineHeight={18} color={scheme.onSurface} layout={{ flex: 1, minWidth: 0 }} numberOfLines={2}>
                          {m.item.disruption?.headline || m.item.title}
                        </Text>
                        <Icon name="chevron-right" size={16} color={scheme.onSurfaceVariant} />
                      </Pressable>
                    ))}
                  </View>
                )}
              </View>
            </Reveal>
          )}
          {params.options && params.options.length > 1 && (
            <Reveal index={revealSlot++} y={10} delay={sectionDelay}>
              <ConnectionVariants options={params.options} selectedId={selected.id}
                onSelect={(next) => {
                  if (normalizeConnectionId(next.id) === normalizeConnectionId(selected.id)) return;
                  rememberPlannedConnection(next);
                  setAppliedAccess(null);
                  setSwapped(undefined);
                  setSelected(next);
                }} />
            </Reveal>
          )}
          {smartAccessTarget && location && (
            <Reveal key="smart-station-access" y={8} delay={sectionDelay}>
              <SmartStationAccessCard
                target={smartAccessTarget}
                origin={{
                  title: s.home.gpsTitle,
                  lat: location.lat,
                  lon: location.lon,
                }}
                appliedOption={appliedAccess}
                onApply={(option) => {
                  setAppliedAccess(option);
                  rememberPlannedConnection(prependStationAccessToConnection(baseConnection, option.connection));
                }}
                onClear={() => setAppliedAccess(null)}
              />
            </Reveal>
          )}
          <View>
            {connection.legs.map((leg, index) => {
              const navParams = gpsState === 'ok' && isLegNearUserForNav(leg, location)
                ? buildLegNavParams(connection, index) : null;
              return (
                <Reveal key={leg.id + (leg.tripId ?? '')} y={8} delay={sectionDelay + 0.04 * Math.min(index, 9)}>
                  <LegCard leg={leg} legs={connection.legs} index={index}
                    onHeaderPress={leg.mode !== 'bike' && leg.line && leg.routeId
                      ? () => nav.push('Line', { routeId: leg.routeId!, line: leg.line!, leg }) : undefined}
                    onStartBikeNav={navParams?.mode === 'bike'
                      ? () => nav.push('BikeNav', navParams)
                      : undefined}
                    onStartWalkNav={navParams?.mode === 'walk'
                      ? () => nav.push('BikeNav', navParams)
                      : undefined}>
                    <LegAlternatives slot={isSwappableUrbanLeg(connection, index) ? swapStates.get(leg.id) : undefined}
                      onSwap={(direction) => swapLeg(leg.id, direction)}
                      retry={() => retryLeg(leg.id)} />
                  </LegCard>
                </Reveal>
              );
            })}
          </View>
          {(showTicket || showProtection) && (
            <Reveal index={revealSlot++} y={10} delay={sectionDelay}>
              <View layout={{ flexDirection: 'row', alignItems: 'stretch', gap: 8 }}>
                {showTicket && <View layout={{ flex: 1, minWidth: 0 }}>
                  <TicketTile connection={connection} ticket={railTicket.ticket} onPress={() => setTicketConnection(connection)} />
                </View>}
                {showProtection && <View layout={{ flex: 1, minWidth: 0 }}>
                  <TripTracking guard connection={connection} trackedId={isTracked ? trip.id : undefined} />
                </View>}
              </View>
            </Reveal>
          )}
          {settled && <RouteReliability connection={connection} city={city} />}
        </View>
      </Page>
      <View layout={{ position: 'absolute', left: 0, right: 0, bottom: 0,
        paddingTop: 10, paddingBottom: Math.max(insets.bottom, 12),
        paddingLeft: insets.left + 16, paddingRight: insets.right + 16,
        flexDirection: 'row', alignItems: 'center', gap: 10 }}
        style={{ background: scheme.surface }}>
        <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: 0.5 }}
          style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
        <Pressable label={isTracked ? s.routes.stopTrackingTripA11y : s.routes.trackTripA11y}
          disabled={pinBusy} selected={Boolean(isTracked)}
          onPress={() => { void toggleTracking(); }}
          layout={{ flex: 1, minHeight: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 16 }}
          style={{
            background: isTracked ? scheme.secondaryContainer : scheme.primary,
            cornerRadius: shape.full,
            opacity: pinBusy ? 0.65 : 1,
          }}>
          <Icon name={isTracked ? 'notifications-off' : 'notifications-active'} size={20}
            color={isTracked ? scheme.onSecondaryContainer : scheme.onPrimary} />
          <Text fontSize={15} fontWeight="bold" numberOfLines={1}
            color={isTracked ? scheme.onSecondaryContainer : scheme.onPrimary}>
            {isTracked ? s.share.followActiveTitle : s.routes.trackTripA11y}
          </Text>
        </Pressable>
        {isDepartureAlarmSupported() && hasTransit && (
          <Pressable label={currentAlarm ? s.alarm.edit : s.alarm.set}
            onPress={() => nav.push('DepartureAlarm', { connection })}
            layout={{ width: 52, height: 52, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
            style={{ background: currentAlarm ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Icon name="alarm" size={22} color={currentAlarm ? scheme.onPrimaryContainer : scheme.onSurface} />
          </Pressable>
        )}
        {hasStops && (
          <Pressable label={s.map.title}
            onPress={() => nav.push('Guide', { connection })}
            layout={{ width: 52, height: 52, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Icon name="explore" size={22} color={scheme.onSurface} />
          </Pressable>
        )}
      </View>
      {sharing && <ShareSheet journey={sharing} onClose={() => setSharing(undefined)} />}
      {ticketConnection && <RailTicketPanel connection={ticketConnection} {...railTicket} onClose={closeTicket} sheet />}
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
      <Pressable label={t.swapRetry} onPress={retry} layout={{ minHeight: 44, gap: 2, justifyContent: 'center' }}>
        <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.swapError}</Text>
        <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.primary}>{t.swapRetry}</Text>
      </Pressable>
    );
  }
  if (slot?.status === 'loading') {
    return <Text fontSize={12} color={scheme.onSurfaceVariant}>{t.swapLoading}</Text>;
  }
  if (slot?.status !== 'ready') return null;
  const options = [
    { direction: 'earlier' as const, label: t.swapEarlier, alternative: slot.earlierAlt, more: slot.canLoadMoreEarlier },
    { direction: 'later' as const, label: t.swapLater, alternative: slot.laterAlt, more: slot.canLoadMoreLater },
  ].filter(({ alternative, more }) => alternative || more);
  if (!options.length) return null;
  return (
    <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingVertical: 3 }}>
      {options.map(({ direction, label, alternative }) => {
        const earlier = direction === 'earlier';
        const time = alternative ? secondsToTimeString(alternative.effectiveDepartureSec) : undefined;
        const a11y = alternative && time
          ? (earlier ? t.swapEarlierA11y : t.swapLaterA11y)(alternative.line, time)
          : earlier ? t.swapLoadMoreEarlierA11y : t.swapLoadMoreLaterA11y;
        return (
          <Pressable key={direction} label={a11y} disabled={Boolean(slot.loadingDirection)} haptic="selection"
            onPress={() => onSwap(direction)}
            layout={{ flex: 1, minWidth: 92, minHeight: 54, gap: 3, paddingHorizontal: 8, paddingVertical: 6 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: 12 }}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
              <Icon name={earlier ? 'chevron-left' : 'chevron-right'} size={14} color={scheme.primary} />
              <Text fontSize={11.5} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>{label}</Text>
            </View>
            {slot.loadingDirection === direction
              ? <Text fontSize={11.5} color={scheme.onSurfaceVariant}>{t.swapLoading}</Text>
              : alternative && (
                <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 5 }}>
                  <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{time}</Text>
                  <RouteLineBadge leg={alternative} compact />
                </View>
              )}
          </Pressable>
        );
      })}
    </View>
  );
}

function SavedTripCard({ item, active, sharedPrefix = 'saved' }: { item: SavedRoute; active: boolean; sharedPrefix?: string }) {
  const nav = useKilometrNavigation();
  const preview = useMemo(() => departurePreview(item.connection, item.savedAt), [item.connection, item.savedAt]);
  const now = Date.now();
  const sharedId = `${sharedPrefix}:${item.id}`;
  return <ConnectionCard connection={item.connection} sharedId={sharedId}
    onPress={() => nav.push('Connection', { connection: item.connection, sharedId })}
    departurePill={preview && preview.leaveBy >= now - 30_000 && preview.boardingAt <= now + 3 * 3600_000
      ? { previews: [preview], active } : undefined} />;
}

export function SavedTrips() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const [items, setItems] = useState<SavedRoute[]>([]);
  const [active, setActive] = useState(false);
  const openImported = useCallback((ticket: AttachedRailTicket) => {
    nav.push('TicketJourney', { ticket });
  }, [nav]);
  const railTickets = useStandaloneTickets(openImported);
  const refreshRailTickets = railTickets.refresh;
  useFocusEffect(useCallback(() => {
    setActive(true);
    return () => setActive(false);
  }, []));
  useEffect(() => {
    const refresh = () => {
      void RoutingService.getSavedRoutes().then(setItems).catch(() => undefined);
      refreshRailTickets();
    };
    refresh();
    return nav.addListener('focus', refresh);
  }, [nav, refreshRailTickets]);
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.home.tabSaved} back={nav.goBack} />
      <Page horizontal={14} gap={10}>
        <Reveal key="saved-add-ticket" y={8}>
          <AddRailTicketButton
            busy={railTickets.busy}
            error={railTickets.error}
            prominent={railTickets.tickets.length === 0 && items.length === 0}
            onPress={() => { void railTickets.importTicket(); }}
          />
        </Reveal>
        {railTickets.tickets.map((ticket, index) => (
          <Reveal key={ticket.id} index={index} y={10}>
            <RailTicketCard
              ticket={ticket}
              onPress={() => nav.push('TicketJourney', { ticket })}
            />
          </Reveal>
        ))}
        {!items.length && !railTickets.tickets.length && (
          <HomeEmpty icon="map" title={s.home.savedRoutesEmptyTitle} body={s.home.savedRoutesEmptyBody} />
        )}
        {items.map((item, index) => (
          <Reveal key={item.id} index={index + railTickets.tickets.length} y={12}>
            <SavedTripCard item={item} active={active} sharedPrefix="saved-list" />
          </Reveal>
        ))}
      </Page>
    </View>
  );
}
