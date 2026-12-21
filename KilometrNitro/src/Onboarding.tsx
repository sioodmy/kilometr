import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from 'react';
import { Image, Keyboard, List, ListDataSource, ScrollView, ScrollViewContent, Text, TextInput, View, useKeyboardInset, useRootContext, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { suggestCityForCoords, type CityId } from '../../src/cities';
import { useActiveCityId, setActiveCityId } from '../../src/services/cityStore';
import { ensureActiveCityTimetable, getDataStatus, subscribeDataStatus } from '../../src/services/dataManager';
import { setOnboardingSeen } from '../../src/services/onboarding';
import { filterCityEntries, getCityEntries, POPULAR_CITY_IDS } from '../../src/services/citySearch';
import { ensureNotificationPermission, hasNotificationPermission } from '../../src/services/notifications/permissions';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Action, IconButton, Page, Pressable } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { getCurrentPositionAsync, getForegroundPermissionsAsync, requestForegroundPermissionsAsync } from './platform/location';
import { AppState, Linking, Platform } from './platform/runtime';
import { useFocusEffect } from './platform/focus';
import { Icon, type IconName } from './icons';
import { CityTimetableDownload } from './CityTimetableDownload';
import { haptic, KineticRail, StepSegment, useEntrance, WelcomeLogo, WelcomeNetwork } from './Motion';
import routeArrow from './assets/route-arrow.svg';

function useScreenHeight() {
  const root = useRootContext();
  const subscribe = useCallback((update: () => void) => root.addOnSizeChangedListener(update).remove, [root]);
  return useSyncExternalStore(subscribe, () => root.view.getFrame().height);
}

function OnboardingHeader({ step }: { step: 0 | 1 | 2 }) {
  const t = useStrings().onboarding;
  const nav = useKilometrNavigation();
  return (
    <View layout={{ height: 64, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      {step === 0 ? <WelcomeLogo /> : <IconButton icon="chevron-left" label={t.backA11y} onPress={nav.goBack} />}
      <Text fontSize={21} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{t.brand}</Text>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        {t.steps.map((name, index) => (
          <StepSegment key={name} active={index === step} complete={index < step} />
        ))}
      </View>
    </View>
  );
}

function OnboardingButton({ label, onPress, disabled }: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable label={label} onPress={onPress} disabled={disabled}
      layout={{ minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 22, paddingVertical: 12 }}
      style={{ background: disabled ? scheme.surfaceContainerHigh : scheme.primary, cornerRadius: shape.full }}>
      <Text fontSize={17} fontWeight="bold" layout={{ flex: 1 }}
        color={disabled ? scheme.onSurfaceVariant : scheme.onPrimary}>{label}</Text>
      {!disabled && <Image image={routeArrow} layout={{ width: 26, height: 20 }} style={{ tintColor: scheme.onPrimary }} />}
    </Pressable>
  );
}

function OnboardingPrivacy() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const label = s.landing.privacy.linkLabel;
  return (
    <Pressable label={label} onPress={() => nav.push('Privacy')}
      layout={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}>
      <Text fontSize={13} fontWeight="medium" color={scheme.onSurfaceVariant}>{label}</Text>
    </Pressable>
  );
}

export function Welcome() {
  const t = useStrings().onboarding;
  const navigation = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const available = useScreenHeight() - insets.top - insets.bottom;
  const copy = useEntrance(0, 14, 1, 0.06, true, true);
  const padding = { paddingLeft: insets.left + 22, paddingRight: insets.right + 22 };
  return (
    <View layout={{ flex: 1, paddingTop: insets.top, paddingBottom: insets.bottom + 6 }} style={{ background: scheme.surface }}>
      <View layout={padding}><OnboardingHeader step={0} /></View>
      <ScrollView layout={{ flex: 1 }} contentInsetAdjustmentBehavior="never">
        <ScrollViewContent layout={{ gap: 20, paddingTop: 12, paddingBottom: 24 }}>
          <WelcomeNetwork height={Math.max(150, Math.min(420, available - 426))} />
          <View ref={copy} layout={{ ...padding, gap: 12 }}>
            <Text fontSize={available < 650 ? 36 : 46} fontWeight="bold" color={scheme.onSurface}>{t.welcomeQuestion}</Text>
            <Text fontSize={17} lineHeight={24} layout={{ maxWidth: 420 }} color={scheme.onSurfaceVariant}>{t.welcomeBody}</Text>
          </View>
        </ScrollViewContent>
      </ScrollView>
      <View layout={padding}>
        <OnboardingButton label={t.start} onPress={() => navigation.push('City', { onboarding: true })} />
        <OnboardingPrivacy />
      </View>
    </View>
  );
}

function PermissionRow({ title, detail, icon, granted, denied, busy, onPress }: {
  title: string; detail: string; icon: IconName; granted?: boolean; denied: boolean; busy: boolean; onPress: () => void;
}) {
  const t = useStrings().onboarding;
  const action = granted ? t.granted : denied ? t.openSettings : t.permEnable;
  const ink = granted ? scheme.onSuccessContainer : scheme.primary;
  const needsSettings = denied && !granted;
  const control = (
    <View layout={{ flexDirection: 'row', alignSelf: 'flex-start', alignItems: 'center', gap: 6, minHeight: 44,
      paddingHorizontal: granted ? 0 : 16 }} style={{ background: granted ? 'transparent' : scheme.primaryContainer, cornerRadius: shape.full }}>
      {granted && <Icon name="check" size={18} color={ink} />}
      <Text fontSize={14} fontWeight="semibold" layout={{ flexShrink: 1 }} color={granted ? ink : scheme.onPrimaryContainer}>{action}</Text>
    </View>
  );
  return (
    <Pressable label={[title, detail, action].join('. ')} selected={granted}
      disabled={granted || busy} onPress={onPress}
      layout={{ gap: 8, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16 }}
      style={{ background: granted ? scheme.successContainer : scheme.surfaceContainer, cornerRadius: 24 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Icon name={icon} color={ink} size={23} />
        <Text fontSize={17} fontWeight="bold" layout={{ flex: 1 }} color={granted ? ink : scheme.onSurface}>{title}</Text>
        {!needsSettings && control}
      </View>
      <Text fontSize={15} lineHeight={21} color={granted ? ink : scheme.onSurfaceVariant}>{detail}</Text>
      {needsSettings && <Text fontSize={13} lineHeight={18} color={scheme.error}>{t.permissionDenied}</Text>}
      {needsSettings && control}
    </Pressable>
  );
}

function TimetableProgress() {
  const s = useStrings();
  const t = s.onboarding;
  const city = s.city.gen(useActiveCityId());
  const status = useSyncExternalStore(subscribeDataStatus, getDataStatus);
  const ready = status.state === 'ready';
  const failed = status.state === 'error';
  const pct = status.state === 'downloading' || status.state === 'importing'
    ? Math.max(0, Math.min(100, Math.round(status.progress * 100))) : undefined;
  const label = status.state === 'downloading' ? t.bgDlDownloading(city, pct ?? 0)
    : status.state === 'importing' ? t.bgDlImporting(city, pct ?? 0)
      : ready ? t.bgDlReady(city) : failed ? t.bgDlError : t.bgDlPending(city);
  return (
    <View layout={{ paddingHorizontal: 16, paddingVertical: 14, gap: 10 }}
      style={{ background: ready ? scheme.successContainer : scheme.surfaceContainerHigh, cornerRadius: 22 }}>
      <View layout={{ minHeight: 28, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: ready ? scheme.successContainer : scheme.surface, cornerRadius: 18 }}>
          <Icon name={ready ? 'check' : failed ? 'error-outline' : 'download'} size={20}
            color={ready ? scheme.onSuccessContainer : failed ? scheme.error : scheme.primary} />
        </View>
        <Text fontSize={14} fontWeight="medium" layout={{ flex: 1 }} color={ready ? scheme.onSuccessContainer : scheme.onSurface}>{label}</Text>
        {failed && <IconButton icon="refresh" label={s.common.retry}
          onPress={() => { void ensureActiveCityTimetable({ checkUpdates: true }); }} />}
      </View>
      {status.state === 'empty' && <KineticRail active />}
      {pct !== undefined && <View layout={{ height: 4 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: 2 }}>
        <View layout={{ height: 4, width: `${pct}%` }} style={{ background: scheme.primary, cornerRadius: 2 }} />
      </View>}
    </View>
  );
}

export function OnboardingPermissions() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const stage = useEntrance(0, 14, 1, 0.04, true, true);
  const [location, setLocation] = useState<boolean>();
  const [notifications, setNotifications] = useState<boolean>();
  const [denied, setDenied] = useState({ location: false, notifications: false });
  const [requested, setRequested] = useState(false);
  const [finishing, setFinishing] = useState(false);

  useFocusEffect(useCallback(() => {
    let active = true;
    const refresh = () => {
      void Promise.all([getForegroundPermissionsAsync(), hasNotificationPermission()]).then(([position, alerts]) => {
        if (active) {
          setLocation(position.granted);
          setNotifications(alerts);
        }
      }).catch(() => undefined);
    };
    refresh();
    const listener = AppState.addEventListener('change', (state) => { if (state === 'active') refresh(); });
    return () => { active = false; listener.remove(); };
  }, []));

  async function request(kind: keyof typeof denied) {
    if (denied[kind]) { await Linking.openSettings(); return; }
    setRequested(true);
    try {
      const granted = kind === 'location' ? (await requestForegroundPermissionsAsync()).granted
        : await ensureNotificationPermission();
      if (kind === 'location') setLocation(granted);
      else setNotifications(granted);
      setDenied((prev) => ({ ...prev, [kind]: !granted }));
      haptic(granted ? 'success' : 'warning');
    } catch {
      haptic('warning');
    } finally { setRequested(false); }
  }

  return (
    <View layout={{ flex: 1, paddingTop: insets.top }} style={{ background: scheme.surface }}>
      <View layout={{ paddingLeft: insets.left + 20, paddingRight: insets.right + 20 }}><OnboardingHeader step={2} /></View>
      <View ref={stage} layout={{ flex: 1 }}>
        <Page horizontal={20} gap={12} top={14} bottom={12}>
          <TimetableProgress />
          <Text fontSize={32} lineHeight={38} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.travelAssist}</Text>
          <Text fontSize={15} lineHeight={22} layout={{ marginTop: -4, marginBottom: 10 }} color={scheme.onSurfaceVariant}>{s.onboarding.optionalPermissions}</Text>
          <PermissionRow icon="my-location" title={s.onboarding.locTitle}
            detail={s.onboarding.locShortBody} granted={location}
            denied={denied.location} busy={requested} onPress={() => { void request('location'); }} />
          <PermissionRow icon="notifications" title={s.onboarding.notifTitle}
            detail={s.onboarding.notifShortBody} granted={notifications}
            denied={denied.notifications} busy={requested} onPress={() => { void request('notifications'); }} />
          <Text fontSize={13} lineHeight={19} layout={{ marginTop: 8, marginHorizontal: 4 }}
            color={scheme.onSurfaceVariant}>
            {Platform.OS === 'ios' ? s.onboarding.locDisclosureIos : s.onboarding.locDisclosure}
          </Text>
          <OnboardingPrivacy />
        </Page>
      </View>
      <View layout={{ paddingLeft: insets.left + 20, paddingRight: insets.right + 20, paddingTop: 10, gap: 10, paddingBottom: insets.bottom + 14 }}>
        <OnboardingButton label={s.onboarding.startUsing} disabled={finishing} onPress={() => {
          setFinishing(true);
          void setOnboardingSeen().then(() => nav.reset({ index: 0, routes: [{ name: 'Planner' }] }))
            .catch(() => setFinishing(false));
        }} />
      </View>
    </View>
  );
}

type CityRows = { city: { id: CityId; name: string; feeds: string; first: boolean; last: boolean }; popular: readonly CityId[] };

export function CityPicker() {
  const { params } = useKilometrRoute<'City'>();
  const nav = useKilometrNavigation();
  const s = useStrings();
  const active = useActiveCityId();
  const keyboardInset = useKeyboardInset();
  const insets = useSafeAreaInsets();
  const height = useScreenHeight();
  const compact = keyboardInset > 0 || height - insets.top - insets.bottom < 500;
  const stage = useEntrance(0, 12, 1, 0.04, params.onboarding, true);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [picked, setPicked] = useState<CityId | null>(params.onboarding ? null : active);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [gps, setGps] = useState<'idle' | 'locating' | 'denied' | 'missing'>('idle');
  const [rows] = useState(() => new ListDataSource<CityRows>());

  const gpsRequest = useRef(0);

  useFocusEffect(useCallback(() => () => { gpsRequest.current++; }, []));

  function cancelGps() {
    gpsRequest.current++;
    setGps('idle');
  }

  function selectCity(id: CityId) {
    cancelGps();
    setPicked(id);
    void Keyboard.dismiss();
  }

  function updateQuery(text: string) {
    cancelGps();
    setQuery(text);
    if (params.onboarding) setPicked(null);
  }

  const search = query.trim();
  const entries = useMemo(() => filterCityEntries(getCityEntries(s), search, [active]), [active, s, search]);
  const showPopular = params.onboarding && !search;
  useEffect(() => {
    const cityRows = entries
      .filter(({ city }) => !showPopular || !POPULAR_CITY_IDS.includes(city.id))
      .map(({ city, name, feeds, nameNorm }, index, list) => ({
        type: 'city' as const, key: city.id, data: {
          id: city.id, name, feeds: search && !nameNorm.startsWith(search.toLowerCase()) ? feeds
            : params.onboarding ? s.city.operator(city.id) : '',
          first: index === 0, last: index === list.length - 1,
        },
      }));
    rows.replaceData(showPopular ? [{ type: 'popular', key: 'popular', data: POPULAR_CITY_IDS }, ...cityRows] : cityRows);
  }, [entries, rows, search, showPopular, params.onboarding, s]);

  const locateButton = (
    <Pressable label={s.onboarding.detectGpsAction} disabled={gps === 'locating'} onPress={() => { void locateCity(); }}
      layout={{ flexDirection: 'row', minHeight: 48, alignItems: 'center', gap: 10, paddingHorizontal: 12 }}>
      <Icon name="my-location" size={20} color={scheme.primary} />
      <Text fontSize={15} fontWeight="semibold" layout={{ flexShrink: 1 }} color={scheme.primary}>
        {gps === 'locating' ? s.onboarding.detectGpsLocating
          : params.onboarding ? s.onboarding.detectGpsAction : s.onboarding.detectGpsShort}
      </Text>
    </Pressable>
  );

  const renderers: ListRenderers<CityRows> = {
    popular: ({ item }) => (
      <View layout={{ gap: 10, paddingBottom: 8, paddingTop: 4 }}>
        <View layout={{ paddingHorizontal: 4, paddingVertical: 6, overflow: 'hidden' }}
          style={{ background: scheme.surfaceContainer, cornerRadius: 20 }}>
          {locateButton}
          {gps === 'locating' && <KineticRail active />}
        </View>
        <Text fontSize={16} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.cityPopularSection}</Text>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {item.data.map((id) => {
            const selected = picked === id;
            const name = s.city.name(id);
            return (
              <Pressable key={id} label={s.onboarding.cityPickA11y(name)} selected={selected} onPress={() => selectCity(id)}
                layout={{ width: '48%', flexGrow: 1, minHeight: 56, paddingHorizontal: 12, paddingVertical: 10,
                  gap: 6, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1.5 }}
                style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: 16,
                  borderColor: selected ? scheme.primary : 'transparent' }}>
                <View layout={{ flex: 1, gap: 3 }}>
                  <Text fontSize={15} fontWeight={selected ? 'bold' : 'semibold'}
                    color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>{name}</Text>
                  <Text fontSize={12} color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                    {s.city.operator(id)}
                  </Text>
                </View>
                <View layout={{ width: 18, height: 18, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: selected ? scheme.primary : 'transparent', borderColor: selected ? scheme.primary : scheme.outline,
                    cornerRadius: shape.full }}>
                  {selected && <Icon name="check" size={13} color={scheme.onPrimary} />}
                </View>
              </Pressable>
            );
          })}
        </View>
        <Text layout={{ marginTop: 16 }} fontSize={16} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.cityAllSection}</Text>
      </View>
    ),
    city: ({ item }) => {
      const { id, name, feeds, first, last } = item.data;
      const selected = picked === id;
      return (
        <Pressable label={s.onboarding.cityPickA11y(name)} selected={selected} onPress={() => selectCity(id)}
          layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 52, gap: 12, paddingHorizontal: 16, paddingVertical: 10, marginBottom: last ? 0 : 0.5 }}
          style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainerLow, cornerRadius: 20,
            maskedCorners: first && last ? undefined : first ? ['topLeft', 'topRight'] : last ? ['bottomLeft', 'bottomRight'] : [] }}>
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
    cancelGps();
    setBusy(true);
    void choose(picked).catch(() => undefined).finally(() => setBusy(false));
  }

  async function locateCity() {
    const request = ++gpsRequest.current;
    setGps('locating');
    try {
      const permission = await requestForegroundPermissionsAsync();
      if (request !== gpsRequest.current) return;
      if (!permission.granted) {
        setGps('denied');
        return;
      }
      const { coords } = await getCurrentPositionAsync();
      if (request !== gpsRequest.current) return;
      const city = suggestCityForCoords(coords.latitude, coords.longitude);
      if (city) selectCity(city.id);
      else setGps('missing');
    } catch {
      if (request === gpsRequest.current) setGps('missing');
    }
  }

  return (
    <View layout={{
      flex: 1, paddingTop: params.onboarding ? insets.top : 8, paddingLeft: insets.left + 20,
      paddingRight: insets.right + 20, paddingBottom: insets.bottom + keyboardInset + 14, gap: 4,
    }} style={{ background: scheme.surface }}>
      {params.onboarding && !keyboardInset && <OnboardingHeader step={1} />}
      <View ref={stage} layout={{ flex: 1, gap: 8 }}>
        {params.onboarding && !compact && (
          <View layout={{ gap: 6, marginTop: 10, marginBottom: 12 }}>
            <Text fontSize={32} lineHeight={38} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.cityTitle}</Text>
            <Text fontSize={15} lineHeight={21} color={scheme.onSurfaceVariant}>{s.onboarding.citySubtitleAuto}</Text>
          </View>
        )}
        <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 56, gap: 10, paddingLeft: 16, paddingRight: 5, borderWidth: keyboardInset ? 1.5 : 0 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.primary, cornerRadius: shape.full }}>
          <Icon name="search" size={21} color={scheme.onSurfaceVariant} />
          <TextInput ref={input} placeholder={s.onboarding.citySearchPlaceholder} onTextChanged={({ text }) => updateQuery(text)}
            layout={{ flex: 1, minHeight: 48 }} />
          {query ? <IconButton icon="close" label={s.onboarding.cityClearSearchA11y} onPress={() => {
            input.current?.setText(''); updateQuery(''); input.current?.focus();
          }} /> : !params.onboarding && locateButton}
        </View>
        {(gps === 'denied' || gps === 'missing') && <Text fontSize={13} color={scheme.onSurfaceVariant}>
          {gps === 'denied' ? s.onboarding.cityNoGps : s.onboarding.cityNoMatch}
        </Text>}
        {entries.length === 0 && <View layout={{ alignItems: 'center', paddingVertical: 24, gap: 12 }}>
          <Icon name="search" size={30} color={scheme.onSurfaceVariant} />
          <Text fontSize={16} textAlign="center" color={scheme.onSurfaceVariant}>{s.onboarding.cityNoSearchMatch(search)}</Text>
        </View>}
        <List layout={{ flex: 1 }} dataSource={rows} renderers={renderers} estimatedItemSize={52} />
      </View>
      {params.onboarding ? (
        <OnboardingButton label={picked ? s.onboarding.cityNextWith(s.city.name(picked)) : s.onboarding.next}
          disabled={!picked || busy} onPress={confirm} />
      ) : picked && (
        <View layout={{ gap: 4 }}>
          <CityTimetableDownload key={picked} cityId={picked} />
          <Action title={s.settings.citySwitchAction(s.city.name(picked))} selected disabled={busy} onPress={confirm} />
        </View>
      )}
    </View>
  );
}
