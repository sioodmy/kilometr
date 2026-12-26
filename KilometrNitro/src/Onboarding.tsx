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
import { haptic, KineticRail, StepSegment, useEntrance, useSpringPop, WelcomeLogo } from './Motion';
import { WelcomeTrain } from './WelcomeTrain';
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
    <View layout={{ height: 60, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      {step === 0 ? <WelcomeLogo /> : <IconButton icon="chevron-left" label={t.backA11y} onPress={nav.goBack} />}
      <Text fontSize={20} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{t.brand}</Text>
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
  const pop = useSpringPop(disabled ? '' : label, 0.96);
  return (
    <View ref={pop}
      style={{
        background: disabled ? scheme.surfaceContainerHigh : scheme.primary,
        cornerRadius: 30,
        cornerCurve: 'continuous',
        boxShadow: disabled ? undefined : [{ offsetX: 0, offsetY: 4, blurRadius: 16, color: `${scheme.primary}38` }],
      }}>
      <Pressable label={label} onPress={onPress} disabled={disabled} haptic="confirm"
        layout={{
          minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 12,
          paddingLeft: 24, paddingRight: 11, paddingVertical: 10,
        }}
        style={{
          cornerRadius: 30,
          cornerCurve: 'continuous',
        }}>
        <Text fontSize={17} fontWeight="bold" layout={{ flex: 1 }}
          color={disabled ? scheme.onSurfaceVariant : scheme.onPrimary}>{label}</Text>
        <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
          style={{
            background: disabled ? 'transparent' : `${scheme.onPrimary}1E`,
            cornerRadius: shape.full,
            opacity: disabled ? 0.35 : 1,
          }}>
          <Image image={routeArrow} layout={{ width: 20, height: 15 }}
            style={{ tintColor: disabled ? scheme.onSurfaceVariant : scheme.onPrimary }} />
        </View>
      </Pressable>
    </View>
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
  const compact = available > 0 && available < 600;
  const heroHeight = Math.max(200, Math.min(410, Math.round(available * 0.46)));

  const headlineRef = useEntrance(0, 20, 1, 0.08, true, true);
  const bodyRef = useEntrance(0, 15, 1, 0.16, true, true);
  const ctaRef = useEntrance(0, 16, 0.96, 0.24, true, true);
  const privacyRef = useEntrance(0, 8, 1, 0.30, true, true);

  const sidePad = { paddingLeft: insets.left + 20, paddingRight: insets.right + 20 };
  const copyBlock = (
    <View layout={{ paddingLeft: insets.left + 22, paddingRight: insets.right + 22, gap: 12, paddingBottom: 24 }}>
      <View ref={headlineRef}>
        <Text fontSize={compact ? 36 : 44} lineHeight={compact ? 40 : 48} fontWeight="bold" color={scheme.onSurface}>
          {t.welcomeQuestion}
        </Text>
      </View>
      <View ref={bodyRef}>
        <Text fontSize={16.5} lineHeight={24} layout={{ maxWidth: 380 }} color={scheme.onSurfaceVariant}>
          {t.welcomeBody}
        </Text>
      </View>
    </View>
  );

  return (
    <View layout={{ flex: 1, paddingTop: insets.top, paddingBottom: insets.bottom + 8 }} style={{ background: scheme.surface }}>
      <View layout={sidePad}><OnboardingHeader step={0} /></View>
      {compact ? (
        <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false} contentInsetAdjustmentBehavior="never">
          <ScrollViewContent layout={{ gap: 16, paddingTop: 8, paddingBottom: 12 }}>
            <WelcomeTrain height={heroHeight} />
            {copyBlock}
          </ScrollViewContent>
        </ScrollView>
      ) : (
        <View layout={{ flex: 1, justifyContent: 'space-between' }}>
          <View layout={{ flex: 1, justifyContent: 'center' }}>
            <WelcomeTrain height={heroHeight} />
          </View>
          {copyBlock}
        </View>
      )}
      <View layout={{ ...sidePad, gap: 4 }}>
        <View ref={ctaRef}>
          <OnboardingButton label={t.start} onPress={() => navigation.push('City', { onboarding: true })} />
        </View>
        <View ref={privacyRef}>
          <OnboardingPrivacy />
        </View>
      </View>
    </View>
  );
}

function PermissionRow({ title, detail, icon, granted, denied, busy, delay, onPress }: {
  title: string; detail: string; icon: IconName; granted?: boolean; denied: boolean; busy: boolean; delay: number; onPress: () => void;
}) {
  const t = useStrings().onboarding;
  const enterRef = useEntrance(0, 18, 1, delay, true, true);
  const badgePop = useSpringPop(granted ? 'granted' : '', 0.72);
  const action = granted ? t.granted : denied ? t.openSettings : t.permEnable;
  const ink = granted ? scheme.onSuccessContainer : scheme.onPrimaryContainer;
  const needsSettings = denied && !granted;
  const control = (
    <View ref={badgePop}
      layout={{
        flexDirection: 'row', alignSelf: 'flex-start', alignItems: 'center', gap: 5,
        minHeight: 38, paddingHorizontal: granted ? 12 : 16, borderWidth: granted ? 0 : 1,
      }}
      style={{
        background: granted ? `${scheme.onSuccessContainer}1A` : scheme.primaryContainer,
        borderColor: `${scheme.primary}44`,
        cornerRadius: shape.full,
        cornerCurve: 'continuous',
      }}>
      {granted && <Icon name="check" size={16} color={ink} />}
      <Text fontSize={13.5} fontWeight="bold" layout={{ flexShrink: 1 }} color={ink}>{action}</Text>
    </View>
  );

  return (
    <View ref={enterRef}>
      <Pressable label={[title, detail, action].join('. ')} selected={granted}
        disabled={granted || busy} onPress={onPress} haptic="light"
        layout={{ gap: 10, paddingHorizontal: 16, paddingVertical: 16, borderWidth: 1 }}
        style={{
          background: granted ? scheme.successContainer : scheme.surfaceContainer,
          borderColor: granted ? `${scheme.success}55` : `${scheme.outlineVariant}55`,
          cornerRadius: 24,
          cornerCurve: 'continuous',
        }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
          <View layout={{ width: 46, height: 46, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
            style={{
              background: granted ? `${scheme.onSuccessContainer}1A` : scheme.primaryContainer,
              cornerRadius: 15,
              cornerCurve: 'continuous',
            }}>
            <Icon name={granted ? 'check' : icon} color={ink} size={22} />
          </View>
          <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text fontSize={16.5} fontWeight="bold" color={granted ? ink : scheme.onSurface}>{title}</Text>
            <Text fontSize={14} lineHeight={19.5} color={granted ? ink : scheme.onSurfaceVariant}>{detail}</Text>
          </View>
          {!needsSettings && control}
        </View>
        {needsSettings && (
          <View layout={{ gap: 8, paddingLeft: 60 }}>
            <Text fontSize={13} lineHeight={18} color={scheme.error}>{t.permissionDenied}</Text>
            {control}
          </View>
        )}
      </Pressable>
    </View>
  );
}

function TimetableProgress() {
  const s = useStrings();
  const t = s.onboarding;
  const city = s.city.gen(useActiveCityId());
  const status = useSyncExternalStore(subscribeDataStatus, getDataStatus);
  const enterRef = useEntrance(0, 14, 1, 0.03, true, true);
  const ready = status.state === 'ready';
  const failed = status.state === 'error';
  const iconPop = useSpringPop(ready ? 'ready' : '', 0.72);
  const pct = status.state === 'downloading' || status.state === 'importing'
    ? Math.max(0, Math.min(100, Math.round(status.progress * 100))) : undefined;
  const label = status.state === 'downloading' ? t.bgDlDownloading(city, pct ?? 0)
    : status.state === 'importing' ? t.bgDlImporting(city, pct ?? 0)
      : ready ? t.bgDlReady(city) : failed ? t.bgDlError : t.bgDlPending(city);

  return (
    <View ref={enterRef} layout={{ paddingHorizontal: 16, paddingVertical: 14, gap: 11, borderWidth: 1 }}
      style={{
        background: ready ? scheme.successContainer : scheme.surfaceContainerLow,
        borderColor: ready ? `${scheme.success}55` : `${scheme.outlineVariant}55`,
        cornerRadius: 22,
        cornerCurve: 'continuous',
      }}>
      <View layout={{ minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View ref={iconPop} layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{
            background: ready ? `${scheme.onSuccessContainer}1A` : scheme.surfaceContainerHigh,
            cornerRadius: shape.full,
          }}>
          <Icon name={ready ? 'check' : failed ? 'error-outline' : 'download'} size={19}
            color={ready ? scheme.onSuccessContainer : failed ? scheme.error : scheme.primary} />
        </View>
        <Text fontSize={14.5} fontWeight="semibold" layout={{ flex: 1 }}
          color={ready ? scheme.onSuccessContainer : scheme.onSurface}>{label}</Text>
        {failed && <IconButton icon="refresh" label={s.common.retry}
          onPress={() => { void ensureActiveCityTimetable({ checkUpdates: true }); }} />}
      </View>
      {status.state === 'empty' && <KineticRail active />}
      {pct !== undefined && (
        <View layout={{ height: 6, overflow: 'hidden' }}
          style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
          <View layout={{ height: 6, width: `${Math.max(4, pct)}%` }}
            style={{ background: scheme.primary, cornerRadius: shape.full }} />
        </View>
      )}
    </View>
  );
}

export function OnboardingPermissions() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const headerCopyRef = useEntrance(0, 16, 1, 0.08, true, true);
  const footerCopyRef = useEntrance(0, 12, 1, 0.26, true, true);
  const ctaRef = useEntrance(0, 16, 0.97, 0.20, true, true);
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
      <View layout={{ flex: 1 }}>
        <Page horizontal={20} gap={14} top={10} bottom={12} showsVerticalScrollIndicator={false}>
          <TimetableProgress />
          <View ref={headerCopyRef} layout={{ gap: 6, marginTop: 8, marginBottom: 4 }}>
            <Text fontSize={34} lineHeight={40} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.travelAssist}</Text>
            <Text fontSize={15.5} lineHeight={22} color={scheme.onSurfaceVariant}>{s.onboarding.optionalPermissions}</Text>
          </View>
          <PermissionRow icon="my-location" title={s.onboarding.locTitle}
            detail={s.onboarding.locShortBody} granted={location} delay={0.14}
            denied={denied.location} busy={requested} onPress={() => { void request('location'); }} />
          <PermissionRow icon="notifications" title={s.onboarding.notifTitle}
            detail={s.onboarding.notifShortBody} granted={notifications} delay={0.20}
            denied={denied.notifications} busy={requested} onPress={() => { void request('notifications'); }} />
          <View ref={footerCopyRef} layout={{ gap: 6, marginTop: 6 }}>
            <Text fontSize={13} lineHeight={19} layout={{ marginHorizontal: 4 }}
              color={scheme.onSurfaceVariant}>
              {Platform.OS === 'ios' ? s.onboarding.locDisclosureIos : s.onboarding.locDisclosure}
            </Text>
            <OnboardingPrivacy />
          </View>
        </Page>
      </View>
      <View ref={ctaRef} layout={{ paddingLeft: insets.left + 20, paddingRight: insets.right + 20, paddingTop: 10, paddingBottom: insets.bottom + 14 }}>
        <OnboardingButton label={s.onboarding.startUsing} disabled={finishing} onPress={() => {
          setFinishing(true);
          void setOnboardingSeen().then(() => nav.reset({ index: 0, routes: [{ name: 'Planner' }] }))
            .catch(() => setFinishing(false));
        }} />
      </View>
    </View>
  );
}

function PopularCityCard({ id, name, operator, selected, onSelect }: {
  id: CityId; name: string; operator: string; selected: boolean; onSelect: (id: CityId) => void;
}) {
  const s = useStrings();
  const checkPop = useSpringPop(selected ? id : '', 0.52);
  return (
    <Pressable label={s.onboarding.cityPickA11y(name)} selected={selected} haptic="selection"
      onPress={() => onSelect(id)}
      layout={{
        width: '48%', flexGrow: 1, minHeight: 62, paddingHorizontal: 14, paddingVertical: 12,
        gap: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1.5,
      }}
      style={{
        background: selected ? scheme.primaryContainer : scheme.surfaceContainer,
        cornerRadius: 20,
        cornerCurve: 'continuous',
        borderColor: selected ? scheme.primary : `${scheme.outlineVariant}44`,
      }}>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={15.5} fontWeight={selected ? 'bold' : 'semibold'} numberOfLines={1}
          color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>{name}</Text>
        <Text fontSize={12} numberOfLines={1}
          color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
          {operator}
        </Text>
      </View>
      <View ref={checkPop}
        layout={{ width: 22, height: 22, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' }}
        style={{
          background: selected ? scheme.primary : 'transparent',
          borderColor: selected ? scheme.primary : `${scheme.outline}AA`,
          cornerRadius: shape.full,
        }}>
        {selected && <Icon name="check" size={14} color={scheme.onPrimary} />}
      </View>
    </Pressable>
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
  const titleRef = useEntrance(0, 14, 1, 0.03, params.onboarding, true);
  const searchRef = useEntrance(0, 14, 1, 0.09, params.onboarding, true);
  const listRef = useEntrance(0, 16, 1, 0.14, params.onboarding, true);
  const ctaRef = useEntrance(0, 16, 0.98, 0.18, params.onboarding, true);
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

  const inlineLocateButton = (
    <Pressable label={s.onboarding.detectGpsAction} disabled={gps === 'locating'} onPress={() => { void locateCity(); }}
      layout={{ flexDirection: 'row', minHeight: 44, alignItems: 'center', gap: 6, paddingHorizontal: 12 }}>
      <Icon name="my-location" size={18} color={scheme.primary} />
      <Text fontSize={14} fontWeight="semibold" layout={{ flexShrink: 1 }} color={scheme.primary}>
        {gps === 'locating' ? s.onboarding.detectGpsLocating : s.onboarding.detectGpsShort}
      </Text>
    </Pressable>
  );

  const renderers: ListRenderers<CityRows> = {
    popular: ({ item }) => (
      <View layout={{ gap: 10, paddingBottom: 10, paddingTop: 4 }}>
        <View layout={{ overflow: 'hidden', borderWidth: 1 }}
          style={{
            background: scheme.surfaceContainer,
            borderColor: `${scheme.outlineVariant}66`,
            cornerRadius: 22,
            cornerCurve: 'continuous',
          }}>
          <Pressable label={s.onboarding.detectGpsAction} disabled={gps === 'locating'} haptic="light"
            onPress={() => { void locateCity(); }}
            layout={{ flexDirection: 'row', minHeight: 62, alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 11 }}>
            <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
              style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
              <Icon name="my-location" size={19} color={scheme.onPrimaryContainer} />
            </View>
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>
                {gps === 'locating' ? s.onboarding.detectGpsLocating : s.onboarding.detectGpsAction}
              </Text>
              <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>
                {s.onboarding.detectGpsHint}
              </Text>
            </View>
            <Icon name="chevron-right" size={19} color={scheme.primary} />
          </Pressable>
          {gps === 'locating' && <KineticRail active />}
        </View>

        <Text layout={{ marginTop: 8 }} fontSize={15.5} fontWeight="bold" color={scheme.onSurface}>
          {s.onboarding.cityPopularSection}
        </Text>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {item.data.map((id) => (
            <PopularCityCard key={id} id={id} name={s.city.name(id)} operator={s.city.operator(id)}
              selected={picked === id} onSelect={selectCity} />
          ))}
        </View>
        <Text layout={{ marginTop: 14 }} fontSize={15.5} fontWeight="bold" color={scheme.onSurface}>
          {s.onboarding.cityAllSection}
        </Text>
      </View>
    ),
    city: ({ item }) => {
      const { id, name, feeds, first, last } = item.data;
      const selected = picked === id;
      return (
        <Pressable label={s.onboarding.cityPickA11y(name)} selected={selected} haptic="selection" onPress={() => selectCity(id)}
          layout={{
            flexDirection: 'row', alignItems: 'center', minHeight: 56, gap: 12,
            paddingHorizontal: 16, paddingVertical: 11, marginBottom: last ? 14 : 1,
          }}
          style={{
            background: selected ? scheme.primaryContainer : scheme.surfaceContainerLow,
            cornerRadius: 20,
            cornerCurve: 'continuous',
            maskedCorners: first && last ? undefined : first ? ['topLeft', 'topRight'] : last ? ['bottomLeft', 'bottomRight'] : [],
          }}>
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={15.5} fontWeight={selected ? 'bold' : 'medium'}
              color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>{name}</Text>
            {feeds && <Text fontSize={type.bodySmall.fontSize}
              color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{feeds}</Text>}
          </View>
          {selected && <Icon name="check" size={17} color={scheme.onPrimaryContainer} />}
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
      if (city) {
        haptic('success');
        selectCity(city.id);
      } else {
        haptic('warning');
        setGps('missing');
      }
    } catch {
      if (request === gpsRequest.current) {
        haptic('warning');
        setGps('missing');
      }
    }
  }

  return (
    <View layout={{
      flex: 1, paddingTop: params.onboarding ? insets.top : 8, paddingLeft: insets.left + 20,
      paddingRight: insets.right + 20, paddingBottom: insets.bottom + keyboardInset + 14, gap: 4,
    }} style={{ background: scheme.surface }}>
      {params.onboarding && !keyboardInset && <OnboardingHeader step={1} />}
      <View layout={{ flex: 1, gap: 10 }}>
        {params.onboarding && !compact && (
          <View ref={titleRef} layout={{ gap: 6, marginTop: 8, marginBottom: 4 }}>
            <Text fontSize={34} lineHeight={40} fontWeight="bold" color={scheme.onSurface}>{s.onboarding.cityTitle}</Text>
            <Text fontSize={15.5} lineHeight={21} color={scheme.onSurfaceVariant}>{s.onboarding.citySubtitleAuto}</Text>
          </View>
        )}
        <View ref={searchRef}
          layout={{
            flexDirection: 'row', alignItems: 'center', minHeight: 54, gap: 10,
            paddingLeft: 16, paddingRight: 6, borderWidth: keyboardInset ? 1.5 : 1,
          }}
          style={{
            background: scheme.surfaceContainerLow,
            borderColor: keyboardInset ? scheme.primary : `${scheme.outlineVariant}66`,
            cornerRadius: shape.full,
            cornerCurve: 'continuous',
          }}>
          <Icon name="search" size={20} color={keyboardInset ? scheme.primary : scheme.onSurfaceVariant} />
          <TextInput ref={input} placeholder={s.onboarding.citySearchPlaceholder} onTextChanged={({ text }) => updateQuery(text)}
            layout={{ flex: 1, minHeight: 46 }} />
          {query ? <IconButton icon="close" label={s.onboarding.cityClearSearchA11y} onPress={() => {
            input.current?.setText(''); updateQuery(''); input.current?.focus();
          }} /> : !params.onboarding && inlineLocateButton}
        </View>
        {(gps === 'denied' || gps === 'missing') && <Text fontSize={13} color={scheme.onSurfaceVariant}>
          {gps === 'denied' ? s.onboarding.cityNoGps : s.onboarding.cityNoMatch}
        </Text>}
        {entries.length === 0 && <View layout={{ alignItems: 'center', paddingVertical: 24, gap: 12 }}>
          <Icon name="search" size={30} color={scheme.onSurfaceVariant} />
          <Text fontSize={16} textAlign="center" color={scheme.onSurfaceVariant}>{s.onboarding.cityNoSearchMatch(search)}</Text>
        </View>}
        <View ref={listRef} layout={{ flex: 1 }}>
          <List layout={{ flex: 1 }} dataSource={rows} renderers={renderers} estimatedItemSize={56} />
          <View layout={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 28 }}
            style={{
              background: {
                type: 'linear-gradient',
                colors: ['#00000000', scheme.surface],
                start: { x: 0.5, y: 0 },
                end: { x: 0.5, y: 1 },
              },
            }} />
        </View>
      </View>
      {params.onboarding ? (
        <View ref={ctaRef} layout={{ paddingTop: 4 }}>
          <OnboardingButton label={picked ? s.onboarding.cityNextWith(s.city.name(picked)) : s.onboarding.next}
            disabled={!picked || busy} onPress={confirm} />
        </View>
      ) : picked && (
        <View layout={{ gap: 4 }}>
          <CityTimetableDownload key={picked} cityId={picked} />
          <Action title={s.settings.citySwitchAction(s.city.name(picked))} selected disabled={busy} onPress={confirm} />
        </View>
      )}
    </View>
  );
}
