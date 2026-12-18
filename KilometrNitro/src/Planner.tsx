import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { List, ListDataSource, Text, TextInput, View, useKeyboardInset, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { CITIES, suggestCityForCoords, type CityId } from '../../src/cities';
import { normalizePolish, secondsToTimeString } from '../../src/gtfs/geo';
import { useLegAlternatives, type LegSwapSlotState, type SwapDirection } from '../../src/hooks/useLegAlternatives';
import { useActiveCityId, setActiveCityId } from '../../src/services/cityStore';
import { checkTimetableForUpdates, ensureActiveCityTimetable, getDataStatus, importGtfsFromNetwork, subscribeDataStatus } from '../../src/services/dataManager';
import { setOnboardingSeen } from '../../src/services/onboarding';
import { consumePendingBoardedOrigin } from '../../src/services/boardedOriginSelection';
import { hasNationalDb } from '../../src/services/gtfsDatabase';
import { liveTracker } from '../../src/services/liveTracker';
import { updateTrackedConnection } from '../../src/services/notifications/tripMonitor';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { isTrainLeg } from '../../src/services/railIdentity';
import { getSmartDestinationsForLocation, loadCachedSmartDestinations, recordTripSearch, saveCachedSmartDestinations } from '../../src/services/smartRanker';
import { mergeConnections } from '../../src/services/routing/connectionIdentity';
import { loadEarlierConnections } from '../../src/services/routing/earlierConnections';
import { useRailLiveConnections } from '../../src/services/useRailLiveConnections';
import { buildRoutesLink, mergeWidgetSnapshot } from '../../src/services/widgetSnapshot';
import { deleteOfflineMap, downloadOfflineMap, getOfflineMapState } from '../../src/services/offlineMap';
import { FavoritesService, RoutingService, SearchService, isIntercityRouteQuery, rememberPlannedConnection, resolveLocation } from '../../src/services/api';
import type { SavedPlace, SavedRoute, SmartDestination } from '../../src/types/models';
import type { BoardedTripOrigin, Connection, RouteQuery, Suggestion } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Action, Page } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { getCurrentPositionAsync, requestForegroundPermissionsAsync } from './platform/location';
import { useFocusEffect } from './platform/focus';
import { ShareTrip } from './SharedJourney';
import { TripTracking } from './TripTracking';
import { DepartureAlarm } from './DepartureAlarm';
import { routeQuery } from './routeQuery';
import { TripTime, type TripTimeSelection } from './TripTime';

function Caption({ text }: { text: string }) {
  return <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{text}</Text>;
}

export function SearchField({
  label,
  value,
  onChange,
}: {
  label: string;
  value?: string;
  onChange: (text: string) => void;
}) {
  return (
    <TextInput
      defaultValue={value}
      placeholder={label}
      onTextChanged={({ text }) => onChange(text)}
      layout={{ minHeight: 52, paddingHorizontal: 16 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}
    />
  );
}

export function Welcome() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  return (
    <Page>
      <Text fontSize={type.displaySmall.fontSize} color={scheme.onSurface}>{s.onboarding.brand}</Text>
      <Caption text={s.onboarding.fast} />
      <Action title={s.onboarding.start} onPress={() => navigation.push('City', { onboarding: true })} />
    </Page>
  );
}

type CityRows = { city: { id: CityId; name: string; operator: string } };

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

  useEffect(() => {
    const term = normalizePolish(query.trim());
    rows.replaceData(CITIES.flatMap(({ id }) => {
      const name = s.city.name(id);
      const operator = s.city.operator(id);
      if (term && !normalizePolish(`${name} ${operator}`).includes(term)) return [];
      return [{ type: 'city', key: id, data: { id, name, operator } }];
    }));
  }, [query, rows, s]);

  const renderers: ListRenderers<CityRows> = {
    city: ({ item }) => (
      <View layout={{ paddingBottom: 4 }}>
        <Action title={item.data.name} detail={item.data.operator} selected={picked === item.data.id}
          onPress={() => setPicked(item.data.id)} />
      </View>
    ),
  };

  async function choose(id: CityId) {
    await setActiveCityId(id);
    if (params.onboarding) {
      await setOnboardingSeen();
      nav.reset({ index: 0, routes: [{ name: 'Planner' }] });
    } else {
      nav.goBack();
    }
    void ensureActiveCityTimetable({ checkUpdates: true });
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
      <Caption text={s.onboarding.citySubtitleAuto} />
      <Action title={gps === 'locating' ? s.onboarding.cityLocating : s.onboarding.detectGpsAction}
        detail={gps === 'denied' ? s.onboarding.cityNoGps : gps === 'missing' ? s.onboarding.cityNoMatch : undefined}
        onPress={() => { if (gps !== 'locating') void locateCity(); }} />
      <SearchField label={s.onboarding.citySearchPlaceholder} onChange={setQuery} />
      <List layout={{ flex: 1 }} dataSource={rows} renderers={renderers} estimatedItemSize={70} />
      {picked && (
        <Action title={params.onboarding ? s.onboarding.cityNextWith(s.city.name(picked)) : s.city.name(picked)}
          selected onPress={() => {
            if (busy) return;
            setBusy(true);
            void choose(picked).finally(() => setBusy(false));
          }} />
      )}
    </View>
  );
}

type SearchState = {
  items: Suggestion[];
  failed: boolean;
};

export function LocationPicker({
  label, selected, onSelect, scope, cityId,
}: {
  label: string;
  selected: Suggestion | undefined;
  onSelect: (item: Suggestion | undefined) => void;
  scope: string;
  cityId: CityId;
}) {
  const s = useStrings();
  const [query, setQuery] = useState('');
  const [state, setState] = useState<SearchState>({ items: [], failed: false });
  useEffect(() => {
    if (selected) return;
    let active = true;
    const search = query.trim();
    const update = (items: Suggestion[]) => {
      if (active) setState({ items, failed: false });
    };
    void (search ? SearchService.search(search, undefined, scope, update) : SearchService.recent())
      .then(update)
      .catch(() => { if (active) setState({ items: [], failed: true }); });
    return () => {
      active = false;
      SearchService.cancel(scope);
    };
  }, [cityId, query, scope, selected]);

  if (selected) {
    return <Action title={selected.title} detail={selected.address} onPress={() => onSelect(undefined)} />;
  }
  return (
    <View layout={{ gap: 6 }}>
      <SearchField label={label} value={query} onChange={setQuery} />
      {state.failed && <Caption text={s.search.errorTitle} />}
      {state.items.slice(0, 6).map((item) => (
        <Action key={item.id} title={item.title} detail={item.address} onPress={() => {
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
  const [from, setFrom] = useState<Suggestion>();
  const [boarded, setBoarded] = useState<BoardedTripOrigin>();
  const [to, setTo] = useState<Suggestion | undefined>(params?.destination);
  const [places, setPlaces] = useState<SavedPlace[]>([]);
  const [smart, setSmart] = useState<SmartDestination[]>([]);
  const [choosingTime, setChoosingTime] = useState(false);
  const { trip } = useTrackedTrip();
  const [gps, setGps] = useState<'idle' | 'locating' | 'failed'>('idle');

  useEffect(() => {
    if (params?.destination) setTo(params.destination);
  }, [params?.destination]);

  useEffect(() => {
    void ensureActiveCityTimetable({ checkUpdates: true });
    const refresh = () => {
      void FavoritesService.list().then(setPlaces).catch(() => undefined);
      const origin = consumePendingBoardedOrigin('home')?.origin;
      if (origin && origin.currentLat != null && origin.currentLon != null) {
        setBoarded(origin);
        setFrom({
          id: origin.tripId, title: s.routes.boardedOriginLabel(origin.line, origin.direction ?? ''),
          address: '', kind: 'place', lat: origin.currentLat, lon: origin.currentLon,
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

  async function setStartFromGps() {
    setGps('locating');
    try {
      if (!(await requestForegroundPermissionsAsync()).granted) {
        setGps('failed');
        return;
      }
      const { coords } = await getCurrentPositionAsync();
      const fix = await resolveLocation(coords.latitude, coords.longitude, coords.accuracy);
      setBoarded(undefined);
      setFrom({ ...fix, id: fix.stopId ? `stop-${fix.stopId}` : 'gps', kind: 'place' });
      setGps('idle');
    } catch {
      setGps('failed');
    }
  }

  function openRoutes(origin: Suggestion, destination: Suggestion, time?: TripTimeSelection) {
    const query = routeQuery(origin, destination);
    navigation.push('Connections', {
      ...query,
      boardedTrip: boarded,
      departureTimeSec: time?.mode === 'departure' ? time.seconds : undefined,
      arriveBySec: time?.mode === 'arrival' ? time.seconds : undefined,
    });
  }

  return (
    <Page>
      <Action title={s.city.name(city)} onPress={() => navigation.push('City', { onboarding: false })} />
      <LocationPicker label={s.home.searchPlaceholderFrom} cityId={city} scope="nitro-origin" selected={from}
        onSelect={(value) => { setBoarded(undefined); setFrom(value); }} />
      <Action title={gps === 'locating' ? s.onboarding.cityLocating : s.routes.gpsAddress}
        detail={gps === 'failed' ? s.routes.gpsFailBody : undefined}
        onPress={() => { if (gps !== 'locating') void setStartFromGps(); }} />
      <LocationPicker label={s.home.searchPlaceholderTo} cityId={city} scope="nitro-destination" selected={to} onSelect={setTo} />
      {from && to && (
        <>
          {!boarded && <Action title={s.routesBar.reverse} onPress={() => { setFrom(to); setTo(from); }} />}
          {choosingTime ? <TripTime onCancel={() => setChoosingTime(false)}
            onConfirm={(time) => { setChoosingTime(false); openRoutes(from, to, time); }} />
            : <Action title={s.timeSheet.title} onPress={() => setChoosingTime(true)} />}
          <Action title={s.timeSheet.confirmAction} selected onPress={() => openRoutes(from, to)} />
        </>
      )}
      {trip && (
        <Action title={s.widgets.trackingTitle} detail={trip.toTitle} selected
          onPress={() => navigation.push('Connection', { connection: trip.connection })} />
      )}
      <TimetableStatus />
      {smart.filter((item) => !places.some((place) => place.placeId === item.id)).map((item) => (
        <Action key={item.id} title={item.title} onPress={() => setTo({ ...item, kind: 'place' })} />
      ))}
      {places.map((place) => (
        <Action key={place.id} title={place.name} detail={place.address} onPress={() => {
          setTo({ ...place, title: place.name, kind: 'place' });
        }} />
      ))}
      <Action title={s.home.savedTitle} onPress={() => navigation.push('Places')} />
      <Action title={s.home.tabSaved} onPress={() => navigation.push('SavedTrips')} />
      <Action title={s.lineTimetable.title} onPress={() => navigation.push('Lines')} />
      <Action title={s.home.liveMapA11y} onPress={() => navigation.push('LiveMap')} />
      <Action title={s.news.title} onPress={() => navigation.push('News')} />
      <Action title={s.settings.title} onPress={() => navigation.push('Settings')} />
    </Page>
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
  const [liveOnly, setLiveOnly] = useState(false);
  const revision = useRef(0);
  const recorded = useRef(false);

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

  const connections = result.connections.filter((connection) => !liveOnly || connection.live);
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>
        {`${params.fromTitle} → ${params.toTitle}`}
      </Text>
      <Action title={s.routesFilters.title} selected={filters} onPress={() => setFilters(!filters)} />
      {filters && (
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {(['all', 'tram', 'bus'] as const).map((modes) => (
            <Action key={modes} title={modes === 'all' ? s.routesFilters.allVehicles : modes === 'tram' ? s.routesBar.modeTram : s.routesBar.modeBus}
              selected={(route.current.modes ?? 'all') === modes} onPress={() => changeQuery({ modes })} />
          ))}
          <Action title={s.routesFilters.directOnly} selected={route.current.maxTransfers === 0}
            onPress={() => changeQuery({ maxTransfers: route.current.maxTransfers === 0 ? params.maxTransfers : 0 })} />
          <Action title={s.routesFilters.liveOnly} selected={liveOnly} onPress={() => setLiveOnly(!liveOnly)} />
        </View>
      )}
      {result.loading && <Caption text={s.routes.searching} />}
      {result.issue === 'failed' && <Action title={s.common.retry} detail={s.routes.calcFail} onPress={() => setRetry(retry + 1)} />}
      {(result.issue === 'local' || result.issue === 'rail') && (
        <Action title={s.routes.downloadAction}
          detail={result.issue === 'rail' ? s.settings.railTitle : s.routes.noTimetable}
          onPress={() => navigation.push('Timetable')} />
      )}
      {!result.loading && !result.issue && !result.connections.length && <Caption text={s.routes.emptyNone} />}
      {liveOnly && result.connections.length > 0 && !connections.length && <Caption text={s.routes.emptyFiltered} />}
      {result.connections.length > 0 && !result.loading && route.current.arriveBySec === undefined && older !== 'empty' && (
        <Action title={older === 'loading' ? s.routes.earlierLoading : s.routes.earlierAction}
          detail={older === 'failed' ? s.routes.earlierRetry : undefined}
          disabled={older === 'loading' || more === 'loading'} onPress={() => { void loadMore(true); }} />
      )}
      {connections.map((connection) => (
        <Action key={connection.id}
          title={`${connection.departAt} → ${connection.arriveAt}`}
          detail={[s.common.durMin(connection.durationMin), ...connection.legs.flatMap(({ line }) => line ? [line] : [])].join(' · ')}
          onPress={() => navigation.push('Connection', { connection })} />
      ))}
      {result.connections.length > 0 && !result.loading && more !== 'empty' && (
        <Action title={more === 'loading' ? s.routes.loadingMore : route.current.arriveBySec === undefined ? s.leg.swapLater : s.routes.earlierAction}
          detail={more === 'failed' ? s.routes.moreFail : undefined}
          disabled={more === 'loading' || older === 'loading'} onPress={() => { void loadMore(false); }} />
      )}
    </Page>
  );
}

export function ConnectionDetails() {
  const { params } = useKilometrRoute<'Connection'>();
  const { trip } = useTrackedTrip();
  const [swapped, setSwapped] = useState<Connection>();
  const [delays, setDelays] = useState(() => liveTracker.getTripDelays());
  const [focused, setFocused] = useState(false);
  const base = useMemo(() => [swapped ?? params.connection], [params.connection, swapped]);
  const [live] = useRailLiveConnections(base, delays, focused);
  const isTracked = trip && (trip.id === params.connection.id || trip.id === swapped?.id);
  const connection = isTracked ? trip.connection : live ?? base[0];
  const { swapStates, swapLeg, retryLeg } = useLegAlternatives({
    connection, routeKey: params.connection.id, tripDelays: delays, ready: focused,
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
  useFocusEffect(useCallback(() => {
    setFocused(true);
    liveTracker.acquire();
    const refresh = () => setDelays(liveTracker.getTripDelays());
    const unsubscribe = liveTracker.subscribe(refresh);
    refresh();
    return () => { setFocused(false); unsubscribe(); liveTracker.release(); };
  }, []));
  useEffect(() => { void RoutingService.isRouteSaved(connection.id).then(setSaved); }, [connection.id]);
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>
        {`${connection.departAt} → ${connection.arriveAt}`}
      </Text>
      <Caption text={s.common.durMin(connection.durationMin)} />
      <Action title={s.map.title} onPress={() => nav.push('TripMap', { connection })} />
      <Action title={s.compass.journeyTitle} onPress={() => nav.push('Guide', { connection })} />
      <ShareTrip connection={connection} city={city} />
      <TripTracking connection={connection} trackedId={isTracked ? trip.id : undefined} />
      <DepartureAlarm connection={connection} />
      {connection.legs.some(isTrainLeg) && (
        <Action title={s.railTickets.attachedTitle} onPress={() => nav.push('RailTicket', { connection })} />
      )}
      <Action title={saved ? s.home.unpinRouteA11y(connection.toTitle) : s.home.pinRouteA11y(connection.toTitle)}
        selected={saved} onPress={() => {
          const toggle = saved ? RoutingService.deleteSavedRoute(connection.id) : RoutingService.saveRoute(connection);
          void toggle.then(() => setSaved(!saved)).catch(() => undefined);
        }} />
      {connection.legs.map((leg) => (
        <View key={leg.id} layout={{ gap: 6, padding: 16 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
          <Text fontSize={type.titleMedium.fontSize} color={scheme.primary}>
            {leg.line ? s.lineTimetable.line(leg.line) : s.notification.modeWalk}
          </Text>
          <Caption text={`${leg.departAt}  ${leg.fromStop}`} />
          <Caption text={`${leg.arriveAt}  ${leg.toStop}`} />
          {leg.platformCode && isTrainLeg(leg) && (
            <Caption text={leg.trackCode ? s.leg.platformPeronTrack(leg.platformCode, leg.trackCode)
              : s.leg.platformPeron(leg.platformCode)} />
          )}
          {leg.line && leg.routeId && (
            <Action title={s.lineTimetable.plannedDeparture}
              onPress={() => nav.push('Line', { routeId: leg.routeId!, line: leg.line!, leg })} />
          )}
          <LegAlternatives slot={swapStates.get(leg.id)}
            onSwap={(direction) => swapLeg(leg.id, direction)} retry={() => retryLeg(leg.id)} />
        </View>
      ))}
    </Page>
  );
}

function LegAlternatives({ slot, onSwap, retry }: {
  slot: LegSwapSlotState | undefined;
  onSwap: (direction: SwapDirection) => void;
  retry: () => void;
}) {
  const s = useStrings().leg;
  if (slot?.status === 'error') return <Action title={s.swapRetry} detail={s.swapError} onPress={retry} />;
  if (slot?.status !== 'ready') return null;
  return (
    <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {(slot.hasEarlier || slot.canLoadMoreEarlier) && (
        <Action title={s.swapEarlier} disabled={Boolean(slot.loadingDirection)}
          detail={slot.earlierAlt ? secondsToTimeString(slot.earlierAlt.effectiveDepartureSec)
            : s.swapLoadMoreEarlierA11y} onPress={() => onSwap('earlier')} />
      )}
      {(slot.hasLater || slot.canLoadMoreLater) && (
        <Action title={s.swapLater} disabled={Boolean(slot.loadingDirection)}
          detail={slot.laterAlt ? secondsToTimeString(slot.laterAlt.effectiveDepartureSec)
            : s.swapLoadMoreLaterA11y} onPress={() => onSwap('later')} />
      )}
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
    <Page>
      {!items.length && <Caption text={s.home.savedRoutesEmptyTitle} />}
      {items.map(({ id, connection }) => (
        <Action key={id} title={connection.toTitle}
          detail={`${connection.departAt} → ${connection.arriveAt}`}
          onPress={() => nav.push('Connection', { connection })} />
      ))}
    </Page>
  );
}
