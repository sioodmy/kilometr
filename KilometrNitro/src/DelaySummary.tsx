import { useEffect, useMemo, useState } from 'react';
import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import type { CityId } from '../../src/cities';
import { distanceMeters, normalizePolish } from '../../src/gtfs/geo';
import { getLocaleSync } from '../../src/i18n';
import { useActiveCityId } from '../../src/services/cityStore';
import {
  ensureDelayTelemetry,
  getCachedCityDelaySummary,
  type CityDelayBottleneck,
  type CityDelaySummary,
} from '../../src/services/delayTelemetry';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import {
  getCachedNews,
  loadNewsCache,
  subscribeNewsCache,
  type MpkNewsItem,
} from '../../src/services/mpkNews';
import { gtfsStore } from '../../src/services/routing/store';
import { shape } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { useThemeSetting } from '../../src/theme/personalization';
import type { LegMode } from '../../src/types/models';
import { RouteLineBadge } from './ConnectionVisuals';
import { Divider } from './Controls';
import { Icon, type IconName } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { AnimatedSegment } from './Motion';
import { useKilometrNavigation } from './navigation';
import { formatStopTitle } from './textFormat';

const ANCHOR_HOURS = new Set([5, 9, 13, 17, 21]);

function formatDelayMin(sec: number, signed = true): string {
  const min = Math.max(0, sec) / 60;
  const rounded = Math.round(min * 10) / 10;
  const locale = getLocaleSync();
  const sep = locale === 'en' ? '.' : ',';
  const body = rounded.toFixed(1).replace('.', sep);
  if (!signed) return body;
  return rounded > 0 ? `+${body}` : body;
}

function formatHour(hour: number): string {
  return `${String(((hour % 24) + 24) % 24).padStart(2, '0')}:00`;
}

function formatHourShort(hour: number): string {
  return String(((hour % 24) + 24) % 24).padStart(2, '0');
}

function delayTone(sec: number): 'ok' | 'warn' | 'heavy' {
  if (sec >= 300) return 'heavy';
  if (sec >= 120) return 'warn';
  return 'ok';
}

function delayToneColor(tone: 'ok' | 'warn' | 'heavy'): string {
  if (tone === 'heavy') return scheme.error;
  if (tone === 'warn') return scheme.warning;
  return scheme.success;
}

function parseMode(raw: string): LegMode {
  const m = raw.trim().toLowerCase();
  if (m === 'tram') return 'tram';
  if (m === 'train' || m === 'rail') return 'train';
  if (m === 'subway') return 'subway';
  if (m === 'trolleybus') return 'trolleybus';
  return 'bus';
}

/** Lekka pigułka numeru linii bez ikony pojazdu (do list komunikatów i rankingów). */
export function CompactLinePill({
  line,
  mode = 'bus',
  cityId,
}: {
  line: string;
  mode?: LegMode;
  cityId: CityId;
}) {
  const { bg, fg, normalizedLine } = resolveLineBadgeIdentity({
    mode,
    line,
    compact: true,
    cityId,
  });
  return (
    <View
      layout={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        minHeight: 22,
        minWidth: 28,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
      style={{ background: bg, cornerRadius: shape.full, cornerCurve: 'continuous' }}
    >
      <Text fontSize={12} lineHeight={15} fontWeight="bold" numberOfLines={1} color={fg}>
        {normalizedLine || line}
      </Text>
    </View>
  );
}

export function useCityDelaySummary(city: CityId, revision = 0): CityDelaySummary | null {
  const [telemetryRev, setTelemetryRev] = useState(0);

  useEffect(() => {
    let active = true;
    void ensureDelayTelemetry(city).then(
      () => {
        if (active) setTelemetryRev((v) => v + 1);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [city, revision]);

  return useMemo(
    () => {
      void telemetryRev;
      void revision;
      return getCachedCityDelaySummary(city);
    },
    [city, telemetryRev, revision],
  );
}

function HourlyBars({
  summary,
  height,
  selectedHour,
  onSelectHour,
}: {
  summary: CityDelaySummary;
  height: number;
  selectedHour?: number;
  onSelectHour?: (hour: number) => void;
}) {
  const s = useStrings();
  const bars = summary.hours;
  if (!bars.length) return null;

  const maxSec = Math.max(
    180,
    summary.isLive ? summary.avgDelaySec : 0,
    ...bars.map((slot) => slot?.typicalDelaySec ?? 0),
  );
  const accent = delayToneColor(delayTone(summary.avgDelaySec));

  return (
    <View layout={{ gap: 5 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'flex-end', height, gap: 3 }}>
        {bars.map((slot, idx) => {
          const hour = summary.startHour + idx;
          const isNow = summary.isLive && hour === summary.currentHour;
          const isSelected = selectedHour !== undefined && hour === selectedHour;
          const valSec = isNow ? summary.avgDelaySec : slot?.typicalDelaySec ?? 0;
          const barHeight =
            slot || isNow
              ? Math.max(6, Math.min(height, Math.round(6 + (valSec / maxSec) * (height - 6))))
              : 5;
          const isFuture = summary.isLive && hour > summary.currentHour;
          const bg = isSelected
            ? scheme.onSurface
            : isNow
              ? accent
              : scheme.onSurfaceVariant;
          const opacity = isSelected ? 1 : isNow ? 1 : slot ? (isFuture ? 0.16 : 0.32) : 0.1;

          const bar = (
            <View
              layout={{ width: '100%', height: barHeight }}
              style={{ background: bg, opacity, cornerRadius: shape.full }}
            />
          );

          if (!onSelectHour) {
            return (
              <View
                key={hour}
                layout={{ flex: 1, minWidth: 0, height, justifyContent: 'flex-end' }}
              >
                {bar}
              </View>
            );
          }

          return (
            <Pressable
              key={hour}
              haptic="selection"
              selected={isSelected}
              label={s.news.delay.hourBarA11y(formatHour(hour))}
              onPress={() => onSelectHour(hour)}
              layout={{ flex: 1, minWidth: 0, height, justifyContent: 'flex-end' }}
            >
              {bar}
            </Pressable>
          );
        })}
      </View>
      <View layout={{ flexDirection: 'row', gap: 3 }}>
        {bars.map((_, idx) => {
          const hour = summary.startHour + idx;
          const show = ANCHOR_HOURS.has(hour);
          return (
            <View key={hour} layout={{ flex: 1, minWidth: 0, alignItems: 'center' }}>
              {show && (
                <Text
                  fontSize={10.5}
                  fontWeight={selectedHour === hour ? 'bold' : 'medium'}
                  color={scheme.onSurfaceVariant}
                  numberOfLines={1}
                >
                  {formatHourShort(hour)}
                </Text>
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

/** Duży, minimalistyczny kafel średniego opóźnienia na górze ekranu Komunikaty. */
export function CityDelayHeroCard({
  summary,
  onOpenSummary,
  onOpenMap,
}: {
  summary: CityDelaySummary;
  onOpenSummary: () => void;
  onOpenMap: () => void;
}) {
  const s = useStrings();
  const d = s.news.delay;
  const tone = delayTone(summary.avgDelaySec);
  const accent = delayToneColor(tone);
  const numText = summary.isLive
    ? formatDelayMin(summary.avgDelaySec, true)
    : `~${formatDelayMin(summary.avgDelaySec, false)}`;
  const normText =
    summary.isLive && summary.typicalDelaySec !== null
      ? d.norm(formatDelayMin(summary.typicalDelaySec, true))
      : null;

  return (
    <View
      layout={{ padding: 18, gap: 14, marginTop: 4, marginBottom: 6 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, cornerCurve: 'continuous' }}
    >
      <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
        <Pressable
          label={`${d.openStatsA11y}: ${numText} ${d.unitMin}`}
          onPress={onOpenSummary}
          layout={{ flex: 1, minWidth: 0, gap: 6 }}
        >
          <View layout={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
            <Text
              fontSize={52}
              lineHeight={54}
              fontWeight="bold"
              color={summary.isLive ? accent : scheme.onSurface}
              numberOfLines={1}
            >
              {numText}
            </Text>
            <Text fontSize={18} lineHeight={22} fontWeight="semibold" color={scheme.onSurfaceVariant}>
              {d.unitMin}
            </Text>
          </View>
          <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <Text fontSize={13} color={scheme.onSurfaceVariant}>
              {summary.isLive ? d.avgNow : d.offlineProfile}
            </Text>
            {normText && (
              <Text fontSize={13} fontWeight="semibold" color={accent}>
                {normText}
              </Text>
            )}
          </View>
        </Pressable>

        <Pressable
          label={s.home.liveMapA11y}
          onPress={onOpenMap}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}
        >
          <Icon name="map" size={20} color={scheme.onSurface} />
        </Pressable>
      </View>

      {summary.hours.length > 0 && (
        <Pressable label={d.openStatsA11y} onPress={onOpenSummary}>
          <HourlyBars summary={summary} height={36} />
        </Pressable>
      )}
    </View>
  );
}

function weatherBadge(
  weather: NonNullable<CityDelaySummary['weather']>,
  d: ReturnType<typeof useStrings>['news']['delay'],
): { icon: IconName; label: string; impactLabel: string | null; adverse: boolean } {
  const temp = `${weather.tempC}°C`;
  if (weather.condition === 'rain') {
    return { icon: 'water-drop', label: `${d.weatherRain} · ${temp}`, impactLabel: d.weatherImpactRain, adverse: true };
  }
  if (weather.condition === 'snow') {
    return { icon: 'ac-unit', label: `${d.weatherSnow} · ${temp}`, impactLabel: d.weatherImpactSnow, adverse: true };
  }
  if (weather.condition === 'freezing') {
    return { icon: 'warning', label: `${d.weatherFreezing} · ${temp}`, impactLabel: d.weatherImpactFreezing, adverse: true };
  }
  return { icon: 'wb-sunny', label: temp, impactLabel: null, adverse: false };
}

const COORD_LABEL_RE = /^-?\d+\.\d+\s*,\s*-?\d+\.\d+$/;

function formatPlaceTitle(label: string): string {
  const parts = label.split('\u2192').map((part) => formatStopTitle(part.trim())).filter(Boolean);
  return parts.length > 1 ? parts.join(' \u2192 ') : formatStopTitle(label);
}

/** Zamienia surowe współrzędne (np. feed bez nazw przystanków) na najbliższy przystanek z GTFS. */
function resolveBottleneckLabel(item: CityDelayBottleneck): string {
  if (!COORD_LABEL_RE.test(item.label.trim())) {
    return formatPlaceTitle(item.label);
  }
  if (!gtfsStore.isLoaded || gtfsStore.stops.size === 0) {
    return formatPlaceTitle(item.label);
  }
  let nearestName: string | null = null;
  let nearestDist = 450;
  for (const stop of gtfsStore.stops.values()) {
    const dist = distanceMeters(item.lat, item.lon, stop.stop_lat, stop.stop_lon);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestName = stop.stop_name;
    }
  }
  return nearestName ? formatStopTitle(nearestName) : formatPlaceTitle(item.label);
}

function noticeTypeLabel(
  disruptionType: NonNullable<MpkNewsItem['disruption']>['disruption_type'],
  detail: ReturnType<typeof useStrings>['news']['detail'],
): string | null {
  switch (disruptionType) {
    case 'accident': return detail.typeAccident;
    case 'infrastructure_failure': return detail.typeInfra;
    case 'planned_works': return detail.typeWorks;
    case 'event': return detail.typeEvent;
    case 'weather': return detail.typeWeather;
    default: return null;
  }
}

/** Dopasowuje komunikat MPK wyłącznie wtedy, gdy wymienia przystanek lub korytarz danego miejsca. */
function findMatchingNoticeCause(
  item: CityDelayBottleneck,
  news: readonly MpkNewsItem[],
  nowMs: number,
  detail: ReturnType<typeof useStrings>['news']['detail'],
): string | null {
  const placeTokens = [item.fromStop, item.toStop, ...item.label.split('\u2192')]
    .map((part) => normalizePolish(part ?? '').trim())
    .filter((norm) => norm.length >= 4 && !COORD_LABEL_RE.test(norm));
  if (!placeTokens.length) return null;

  for (const notice of news) {
    if (notice.source === 'gps') continue;
    const alert = notice.disruption;
    if (alert?.is_resolved) continue;
    if (alert?.valid_to && Date.parse(alert.valid_to) < nowMs) continue;
    const haystack = normalizePolish([
      notice.title,
      alert?.corridor?.label ?? '',
      alert?.corridor?.from_stop ?? '',
      alert?.corridor?.to_stop ?? '',
      ...(alert?.corridor?.stops ?? []),
    ].join(' '));
    if (!haystack) continue;
    if (!placeTokens.some((token) => haystack.includes(token))) continue;

    const typed = alert ? noticeTypeLabel(alert.disruption_type, detail) : null;
    if (typed) return typed;
    const glance = alert?.glance?.problem?.trim();
    if (glance) return glance;
  }
  return null;
}

function bottleneckCauseText(
  item: CityDelayBottleneck,
  news: readonly MpkNewsItem[],
  nowMs: number,
  s: ReturnType<typeof useStrings>,
  weatherImpact: string | null,
): string {
  const d = s.news.delay;
  const matchedNews = findMatchingNoticeCause(item, news, nowMs, s.news.detail);
  const parts: string[] = [];

  if (matchedNews) {
    parts.push(matchedNews);
  } else {
    switch (item.cause) {
      case 'tram_stall':
        parts.push(d.causeTramStall);
        break;
      case 'bus_congestion':
        parts.push(d.causeBusCongestion);
        break;
      case 'mixed_congestion':
        parts.push(d.causeMixedCongestion);
        break;
      case 'above_normal':
        parts.push(
          typeof item.deltaVsTypicalSec === 'number' && item.deltaVsTypicalSec >= 60
            ? d.aboveNormalDelta(formatDelayMin(item.deltaVsTypicalSec, true))
            : d.causeAboveNormal,
        );
        break;
      case 'chronic':
        parts.push(d.causeChronic);
        break;
      default:
        parts.push(d.causeSlowSegment);
        break;
    }
  }

  if (item.stalledVehicles > 0) {
    parts.push(d.stalledCount(item.stalledVehicles));
  } else if (item.affectedVehicles > 0) {
    parts.push(d.affectedShort(item.affectedVehicles));
  }

  if (
    !matchedNews &&
    item.cause !== 'above_normal' &&
    typeof item.deltaVsTypicalSec === 'number' &&
    item.deltaVsTypicalSec >= 180
  ) {
    parts.push(d.aboveNormalDelta(formatDelayMin(item.deltaVsTypicalSec, true)));
  }

  if (!matchedNews && parts.length < 3 && weatherImpact && item.cause !== 'chronic') {
    parts.push(weatherImpact);
  }

  return parts.join(' · ');
}

function updatedLabel(updatedAtMs: number | null, d: ReturnType<typeof useStrings>['news']['delay']): string {
  if (!updatedAtMs) return d.offlineProfile;
  const ageMin = Math.max(0, Math.round((Date.now() - updatedAtMs) / 60_000));
  return ageMin < 1 ? d.updatedNow : d.updatedMinAgo(ageMin);
}

/** Modalne podsumowanie bento ze wszystkimi realnymi statystykami opóźnień miasta. */
export function DelaySummary() {
  useThemeSetting();
  const s = useStrings();
  const d = s.news.delay;
  const city = useActiveCityId();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const summary = useCityDelaySummary(city);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const [rankTab, setRankTab] = useState<'lines' | 'places'>('lines');
  const [news, setNews] = useState<MpkNewsItem[]>(() => getCachedNews() ?? []);

  useEffect(() => {
    setSelectedHour(null);
  }, [city]);

  useEffect(() => {
    let active = true;
    const apply = (next: MpkNewsItem[] | null) => {
      if (active && next) setNews(next);
    };
    apply(getCachedNews());
    void loadNewsCache(city).then(apply).catch(() => undefined);
    const unsub = subscribeNewsCache(() => apply(getCachedNews()));
    return () => {
      active = false;
      unsub();
    };
  }, [city]);

  if (!summary) {
    return (
      <View layout={{ flex: 1, padding: 20, justifyContent: 'center', gap: 14 }} style={{ background: scheme.surface }}>
        <Text fontSize={18} fontWeight="bold" color={scheme.onSurface}>{s.city.name(city)}</Text>
        <Text fontSize={14} color={scheme.onSurfaceVariant}>{d.offlineProfile}</Text>
      </View>
    );
  }

  const tone = delayTone(summary.avgDelaySec);
  const accent = delayToneColor(tone);
  const wx = summary.weather ? weatherBadge(summary.weather, d) : null;
  const weatherBoostPct =
    summary.weather && summary.weather.condition !== 'dry' && summary.weather.bufferMultiplier > 1.02
      ? Math.round((summary.weather.bufferMultiplier - 1) * 100)
      : 0;

  const activeHour = selectedHour ?? summary.currentHour;
  const activeSlot = summary.hours.find((slot) => slot?.hour === activeHour) ?? null;
  const activeIsNow = summary.isLive && activeHour === summary.currentHour;
  const activeSec = activeIsNow ? summary.avgDelaySec : activeSlot?.typicalDelaySec ?? summary.avgDelaySec;
  const hourReadout = activeIsNow
    ? d.hourNow(formatHour(activeHour), `${formatDelayMin(activeSec, true)} ${d.unitMin}`)
    : d.hourTypical(formatHour(activeHour), `${formatDelayMin(activeSec, true)} ${d.unitMin}`);

  const hasTram = summary.modeAvgDelaySec.tram !== null;
  const hasBus = summary.modeAvgDelaySec.bus !== null;
  const tramSec = summary.modeAvgDelaySec.tram ?? 0;
  const busSec = summary.modeAvgDelaySec.bus ?? 0;
  const modeTotal = Math.max(1, tramSec + busSec);
  const tramShare = Math.max(12, Math.min(88, Math.round((tramSec / modeTotal) * 100)));

  const hasLines = summary.slowestLines.length > 0;
  const hasPlaces = summary.bottlenecks.length > 0;
  const hasGainPlaces = summary.bottlenecks.some((item) => item.isGain);
  const effectiveRank: 'lines' | 'places' =
    rankTab === 'places' && hasPlaces ? 'places' : hasLines ? 'lines' : 'places';
  const topAnomaly = summary.anomalies[0] ?? null;
  const nowMs = Date.now();
  const weatherImpact = weatherBoostPct > 0 && wx?.impactLabel ? wx.impactLabel : null;

  const resolveBadgeMode = (line: string, fallback: string): LegMode => {
    const mapped = summary.lineModes[line.trim().toUpperCase()];
    return parseMode(mapped || fallback);
  };

  const openMap = (focus?: { lat: number; lon: number }) => {
    nav.replace('LiveMap', focus ? { focus } : undefined);
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <Page horizontal={16} top={14} bottom={12} gap={10} showsVerticalScrollIndicator={false}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 2 }}>
          <View layout={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, flex: 1, minWidth: 0 }}>
            <Text fontSize={23} lineHeight={28} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>
              {s.city.name(city)}
            </Text>
            <Text fontSize={12.5} color={scheme.onSurfaceVariant} numberOfLines={1}>
              {updatedLabel(summary.updatedAtMs, d)}
            </Text>
          </View>
          {wx && (
            <View
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 5 }}
              style={{
                background: wx.adverse ? scheme.warningContainer : scheme.surfaceContainerHigh,
                cornerRadius: shape.full,
              }}
            >
              <Icon
                name={wx.icon}
                size={14}
                color={wx.adverse ? scheme.onWarningContainer : scheme.onSurfaceVariant}
              />
              <Text
                fontSize={12}
                fontWeight="semibold"
                color={wx.adverse ? scheme.onWarningContainer : scheme.onSurface}
              >
                {wx.label}
              </Text>
            </View>
          )}
        </View>

        {/* Główny kafel: średnia, p90, pasek punktualności i profil godzinowy */}
        <View
          layout={{ padding: 16, gap: 14 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, cornerCurve: 'continuous' }}
        >
          <View layout={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 10 }}>
            <View layout={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
              <Text fontSize={48} lineHeight={50} fontWeight="bold" color={summary.isLive ? accent : scheme.onSurface}>
                {summary.isLive ? formatDelayMin(summary.avgDelaySec, true) : `~${formatDelayMin(summary.avgDelaySec, false)}`}
              </Text>
              <Text fontSize={17} fontWeight="semibold" color={scheme.onSurfaceVariant}>{d.unitMin}</Text>
            </View>
            <View layout={{ alignItems: 'flex-end', gap: 2 }}>
              {summary.p90DelaySec !== null && (
                <Text fontSize={13.5} fontWeight="bold" color={scheme.onSurface}>
                  {d.p90Label(formatDelayMin(summary.p90DelaySec, true))}
                </Text>
              )}
              {summary.typicalDelaySec !== null && (
                <Text fontSize={12} color={scheme.onSurfaceVariant}>
                  {d.norm(formatDelayMin(summary.typicalDelaySec, true))}
                </Text>
              )}
            </View>
          </View>

          {summary.onTimePct !== null && (
            <View layout={{ gap: 6 }}>
              <View
                layout={{ flexDirection: 'row', height: 10, gap: 2, overflow: 'hidden' }}
                style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}
              >
                {summary.onTimePct > 0 && (
                  <View
                    layout={{ flex: summary.onTimePct, height: 10 }}
                    style={{ background: scheme.success, cornerRadius: shape.full }}
                  />
                )}
                {summary.onTimePct < 100 && (
                  <View
                    layout={{ flex: 100 - summary.onTimePct, height: 10 }}
                    style={{
                      background: tone === 'heavy' ? scheme.error : scheme.warning,
                      opacity: tone === 'heavy' ? 0.92 : 0.78,
                      cornerRadius: shape.full,
                    }}
                  />
                )}
              </View>
              <View layout={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text fontSize={12} fontWeight="semibold" color={scheme.onSurface}>
                  {`${summary.onTimePct}% ${d.onTime}`}
                </Text>
                <Text fontSize={12} color={scheme.onSurfaceVariant}>
                  {`${100 - summary.onTimePct}% ${d.delayedShort}`}
                </Text>
              </View>
            </View>
          )}

          {summary.hours.length > 0 && (
            <View layout={{ gap: 8 }}>
              <View layout={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <Text fontSize={12} fontWeight="semibold" color={scheme.onSurface}>{hourReadout}</Text>
                <Text fontSize={11.5} color={scheme.onSurfaceVariant}>{d.dayProfile}</Text>
              </View>
              <HourlyBars
                summary={summary}
                height={48}
                selectedHour={activeHour}
                onSelectHour={setSelectedHour}
              />
            </View>
          )}
        </View>

        {/* Drugi rząd bento: tram vs bus oraz pojazdy / wpływ pogody */}
        {(hasTram || hasBus || summary.activeVehicles > 0 || weatherBoostPct > 0) && (
          <View layout={{ flexDirection: 'row', gap: 10 }}>
            {(hasTram || hasBus) && (
              <View
                layout={{ flex: 1, padding: 14, justifyContent: 'space-between', gap: 10 }}
                style={{ background: scheme.surfaceContainer, cornerRadius: shape.large, cornerCurve: 'continuous' }}
              >
                <View layout={{ flexDirection: 'row', gap: 12 }}>
                  {hasTram && (
                    <View layout={{ flex: 1, gap: 3 }}>
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                        <Icon name="tram" size={14} color={scheme.onSurfaceVariant} />
                        <Text fontSize={11.5} fontWeight="semibold" color={scheme.onSurfaceVariant}>{d.tramShort}</Text>
                      </View>
                      <Text
                        fontSize={22}
                        lineHeight={25}
                        fontWeight="bold"
                        color={!hasBus || tramSec <= busSec ? scheme.success : scheme.warning}
                      >
                        {formatDelayMin(tramSec, false)}
                      </Text>
                    </View>
                  )}
                  {hasBus && (
                    <View layout={{ flex: 1, gap: 3 }}>
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                        <Icon name="directions-bus" size={14} color={scheme.onSurfaceVariant} />
                        <Text fontSize={11.5} fontWeight="semibold" color={scheme.onSurfaceVariant}>{d.busShort}</Text>
                      </View>
                      <Text
                        fontSize={22}
                        lineHeight={25}
                        fontWeight="bold"
                        color={!hasTram || busSec < tramSec ? scheme.success : scheme.warning}
                      >
                        {formatDelayMin(busSec, false)}
                      </Text>
                    </View>
                  )}
                </View>
                {hasTram && hasBus && (
                  <View
                    layout={{ flexDirection: 'row', height: 5, gap: 2, overflow: 'hidden' }}
                    style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}
                  >
                    <View
                      layout={{ flex: tramShare, height: 5 }}
                      style={{ background: tramSec <= busSec ? scheme.success : scheme.warning, cornerRadius: shape.full }}
                    />
                    <View
                      layout={{ flex: 100 - tramShare, height: 5 }}
                      style={{ background: busSec < tramSec ? scheme.success : scheme.warning, opacity: 0.45, cornerRadius: shape.full }}
                    />
                  </View>
                )}
              </View>
            )}

            {(summary.activeVehicles > 0 || weatherBoostPct > 0) && (
              <View
                layout={{ flex: 1, padding: 14, justifyContent: 'space-between', gap: 10 }}
                style={{ background: scheme.surfaceContainer, cornerRadius: shape.large, cornerCurve: 'continuous' }}
              >
                <View layout={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 6 }}>
                  <Text fontSize={26} lineHeight={28} fontWeight="bold" color={weatherBoostPct > 0 ? scheme.warning : scheme.onSurface}>
                    {weatherBoostPct > 0 ? `+${weatherBoostPct}%` : String(summary.activeVehicles)}
                  </Text>
                  <Text fontSize={12} color={scheme.onSurfaceVariant} numberOfLines={1}>
                    {weatherBoostPct > 0 && wx?.impactLabel
                      ? wx.impactLabel
                      : d.vehiclesCount(summary.activeVehicles)}
                  </Text>
                </View>
                <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {summary.trends.rising > 0 && (
                    <View
                      layout={{ paddingHorizontal: 8, paddingVertical: 3 }}
                      style={{ background: scheme.errorContainer, cornerRadius: shape.full }}
                    >
                      <Text fontSize={11.5} fontWeight="bold" color={scheme.onErrorContainer}>
                        {`↑ ${summary.trends.rising}`}
                      </Text>
                    </View>
                  )}
                  {summary.trends.falling > 0 && (
                    <View
                      layout={{ paddingHorizontal: 8, paddingVertical: 3 }}
                      style={{ background: scheme.successContainer, cornerRadius: shape.full }}
                    >
                      <Text fontSize={11.5} fontWeight="bold" color={scheme.onSuccessContainer}>
                        {`↓ ${summary.trends.falling}`}
                      </Text>
                    </View>
                  )}
                  {summary.trends.rising === 0 && summary.trends.stable > 0 && (
                    <View
                      layout={{ paddingHorizontal: 8, paddingVertical: 3 }}
                      style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}
                    >
                      <Text fontSize={11.5} fontWeight="bold" color={scheme.onSurfaceVariant}>
                        {`= ${summary.trends.stable}`}
                      </Text>
                    </View>
                  )}
                </View>
              </View>
            )}
          </View>
        )}

        {/* Aktywna anomalia GPS (tylko gdy wykryto zator) */}
        {topAnomaly && (
          <Pressable
            label={d.openHubOnMapA11y(topAnomaly.locationName)}
            onPress={() => openMap({ lat: topAnomaly.lat, lon: topAnomaly.lon })}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 12 }}
            style={{ background: scheme.errorContainer, cornerRadius: shape.large, cornerCurve: 'continuous' }}
          >
            <View layout={{ width: 8, height: 8, flexShrink: 0 }} style={{ background: scheme.error, cornerRadius: 4 }} />
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={13.5} fontWeight="bold" color={scheme.onErrorContainer} numberOfLines={1}>
                {`${d.anomalyPrefix} · ${formatStopTitle(topAnomaly.locationName)}`}
              </Text>
              <Text fontSize={11.5} color={scheme.onErrorContainer} numberOfLines={1}>
                {d.anomalyMeta(Math.max(1, Math.round(topAnomaly.durationSec / 60)), topAnomaly.stalledVehicles)}
              </Text>
            </View>
            <View layout={{ flexDirection: 'row', gap: 4, flexShrink: 0 }}>
              {topAnomaly.lines.slice(0, 2).map((line) => (
                <RouteLineBadge
                  key={line}
                  leg={{ mode: resolveBadgeMode(line, topAnomaly.mode), line }}
                  cityId={city}
                  compact
                />
              ))}
            </View>
          </Pressable>
        )}

        {/* Ranking najwolniejszych linii i miejsc, w których pojazdy łapią opóźnienie */}
        {(hasLines || hasPlaces) && (
          <View
            layout={{ padding: 15, gap: 12 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, cornerCurve: 'continuous' }}
          >
            <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              {hasLines && hasPlaces ? (
                <View layout={{ width: 176 }}>
                  <AnimatedSegment<'lines' | 'places'>
                    compact
                    value={effectiveRank}
                    onChange={setRankTab}
                    options={[
                      { value: 'lines', label: d.rankLines },
                      { value: 'places', label: d.rankHubs },
                    ]}
                  />
                </View>
              ) : (
                <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>
                  {hasLines ? d.rankLines : d.rankHubs}
                </Text>
              )}
              <Text fontSize={12} color={scheme.onSurfaceVariant}>
                {effectiveRank === 'lines' ? d.rankSlowest : hasGainPlaces ? d.rankGainHint : d.rankHeaviest}
              </Text>
            </View>

            <View layout={{ gap: effectiveRank === 'lines' ? 10 : 0 }}>
              {effectiveRank === 'lines'
                ? summary.slowestLines.slice(0, 5).map((entry) => {
                    const maxSec = Math.max(60, summary.slowestLines[0]?.avgDelaySec ?? 60);
                    const pct = Math.max(12, Math.min(100, Math.round((entry.avgDelaySec / maxSec) * 100)));
                    const barColor = delayToneColor(delayTone(entry.avgDelaySec));
                    const arrow = entry.trend === 'rising' ? ' ↑' : entry.trend === 'falling' ? ' ↓' : '';
                    return (
                      <Pressable
                        key={entry.line}
                        label={`${s.news.forLine(entry.line)} ${formatDelayMin(entry.avgDelaySec, true)} ${d.unitMin}`}
                        onPress={() => nav.replace('Line', { routeId: '', line: entry.line })}
                        layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 36 }}
                      >
                        <View layout={{ minWidth: 68, alignItems: 'flex-start', flexShrink: 0 }}>
                          <RouteLineBadge
                            leg={{ mode: parseMode(entry.mode), line: entry.line }}
                            cityId={city}
                            compact
                          />
                        </View>
                        <View
                          layout={{ flex: 1, flexDirection: 'row', height: 8, overflow: 'hidden' }}
                          style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}
                        >
                          <View layout={{ flex: pct, height: 8 }} style={{ background: barColor, cornerRadius: shape.full }} />
                          {pct < 100 && <View layout={{ flex: 100 - pct, height: 8 }} />}
                        </View>
                        <Text
                          fontSize={13}
                          fontWeight="bold"
                          color={scheme.onSurface}
                          textAlign="end"
                          layout={{ minWidth: 54, flexShrink: 0 }}
                        >
                          {`${formatDelayMin(entry.avgDelaySec, true)}${arrow}`}
                        </Text>
                      </Pressable>
                    );
                  })
                : summary.bottlenecks.slice(0, 5).map((place, index) => {
                    const maxSec = Math.max(
                      place.isGain ? 60 : 120,
                      summary.bottlenecks[0]?.delaySec ?? 60,
                    );
                    const pct = Math.max(12, Math.min(100, Math.round((place.delaySec / maxSec) * 100)));
                    const barColor =
                      place.cause === 'tram_stall' || place.cause === 'mixed_congestion'
                        ? scheme.error
                        : place.isGain
                          ? place.delaySec >= 180 ? scheme.error : scheme.warning
                          : delayToneColor(delayTone(place.delaySec));
                    const title = resolveBottleneckLabel(place);
                    const causeText = bottleneckCauseText(place, news, nowMs, s, weatherImpact);
                    const valueText = `${formatDelayMin(place.delaySec, true)} ${d.unitMin}`;
                    return (
                      <View key={place.id}>
                        {index > 0 && <Divider />}
                        <Pressable
                          label={`${d.openHubOnMapA11y(title)}. ${causeText}. ${valueText}`}
                          onPress={() => openMap({ lat: place.lat, lon: place.lon })}
                          layout={{ gap: 6, paddingVertical: 11, minHeight: 48 }}
                        >
                          <View layout={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
                            <Text
                              fontSize={13.5}
                              lineHeight={18}
                              fontWeight="semibold"
                              color={scheme.onSurface}
                              numberOfLines={2}
                              layout={{ flex: 1, minWidth: 0 }}
                            >
                              {title}
                            </Text>
                            <Text
                              fontSize={13.5}
                              lineHeight={18}
                              fontWeight="bold"
                              color={barColor}
                              textAlign="end"
                              layout={{ flexShrink: 0 }}
                            >
                              {valueText}
                            </Text>
                          </View>
                          <Text
                            fontSize={12}
                            lineHeight={16}
                            color={scheme.onSurfaceVariant}
                            numberOfLines={2}
                          >
                            {causeText}
                          </Text>
                          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                            {place.lines.length > 0 && (
                              <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, flexShrink: 1 }}>
                                {place.lines.slice(0, 4).map((entry) => (
                                  <RouteLineBadge
                                    key={entry.line}
                                    leg={{ mode: resolveBadgeMode(entry.line, entry.mode), line: entry.line }}
                                    cityId={city}
                                    compact
                                  />
                                ))}
                              </View>
                            )}
                            <View
                              layout={{ flex: 1, minWidth: 40, flexDirection: 'row', height: 5, overflow: 'hidden' }}
                              style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}
                            >
                              <View layout={{ flex: pct, height: 5 }} style={{ background: barColor, cornerRadius: shape.full }} />
                              {pct < 100 && <View layout={{ flex: 100 - pct, height: 5 }} />}
                            </View>
                          </View>
                        </Pressable>
                      </View>
                    );
                  })}
            </View>
          </View>
        )}
      </Page>

      {/* Dolny pasek pod kciuk */}
      <View
        layout={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          flexShrink: 0,
          paddingTop: 10,
          paddingBottom: Math.max(insets.bottom, 12) + 4,
          paddingLeft: insets.left + 16,
          paddingRight: insets.right + 16,
        }}
        style={{ background: scheme.surface }}
      >
        <Pressable
          label={d.closeA11y}
          onPress={nav.goBack}
          layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center', borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}
        >
          <Icon name="close" size={20} color={scheme.onSurface} />
        </Pressable>
        <Pressable
          label={d.mapCta}
          onPress={() => openMap()}
          layout={{
            flex: 1,
            height: 48,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
          }}
          style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}
        >
          <Icon name="map" size={18} color={scheme.onPrimaryContainer} />
          <Text fontSize={14.5} fontWeight="semibold" color={scheme.onPrimaryContainer}>
            {d.mapCta}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
