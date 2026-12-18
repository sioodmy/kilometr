import { useState } from 'react';
import { Text, TextInput, View } from 'nitro-ui-renderer';
import { warsawNow } from '../../src/gtfs/geo';
import { shape } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { Action } from './layout';
import { useStrings } from './locale';

export type TripTimeSelection = { mode: 'departure' | 'arrival'; seconds: number };

export function TripTime({ selected, onConfirm, onCancel }: {
  selected?: TripTimeSelection;
  onConfirm: (value: TripTimeSelection) => void;
  onCancel: () => void;
}) {
  const s = useStrings();
  const [mode, setMode] = useState(selected?.mode ?? 'departure');
  const [tomorrow, setTomorrow] = useState((selected?.seconds ?? 0) >= 86400);
  const [time, setTime] = useState(() => {
    const seconds = selected?.seconds ?? warsawNow().sec;
    const hours = String(Math.floor(seconds / 3600) % 24).padStart(2, '0');
    const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
    return `${hours}:${minutes}`;
  });
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  const seconds = match ? (tomorrow ? 86400 : 0) + Number(match[1]) * 3600 + Number(match[2]) * 60 : undefined;

  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Action title={s.timeSheet.modeDeparture} selected={mode === 'departure'} onPress={() => setMode('departure')} />
        <Action title={s.timeSheet.modeArrival} selected={mode === 'arrival'} onPress={() => setMode('arrival')} />
        <Action title={s.timeSheet.dayToday} selected={!tomorrow} onPress={() => setTomorrow(false)} />
        <Action title={s.timeSheet.dayTomorrow} selected={tomorrow} onPress={() => setTomorrow(true)} />
      </View>
      <Text color={scheme.onSurfaceVariant}>{`${s.timeSheet.hourLabel}:${s.timeSheet.minuteLabel}`}</Text>
      <TextInput defaultValue={time} onTextChanged={({ text }) => setTime(text)}
        layout={{ minHeight: 52, paddingHorizontal: 16 }}
        style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }} />
      <Action title={s.timeSheet.confirmAction} disabled={seconds === undefined} selected
        onPress={() => { if (seconds !== undefined) onConfirm({ mode, seconds }); }} />
      <Action title={s.common.cancel} onPress={onCancel} />
    </View>
  );
}
