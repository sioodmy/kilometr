import { useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { SETTINGS_LIMITS, TRANSIT_MODES, useRoutingSettings, type RoutingSettings } from '../../src/services/settings';
import { scheme } from '../../src/theme/scheme';
import { Action, Page } from './layout';
import { useStrings } from './locale';

const modes = {
  tram: 'modeTram', bus: 'modeBus', trolleybus: 'modeTrolleybus',
  subway: 'modeSubway', train: 'modeTrain', cable: 'modeCable',
} as const;

const pace = { slow: 'paceSlow', normal: 'paceNormal', fast: 'paceFast' } as const;

type NumericSetting = 'maxTransfers' | 'minTransferSec' | 'maxWalkM' | 'trainMinTransferSec' | 'anchorRadiusM';

export function RoutingPreferences() {
  const s = useStrings();
  const { settings, update, reset } = useRoutingSettings();
  const [resetting, setResetting] = useState(false);
  const fields: { key: NumericSetting; title: string; value: string }[] = [
    { key: 'maxTransfers', title: s.settings.transfersTitle,
      value: settings.maxTransfers ? String(settings.maxTransfers) : s.settings.directValue },
    { key: 'minTransferSec', title: s.settings.transferTimeTitle, value: s.common.durMin(settings.minTransferSec / 60) },
    { key: 'trainMinTransferSec', title: s.settings.trainBufferTitle, value: s.common.durMin(settings.trainMinTransferSec / 60) },
    { key: 'maxWalkM', title: s.settings.walkTitle, value: `${settings.maxWalkM} m` },
    { key: 'anchorRadiusM', title: s.settings.anchorTitle, value: `${settings.anchorRadiusM} m` },
  ];

  function change(key: NumericSetting, direction: number) {
    const limits = SETTINGS_LIMITS[key];
    void update({ [key]: Math.min(limits.max, Math.max(limits.min, settings[key] + direction * limits.step)) });
  }

  return (
    <Page>
      {fields.map(({ key, title, value }) => (
        <View key={key} layout={{ gap: 6 }}>
          <Text color={scheme.onSurface}>{title}</Text>
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Action title="−" onPress={() => change(key, -1)} />
            <Text color={scheme.onSurface}>{value}</Text>
            <Action title="+" onPress={() => change(key, 1)} />
          </View>
        </View>
      ))}
      <Text color={scheme.onSurface}>{s.settings.speedTitle}</Text>
      {(Object.keys(pace) as RoutingSettings['walkPace'][]).map((value) => (
        <Action key={value} title={s.settings[pace[value]]} selected={settings.walkPace === value}
          onPress={() => { void update({ walkPace: value }); }} />
      ))}
      <Text color={scheme.onSurface}>{s.settings.allowTransferTitle}</Text>
      {TRANSIT_MODES.map((mode) => (
        <Action key={mode} title={s.settings[modes[mode]]} selected={settings.allowedModes[mode]}
          onPress={() => { void update({ allowedModes: { ...settings.allowedModes, [mode]: !settings.allowedModes[mode] } }); }} />
      ))}
      {resetting ? (
        <>
          <Text color={scheme.onSurface}>{s.settings.resetRoutesBody}</Text>
          <Action title={s.settings.resetRoutes} onPress={() => { void reset().then(() => setResetting(false)); }} />
          <Action title={s.common.cancel} onPress={() => setResetting(false)} />
        </>
      ) : <Action title={s.settings.resetRoutes} onPress={() => setResetting(true)} />}
    </Page>
  );
}
