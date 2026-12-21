import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from 'react';
import { Image, Keyboard, List, ListDataSource, Text, TextInput, View, useKeyboardInset, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { suggestCityForCoords, type CityId } from '../../src/cities';
import { useActiveCityId, setActiveCityId } from '../../src/services/cityStore';
import { ensureActiveCityTimetable, getDataStatus, subscribeDataStatus } from '../../src/services/dataManager';
import { setOnboardingSeen } from '../../src/services/onboarding';
import { filterCityEntries, getCityEntries, POPULAR_CITY_IDS } from '../../src/services/citySearch';
import { ensureNotificationPermission, hasNotificationPermission } from '../../src/services/notifications/permissions';
import { scheme } from '../../src/theme/scheme';
import { defaultScheme, shape, type } from '../../src/theme/material';
import { Action, IconButton, Page, Pressable } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { getCurrentPositionAsync, getForegroundPermissionsAsync, requestForegroundPermissionsAsync } from './platform/location';
import { AppState, Linking, Platform } from './platform/runtime';
import { useFocusEffect } from './platform/focus';
import { Icon, type IconName } from './icons';
import { CityTimetableDownload } from './CityTimetableDownload';
import { haptic, useEntrance, WelcomeLogo } from './Motion';
import routeArrow from './assets/route-arrow.svg';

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
      layout={{ minHeight: 44, alignItems: branded ? 'center' : 'flex-start', justifyContent: 'center' }}>
      <Text fontSize={type.labelMedium.fontSize} color={(branded ? defaultScheme : scheme).onSurfaceVariant}>{label}</Text>
    </Pressable>
  );
}

export function Welcome() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const copy = useEntrance(0, 18);
  return (
    <View layout={{ flex: 1, paddingTop: insets.top, paddingBottom: insets.bottom + 14,
      paddingHorizontal: 20, gap: 10 }} style={{ background: defaultScheme.surface }}>
      <OnboardingProgress step={0} branded />
      <View layout={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 28, paddingBottom: 10 }}>
        <View layout={{ width: 132, height: 132, alignItems: 'center', justifyContent: 'center', borderWidth: 0.5 }}
          style={{ background: defaultScheme.surfaceContainerLow, cornerRadius: 36, borderColor: defaultScheme.outlineVariant }}>
          <WelcomeLogo />
        </View>
        <View ref={copy} layout={{ alignItems: 'center', gap: 6 }}>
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

function PermissionRow({ title, detail, icon, granted, denied, busy, onPress }: {
  title: string; detail: string; icon: IconName; granted?: boolean; denied: boolean; busy: boolean; onPress: () => void;
}) {
  const t = useStrings().onboarding;
  const action = denied ? t.openSettings : t.permEnable;
  return (
    <Pressable label={[title, detail, granted ? '' : action].join('. ')} selected={granted}
      disabled={granted || busy} onPress={onPress}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 14, padding: 17, minHeight: 92 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: 22 }}>
      <View layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: granted ? scheme.successContainer : scheme.surfaceContainerHigh, cornerRadius: 14 }}>
        <Icon name={granted ? 'check' : icon} color={granted ? scheme.onSuccessContainer : scheme.primary} />
      </View>
      <View layout={{ flex: 1, gap: 3 }}>
        <Text fontSize={16} lineHeight={20} fontWeight="bold" color={scheme.onSurface}>{title}</Text>
        <Text fontSize={13.5} lineHeight={18} color={scheme.onSurfaceVariant}>{detail}</Text>
        {denied && !granted && <Text fontSize={12} color={scheme.error}>{t.permissionDenied}</Text>}
      </View>
      <View layout={{ paddingHorizontal: 14, minHeight: 36, justifyContent: 'center', maxWidth: '36%' }}
        style={{ background: granted ? scheme.successContainer : scheme.primaryContainer, cornerRadius: shape.full }}>
        {granted ? <Icon name="check" size={16} color={scheme.onSuccessContainer} />
          : <Text fontSize={13} fontWeight="bold" textAlign="center" color={scheme.onPrimaryContainer}>{action}</Text>}
      </View>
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
    <View layout={{ paddingHorizontal: 12, paddingVertical: 9, gap: 5 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: 16 }}>
      <View layout={{ minHeight: 28, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ width: 26, height: 26, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: ready ? scheme.successContainer : scheme.surfaceContainerHigh, cornerRadius: 13 }}>
          <Icon name={ready ? 'check' : failed ? 'error-outline' : 'download'} size={15}
            color={ready ? scheme.onSuccessContainer : failed ? scheme.error : scheme.primary} />
        </View>
        <Text fontSize={12.5} fontWeight="semibold" layout={{ flex: 1 }} color={scheme.onSurface}>{label}</Text>
        {failed && <IconButton icon="refresh" label={s.common.retry}
          onPress={() => { void ensureActiveCityTimetable({ checkUpdates: true }); }} />}
      </View>
      {pct !== undefined && <View layout={{ height: 4 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: 2 }}>
        <View layout={{ height: 4, width: `${Math.max(6, pct)}%` }} style={{ background: scheme.primary, cornerRadius: 2 }} />
      </View>}
    </View>
  );
}

export function OnboardingPermissions() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const stage = useEntrance(24, 0, 0.99);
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
    } finally { setRequested(false); }
  }

  return (
    <View layout={{ flex: 1, paddingTop: insets.top }} style={{ background: scheme.surface }}>
      <View layout={{ marginHorizontal: 16 }}><OnboardingProgress step={2} /></View>
      <View ref={stage} layout={{ flex: 1 }}>
        <Page horizontal={20} gap={10} top={4}>
          <Text fontSize={28} lineHeight={34} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.permTitle}</Text>
          <Text fontSize={15} lineHeight={22} layout={{ marginTop: -4, marginBottom: 10 }} color={scheme.onSurfaceVariant}>{s.onboarding.permSub}</Text>
          <PermissionRow icon="my-location" title={s.onboarding.locTitle}
            detail={location ? s.onboarding.locOn : s.onboarding.locShortBody} granted={location}
            denied={denied.location} busy={requested} onPress={() => { void request('location'); }} />
          <PermissionRow icon="notifications" title={s.onboarding.notifTitle}
            detail={notifications ? s.onboarding.notifOn : s.onboarding.notifShortBody} granted={notifications}
            denied={denied.notifications} busy={requested} onPress={() => { void request('notifications'); }} />
          <Text fontSize={12.5} lineHeight={17} layout={{ marginTop: 8, marginHorizontal: 4 }}
            color={scheme.onSurfaceVariant}>
            {Platform.OS === 'ios' ? s.onboarding.locDisclosureIos : s.onboarding.locDisclosure}
          </Text>
          <OnboardingPrivacy />
        </Page>
      </View>
      <View layout={{ paddingHorizontal: 20, paddingTop: 10, gap: 10, paddingBottom: insets.bottom + 14 }}>
        <TimetableProgress />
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
  const stage = useEntrance(params.onboarding ? 24 : 0, 0, params.onboarding ? 0.99 : 1);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [picked, setPicked] = useState<CityId | null>(params.onboarding ? null : active);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [gps, setGps] = useState<'idle' | 'locating' | 'denied' | 'missing'>('idle');
  const [rows] = useState(() => new ListDataSource<CityRows>());

  function selectCity(id: CityId) {
    setPicked(id);
    void Keyboard.dismiss();
    if (params.onboarding) {
      void setActiveCityId(id).then(() => ensureActiveCityTimetable({ checkUpdates: true })).catch(() => undefined);
    }
  }

  const search = query.trim();
  const entries = useMemo(() => filterCityEntries(getCityEntries(s), search, [active]), [active, s, search]);
  const showPopular = params.onboarding && !search;
  useEffect(() => {
    const cityRows = entries
      .filter(({ city }) => !showPopular || !POPULAR_CITY_IDS.includes(city.id))
      .map(({ city, name, feeds, nameNorm }, index, list) => ({
        type: 'city' as const, key: city.id, data: {
          id: city.id, name, feeds: search && !nameNorm.startsWith(search.toLowerCase()) ? feeds : '',
          first: index === 0, last: index === list.length - 1,
        },
      }));
    rows.replaceData(showPopular ? [{ type: 'popular', key: 'popular', data: POPULAR_CITY_IDS }, ...cityRows] : cityRows);
  }, [entries, rows, search, showPopular]);

  const renderers: ListRenderers<CityRows> = {
    popular: ({ item }) => (
      <View layout={{ gap: 10, paddingBottom: 8, paddingTop: 4 }}>
        <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.onboarding.cityPopularSection}</Text>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {item.data.map((id) => {
            const selected = picked === id;
            const name = s.city.name(id);
            return (
              <Pressable key={id} label={s.onboarding.cityPickA11y(name)} selected={selected} onPress={() => selectCity(id)}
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
        <Text layout={{ marginTop: 14 }} fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.onboarding.cityAllSection}</Text>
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
      if (city) selectCity(city.id);
      setGps(city ? 'idle' : 'missing');
    } catch {
      setGps('missing');
    }
  }

  return (
    <View layout={{
      flex: 1, paddingTop: params.onboarding ? insets.top : 8, paddingLeft: insets.left + 20,
      paddingRight: insets.right + 20, paddingBottom: insets.bottom + keyboardInset + 14, gap: 4,
    }} style={{ background: scheme.surface }}>
      {params.onboarding && <OnboardingProgress step={1} />}
      <View ref={stage} layout={{ flex: 1, gap: 10 }}>
        {params.onboarding && <Text fontSize={28} lineHeight={34} fontWeight="bold" layout={{ marginBottom: 4 }}
          color={scheme.onSurface}>{s.onboarding.cityTitle}</Text>}
        <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 54, gap: 10, paddingLeft: 16, paddingRight: 5 }}
          style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
          <Icon name="search" size={18} />
          <TextInput ref={input} placeholder={s.onboarding.citySearchPlaceholder} onTextChanged={({ text }) => setQuery(text)}
            layout={{ flex: 1, minHeight: 48 }} />
          {query ? <IconButton icon="close" label={s.search.clearA11y} onPress={() => {
            input.current?.setText(''); setQuery(''); input.current?.focus();
          }} /> : <Pressable label={s.onboarding.detectGpsAction} disabled={gps === 'locating'} onPress={() => { void locateCity(); }}
            layout={{ flexDirection: 'row', minHeight: 44, alignItems: 'center', gap: 6, paddingHorizontal: 14 }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
            <Icon name="my-location" size={15} color={scheme.onPrimaryContainer} />
            <Text fontSize={13} fontWeight="bold" color={scheme.onPrimaryContainer}>
              {gps === 'locating' ? s.onboarding.detectGpsLocating : s.onboarding.detectGpsShort}
            </Text>
          </Pressable>}
        </View>
        {(gps === 'denied' || gps === 'missing') && <Text fontSize={13} color={scheme.onSurfaceVariant}>
          {gps === 'denied' ? s.onboarding.cityNoGps : s.onboarding.cityNoMatch}
        </Text>}
        {entries.length === 0 && <Text fontSize={14} color={scheme.onSurfaceVariant}>{s.onboarding.cityNoSearchMatch(search)}</Text>}
        <List layout={{ flex: 1 }} dataSource={rows} renderers={renderers} estimatedItemSize={52} />
      </View>
      {params.onboarding ? (
        <OnboardingButton label={picked ? s.onboarding.cityNextWith(s.city.name(picked)) : s.onboarding.cityPickPrompt}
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
