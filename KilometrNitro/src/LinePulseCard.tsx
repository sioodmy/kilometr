import { useEffect, useMemo, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { warsawNow } from '../../src/gtfs/geo';
import {
  ensureDelayTelemetry,
  getCachedLinePulse,
  type LinePulseHour,
} from '../../src/services/delayTelemetry';
import { shape } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { Icon } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';

type DayType = 'weekday' | 'saturday' | 'sunday';

const ANCHOR_HOURS = new Set([5, 12, 18, 22]);
const BAR_TRACK_HEIGHT = 64;
const BAR_MIN_HEIGHT = 12;
const BAR_EMPTY_HEIGHT = 8;

function formatHour(hour: number): string {
  return `${String(((hour % 24) + 24) % 24).padStart(2, '0')}:00`;
}

function formatHourShort(hour: number): string {
  return String(((hour % 24) + 24) % 24).padStart(2, '0');
}

function toneForDelay(delaySec: number): 'calm' | 'busy' | 'heavy' {
  if (delaySec >= 300) return 'heavy';
  if (delaySec >= 150) return 'busy';
  return 'calm';
}

function toneColor(tone: 'calm' | 'busy' | 'heavy'): string {
  if (tone === 'heavy') return scheme.error;
  if (tone === 'busy') return scheme.warning;
  return scheme.primary;
}

export function LinePulseCard({
  city,
  line,
  dayType,
  direction,
  isToday,
}: {
  city: string;
  line: string;
  dayType: DayType;
  direction?: string;
  isToday: boolean;
}) {
  const s = useStrings();
  const t = s.linePulse;
  const [revision, setRevision] = useState(0);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    const cleanCity = city.trim();
    if (!cleanCity) return undefined;
    void ensureDelayTelemetry(cleanCity).then(
      () => {
        if (active) setRevision((v) => v + 1);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [city]);

  const pulse = useMemo(
    () => getCachedLinePulse(city, line, dayType, direction),
    [city, line, dayType, direction, revision],
  );

  useEffect(() => {
    setSelectedHour(null);
  }, [city, line, dayType, direction]);

  if (!pulse) return null;

  const currentHour = Math.floor(warsawNow().sec / 3600) % 24;
  const currentSlot = isToday
    ? pulse.hours.find((item) => item?.hour === currentHour) ?? null
    : null;

  let peakSlot: LinePulseHour | null = null;
  let maxDelaySec = 0;
  for (const slot of pulse.hours) {
    if (!slot) continue;
    if (slot.typicalDelaySec > maxDelaySec) {
      maxDelaySec = slot.typicalDelaySec;
      peakSlot = slot;
    }
  }

  const defaultHour =
    isToday && currentHour >= pulse.startHour && currentHour < pulse.startHour + pulse.hours.length
      ? currentHour
      : peakSlot?.hour ?? pulse.hours.find(Boolean)?.hour ?? pulse.startHour;
  const activeHour = selectedHour ?? defaultHour;
  const activeIndex = Math.max(
    0,
    Math.min(pulse.hours.length - 1, activeHour - pulse.startHour),
  );
  const activeSlot = pulse.hours[activeIndex];

  const liveDeltaSec =
    isToday && pulse.live && currentSlot
      ? pulse.live.avgDelaySec - currentSlot.typicalDelaySec
      : isToday && pulse.live && pulse.live.avgDelaySec >= 240
        ? pulse.live.avgDelaySec
        : 0;
  const slowerNow = liveDeltaSec >= 180;
  const slowerNowMin = Math.round(liveDeltaSec / 60);

  let verdict = t.verdictOnTime;
  if (slowerNow) {
    verdict = t.verdictSlowerNow;
  } else if (peakSlot && peakSlot.typicalDelaySec >= 300) {
    verdict = t.verdictPeak(formatHour(peakSlot.hour));
  } else if (peakSlot && peakSlot.typicalDelaySec >= 180) {
    verdict = t.verdictBusy(formatHour(peakSlot.hour));
  }

  const [badgeBg, badgeFg] =
    pulse.onTimePct >= 80
      ? [scheme.successContainer, scheme.onSuccessContainer]
      : pulse.onTimePct >= 60
        ? [scheme.warningContainer, scheme.onWarningContainer]
        : [scheme.errorContainer, scheme.onErrorContainer];

  const scaleSec = Math.max(360, maxDelaySec);

  const summarizeSlot = (hour: number, slot: LinePulseHour | null): string => {
    const label = formatHour(hour);
    if (!slot) return t.readoutNoData(label);
    const avgMin = Math.round(slot.typicalDelaySec / 60);
    const upperMin = Math.max(avgMin, Math.round(slot.p90DelaySec / 60));
    if (avgMin < 1 && upperMin < 3) return t.readoutQuiet(label);
    if (upperMin >= avgMin + 2) return t.readoutDelayRange(label, Math.max(1, avgMin), upperMin);
    return t.readoutDelay(label, Math.max(1, avgMin));
  };

  const readoutText = summarizeSlot(activeHour, activeSlot);
  const activeIsNow = isToday && activeHour === currentHour;

  // Propozycja wyjścia godzinę później tylko gdy aktualny slot wyraźnie wolniejszy.
  const tipSlot = isToday ? currentSlot : activeSlot;
  const nextSlot = tipSlot
    ? pulse.hours.find((item) => item?.hour === tipSlot.hour + 1) ?? null
    : null;
  const betterLater =
    tipSlot &&
    nextSlot &&
    tipSlot.typicalDelaySec >= 240 &&
    nextSlot.sampleCount >= 5 &&
    tipSlot.typicalDelaySec - nextSlot.typicalDelaySec >= 180
      ? {
          hour: formatHour(nextSlot.hour),
          savingMin: Math.round((tipSlot.typicalDelaySec - nextSlot.typicalDelaySec) / 60),
        }
      : null;

  const weatherNote =
    isToday && pulse.weather && pulse.weather.condition !== 'dry'
      ? pulse.weather.condition === 'freezing'
        ? { icon: 'warning' as const, text: t.weatherFreezing(pulse.weather.tempC) }
        : pulse.weather.condition === 'snow'
          ? { icon: 'ac-unit' as const, text: t.weatherSnow(pulse.weather.tempC) }
          : { icon: 'water-drop' as const, text: t.weatherRain(pulse.weather.tempC) }
      : null;

  return (
    <View
      layout={{ padding: 16, gap: 14 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}
    >
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={17} lineHeight={22} fontWeight="bold" color={scheme.onSurface} numberOfLines={2}>
            {verdict}
          </Text>
          {slowerNow && (
            <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>
              {t.liveDeltaNow(slowerNowMin)}
            </Text>
          )}
        </View>
        <View
          layout={{
            paddingHorizontal: 12,
            paddingVertical: 6,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
            flexShrink: 0,
          }}
          style={{ background: badgeBg, cornerRadius: shape.full }}
        >
          <Text fontSize={14} fontWeight="bold" color={badgeFg}>{`${pulse.onTimePct}%`}</Text>
          <Text fontSize={11.5} fontWeight="semibold" color={badgeFg}>{t.onTimeBadge}</Text>
        </View>
      </View>

      <View layout={{ gap: 6 }}>
        <View
          layout={{
            flexDirection: 'row',
            alignItems: 'flex-end',
            height: BAR_TRACK_HEIGHT + 10,
            gap: 3,
          }}
        >
          {pulse.hours.map((slot, idx) => {
            const hour = pulse.startHour + idx;
            const selected = hour === activeHour;
            const isNow = isToday && hour === currentHour;
            const barHeight = slot
              ? Math.max(
                  BAR_MIN_HEIGHT,
                  Math.min(
                    BAR_TRACK_HEIGHT,
                    Math.round(BAR_MIN_HEIGHT + (slot.typicalDelaySec / scaleSec) * (BAR_TRACK_HEIGHT - BAR_MIN_HEIGHT)),
                  ),
                )
              : BAR_EMPTY_HEIGHT;
            const fill = slot
              ? selected || isNow
                ? toneColor(toneForDelay(slot.typicalDelaySec))
                : toneForDelay(slot.typicalDelaySec) === 'heavy'
                  ? scheme.error
                  : toneForDelay(slot.typicalDelaySec) === 'busy'
                    ? scheme.warning
                    : scheme.outline
              : scheme.surfaceContainerHighest;
            const opacity = slot ? (selected || isNow ? 1 : 0.42) : 0.55;
            return (
              <Pressable
                key={hour}
                haptic="selection"
                selected={selected}
                label={t.barA11y(summarizeSlot(hour, slot))}
                onPress={() => setSelectedHour(hour)}
                layout={{
                  flex: 1,
                  minWidth: 0,
                  height: BAR_TRACK_HEIGHT + 10,
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  gap: 4,
                }}
              >
                <View
                  layout={{ width: '100%', height: barHeight }}
                  style={{ background: fill, opacity, cornerRadius: shape.full }}
                />
                <View
                  layout={{ width: 4, height: 4 }}
                  style={{
                    background: isNow ? scheme.primary : 'transparent',
                    cornerRadius: 2,
                  }}
                />
              </Pressable>
            );
          })}
        </View>

        <View layout={{ flexDirection: 'row', gap: 3 }}>
          {pulse.hours.map((_, idx) => {
            const hour = pulse.startHour + idx;
            const showAnchor = ANCHOR_HOURS.has(hour);
            return (
              <View key={hour} layout={{ flex: 1, minWidth: 0, alignItems: 'center' }}>
                {showAnchor && (
                  <Text
                    fontSize={10.5}
                    fontWeight={hour === activeHour ? 'bold' : 'medium'}
                    color={scheme.onSurfaceVariant}
                    numberOfLines={1}
                    style={{ opacity: hour === activeHour ? 1 : 0.72 }}
                  >
                    {formatHourShort(hour)}
                  </Text>
                )}
              </View>
            );
          })}
        </View>
      </View>

      <View
        layout={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          minHeight: 44,
          paddingHorizontal: 13,
          paddingVertical: 10,
        }}
        style={{ background: scheme.surfaceContainerHigh, cornerRadius: 16 }}
      >
        {activeIsNow && (
          <View
            layout={{ paddingHorizontal: 8, paddingVertical: 3, flexShrink: 0 }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}
          >
            <Text fontSize={11} fontWeight="bold" color={scheme.onPrimaryContainer}>
              {t.nowTag}
            </Text>
          </View>
        )}
        <Text
          layout={{ flex: 1, minWidth: 0 }}
          fontSize={13.5}
          fontWeight="semibold"
          color={scheme.onSurface}
          numberOfLines={2}
        >
          {readoutText}
        </Text>
      </View>

      {(betterLater || weatherNote) && (
        <View layout={{ gap: 6, paddingHorizontal: 2 }}>
          {betterLater && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <Icon name="schedule" size={15} color={scheme.onSurfaceVariant} />
              <Text layout={{ flex: 1, minWidth: 0 }} fontSize={12.5} color={scheme.onSurfaceVariant}>
                {t.betterLater(betterLater.hour, betterLater.savingMin)}
              </Text>
            </View>
          )}
          {weatherNote && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <Icon name={weatherNote.icon} size={15} color={scheme.onSurfaceVariant} />
              <Text layout={{ flex: 1, minWidth: 0 }} fontSize={12.5} color={scheme.onSurfaceVariant}>
                {weatherNote.text}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}
