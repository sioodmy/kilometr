import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useScreenTransitionSettled } from '../src/hooks/useScreenTransitionSettled';
import * as Haptics from 'expo-haptics';
import Animated, {
  Easing,
  FadeIn,
  FadeInDown,
  FadeOut,
  FadeOutUp,
  LinearTransition,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import {
  BusFront,
  BellRing,
  CableCar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  DatabaseBackup,
  ExternalLink,
  Footprints,
  Heart,
  Landmark,
  MapPin,
  SlidersHorizontal,
  Navigation,
  Minus,
  Plus,
  ShieldCheck,
  Rabbit,
  RotateCcw,
  TrainFront,
  TramFront,
  Turtle,
} from '../src/components/icons';
import type { TransitVehicleMode } from '../src/services/routing/types';
import { useWebLayout } from '../src/theme/layout';
import { scheme, shape, type } from '../src/theme/tokens';
import { tr, useLocaleSetting, useStrings, type LocaleSetting } from '../src/i18n';
import { type CityId } from '../src/cities';
import { CardSkeletonFallback, SheetLoadingFallback } from '../src/components/SkeletonPulse';
import { useActiveCity } from '../src/services/cityStore';

const CitySelectSheet = lazy(() =>
  import('../src/components/CitySelectSheet').then((m) => ({ default: m.CitySelectSheet })),
);
import {
  SETTINGS_LIMITS,
  TRANSIT_MODES,
  WALK_PACE_DEFAULTS_MPS,
  formatTransferTime,
  formatWalkDistance,
  formatWalkSpeed,
  useRoutingSettings,
  useWalkSpeedMps,
  type WalkPaceProfile,
} from '../src/services/settings';
import {
  ensureActiveCityTimetable,
  getDataStatus,
  importGtfsFromNetwork,
  refreshDataStatus,
  subscribeDataStatus,
  type DataStatus,
  type ImportOutcome,
} from '../src/services/dataManager';
import { TimetableSyncAbortedError } from '../src/services/timetableSync';
import { getTimetableDownloadGate, remainingHours } from '../src/services/downloadLimits';
import { transfersLabel } from '../src/components/connectionLabels';
import { NotificationPrefsCard } from '../src/components/NotificationPrefsCard';
import { NationalRailCard } from '../src/components/NationalRailCard';
import { PoiDatabaseCard } from '../src/components/PoiDatabaseCard';
import { PersonalizationCard } from '../src/components/PersonalizationCard';
import { useThemeSetting } from '../src/theme/personalization';
import { hasTrainRoutes } from '../src/services/gtfsDatabase';

const YourDataDashboard = lazy(() =>
  import('../src/components/YourDataDashboard').then((m) => ({ default: m.YourDataDashboard })),
);
const DiagnosticsCard = lazy(() =>
  import('../src/components/DiagnosticsCard').then((m) => ({ default: m.DiagnosticsCard })),
);
const OfflineMapCard = lazy(() =>
  import('../src/components/OfflineMapCard').then((m) => ({ default: m.OfflineMapCard })),
);

function dataStatusLabel(status: DataStatus): string {
  const t = tr().settings;
  switch (status.state) {
    case 'empty':
      return t.dataEmpty;
    case 'downloading':
      return t.dataDownloading(Math.round(status.progress * 100));
    case 'importing':
      return t.dataStep(status.step, Math.round(status.progress * 100));
    case 'ready':
      return t.dataReady(status.stops, status.trips);
    case 'error':
      return t.dataError(status.message);
  }
}

function SectionLabel({ children }: { children: string }) {
  return (
    <Text style={styles.sectionLabel} accessibilityRole="header">
      {children}
    </Text>
  );
}

function Stepper({
  label,
  value,
  onMinus,
  onPlus,
  minusDisabled,
  plusDisabled,
}: {
  label: string;
  value: string;
  onMinus: () => void;
  onPlus: () => void;
  minusDisabled?: boolean;
  plusDisabled?: boolean;
}) {
  const s = useStrings();
  return (
    <View style={styles.stepper}>
      <Pressable
        onPress={() => {
          if (minusDisabled) return;
          void Haptics.selectionAsync().catch(() => {});
          onMinus();
        }}
        disabled={minusDisabled}
        accessibilityRole="button"
        accessibilityLabel={s.settings.decrease(label)}
        accessibilityState={{ disabled: !!minusDisabled }}
        style={({ pressed }) => [
          styles.stepBtn,
          minusDisabled && styles.stepBtnDisabled,
          pressed && !minusDisabled && { opacity: 0.7, transform: [{ scale: 0.94 }] },
        ]}
        hitSlop={8}
      >
        <Minus size={18} color={minusDisabled ? scheme.outline : scheme.onSecondaryContainer} />
      </Pressable>
      <Text style={styles.stepValue} accessibilityLiveRegion="polite">
        {value}
      </Text>
      <Pressable
        onPress={() => {
          if (plusDisabled) return;
          void Haptics.selectionAsync().catch(() => {});
          onPlus();
        }}
        disabled={plusDisabled}
        accessibilityRole="button"
        accessibilityLabel={s.settings.increase(label)}
        accessibilityState={{ disabled: !!plusDisabled }}
        style={({ pressed }) => [
          styles.stepBtn,
          plusDisabled && styles.stepBtnDisabled,
          pressed && !plusDisabled && { opacity: 0.7, transform: [{ scale: 0.94 }] },
        ]}
        hitSlop={8}
      >
        <Plus size={18} color={plusDisabled ? scheme.outline : scheme.onSecondaryContainer} />
      </Pressable>
    </View>
  );
}

function SettingRow({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.settingRow}>
      <View style={styles.settingText}>
        <Text style={styles.settingTitle}>{title}</Text>
        {hint ? <Text style={styles.settingHint}>{hint}</Text> : null}
      </View>
      {children}
    </View>
  );
}

const LANG_OPTIONS: {
  value: LocaleSetting;
  label: 'langSystem' | 'langPolish' | 'langEnglish' | 'langGerman' | 'langUkrainian';
}[] = [
  { value: 'system', label: 'langSystem' },
  { value: 'pl', label: 'langPolish' },
  { value: 'en', label: 'langEnglish' },
  { value: 'de', label: 'langGerman' },
  { value: 'uk', label: 'langUkrainian' },
];

type SettingsSection = 'routing' | 'offline' | 'app' | 'notifications' | 'backup';

function SettingsLink({
  title,
  detail,
  icon: Icon,
  onPress,
  active = false,
}: {
  title: string;
  detail: string;
  icon: typeof MapPin;
  onPress: () => void;
  active?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={active ? { selected: true } : undefined}
      style={({ pressed }) => [
        styles.menuRow,
        active && styles.menuRowActive,
        pressed && !active && styles.menuRowPressed,
      ]}
    >
      <View style={styles.menuIcon}>
        <Icon size={22} color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
      </View>
      <View style={styles.settingText}>
        <Text style={[styles.menuTitle, active && styles.menuTitleActive]}>{title}</Text>
        <Text style={[styles.menuDetail, active && styles.menuDetailActive]}>{detail}</Text>
      </View>
      <ChevronRight
        size={18}
        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
      />
    </Pressable>
  );
}

export default function SettingsScreen() {
  const router = useRouter();
  const { section } = useLocalSearchParams<{ section?: string }>();
  const insets = useSafeAreaInsets();
  const transitionSettled = useScreenTransitionSettled();
  const webLayout = useWebLayout();
  const { width, fontScale } = useWindowDimensions();
  const compact = width / fontScale < 330;
  const { settings, update, reset } = useRoutingSettings();
  const s = useStrings();
  const themeSetting = useThemeSetting();
  const { cityId, setCity } = useActiveCity();
  const operatorShort = s.city.operatorShort(cityId);
  const feeds = s.city.feeds(cityId);
  const { setting: langSetting, setSetting: setLang } = useLocaleSetting();
  const walkMps = useWalkSpeedMps();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const reduceMotion = useReducedMotion();
  const chevronProgress = useSharedValue(advancedOpen ? 1 : 0);

  useEffect(() => {
    chevronProgress.value = withTiming(advancedOpen ? 1 : 0, {
      duration: 200,
      easing: Easing.bezier(0.05, 0.7, 0.1, 1),
    });
  }, [advancedOpen, chevronProgress]);

  const chevronAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${chevronProgress.value * 180}deg` }],
  }));
  const sectionTitles: Record<SettingsSection, string> = {
    routing: s.settings.planningTitle,
    offline: s.settings.offlineTitle,
    app: s.settings.sectionApp,
    notifications: s.notificationPrefs.title,
    backup: s.settings.backupTitle,
  };
  const activeSection =
    section && Object.hasOwn(sectionTitles, section)
      ? (section as SettingsSection)
      : null;
  const [selectedDesktopSection, setSelectedDesktopSection] = useState<SettingsSection>(
    activeSection ?? 'routing',
  );
  useEffect(() => {
    if (activeSection) setSelectedDesktopSection(activeSection);
  }, [activeSection]);
  const desktopSection: SettingsSection = selectedDesktopSection;
  const openSection = (value: SettingsSection) => {
    if (webLayout.isDesktop) {
      setSelectedDesktopSection(value);
      router.setParams({ section: value });
      return;
    }
    router.push({ pathname: '/settings', params: { section: value } });
  };
  const goBack = () =>
    router.canGoBack() ? router.back() : router.replace(activeSection ? '/settings' : '/');

  const paceOptions: {
    value: WalkPaceProfile;
    icon: typeof Turtle;
    label: string;
    desc: string;
  }[] = useMemo(
    () => [
      { value: 'slow', icon: Turtle, label: s.settings.paceSlow, desc: s.settings.paceSlowDesc },
      {
        value: 'normal',
        icon: Footprints,
        label: s.settings.paceNormal,
        desc: s.settings.paceNormalDesc,
      },
      { value: 'fast', icon: Rabbit, label: s.settings.paceFast, desc: s.settings.paceFastDesc },
    ],
    [s],
  );
  const modePills: { value: TransitVehicleMode; icon: typeof TramFront; label: string }[] = useMemo(
    () => [
      { value: 'tram', icon: TramFront, label: s.settings.modeTram },
      { value: 'bus', icon: BusFront, label: s.settings.modeBus },
      { value: 'trolleybus', icon: BusFront, label: s.settings.modeTrolleybus },
      { value: 'subway', icon: TrainFront, label: s.settings.modeSubway },
      { value: 'train', icon: TrainFront, label: s.settings.modeTrain },
      { value: 'cable', icon: CableCar, label: s.settings.modeCable },
    ],
    [s],
  );
  const enabledModes = useMemo(
    () => TRANSIT_MODES.filter((m) => settings.allowedModes[m]),
    [settings.allowedModes],
  );

  const maxT = SETTINGS_LIMITS.maxTransfers;
  const minT = SETTINGS_LIMITS.minTransferSec;
  const trainBuf = SETTINGS_LIMITS.trainMinTransferSec;
  const walk = SETTINGS_LIMITS.maxWalkM;
  const anchor = SETTINGS_LIMITS.anchorRadiusM;
  const [dataStatus, setDataStatus] = useState<DataStatus>(() => getDataStatus());
  const [importing, setImporting] = useState(false);
  const [switchingCity, setSwitchingCity] = useState(false);
  const [switchingCityId, setSwitchingCityId] = useState<CityId | null>(null);
  const [citySheetOpen, setCitySheetOpen] = useState(false);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [hasTrains, setHasTrains] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [cooldownHours, setCooldownHours] = useState(1);

  useEffect(() => {
    const unsub = subscribeDataStatus(setDataStatus);
    if (transitionSettled) {
      refreshDataStatus()
        .then(setDataStatus)
        .catch(() => {});
    }
    return unsub;
  }, [cityId, transitionSettled]);

  const currentSection = webLayout.isDesktop ? desktopSection : activeSection;
  useEffect(() => {
    if (!transitionSettled || currentSection !== 'routing') return;
    let alive = true;
    hasTrainRoutes()
      .then((v) => {
        if (alive) setHasTrains(v);
      })
      .catch(() => {
        if (alive) setHasTrains(false);
      });
    return () => {
      alive = false;
    };
  }, [currentSection, dataStatus.state, reloadKey, transitionSettled]);

  const busy = importing || dataStatus.state === 'downloading' || dataStatus.state === 'importing';
  const hasTimetable = dataStatus.state === 'ready';
  const showDownloadCta = !hasTimetable;
  const downloadBtnText = busy
    ? dataStatus.state === 'downloading'
      ? s.settings.dataDownloading(Math.round(dataStatus.progress * 100))
      : dataStatus.state === 'importing'
        ? s.settings.dataStep(dataStatus.step, Math.round(dataStatus.progress * 100))
        : s.routes.downloadingPlain
    : s.city.downloadAction;

  const handleCityChange = async (id: CityId) => {
    if (id === cityId) return;
    setSwitchingCity(true);
    setSwitchingCityId(id);
    setImporting(false);
    setOutcome(null);
    try {
      await setCity(id);
      const st = await ensureActiveCityTimetable({ checkUpdates: true });
      setDataStatus(st);
    } finally {
      setSwitchingCity(false);
      setSwitchingCityId(null);
      setReloadKey((k) => k + 1);
    }
  };

  const handleDownload = async () => {
    if (busy) return;
    setImporting(true);
    setOutcome(null);
    try {
      const result = await importGtfsFromNetwork();
      if (result === 'cooldown') {
        const gate = await getTimetableDownloadGate();
        setCooldownHours(gate.allowed ? 1 : remainingHours(gate.retryAfterMs));
      }
      setOutcome(result);
    } catch (err) {
      if (err instanceof TimetableSyncAbortedError) return;
      const reason = err instanceof Error ? err.message : s.settings.downloadFailFallback;
      Alert.alert(s.settings.downloadFailTitle, s.settings.downloadFailBody(reason));
    } finally {
      setImporting(false);
      setReloadKey((k) => k + 1);
    }
  };

  const outcomeLabel =
    outcome === 'updated'
      ? s.settings.downloadDone
      : outcome === 'upToDate'
        ? s.settings.downloadUpToDate
        : outcome === 'keptLocal'
          ? s.settings.downloadKeptLocal
          : outcome === 'cooldown'
            ? s.settings.downloadCooldown(cooldownHours)
            : null;

  const cityPanelContent = (
    <View style={styles.cityPanel}>
      <View style={styles.cityCard}>
        <Pressable
          onPress={() => setCitySheetOpen(true)}
          disabled={switchingCity}
          style={({ pressed }) => [
            styles.cityTile,
            showDownloadCta && styles.cityTileWithAction,
            switchingCity && { opacity: 0.6 },
            pressed && !switchingCity && { opacity: 0.8 },
          ]}
          accessibilityRole="button"
          accessibilityState={{ disabled: switchingCity }}
          accessibilityLabel={`${s.city.name(cityId)}, ${s.city.changeAction}`}
          accessibilityHint={s.city.settingsHint}
        >
          <View style={styles.cityTileIconWrap}>
            <MapPin size={22} color={scheme.primary} />
          </View>
          <View style={styles.cityTileInfo}>
            <View style={styles.cityTileHeaderRow}>
              <Text style={styles.cityLabel}>{s.city.section}</Text>
            </View>
            <Text style={styles.cityTileName}>{s.city.name(cityId)}</Text>
            <Text style={styles.cityTileFeeds}>{s.city.feeds(cityId)}</Text>
          </View>
          {switchingCity ? (
            <ActivityIndicator size="small" color={scheme.primary} />
          ) : (
            <ChevronRight size={22} color={scheme.primary} />
          )}
        </Pressable>
        {showDownloadCta && (
          <Animated.View
            entering={
              reduceMotion
                ? undefined
                : FadeInDown.duration(220).easing(Easing.bezier(0.05, 0.7, 0.1, 1))
            }
            exiting={
              reduceMotion
                ? undefined
                : FadeOut.duration(150).easing(Easing.bezier(0.3, 0, 0.8, 0.15))
            }
            style={styles.cityDownloadSection}
          >
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                void handleDownload();
              }}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel={s.city.downloadAction}
              accessibilityState={{ busy, disabled: busy }}
              style={({ pressed }) => [
                styles.cityDownloadBtn,
                busy && styles.cityDownloadBtnBusy,
                pressed && !busy && { opacity: 0.85, transform: [{ scale: 0.99 }] },
              ]}
            >
              {busy ? (
                <ActivityIndicator size="small" color={scheme.onPrimary} />
              ) : (
                <Download size={18} color={scheme.onPrimary} />
              )}
              <Text style={styles.cityDownloadText}>{downloadBtnText}</Text>
            </Pressable>
          </Animated.View>
        )}
      </View>
    </View>
  );

  const menuContent = (
    <>
      <Pressable
        onPress={() => {
          void Haptics.selectionAsync().catch(() => {});
          void Linking.openURL('https://buycoffee.to/sioodmy').catch(() => {});
        }}
        accessibilityRole="link"
        accessibilityLabel={s.settings.supportA11y}
        style={({ pressed }) => [styles.supportCard, pressed && styles.supportCardPressed]}
      >
        <View style={styles.supportIconWrap}>
          <Heart size={20} color={scheme.onTertiary} />
        </View>
        <View style={styles.settingText}>
          <Text style={styles.supportTitle}>{s.settings.supportTitle}</Text>
          <Text style={styles.supportHint}>{s.settings.supportHint}</Text>
        </View>
        <ExternalLink size={18} color={scheme.onTertiaryContainer} />
      </Pressable>
      <View style={styles.menuGroup}>
        <SettingsLink
          icon={Navigation}
          title={s.settings.planningTitle}
          detail={s.settings.planningSummary(
            paceOptions.find((option) => option.value === settings.walkPace)?.label ?? '',
          )}
          active={webLayout.isDesktop && desktopSection === 'routing'}
          onPress={() => openSection('routing')}
        />
        {Platform.OS !== 'web' && (
          <>
            <View style={styles.menuDivider} />
            <SettingsLink
              icon={BellRing}
              title={s.notificationPrefs.title}
              detail={s.settings.notificationsSummary}
              active={webLayout.isDesktop && desktopSection === 'notifications'}
              onPress={() => openSection('notifications')}
            />
          </>
        )}
        <View style={styles.menuDivider} />
        <SettingsLink
          icon={SlidersHorizontal}
          title={s.settings.sectionApp}
          detail={s.settings.appSummary(
            s.settings[
              LANG_OPTIONS.find((option) => option.value === langSetting)?.label ?? 'langSystem'
            ],
            s.personalization[themeSetting],
          )}
          active={webLayout.isDesktop && desktopSection === 'app'}
          onPress={() => openSection('app')}
        />
      </View>
      <View style={styles.menuGroup}>
        <SettingsLink
          icon={Download}
          title={s.settings.offlineTitle}
          detail={dataStatusLabel(dataStatus)}
          active={webLayout.isDesktop && desktopSection === 'offline'}
          onPress={() => openSection('offline')}
        />
        <View style={styles.menuDivider} />
        <SettingsLink
          icon={DatabaseBackup}
          title={s.settings.backupTitle}
          detail={s.settings.backupSummary}
          active={webLayout.isDesktop && desktopSection === 'backup'}
          onPress={() => openSection('backup')}
        />
        <View style={styles.menuDivider} />
        <SettingsLink
          icon={Landmark}
          title={s.dataSources.title}
          detail={`${s.dataSources.menuDetail} · ${s.city.portal(cityId)}`}
          onPress={() => router.push('/data-sources')}
        />
        <View style={styles.menuDivider} />
        <SettingsLink
          icon={ShieldCheck}
          title={s.landing.privacy.linkLabel}
          detail={s.landing.privacy.locationTitle}
          onPress={() => router.push('/privacy')}
        />
      </View>
    </>
  );

  const renderSectionBody = (targetSection: SettingsSection) => (
    <>
      {targetSection === 'offline' && (
        <>
          <SectionLabel>{s.settings.sectionOffline}</SectionLabel>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{s.settings.dataTitle(operatorShort)}</Text>
            <Text style={styles.settingHint}>{s.settings.dataHint(feeds)}</Text>
            <Text style={styles.statusText}>{dataStatusLabel(dataStatus)}</Text>
            <Pressable
              onPress={handleDownload}
              disabled={busy}
              accessibilityRole="button"
              style={({ pressed }) => [
                hasTimetable ? styles.checkBtn : styles.downloadBtn,
                busy && styles.stepBtnDisabled,
                pressed && !busy && { opacity: 0.7 },
              ]}
              accessibilityLabel={
                hasTimetable ? s.settings.downloadCheckA11y : s.settings.downloadA11y
              }
              accessibilityState={{ busy, disabled: busy }}
            >
              {busy ? (
                <ActivityIndicator
                  size="small"
                  color={hasTimetable ? scheme.onSurfaceVariant : scheme.onSecondaryContainer}
                />
              ) : (
                <Download
                  size={18}
                  color={hasTimetable ? scheme.onSurfaceVariant : scheme.onSecondaryContainer}
                />
              )}
              <Text style={hasTimetable ? styles.checkText : styles.downloadText}>
                {busy
                  ? dataStatusLabel(dataStatus)
                  : hasTimetable
                    ? s.settings.downloadReady
                    : s.settings.downloadEmpty}
              </Text>
            </Pressable>
            {outcomeLabel ? (
              <Text
                style={[
                  styles.outcomeText,
                  (outcome === 'keptLocal' || outcome === 'cooldown') && {
                    color: scheme.warning,
                  },
                ]}
              >
                {outcomeLabel}
              </Text>
            ) : null}
          </View>
          <NationalRailCard deferLoad={!transitionSettled} />
          <PoiDatabaseCard deferLoad={!transitionSettled} />
          <Suspense fallback={<CardSkeletonFallback rows={2} />}>
            <OfflineMapCard deferLoad={!transitionSettled} />
          </Suspense>
          <Suspense fallback={<CardSkeletonFallback rows={4} />}>
            <DiagnosticsCard />
          </Suspense>
        </>
      )}

      {targetSection === 'app' && (
        <>
          <PersonalizationCard />
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{s.settings.langTitle}</Text>
            <View style={styles.languageList}>
              {LANG_OPTIONS.map((opt) => {
                const active = langSetting === opt.value;
                const label = s.settings[opt.label];
                return (
                  <Pressable
                    key={opt.value}
                    onPress={() => {
                      if (langSetting !== opt.value) {
                        void Haptics.selectionAsync().catch(() => {});
                        setLang(opt.value);
                      }
                    }}
                    style={({ pressed }) => [
                      styles.languageOption,
                      active && styles.langChipActive,
                      pressed && { opacity: 0.85, transform: [{ scale: 0.985 }] },
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: active }}
                    accessibilityLabel={label}
                  >
                    <Text style={[styles.languageText, active && styles.langChipTextActive]}>
                      {label}
                    </Text>
                    {active && <Check size={20} color={scheme.onPrimaryContainer} />}
                  </Pressable>
                );
              })}
            </View>
          </View>
        </>
      )}

      {targetSection === 'routing' && (
        <>
          <SectionLabel>{s.settings.sectionRoute}</SectionLabel>
          <View style={styles.card}>
            <SettingRow title={s.settings.transfersTitle} hint={s.settings.transfersHintShort}>
              <Stepper
                label={s.settings.transfersTitle}
                value={
                  settings.maxTransfers === 0
                    ? s.settings.directValue
                    : transfersLabel(settings.maxTransfers)
                }
                onMinus={() => update({ maxTransfers: settings.maxTransfers - maxT.step })}
                onPlus={() => update({ maxTransfers: settings.maxTransfers + maxT.step })}
                minusDisabled={settings.maxTransfers <= maxT.min}
                plusDisabled={settings.maxTransfers >= maxT.max}
              />
            </SettingRow>

            <SettingRow title={s.settings.walkTitle} hint={s.settings.walkHintShort}>
              <Stepper
                label={s.settings.walkTitle}
                value={formatWalkDistance(settings.maxWalkM, walkMps)}
                onMinus={() => update({ maxWalkM: settings.maxWalkM - walk.step })}
                onPlus={() => update({ maxWalkM: settings.maxWalkM + walk.step })}
                minusDisabled={settings.maxWalkM <= walk.min}
                plusDisabled={settings.maxWalkM >= walk.max}
              />
            </SettingRow>

            <View style={styles.divider} />

            <Text style={styles.subTitle}>{s.settings.speedTitle}</Text>
            <View style={[styles.paceRow, compact && styles.paceRowCompact]}>
              {paceOptions.map((opt) => {
                const active = settings.walkPace === opt.value;
                const Icon = opt.icon;
                const a11y = `${opt.label}, ${opt.desc}, ${formatWalkSpeed(WALK_PACE_DEFAULTS_MPS[opt.value])}`;
                return (
                  <Pressable
                    key={opt.value}
                    onPress={() => {
                      if (settings.walkPace !== opt.value) {
                        void Haptics.selectionAsync().catch(() => {});
                        update({ walkPace: opt.value });
                      }
                    }}
                    style={({ pressed }) => [
                      styles.paceOpt,
                      active && styles.optActive,
                      pressed && { opacity: 0.85, transform: [{ scale: 0.98 }] },
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: active }}
                    accessibilityLabel={a11y}
                  >
                    <Icon
                      size={20}
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
                    />
                    <Text style={[styles.paceLabel, active && styles.optLabelActive]}>
                      {opt.label}
                    </Text>
                    <Text style={[styles.paceKmh, active && styles.optDescActive]}>
                      {formatWalkSpeed(WALK_PACE_DEFAULTS_MPS[opt.value])}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <SectionLabel>{s.settings.sectionTransport}</SectionLabel>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{s.settings.allowTransferTitle}</Text>
            <Text style={styles.settingHint}>{s.settings.allowTransferHint}</Text>
            <View style={styles.langRow}>
              {modePills.map((pill) => {
                const active = settings.allowedModes[pill.value];
                const lastEnabled = active && enabledModes.length === 1;
                const Icon = pill.icon;
                return (
                  <Pressable
                    key={pill.value}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      update({
                        allowedModes: { ...settings.allowedModes, [pill.value]: !active },
                      });
                    }}
                    disabled={lastEnabled}
                    style={({ pressed }) => [
                      styles.transportOption,
                      compact && styles.transportOptionCompact,
                      active && styles.langChipActive,
                      lastEnabled && styles.langChipDisabled,
                      pressed && !lastEnabled && { opacity: 0.85, transform: [{ scale: 0.96 }] },
                    ]}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: active, disabled: lastEnabled }}
                    accessibilityLabel={pill.label}
                    accessibilityHint={s.settings.allowTransferHint}
                  >
                    <Icon
                      size={16}
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
                    />
                    <Text style={[styles.transportText, active && styles.langChipTextActive]}>
                      {pill.label}
                    </Text>
                    {active && <Check size={14} color={scheme.onPrimaryContainer} />}
                  </Pressable>
                );
              })}
            </View>
            {!hasTrains ? <Text style={styles.warnHint}>{s.settings.trainNoData}</Text> : null}
            {settings.allowedModes.train && hasTrains ? (
              <>
                <View style={styles.divider} />
                <SettingRow title={s.settings.trainBufferTitle}>
                  <Stepper
                    label={s.settings.trainBufferTitle}
                    value={formatTransferTime(settings.trainMinTransferSec)}
                    onMinus={() =>
                      update({
                        trainMinTransferSec: settings.trainMinTransferSec - trainBuf.step,
                      })
                    }
                    onPlus={() =>
                      update({
                        trainMinTransferSec: settings.trainMinTransferSec + trainBuf.step,
                      })
                    }
                    minusDisabled={settings.trainMinTransferSec <= trainBuf.min}
                    plusDisabled={settings.trainMinTransferSec >= trainBuf.max}
                  />
                </SettingRow>
              </>
            ) : null}
          </View>

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setAdvancedOpen((v) => !v);
            }}
            style={({ pressed }) => [styles.advancedToggle, pressed && { opacity: 0.75 }]}
            accessibilityRole="button"
            accessibilityState={{ expanded: advancedOpen }}
            accessibilityLabel={advancedOpen ? s.settings.advancedHide : s.settings.advancedShow}
          >
            <Text style={styles.advancedToggleText}>
              {advancedOpen ? s.settings.advancedHide : s.settings.advancedShow}
            </Text>
            <Animated.View style={chevronAnimatedStyle}>
              <ChevronDown size={18} color={scheme.onSurfaceVariant} />
            </Animated.View>
          </Pressable>

          {advancedOpen ? (
            <Animated.View
              entering={
                reduceMotion
                  ? undefined
                  : FadeInDown.duration(200).easing(Easing.bezier(0.05, 0.7, 0.1, 1))
              }
              exiting={
                reduceMotion
                  ? undefined
                  : FadeOutUp.duration(150).easing(Easing.bezier(0.3, 0, 0.8, 0.15))
              }
              layout={
                reduceMotion
                  ? undefined
                  : LinearTransition.duration(200).easing(Easing.bezier(0.05, 0.7, 0.1, 1))
              }
              style={styles.card}
            >
              <SettingRow
                title={s.settings.transferTimeTitle}
                hint={s.settings.transferTimeHintShort}
              >
                <Stepper
                  label={s.settings.transferTimeTitle}
                  value={formatTransferTime(settings.minTransferSec)}
                  onMinus={() => update({ minTransferSec: settings.minTransferSec - minT.step })}
                  onPlus={() => update({ minTransferSec: settings.minTransferSec + minT.step })}
                  minusDisabled={settings.minTransferSec <= minT.min}
                  plusDisabled={settings.minTransferSec >= minT.max}
                />
              </SettingRow>
              <View style={styles.divider} />
              <SettingRow title={s.settings.anchorTitle} hint={s.settings.anchorHintShort}>
                <Stepper
                  label={s.settings.anchorTitle}
                  value={`${settings.anchorRadiusM} m`}
                  onMinus={() => update({ anchorRadiusM: settings.anchorRadiusM - anchor.step })}
                  onPlus={() => update({ anchorRadiusM: settings.anchorRadiusM + anchor.step })}
                  minusDisabled={settings.anchorRadiusM <= anchor.min}
                  plusDisabled={settings.anchorRadiusM >= anchor.max}
                />
              </SettingRow>
            </Animated.View>
          ) : null}

          <Text style={styles.foot}>{s.settings.foot}</Text>
          <Pressable
            onPress={() =>
              Alert.alert(s.settings.resetRoutes, s.settings.resetRoutesBody, [
                { text: s.common.cancel, style: 'cancel' },
                { text: s.settings.resetA11y, onPress: () => reset() },
              ])
            }
            accessibilityRole="button"
            style={({ pressed }) => [styles.resetButton, pressed && styles.menuRowPressed]}
          >
            <RotateCcw size={18} color={scheme.onSurfaceVariant} />
            <Text style={styles.resetText}>{s.settings.resetRoutes}</Text>
          </Pressable>
        </>
      )}

      {targetSection === 'notifications' && <NotificationPrefsCard />}
      {targetSection === 'backup' && (
        <Suspense fallback={<CardSkeletonFallback rows={5} />}>
          <YourDataDashboard deferLoad={!transitionSettled} />
        </Suspense>
      )}
    </>
  );

  return (
    <View style={[styles.safe, { paddingTop: insets.top }]}>
      {webLayout.isDesktop ? (
        <View style={styles.desktopRoot}>
          <View style={styles.desktopPageHeader}>
            <Text style={styles.desktopPageTitle} accessibilityRole="header">
              {s.settings.title}
            </Text>
          </View>
          <View style={styles.desktopSplit}>
            <ScrollView
              style={styles.desktopNavScroll}
              contentContainerStyle={[
                styles.desktopNavContent,
                { paddingBottom: insets.bottom + 32 },
              ]}
              showsVerticalScrollIndicator={false}
              overScrollMode="never"
            >
              {cityPanelContent}
              {menuContent}
            </ScrollView>
            <ScrollView
              key={desktopSection}
              style={styles.desktopDetailScroll}
              contentContainerStyle={[
                styles.desktopDetailContent,
                { paddingBottom: insets.bottom + 32 },
              ]}
              showsVerticalScrollIndicator={false}
              overScrollMode="never"
            >
              <Animated.View
                entering={
                  reduceMotion
                    ? undefined
                    : FadeIn.duration(180).easing(Easing.bezier(0.05, 0.7, 0.1, 1))
                }
                style={styles.sectionAnimatedWrap}
              >
                <Text style={styles.desktopSectionHeading} accessibilityRole="header">
                  {sectionTitles[desktopSection]}
                </Text>
                {renderSectionBody(desktopSection)}
              </Animated.View>
            </ScrollView>
          </View>
        </View>
      ) : (
        <>
          <View style={[styles.header, webLayout.isMedium && styles.mediumConstrained]}>
            <Pressable
              onPress={goBack}
              style={styles.back}
              accessibilityRole="button"
              accessibilityLabel={s.map.backA11y}
            >
              <ChevronLeft size={23} color={scheme.onSurface} />
            </Pressable>
            <Text style={styles.headerTitle} accessibilityRole="header">
              {activeSection ? sectionTitles[activeSection] : s.settings.title}
            </Text>
          </View>

          <ScrollView
            key={activeSection ?? 'index'}
            contentContainerStyle={[
              styles.body,
              webLayout.isMedium && styles.mediumConstrained,
              { paddingBottom: insets.bottom + 32 },
            ]}
            showsVerticalScrollIndicator={false}
            overScrollMode="never"
          >
            <View style={styles.sectionAnimatedWrap}>
              {!activeSection ? (
                <>
                  {cityPanelContent}
                  {menuContent}
                </>
              ) : (
                renderSectionBody(activeSection)
              )}
            </View>
          </ScrollView>
        </>
      )}

      {citySheetOpen && (
        <Suspense fallback={<SheetLoadingFallback />}>
          <CitySelectSheet
            selectedCityId={cityId}
            onSelectCity={(id) => {
              void handleCityChange(id);
            }}
            onClose={() => setCitySheetOpen(false)}
            switchingCity={switchingCity}
            switchingCityId={switchingCityId}
          />
        </Suspense>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: scheme.surface },
  mediumConstrained: {
    width: '100%',
    maxWidth: 680,
    alignSelf: 'center',
  },
  desktopRoot: {
    flex: 1,
    width: '100%',
    maxWidth: 1120,
    alignSelf: 'center',
    paddingHorizontal: 28,
    paddingTop: 24,
  },
  desktopPageHeader: {
    marginBottom: 18,
  },
  desktopPageTitle: {
    fontSize: 30,
    lineHeight: 36,
    fontWeight: '800',
    letterSpacing: -0.6,
    color: scheme.onSurface,
  },
  desktopSplit: {
    flex: 1,
    flexDirection: 'row',
    gap: 28,
    minHeight: 0,
  },
  desktopNavScroll: {
    width: 340,
    flexShrink: 0,
    flexGrow: 0,
  },
  desktopNavContent: {
    gap: 18,
  },
  desktopDetailScroll: {
    flex: 1,
    minWidth: 0,
  },
  desktopDetailContent: {
    width: '100%',
    maxWidth: 680,
  },
  desktopSectionHeading: {
    fontSize: 22,
    lineHeight: 28,
    fontWeight: '700',
    letterSpacing: -0.3,
    color: scheme.onSurface,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  back: {
    width: 48,
    height: 48,
    borderRadius: shape.medium,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: { flex: 1, ...type.titleLarge, fontWeight: '500', color: scheme.onSurface },
  body: { paddingHorizontal: 16, paddingTop: 12 },
  sectionAnimatedWrap: { width: '100%', gap: 18 },
  sectionLabel: {
    ...type.labelLarge,
    color: scheme.onSurfaceVariant,
    fontWeight: '600',
    marginTop: 10,
    marginBottom: 2,
    paddingHorizontal: 2,
  },
  card: {
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: shape.extraLarge,
    padding: 20,
    gap: 18,
  },
  cardTitle: { ...type.titleMedium, color: scheme.onSurface, fontWeight: '500' },
  subTitle: { ...type.labelLarge, color: scheme.onSurface, fontWeight: '600' },
  statusText: { ...type.bodyMedium, color: scheme.onSurface },
  settingRow: { gap: 10 },
  settingText: { flex: 1, minWidth: 0, gap: 2 },
  settingTitle: { ...type.bodyLarge, color: scheme.onSurface, fontWeight: '500' },
  settingHint: { ...type.bodyMedium, color: scheme.onSurfaceVariant, lineHeight: 21 },
  warnHint: { ...type.bodySmall, color: scheme.warning, lineHeight: 17 },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: scheme.outlineVariant },
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: scheme.surfaceContainer,
    borderRadius: shape.large,
    padding: 4,
    gap: 4,
  },
  stepBtn: {
    width: 48,
    height: 48,
    borderRadius: shape.medium,
    backgroundColor: scheme.secondaryContainer,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnDisabled: { backgroundColor: scheme.surfaceContainerHigh, opacity: 0.6 },
  stepValue: {
    flex: 1,
    ...type.labelLarge,
    color: scheme.onSurface,
    textAlign: 'center',
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    paddingHorizontal: 4,
  },
  downloadBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: scheme.secondaryContainer,
    borderRadius: shape.medium,
    minHeight: 52,
    paddingVertical: 12,
  },
  downloadText: {
    ...type.titleSmall,
    color: scheme.onSecondaryContainer,
    flexShrink: 1,
    textAlign: 'center',
  },
  checkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: scheme.surfaceContainerHighest,
    borderRadius: shape.medium,
    minHeight: 52,
    paddingVertical: 12,
  },
  checkText: { ...type.labelLarge, color: scheme.onSurfaceVariant, fontWeight: '600' },
  outcomeText: { ...type.bodySmall, color: scheme.onSurfaceVariant, lineHeight: 18 },
  langRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  langChipActive: { backgroundColor: scheme.primaryContainer },
  // Niedostępny chip musi wyglądać niedostępny: bez tego przycisk gasł się
  // bez żadnej informacji, a niżej w karcie jechał pasek postępu pobierania.
  langChipDisabled: { opacity: 0.45 },
  langChipTextActive: { color: scheme.onPrimaryContainer, fontWeight: '700' },
  cityCard: {
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: shape.extraLarge,
    overflow: "hidden",
  },
  cityTile: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 24,
    minHeight: 64,
  },
  cityTileWithAction: {
    paddingBottom: 14,
  },
  cityDownloadSection: {
    paddingHorizontal: 20,
    paddingBottom: 20,
  },
  cityDownloadBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: scheme.primary,
    borderRadius: shape.large,
    minHeight: 48,
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  cityDownloadBtnBusy: {
    opacity: 0.85,
  },
  cityDownloadText: {
    ...type.labelLarge,
    fontWeight: "600",
    color: scheme.onPrimary,
    flexShrink: 1,
    textAlign: "center",
  },
  cityTileIconWrap: {
    width: 44,
    height: 44,
    borderRadius: shape.medium,
    backgroundColor: scheme.primaryContainer,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cityTileInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  cityTileHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  cityTileName: {
    ...type.headlineSmall,
    color: scheme.onSurface,
    fontWeight: '500',
  },
  cityTileFeeds: {
    ...type.bodySmall,
    color: scheme.onSurfaceVariant,
    lineHeight: 16,
  },
  paceRow: { flexDirection: 'row', gap: 8 },
  paceOpt: {
    flex: 1,
    alignItems: 'center',
    gap: 4,
    borderRadius: shape.medium,
    backgroundColor: scheme.surfaceContainerHighest,
    paddingHorizontal: 6,
    paddingVertical: 12,
    minHeight: 88,
  },
  paceLabel: {
    ...type.labelLarge,
    color: scheme.onSurfaceVariant,
    fontWeight: '700',
    textAlign: 'center',
  },
  paceKmh: { ...type.labelMedium, color: scheme.onSurfaceVariant, fontWeight: '600' },
  optActive: { backgroundColor: scheme.primaryContainer },
  optLabelActive: { color: scheme.onPrimaryContainer },
  optDescActive: { color: scheme.onPrimaryContainer },
  advancedToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    paddingVertical: 8,
  },
  advancedToggleText: {
    ...type.labelLarge,
    color: scheme.onSurfaceVariant,
    fontWeight: '600',
    flexShrink: 1,
  },
  cityPanel: { gap: 12 },
  cityLabel: { ...type.bodySmall, color: scheme.primary },
  menuGroup: {
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: shape.extraLarge,
    padding: 6,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    minHeight: 84,
    borderRadius: shape.large,
  },
  menuRowActive: { backgroundColor: scheme.primaryContainer },
  menuRowPressed: { backgroundColor: scheme.surfaceContainerHigh },
  menuIcon: { width: 32, alignItems: 'center', justifyContent: 'center' },
  menuTitle: { ...type.bodyLarge, color: scheme.onSurface, fontWeight: '500' },
  menuTitleActive: { color: scheme.onPrimaryContainer, fontWeight: '700' },
  menuDetail: { ...type.bodySmall, color: scheme.onSurfaceVariant, lineHeight: 19 },
  menuDetailActive: { color: scheme.onPrimaryContainer },
  menuDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 58,
    marginRight: 14,
    backgroundColor: scheme.outlineVariant,
  },
  supportCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 18,
    minHeight: 76,
    borderRadius: shape.extraLarge,
    backgroundColor: scheme.tertiaryContainer,
  },
  supportCardPressed: {
    opacity: 0.88,
    transform: [{ scale: 0.99 }],
  },
  supportIconWrap: {
    width: 44,
    height: 44,
    borderRadius: shape.full,
    backgroundColor: scheme.tertiary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  supportTitle: {
    ...type.titleMedium,
    color: scheme.onTertiaryContainer,
    fontWeight: '600',
  },
  supportHint: {
    ...type.bodySmall,
    color: scheme.onTertiaryContainer,
    opacity: 0.88,
    lineHeight: 19,
  },
  languageList: { gap: 8 },
  languageOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: shape.medium,
    backgroundColor: scheme.surfaceContainer,
  },
  languageText: { flex: 1, ...type.bodyLarge, color: scheme.onSurface },
  optionText: { flex: 1, gap: 4 },
  paceRowCompact: { flexDirection: 'column' },
  transportOption: {
    flexBasis: '45%',
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 14,
    minHeight: 56,
    borderRadius: shape.medium,
    backgroundColor: scheme.surfaceContainer,
  },
  transportText: { flex: 1, ...type.bodyMedium, color: scheme.onSurfaceVariant },
  transportOptionCompact: { flexBasis: '100%' },
  foot: { ...type.bodySmall, color: scheme.onSurfaceVariant, paddingHorizontal: 8, lineHeight: 19 },
  resetButton: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    padding: 16,
    borderRadius: shape.large,
  },
  resetText: { ...type.labelLarge, color: scheme.onSurfaceVariant, flexShrink: 1 },
});
