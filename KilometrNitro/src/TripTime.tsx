import { useEffect, useMemo, useRef, useState } from 'react';
import { GestureRecognizerState, PanGestureRecognizer, ScrollView, ScrollViewContent, Text, View } from 'nitro-ui-renderer';
import { warsawNow } from '../../src/gtfs/geo';
import { getLocaleSync } from '../../src/i18n/locale';
import { getNationalTimetableEndDate, getTimetableEndDate, hasNationalDb } from '../../src/services/gtfsDatabase';
import { shape } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { IconWell } from './Controls';
import { Icon } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { RouteSheet } from './RouteSheet';

type Mode = 'departure' | 'arrival';
type Selection = { mode: Mode; seconds?: number };
const pad = (value: number) => String(value).padStart(2, '0');
const nowMinutes = () => Math.floor(warsawNow().sec / 60);

function Wheel({ label, value, max, onChange }: {
  label: string; value: number; max: number; onChange: (value: number) => void;
}) {
  const state = useRef({ value, onChange });
  state.current = { value, onChange };
  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let start = 0;
    gesture.onPan = (recognizer, view) => {
      if (recognizer.state === GestureRecognizerState.Began) start = state.current.value;
      if (recognizer.state === GestureRecognizerState.Changed || recognizer.state === GestureRecognizerState.Ended) {
        const momentum = recognizer.state === GestureRecognizerState.Ended ? recognizer.velocity(view).y * 0.1 : 0;
        const next = Math.max(0, Math.min(max, start - Math.round((recognizer.translation(view).y + momentum) / 54)));
        if (state.current.value !== next) state.current.onChange(next);
      }
    };
    return gesture;
  }, [max]);
  return (
    <View gestureRecognizers={[pan]} layout={{ flex: 1 }}>
      {[-1, 0, 1].map((delta) => {
        const n = value + delta;
        if (n < 0 || n > max) return <View key={delta} layout={{ height: 54 }} />;
        return (
          <Pressable key={delta} label={label + ' ' + pad(n)} selected={!delta} onPress={() => onChange(n)}
            layout={{ height: 54, alignItems: 'center', justifyContent: 'center' }}>
            <Text fontSize={delta ? 22 : 34} fontWeight="bold" color={delta ? scheme.outline : scheme.onPrimaryContainer}>{pad(n)}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function TripTime({ selected, onConfirm, onCancel }: {
  selected?: Selection;
  onConfirm: (value: Selection) => void;
  onCancel: () => void;
}) {
  const s = useStrings();
  const t = s.timeSheet;
  const [mode, setMode] = useState<Mode>(selected?.mode ?? 'departure');
  const [minutes, setMinutes] = useState(() => selected?.seconds === undefined ? undefined : Math.floor(selected.seconds / 60));
  const [opened] = useState(() => warsawNow());
  const [limit, setLimit] = useState(13);
  const base = Date.UTC(opened.year, opened.month - 1, opened.day);
  useEffect(() => {
    let active = true;
    void Promise.all([
      getTimetableEndDate().catch(() => null),
      hasNationalDb().then((exists) => exists ? getNationalTimetableEndDate() : null).catch(() => null),
    ]).then((ends) => {
      const end = ends.filter((v): v is string => !!v && /^\d{8}$/.test(v)).sort()[0];
      if (!active || !end) return;
      const last = Date.UTC(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6));
      const max = Math.min(13, Math.max(1, (last - base) / 86400000 + 1));
      setLimit(max);
      setMinutes((m) => m !== undefined && m >= (max + 1) * 1440 ? m % 1440 : m);
    });
    return () => { active = false; };
  }, [base]);
  const days = useMemo(() => {
    const locale = getLocaleSync();
    const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    return Array.from({ length: limit + 1 }, (_, index) => {
      const d = new Date(base + index * 86400000);
      return { title: index === 0 ? t.dayToday : index === 1 ? t.dayTomorrow : weekday.format(d), date: date.format(d) };
    });
  }, [base, limit, t]);
  const current = minutes ?? nowMinutes();
  const day = Math.floor(current / 1440);
  const hour = Math.floor(current / 60) % 24;
  const minute = current % 60;
  const past = minutes !== undefined && minutes < nowMinutes();
  const dayLabel = day === 0 ? s.common.today : day === 1 ? s.common.tomorrow : days[day]?.date ?? '';
  const summary = minutes === undefined ? s.common.now : mode === 'arrival'
    ? t.selectedArrival(dayLabel, pad(hour), pad(minute)) : t.selectedDeparture(dayLabel, pad(hour), pad(minute));
  function reset() { setMode('departure'); setMinutes(undefined); }
  function selectMode(next: Mode) {
    setMode(next);
    if (next === 'arrival' && current <= nowMinutes()) setMinutes(nowMinutes() + 30);
  }
  const quick = mode === 'departure' ? [0, 15, 30, 60] : [15, 30, 45, 60];
  const labels: Record<number, string> = { 0: s.common.now, 15: s.common.add15, 30: s.common.add30, 45: s.common.add45, 60: s.common.add60 };
  return (
    <RouteSheet height={past ? 758 : 700} action={t.confirmAction} onClose={onCancel}
      onConfirm={() => onConfirm({ mode, seconds: minutes === undefined ? undefined : minutes * 60 })}
      header={
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <IconWell icon={mode === 'departure' ? 'schedule' : 'flag'} size={34} iconSize={18} background={scheme.primaryContainer} color={scheme.onPrimaryContainer} radius={12} />
          <Text fontSize={20} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{t.title}</Text>
          {minutes !== undefined && <Pressable label={s.common.now} onPress={reset} layout={{ minHeight: 44, paddingHorizontal: 14, justifyContent: 'center' }}
            style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
            <Text fontSize={13} fontWeight="bold" color={scheme.onSecondaryContainer}>{s.common.now}</Text>
          </Pressable>}
          <IconButton icon="close" label={s.common.close} onPress={onCancel} />
        </View>
      }
      footer={past ? (
        <Pressable label={t.switchTomorrow} onPress={() => setMinutes(current + 1440)}
          layout={{ padding: 10, gap: 5 }} style={{ background: scheme.warningContainer, cornerRadius: 16 }}>
          <Text fontSize={13} color={scheme.onWarningContainer}>{t.pastWarning}</Text>
          <Text fontSize={13} fontWeight="bold" color={scheme.onWarningContainer}>{t.switchTomorrow}</Text>
        </Pressable>
      ) : (
        <View layout={{ flexDirection: 'row', alignSelf: 'center', alignItems: 'center', minHeight: 32, paddingHorizontal: 14, gap: 8 }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full }}>
          <Icon name={mode === 'departure' ? 'schedule' : 'flag'} size={14} color={scheme.primary} />
          <Text fontSize={14} fontWeight="semibold" color={scheme.onSurface}>{summary}</Text>
        </View>
      )}>
      <View layout={{ flexDirection: 'row', padding: 5, gap: 4, borderWidth: 1 }}
        style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
        {(['departure', 'arrival'] as const).map((value) => {
          const active = mode === value;
          const label = value === 'departure' ? t.modeDeparture : t.modeArrival;
          const color = active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
          return (
            <Pressable key={value} label={label} selected={active} onPress={() => selectMode(value)}
              layout={{ flex: 1, minHeight: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 }}
              style={{ background: active ? scheme.primaryContainer : undefined, cornerRadius: shape.full }}>
              <Icon name={value === 'departure' ? 'schedule' : 'flag'} size={17} color={color} />
              <Text fontSize={14} fontWeight="bold" color={color}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
      <View layout={{ flexDirection: 'row', gap: 8 }}>
        {quick.map((add) => {
          const active = !add && minutes === undefined;
          return (
            <Pressable key={add} label={labels[add]} selected={active}
              onPress={() => add ? setMinutes(Math.min((limit + 1) * 1440 - 1, (minutes ?? nowMinutes()) + add)) : reset()}
              layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderWidth: 0.5 }}
              style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerLow, borderColor: active ? scheme.primary : scheme.outlineVariant, cornerRadius: shape.full }}>
              <Text fontSize={14} fontWeight="bold" color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{labels[add]}</Text>
            </Pressable>
          );
        })}
      </View>
      <ScrollView layout={{ height: 64 }} showsHorizontalScrollIndicator={false}>
        <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, width: days.length * 100 }}>
          {days.map(({ title, date }, index) => (
            <Pressable key={index} label={title + ', ' + date} selected={day === index} onPress={() => setMinutes(index * 1440 + current % 1440)}
              layout={{ minHeight: 62, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', gap: 4, borderWidth: 0.5 }}
              style={{ background: day === index ? scheme.primaryContainer : scheme.surfaceContainerLow,
                borderColor: day === index ? scheme.primary : scheme.outlineVariant, cornerRadius: 20 }}>
              <Text fontSize={14} fontWeight="bold" color={day === index ? scheme.onPrimaryContainer : scheme.onSurface}>{title}</Text>
              <Text fontSize={12} color={day === index ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{date}</Text>
            </Pressable>
          ))}
        </ScrollViewContent>
      </ScrollView>
      <View layout={{ padding: 12, gap: 8, borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: 22 }}>
        <View layout={{ flexDirection: 'row', gap: 22 }}>
          {[t.hourLabel, t.minuteLabel].map((label) => <Text key={label} layout={{ flex: 1 }} textAlign="center" fontSize={11}
            fontWeight="bold" color={scheme.onSurfaceVariant}>{label}</Text>)}
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center' }}>
          <View layout={{ position: 'absolute', top: 54, left: 0, right: 0, height: 54 }}
            style={{ background: scheme.primaryContainer, cornerRadius: 16 }} />
          <Wheel label={t.hourLabel} value={hour} max={23} onChange={(v) => setMinutes(current + (v - hour) * 60)} />
          <Text layout={{ width: 22 }} textAlign="center" fontSize={28} fontWeight="bold" color={scheme.onPrimaryContainer}>:</Text>
          <Wheel label={t.minuteLabel} value={minute} max={59} onChange={(v) => setMinutes(current + v - minute)} />
        </View>
        <View layout={{ flexDirection: 'row', gap: 8, paddingTop: 4 }}>
          {[0, 15, 30, 45].map((v) => {
            const active = minutes !== undefined && minute === v;
            return (
              <Pressable key={v} label={t.minutePreset(pad(v))} selected={active} onPress={() => setMinutes(current + v - minute)}
                layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                <Text fontSize={14} fontWeight="semibold" color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{':' + pad(v)}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </RouteSheet>
  );
}
