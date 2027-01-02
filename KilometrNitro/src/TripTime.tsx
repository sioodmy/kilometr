import { useEffect, useMemo, useRef, useState } from 'react';
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  type ViewRef,
} from 'nitro-ui-renderer';
import { SystemPreferences } from 'app-systempreferences';
import { warsawNow } from '../../src/gtfs/geo';
import { getLocaleSync } from '../../src/i18n/locale';
import { getNationalTimetableEndDate, getTimetableEndDate, hasNationalDb } from '../../src/services/gtfsDatabase';
import { shape } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { Icon } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { AnimatedSegment, haptic } from './Motion';
import { RouteSheet } from './RouteSheet';

type Mode = 'departure' | 'arrival';
type Selection = { mode: Mode; seconds?: number };

const WHEEL_ROW_H = 44;
const WHEEL_DELTAS = [-2, -1, 0, 1, 2] as const;

const pad = (value: number) => String(value).padStart(2, '0');
const mod = (value: number, count: number) => ((value % count) + count) % count;
const nowMinutes = () => Math.floor(warsawNow().sec / 60);

/**
 * Zawijający się bębenek godzin/minut z ciągłym śledzeniem palca,
 * haptycznym klikiem na każdy krok i sprężynowym dosunięciem do środka.
 */
function Wheel({ label, value, count, onChange }: {
  label: string;
  value: number;
  count: number;
  onChange: (value: number) => void;
}) {
  const trackRef = useRef<ViewRef>(null);
  const state = useRef({ value, count, onChange });
  state.current = { value, count, onChange };

  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let startValue = 0;
    let lastSteps = 0;
    let activeAxisOffset = 0;

    gesture.onPan = (recognizer, view) => {
      const track = trackRef.current;
      const dy = recognizer.translation(view).y;
      if (recognizer.state === GestureRecognizerState.Began) {
        startValue = state.current.value;
        lastSteps = 0;
        activeAxisOffset = 0;
        return;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const steps = -Math.round(dy / WHEEL_ROW_H);
        activeAxisOffset = dy + steps * WHEEL_ROW_H;
        if (steps !== lastSteps) {
          lastSteps = steps;
          const next = mod(startValue + steps, state.current.count);
          if (state.current.value !== next) {
            haptic('selection');
            state.current.onChange(next);
          }
        }
        if (track) {
          const clamped = Math.max(-WHEEL_ROW_H * 0.45, Math.min(WHEEL_ROW_H * 0.45, activeAxisOffset));
          track.setTranslation(0, clamped, 0);
        }
        return;
      }
      if (
        recognizer.state === GestureRecognizerState.Ended ||
        recognizer.state === GestureRecognizerState.Cancelled
      ) {
        if (recognizer.state === GestureRecognizerState.Ended) {
          const velocityY = recognizer.velocity(view).y;
          const momentumSteps = Math.abs(velocityY) > 220
            ? -Math.round((Math.max(-1400, Math.min(1400, velocityY)) * 0.14) / WHEEL_ROW_H)
            : 0;
          if (momentumSteps !== 0) {
            const target = mod(startValue + lastSteps + momentumSteps, state.current.count);
            if (state.current.value !== target) {
              haptic('selection');
              state.current.onChange(target);
            }
          }
        }
        if (track) {
          if (SystemPreferences.motionEnabled()) {
            track.animateSpring(0.24, 0.82, () => track.setTranslation(0, 0, 0)).startAnimation();
          } else {
            track.setTranslation(0, 0, 0);
          }
        }
      }
    };
    return gesture;
  }, []);

  const rowHeight = WHEEL_ROW_H;
  return (
    <View
      gestureRecognizers={[pan]}
      layout={{ flex: 1, height: rowHeight * 5, overflow: 'hidden', justifyContent: 'center' }}
    >
      <View
        layout={{
          position: 'absolute',
          top: rowHeight * 2,
          left: 6,
          right: 6,
          height: rowHeight,
        }}
        style={{ background: scheme.primaryContainer, cornerRadius: 16 }}
      />
      <View ref={trackRef}>
        {WHEEL_DELTAS.map((delta) => {
          const n = mod(value + delta, count);
          const abs = Math.abs(delta);
          const isCenter = delta === 0;
          const fontSize = isCenter ? 34 : abs === 1 ? 22 : 16;
          const color = isCenter ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
          const opacity = isCenter ? 1 : abs === 1 ? 0.56 : 0.24;
          return (
            <Pressable
              key={delta}
              label={label + ' ' + pad(n)}
              selected={isCenter}
              haptic={isCenter ? 'none' : 'selection'}
              onPress={() => { if (!isCenter) onChange(n); }}
              layout={{ height: rowHeight, alignItems: 'center', justifyContent: 'center' }}
            >
              <Text
                fontSize={fontSize}
                fontWeight={isCenter ? 'bold' : abs === 1 ? 'semibold' : 'regular'}
                color={color}
                style={{ opacity }}
              >
                {pad(n)}
              </Text>
            </Pressable>
          );
        })}
      </View>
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
    const dateFmt = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const weekdayFmt = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    return Array.from({ length: limit + 1 }, (_, index) => {
      const d = new Date(base + index * 86400000);
      return {
        title: index === 0 ? t.dayToday : index === 1 ? t.dayTomorrow : weekdayFmt.format(d),
        date: dateFmt.format(d),
      };
    });
  }, [base, limit, t]);

  const now = nowMinutes();
  const maxMinutes = (limit + 1) * 1440 - 1;
  const current = minutes ?? now;
  const day = Math.min(limit, Math.max(0, Math.floor(current / 1440)));
  const hour = Math.floor(current / 60) % 24;
  const minute = current % 60;
  const past = minutes !== undefined && minutes < now;
  const dayLabel = day === 0 ? s.common.today : day === 1 ? s.common.tomorrow : days[day]?.date ?? '';
  const summary = minutes === undefined
    ? s.common.now
    : mode === 'arrival'
      ? t.selectedArrival(dayLabel, pad(hour), pad(minute))
      : t.selectedDeparture(dayLabel, pad(hour), pad(minute));

  function reset() {
    setMode('departure');
    setMinutes(undefined);
  }

  function selectMode(next: Mode) {
    setMode(next);
    if (next === 'arrival' && (minutes === undefined || minutes <= now)) {
      setMinutes(Math.min(maxMinutes, now + 30));
    }
  }

  function selectMinutePreset(targetMinute: number) {
    const candidate = current + targetMinute - minute;
    // Jeśli użytkownik jest na "teraz" i klika wcześniejszą minutę w bieżącej godzinie (np. :00 o 13:57),
    // przeskakujemy do następnej godziny zamiast cofać się w przeszłość.
    const next = minutes === undefined && candidate < now
      ? Math.min(maxMinutes, candidate + 60)
      : Math.max(0, Math.min(maxMinutes, candidate));
    setMinutes(next);
  }

  const quick = mode === 'departure' ? [0, 15, 30, 60] : [15, 30, 45, 60];
  const labels: Record<number, string> = {
    0: s.common.now,
    15: s.common.add15,
    30: s.common.add30,
    45: s.common.add45,
    60: s.common.add60,
  };
  const estimatedDayWidth = 74;
  const daysContentWidth = days.length * estimatedDayWidth + Math.max(0, days.length - 1) * 8 + 40;

  return (
    <RouteSheet
      height={past ? 784 : 736}
      scrollable={false}
      action={t.confirmAction}
      onClose={onCancel}
      onConfirm={() => onConfirm({ mode, seconds: minutes === undefined ? undefined : minutes * 60 })}
      header={
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Text fontSize={22} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{t.title}</Text>
          {minutes !== undefined && (mode === 'arrival' || day > 0) && (
            <Pressable
              label={s.common.now}
              onPress={reset}
              haptic="selection"
              layout={{ minHeight: 44, paddingHorizontal: 14, justifyContent: 'center' }}
              style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}
            >
              <Text fontSize={13} fontWeight="bold" color={scheme.onSecondaryContainer}>{s.common.now}</Text>
            </Pressable>
          )}
          <IconButton icon="close" label={s.common.close} onPress={onCancel} />
        </View>
      }
      footer={past ? (
        <Pressable
          label={t.switchTomorrow}
          onPress={() => setMinutes(Math.min(maxMinutes, current + 1440))}
          haptic="selection"
          layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 10 }}
          style={{ background: scheme.warningContainer, cornerRadius: 16 }}
        >
          <Icon name="schedule" size={16} color={scheme.onWarningContainer} />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={12} color={scheme.onWarningContainer}>{t.pastWarning}</Text>
            <Text fontSize={13} fontWeight="bold" color={scheme.onWarningContainer}>{t.switchTomorrow}</Text>
          </View>
        </Pressable>
      ) : (
        <View layout={{ flexDirection: 'row', alignSelf: 'center', alignItems: 'center', minHeight: 30, gap: 6 }}>
          <Icon name={mode === 'departure' ? 'schedule' : 'flag'} size={14} color={scheme.primary} />
          <Text fontSize={14} fontWeight="semibold" color={scheme.onSurface}>{summary}</Text>
        </View>
      )}
    >
      <AnimatedSegment<Mode>
        value={mode}
        onChange={selectMode}
        options={[
          { value: 'departure', label: t.modeDeparture, icon: 'schedule' },
          { value: 'arrival', label: t.modeArrival, icon: 'flag' },
        ]}
      />

      <View layout={{ flexDirection: 'row', gap: 8 }}>
        {quick.map((add) => {
          const active = add === 0
            ? minutes === undefined
            : minutes !== undefined && minutes === now + add;
          return (
            <Pressable
              key={add}
              label={labels[add]}
              selected={active}
              haptic="selection"
              onPress={() => add
                ? setMinutes(Math.min(maxMinutes, (minutes ?? now) + add))
                : reset()}
              layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
              style={{
                background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
                cornerRadius: shape.full,
              }}
            >
              <Text
                fontSize={13}
                fontWeight="bold"
                color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
              >
                {labels[add]}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <ScrollView layout={{ height: 60, flexShrink: 0, marginHorizontal: -20 }} showsHorizontalScrollIndicator={false} showsVerticalScrollIndicator={false}>
        <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, width: daysContentWidth, paddingHorizontal: 20 }}>
          {days.map(({ title, date }, index) => {
            const active = day === index;
            return (
              <Pressable
                key={index}
                label={title + ', ' + date}
                selected={active}
                haptic="selection"
                onPress={() => setMinutes(Math.min(maxMinutes, index * 1440 + (current % 1440)))}
                layout={{
                  minWidth: estimatedDayWidth,
                  minHeight: 56,
                  paddingHorizontal: 12,
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 2,
                }}
                style={{
                  background: active ? scheme.primaryContainer : scheme.surfaceContainerLow,
                  cornerRadius: 18,
                }}
              >
                <Text
                  fontSize={11}
                  fontWeight={active ? 'bold' : 'semibold'}
                  color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
                >
                  {title}
                </Text>
                <Text
                  fontSize={14}
                  fontWeight="bold"
                  color={active ? scheme.onPrimaryContainer : scheme.onSurface}
                >
                  {date}
                </Text>
              </Pressable>
            );
          })}
        </ScrollViewContent>
      </ScrollView>

      <View
        layout={{ paddingHorizontal: 12, paddingTop: 10, paddingBottom: 12, gap: 6 }}
        style={{ background: scheme.surfaceContainerLow, cornerRadius: 24 }}
      >
        <View layout={{ flexDirection: 'row', paddingHorizontal: 6, gap: 18 }}>
          {[t.hourLabel, t.minuteLabel].map((label) => (
            <Text
              key={label}
              layout={{ flex: 1 }}
              textAlign="center"
              fontSize={11}
              fontWeight="semibold"
              color={scheme.onSurfaceVariant}
            >
              {label.toUpperCase()}
            </Text>
          ))}
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center' }}>
          <Wheel
            label={t.hourLabel}
            value={hour}
            count={24}
            onChange={(v) => setMinutes(Math.min(maxMinutes, day * 1440 + v * 60 + minute))}
          />
          <Text
            layout={{ width: 18, alignSelf: 'center' }}
            textAlign="center"
            fontSize={30}
            fontWeight="bold"
            color={scheme.onSurface}
          >
            :
          </Text>
          <Wheel
            label={t.minuteLabel}
            value={minute}
            count={60}
            onChange={(v) => setMinutes(Math.min(maxMinutes, day * 1440 + hour * 60 + v))}
          />
        </View>
        <View layout={{ flexDirection: 'row', gap: 8, paddingTop: 4 }}>
          {[0, 15, 30, 45].map((v) => {
            const active = minutes !== undefined && minute === v;
            return (
              <Pressable
                key={v}
                label={t.minutePreset(pad(v))}
                selected={active}
                haptic="selection"
                onPress={() => selectMinutePreset(v)}
                layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                style={{
                  background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
                  cornerRadius: shape.full,
                }}
              >
                <Text
                  fontSize={13}
                  fontWeight="semibold"
                  color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
                >
                  {':' + pad(v)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </RouteSheet>
  );
}
