import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { hasTrainRoutes } from '../../src/services/gtfsDatabase';
import {
  formatTransferTime, formatWalkDistance, formatWalkSpeed, SETTINGS_LIMITS,
  TRANSIT_MODES, WALK_PACE_DEFAULTS_MPS, useWalkSpeedMps, type RoutingSettings as Settings,
  useRoutingSettings,
} from '../../src/services/settings';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, CardTitle, Divider, SectionLabel, Stepper } from './Controls';
import { Icon, modeIcons, type IconName } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { DisclosureIcon } from './Motion';
import { ScreenHeader } from './ConnectionVisuals';
import { useKilometrNavigation } from './navigation';

type PaceLabelKey = 'paceSlow' | 'paceNormal' | 'paceFast';
type PaceDescKey = 'paceSlowDesc' | 'paceNormalDesc' | 'paceFastDesc';

const paceOptions: { value: Settings['walkPace']; icon: IconName; label: PaceLabelKey; desc: PaceDescKey }[] = [
  { value: 'slow', icon: 'hourglass-empty', label: 'paceSlow', desc: 'paceSlowDesc' },
  { value: 'normal', icon: 'directions-walk', label: 'paceNormal', desc: 'paceNormalDesc' },
  { value: 'fast', icon: 'directions-run', label: 'paceFast', desc: 'paceFastDesc' },
];

const modeKeys = {
  tram: 'modeTram', bus: 'modeBus', trolleybus: 'modeTrolleybus',
  subway: 'modeSubway', train: 'modeTrain', cable: 'modeCable',
} as const;

function SettingRow({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <View layout={{ gap: 10 }}>
      <View layout={{ gap: 2 }}>
        <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" color={scheme.onSurface}>{title}</Text>
        {hint && <Text fontSize={type.bodyMedium.fontSize} lineHeight={21} color={scheme.onSurfaceVariant}>{hint}</Text>}
      </View>
      {children}
    </View>
  );
}

export function RoutingPreferences() {
  const strings = useStrings();
  const s = strings.settings;
  const nav = useKilometrNavigation();
  const { settings, update, reset } = useRoutingSettings();
  const walkMps = useWalkSpeedMps();
  const [advanced, setAdvanced] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [hasTrains, setHasTrains] = useState(true);

  useEffect(() => {
    void hasTrainRoutes().then(setHasTrains).catch(() => setHasTrains(false));
  }, []);

  const limits = SETTINGS_LIMITS;
  const enabledCount = TRANSIT_MODES.filter((mode) => settings.allowedModes[mode]).length;
  const clamp = (key: keyof typeof limits, value: number) => Math.min(limits[key].max, Math.max(limits[key].min, value));

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.planningTitle} back={nav.goBack} />
    <Page horizontal={16} gap={14}>
      <SectionLabel>{s.sectionRoute}</SectionLabel>
      <Card gap={18}>
        <SettingRow title={s.transfersTitle} hint={s.transfersHintShort}>
          <Stepper label={s.transfersTitle}
            value={settings.maxTransfers === 0 ? s.directValue
              : strings.connection.transfers(settings.maxTransfers)}
            onMinus={() => { void update({ maxTransfers: clamp('maxTransfers', settings.maxTransfers - limits.maxTransfers.step) }); }}
            onPlus={() => { void update({ maxTransfers: clamp('maxTransfers', settings.maxTransfers + limits.maxTransfers.step) }); }}
            minusDisabled={settings.maxTransfers <= limits.maxTransfers.min}
            plusDisabled={settings.maxTransfers >= limits.maxTransfers.max} />
        </SettingRow>
        <SettingRow title={s.walkTitle} hint={s.walkHintShort}>
          <Stepper label={s.walkTitle} value={formatWalkDistance(settings.maxWalkM, walkMps)}
            onMinus={() => { void update({ maxWalkM: clamp('maxWalkM', settings.maxWalkM - limits.maxWalkM.step) }); }}
            onPlus={() => { void update({ maxWalkM: clamp('maxWalkM', settings.maxWalkM + limits.maxWalkM.step) }); }}
            minusDisabled={settings.maxWalkM <= limits.maxWalkM.min}
            plusDisabled={settings.maxWalkM >= limits.maxWalkM.max} />
        </SettingRow>
        <Divider />
        <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.speedTitle}</Text>
        <View layout={{ flexDirection: 'row', gap: 8 }}>
          {paceOptions.map((option) => {
            const active = settings.walkPace === option.value;
            const label = s[option.label];
            const desc = s[option.desc];
            return (
              <Pressable key={option.value} label={`${label}, ${desc}, ${formatWalkSpeed(WALK_PACE_DEFAULTS_MPS[option.value])}`}
                selected={active} haptic="selection" onPress={() => { if (!active) void update({ walkPace: option.value }); }}
                layout={{ flex: 1, alignItems: 'center', gap: 4, minHeight: 88, paddingHorizontal: 6, paddingVertical: 12 }}
                style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerHighest,
                  cornerRadius: shape.medium }}>
                <Icon name={option.icon} size={20} color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" textAlign="center"
                  color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
                <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold"
                  color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{formatWalkSpeed(WALK_PACE_DEFAULTS_MPS[option.value])}</Text>
              </Pressable>
            );
          })}
        </View>
      </Card>

      <SectionLabel>{s.sectionTransport}</SectionLabel>
      <Card gap={16}>
        <View layout={{ gap: 4 }}>
          <CardTitle>{s.allowTransferTitle}</CardTitle>
          <Text fontSize={type.bodyMedium.fontSize} lineHeight={21} color={scheme.onSurfaceVariant}>{s.allowTransferHint}</Text>
        </View>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {TRANSIT_MODES.map((mode) => {
            const active = settings.allowedModes[mode];
            const locked = active && enabledCount === 1;
            return (
              <Pressable key={mode} label={s[modeKeys[mode]]} selected={active} disabled={locked} haptic="selection"
                onPress={() => { void update({ allowedModes: { ...settings.allowedModes, [mode]: !active } }); }}
                layout={{ width: '45%', flexGrow: 1, flexDirection: 'row', alignItems: 'center', gap: 8,
                  minHeight: 56, padding: 14 }}
                style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer,
                  cornerRadius: shape.medium, opacity: locked ? 0.45 : 1 }}>
                <Icon name={modeIcons[mode]} size={16} color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                <Text fontSize={type.bodyMedium.fontSize} fontWeight={active ? 'bold' : 'regular'} layout={{ flex: 1 }}
                  color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{s[modeKeys[mode]]}</Text>
                {active && <Icon name="check" size={14} color={scheme.onPrimaryContainer} />}
              </Pressable>
            );
          })}
        </View>
        {!hasTrains && <Text fontSize={type.bodySmall.fontSize} lineHeight={17} color={scheme.warning}>{s.trainNoData}</Text>}
        {settings.allowedModes.train && hasTrains && (
          <>
            <Divider />
            <SettingRow title={s.trainBufferTitle}>
              <Stepper label={s.trainBufferTitle} value={formatTransferTime(settings.trainMinTransferSec)}
                onMinus={() => { void update({ trainMinTransferSec: clamp('trainMinTransferSec', settings.trainMinTransferSec - limits.trainMinTransferSec.step) }); }}
                onPlus={() => { void update({ trainMinTransferSec: clamp('trainMinTransferSec', settings.trainMinTransferSec + limits.trainMinTransferSec.step) }); }}
                minusDisabled={settings.trainMinTransferSec <= limits.trainMinTransferSec.min}
                plusDisabled={settings.trainMinTransferSec >= limits.trainMinTransferSec.max} />
            </SettingRow>
          </>
        )}
      </Card>

      <Pressable label={advanced ? s.advancedHide : s.advancedShow} selected={advanced} haptic="selection"
        onPress={() => setAdvanced(!advanced)}
        layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 44, paddingVertical: 8 }}>
        <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
          {advanced ? s.advancedHide : s.advancedShow}
        </Text>
        <DisclosureIcon expanded={advanced} />
      </Pressable>

      {advanced && (
        <Card gap={18}>
          <SettingRow title={s.transferTimeTitle} hint={s.transferTimeHintShort}>
            <Stepper label={s.transferTimeTitle} value={formatTransferTime(settings.minTransferSec)}
              onMinus={() => { void update({ minTransferSec: clamp('minTransferSec', settings.minTransferSec - limits.minTransferSec.step) }); }}
              onPlus={() => { void update({ minTransferSec: clamp('minTransferSec', settings.minTransferSec + limits.minTransferSec.step) }); }}
              minusDisabled={settings.minTransferSec <= limits.minTransferSec.min}
              plusDisabled={settings.minTransferSec >= limits.minTransferSec.max} />
          </SettingRow>
          <Divider />
          <SettingRow title={s.anchorTitle} hint={s.anchorHintShort}>
            <Stepper label={s.anchorTitle} value={`${settings.anchorRadiusM} m`}
              onMinus={() => { void update({ anchorRadiusM: clamp('anchorRadiusM', settings.anchorRadiusM - limits.anchorRadiusM.step) }); }}
              onPlus={() => { void update({ anchorRadiusM: clamp('anchorRadiusM', settings.anchorRadiusM + limits.anchorRadiusM.step) }); }}
              minusDisabled={settings.anchorRadiusM <= limits.anchorRadiusM.min}
              plusDisabled={settings.anchorRadiusM >= limits.anchorRadiusM.max} />
          </SettingRow>
        </Card>
      )}

      <Text fontSize={type.bodySmall.fontSize} lineHeight={19} color={scheme.onSurfaceVariant} layout={{ paddingHorizontal: 8 }}>{s.foot}</Text>
      {resetting ? (
        <Card gap={12}>
          <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurface}>{s.resetRoutesBody}</Text>
          <View layout={{ flexDirection: 'row', gap: 8 }}>
            <Button title={s.resetRoutes} variant="tonal" onPress={() => { void reset().then(() => setResetting(false)); }} />
            <Button title={strings.common.cancel} variant="outlined" onPress={() => setResetting(false)} />
          </View>
        </Card>
      ) : (
        <Pressable label={s.resetRoutes} onPress={() => setResetting(true)}
          layout={{ minHeight: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 16 }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.large }}>
          <Icon name="refresh" size={18} color={scheme.onSurfaceVariant} />
          <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.resetRoutes}</Text>
        </Pressable>
      )}
    </Page>
    </View>
  );
}
