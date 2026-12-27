import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { hasTrainRoutes } from '../../src/services/gtfsDatabase';
import {
  formatBikeDistance, formatTransferTime, formatWalkDistance, formatWalkSpeed, SETTINGS_LIMITS,
  TRANSIT_MODES, WALK_PACE_DEFAULTS_MPS, useWalkSpeedMps, type RoutingSettings as Settings,
  useRoutingSettings,
} from '../../src/services/settings';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, CardTitle, Divider, SectionLabel, TactileSlider, ToggleRow } from './Controls';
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

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.planningTitle} back={nav.goBack} />
      <Page horizontal={14} gap={12}>
        <SectionLabel>{s.sectionRoute}</SectionLabel>
        <Card gap={16} padding={16}>
          <ToggleRow
            icon="accessible"
            title={s.wheelchairTitle}
            hint={s.wheelchairHint}
            value={settings.wheelchairMode === true}
            onChange={(wheelchairMode) => { void update({ wheelchairMode }); }}
          />
          <Divider />
          <View layout={{ gap: 4 }}>
            <TactileSlider
              label={s.transfersTitle}
              value={settings.maxTransfers}
              min={limits.maxTransfers.min}
              max={limits.maxTransfers.max}
              step={limits.maxTransfers.step}
              formatValue={(value) => value === 0 ? s.directValue : strings.connection.transfers(value)}
              onChange={(maxTransfers) => { void update({ maxTransfers }); }}
            />
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>
              {s.transfersHintShort}
            </Text>
          </View>
          <Divider />
          <View layout={{ gap: 4 }}>
            <TactileSlider
              label={s.walkTitle}
              value={settings.maxWalkM}
              min={limits.maxWalkM.min}
              max={limits.maxWalkM.max}
              step={limits.maxWalkM.step}
              formatValue={(value) => formatWalkDistance(value, walkMps)}
              onChange={(maxWalkM) => { void update({ maxWalkM }); }}
            />
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>
              {s.walkHintShort}
            </Text>
          </View>
          <Divider />
          <View layout={{ gap: 4 }}>
            <TactileSlider
              label={s.maxBikeTitle}
              value={settings.maxBikeM}
              min={limits.maxBikeM.min}
              max={limits.maxBikeM.max}
              step={limits.maxBikeM.step}
              formatValue={formatBikeDistance}
              onChange={(maxBikeM) => { void update({ maxBikeM }); }}
            />
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>
              {s.maxBikeHintShort}
            </Text>
          </View>
          <Divider />
          <View layout={{ gap: 8 }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>
              {s.speedTitle}
            </Text>
            <View layout={{ flexDirection: 'row', gap: 6 }}>
              {paceOptions.map((option) => {
                const active = settings.walkPace === option.value;
                const label = s[option.label];
                const desc = s[option.desc];
                return (
                  <Pressable key={option.value}
                    label={`${label}, ${desc}, ${formatWalkSpeed(WALK_PACE_DEFAULTS_MPS[option.value])}`}
                    selected={active} haptic="selection"
                    onPress={() => { if (!active) void update({ walkPace: option.value }); }}
                    layout={{ flex: 1, alignItems: 'center', gap: 4, minHeight: 78, paddingHorizontal: 6, paddingVertical: 10 }}
                    style={{
                      background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
                      cornerRadius: 18,
                      cornerCurve: 'continuous',
                    }}>
                    <Icon name={option.icon} size={19}
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                    <Text fontSize={13} fontWeight="bold" textAlign="center"
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
                    <Text fontSize={11.5} fontWeight="semibold"
                      color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                      {formatWalkSpeed(WALK_PACE_DEFAULTS_MPS[option.value])}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </Card>

        <SectionLabel>{s.sectionTransport}</SectionLabel>
        <Card gap={14} padding={16}>
          <View layout={{ gap: 2 }}>
            <CardTitle>{s.allowTransferTitle}</CardTitle>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>
              {s.allowTransferHint}
            </Text>
          </View>
          <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {TRANSIT_MODES.map((mode) => {
              const active = settings.allowedModes[mode];
              const locked = active && enabledCount === 1;
              return (
                <Pressable key={mode} label={s[modeKeys[mode]]} selected={active} disabled={locked} haptic="selection"
                  onPress={() => { void update({ allowedModes: { ...settings.allowedModes, [mode]: !active } }); }}
                  layout={{ width: '45%', flexGrow: 1, flexDirection: 'row', alignItems: 'center', gap: 8,
                    minHeight: 54, paddingHorizontal: 14, paddingVertical: 10 }}
                  style={{
                    background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
                    cornerRadius: 18,
                    cornerCurve: 'continuous',
                    opacity: locked ? 0.45 : 1,
                  }}>
                  <Icon name={modeIcons[mode]} size={17}
                    color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                  <Text fontSize={type.bodyMedium.fontSize} fontWeight={active ? 'bold' : 'medium'} layout={{ flex: 1 }}
                    color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{s[modeKeys[mode]]}</Text>
                  {active && <Icon name="check" size={16} color={scheme.onPrimaryContainer} />}
                </Pressable>
              );
            })}
          </View>
          {!hasTrains && <Text fontSize={type.bodySmall.fontSize} lineHeight={17} color={scheme.warning}>{s.trainNoData}</Text>}
          {settings.allowedModes.train && hasTrains && (
            <>
              <Divider />
              <TactileSlider
                label={s.trainBufferTitle}
                value={settings.trainMinTransferSec}
                min={limits.trainMinTransferSec.min}
                max={limits.trainMinTransferSec.max}
                step={limits.trainMinTransferSec.step}
                formatValue={formatTransferTime}
                onChange={(trainMinTransferSec) => { void update({ trainMinTransferSec }); }}
              />
            </>
          )}
        </Card>

        <Pressable label={advanced ? s.advancedHide : s.advancedShow} selected={advanced} haptic="selection"
          onPress={() => setAdvanced(!advanced)}
          layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 44, paddingVertical: 4 }}>
          <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
            {advanced ? s.advancedHide : s.advancedShow}
          </Text>
          <DisclosureIcon expanded={advanced} />
        </Pressable>

        {advanced && (
          <Card gap={16} padding={16}>
            <View layout={{ gap: 4 }}>
              <TactileSlider
                label={s.transferTimeTitle}
                value={settings.minTransferSec}
                min={limits.minTransferSec.min}
                max={limits.minTransferSec.max}
                step={limits.minTransferSec.step}
                formatValue={formatTransferTime}
                onChange={(minTransferSec) => { void update({ minTransferSec }); }}
              />
              <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>
                {s.transferTimeHintShort}
              </Text>
            </View>
            <Divider />
            <View layout={{ gap: 4 }}>
              <TactileSlider
                label={s.anchorTitle}
                value={settings.anchorRadiusM}
                min={limits.anchorRadiusM.min}
                max={limits.anchorRadiusM.max}
                step={limits.anchorRadiusM.step}
                formatValue={(value) => `${value} m`}
                onChange={(anchorRadiusM) => { void update({ anchorRadiusM }); }}
              />
              <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>
                {s.anchorHintShort}
              </Text>
            </View>
          </Card>
        )}

        <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant} layout={{ paddingHorizontal: 6 }}>
          {s.foot}
        </Text>
        {resetting ? (
          <Card gap={12} padding={16}>
            <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurface}>{s.resetRoutesBody}</Text>
            <View layout={{ flexDirection: 'row', gap: 8 }}>
              <View layout={{ flex: 1 }}>
                <Button title={s.resetRoutes} variant="tonal" onPress={() => { void reset().then(() => setResetting(false)); }} />
              </View>
              <View layout={{ flex: 1 }}>
                <Button title={strings.common.cancel} variant="outlined" onPress={() => setResetting(false)} />
              </View>
            </View>
          </Card>
        ) : (
          <Pressable label={s.resetRoutes} onPress={() => setResetting(true)}
            layout={{ minHeight: 50, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 16 }}
            style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full }}>
            <Icon name="refresh" size={18} color={scheme.onSurfaceVariant} />
            <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.resetRoutes}</Text>
          </Pressable>
        )}
      </Page>
    </View>
  );
}
