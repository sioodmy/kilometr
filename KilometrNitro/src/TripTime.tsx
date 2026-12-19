import { useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { warsawNow } from '../../src/gtfs/geo';
import { shape, type } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { Button, IconWell } from './Controls';
import { Icon } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';

export type TripTimeSelection = { mode: 'departure' | 'arrival'; seconds: number };

const pad = (value: number) => String(value).padStart(2, '0');

export function TripTime({ selected, onConfirm, onCancel }: {
  selected?: TripTimeSelection;
  onConfirm: (value: TripTimeSelection) => void;
  onCancel: () => void;
}) {
  const s = useStrings();
  const [mode, setMode] = useState<'departure' | 'arrival'>(selected?.mode ?? 'departure');
  const [tomorrow, setTomorrow] = useState((selected?.seconds ?? 0) >= 86400);
  const [hour, setHour] = useState(() => Math.floor((selected?.seconds ?? warsawNow().sec) / 3600) % 24);
  const [minute, setMinute] = useState(() => Math.floor((selected?.seconds ?? warsawNow().sec) / 60) % 60);
  const seconds = (tomorrow ? 86400 : 0) + hour * 3600 + minute * 60;
  const day = tomorrow ? s.timeSheet.dayTomorrow : s.timeSheet.dayToday;
  const summary = mode === 'departure'
    ? s.timeSheet.selectedDeparture(day, pad(hour), pad(minute))
    : s.timeSheet.selectedArrival(day, pad(hour), pad(minute));

  function stepHour(delta: number) { setHour((value) => (value + delta + 24) % 24); }
  function stepMinute(delta: number) { setMinute((value) => (value + delta + 60) % 60); }

  return (
    <View layout={{ gap: 14, padding: 16, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <IconWell icon="schedule" size={34} iconSize={18} background={scheme.primaryContainer} color={scheme.onPrimaryContainer} radius={12} />
        <Text fontSize={20} lineHeight={26} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{s.timeSheet.title}</Text>
        <IconButton icon="close" label={s.common.close} onPress={onCancel} />
      </View>

      <View layout={{ flexDirection: 'row', padding: 5, gap: 4, borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
        {(['departure', 'arrival'] as const).map((value) => {
          const active = mode === value;
          return (
            <Pressable key={value} label={value === 'departure' ? s.timeSheet.modeDeparture : s.timeSheet.modeArrival}
              selected={active} onPress={() => setMode(value)}
              layout={{ flex: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 }}
              style={{ background: active ? scheme.primaryContainer : 'transparent', cornerRadius: shape.full }}>
              <Icon name={value === 'departure' ? 'schedule' : 'flag'} size={17}
                color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
              <Text fontSize={type.labelLarge.fontSize} fontWeight={active ? 'bold' : 'semibold'} numberOfLines={1}
                color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                {value === 'departure' ? s.timeSheet.modeDeparture : s.timeSheet.modeArrival}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View layout={{ flexDirection: 'row', gap: 8 }}>
        {[false, true].map((value) => {
          const active = value === tomorrow;
          return (
            <Pressable key={String(value)} label={value ? s.timeSheet.dayTomorrow : s.timeSheet.dayToday}
              selected={active} onPress={() => setTomorrow(value)}
              layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 }}
              style={{ background: active ? scheme.secondaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="bold"
                color={active ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>
                {value ? s.timeSheet.dayTomorrow : s.timeSheet.dayToday}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View layout={{ flexDirection: 'row', gap: 10 }}>
        <TimeColumn label={s.timeSheet.hourLabel} value={pad(hour)}
          onUp={() => stepHour(1)} onDown={() => stepHour(-1)} />
        <TimeColumn label={s.timeSheet.minuteLabel} value={pad(minute)}
          onUp={() => stepMinute(1)} onDown={() => stepMinute(-1)} />
      </View>

      <View layout={{ flexDirection: 'row', gap: 6 }}>
        {[0, 15, 30, 45].map((value) => {
          const active = minute === value;
          return (
            <Pressable key={value} label={s.timeSheet.minutePreset(pad(value))} selected={active}
              onPress={() => setMinute(value)}
              layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
              style={{ background: active ? scheme.secondaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold"
                color={active ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>{`:${pad(value)}`}</Text>
            </Pressable>
          );
        })}
      </View>

      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
        <Icon name={mode === 'departure' ? 'schedule' : 'flag'} size={15} color={scheme.primary} />
        <Text fontSize={type.bodyMedium.fontSize} fontWeight="medium" color={scheme.onSurface}>{summary}</Text>
      </View>

      <Button variant="filled" title={s.timeSheet.confirmAction}
        onPress={() => onConfirm({ mode, seconds })} />
    </View>
  );
}

function TimeColumn({ label, value, onUp, onDown }: {
  label: string;
  value: string;
  onUp: () => void;
  onDown: () => void;
}) {
  return (
    <View layout={{ flex: 1, alignItems: 'center', gap: 8, padding: 10 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.large }}>
      <Pressable label={`${label} +`} onPress={onUp}
        layout={{ width: 44, height: 36, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name="expand-less" size={24} color={scheme.onSurfaceVariant} />
      </Pressable>
      <Text fontSize={44} lineHeight={50} fontWeight="bold" textAlign="center" color={scheme.onSurface}>{value}</Text>
      <Pressable label={`${label} -`} onPress={onDown}
        layout={{ width: 44, height: 36, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name="expand-more" size={24} color={scheme.onSurfaceVariant} />
      </Pressable>
      <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{label}</Text>
    </View>
  );
}
