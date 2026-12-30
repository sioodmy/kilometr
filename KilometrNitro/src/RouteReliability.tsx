import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import type { CityId } from '../../src/cities';
import { fetchBackendRouteInsights, type RouteInsightsData } from '../../src/services/kilometrApi';
import { waitForUiScrollIdle } from '../../src/services/routing/yieldFrame';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { Connection } from '../../src/types/models';
import { Icon } from './icons';
import { useStrings } from './locale';

export function RouteReliability({ connection, city }: { connection: Connection; city: CityId }) {
  const s = useStrings();
  const latest = useRef(connection);
  latest.current = connection;
  const key = `${city}|${connection.id}|${connection.serviceDate ?? ''}|${connection.departureSec}`;
  const [result, setResult] = useState<{ key: string; data: RouteInsightsData }>();

  useEffect(() => {
    const current = latest.current;
    if (!current.legs.some((leg) => leg.mode !== 'walk')) return;
    const controller = new AbortController();
    void fetchBackendRouteInsights(city, current, controller.signal).then(async (data) => {
      if (!data?.ready || controller.signal.aborted) return;
      await waitForUiScrollIdle();
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [city, key]);

  const data = result?.key === key ? result.data : undefined;
  if (!data) return null;

  const expected = Math.max(0, Math.round(data.expectedDelaySec / 60));
  const p90 = Math.max(expected, Math.round(data.p90DelaySec / 60));
  if (
    expected < 2 &&
    p90 < 4 &&
    !data.activeAnomaly &&
    !data.hotspot &&
    data.transferRisks.length === 0
  ) {
    return null;
  }

  const labels = s.routeInsights;
  const [verdict, background, foreground] = {
    low: [labels.verdictLow, scheme.successContainer, scheme.onSuccessContainer],
    moderate: [labels.verdictModerate, scheme.warningContainer, scheme.onWarningContainer],
    high: [labels.verdictHigh, scheme.errorContainer, scheme.onErrorContainer],
  }[data.riskLevel];
  const day = { weekday: labels.dayWeekday, saturday: labels.daySaturday, sunday: labels.daySunday }[data.dayType];
  const maxDelay = Math.max(240, ...data.hourlyProfile.map((point) => point.avgDelaySec));
  const hasChartData = data.hourlyProfile.some((point) => point.sampleCount > 0 && point.avgDelaySec >= 60);
  const departureIdx = data.hourlyProfile.findIndex((point) => point.isDepartureHour);
  const currentPoint = departureIdx >= 0 ? data.hourlyProfile[departureIdx] : undefined;
  const nextPoint = departureIdx >= 0 ? data.hourlyProfile[departureIdx + 1] : undefined;
  const betterLater =
    currentPoint &&
    nextPoint &&
    nextPoint.hour === ((currentPoint.hour + 1) % 24 + 24) % 24 &&
    currentPoint.avgDelaySec >= 240 &&
    nextPoint.sampleCount >= 5 &&
    currentPoint.avgDelaySec - nextPoint.avgDelaySec >= 180
      ? {
          hour: `${String(((nextPoint.hour % 24) + 24) % 24).padStart(2, '0')}:00`,
          savingMin: Math.round((currentPoint.avgDelaySec - nextPoint.avgDelaySec) / 60),
        }
      : null;

  return (
    <View layout={{ padding: 16, gap: 14, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View layout={{ width: 42, height: 42, alignItems: 'center', justifyContent: 'center' }}
          style={{ background, cornerRadius: 14 }}>
          <Icon name={data.riskLevel === 'high' ? 'warning' : 'schedule'} color={foreground} />
        </View>
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{verdict}</Text>
          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{data.focusLine
            ? labels.basisLine(data.focusLine, day, data.sampleCount)
            : labels.basisGeneric(day, data.sampleCount)}</Text>
        </View>
        {expected > 0 && (
          <View layout={{ paddingHorizontal: 11, paddingVertical: 7, alignItems: 'flex-end' }}
            style={{ background, cornerRadius: 16 }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={foreground}>{`~${s.common.durMin(expected)}`}</Text>
            {p90 > expected && <Text fontSize={type.labelSmall.fontSize} color={foreground}>{labels.upToMin(p90)}</Text>}
          </View>
        )}
      </View>
      <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
        {labels.historicalEstimateNote}
      </Text>
      {hasChartData && (
        <View layout={{ padding: 12, gap: 8 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
          <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>{labels.chartCaption}</Text>
          <View layout={{ flexDirection: 'row', gap: 4 }}>
            {data.hourlyProfile.map(({ hour, avgDelaySec, sampleCount }) => {
              const isFocus = hour === data.focusHour;
              const minVal = Math.round(avgDelaySec / 60);
              const barColor = isFocus
                ? scheme.primary
                : avgDelaySec >= 300
                  ? scheme.error
                  : avgDelaySec >= 150
                    ? scheme.warning
                    : scheme.outline;
              return (
                <View key={hour} layout={{ flex: 1, minWidth: 0, alignItems: 'center', gap: 4 }}>
                  <Text fontSize={type.labelSmall.fontSize} fontWeight={isFocus ? 'bold' : 'medium'} numberOfLines={1}
                    color={isFocus ? scheme.onSurface : scheme.onSurfaceVariant}>
                    {sampleCount > 0 ? (minVal > 0 ? `+${minVal}m` : '0m') : '·'}
                  </Text>
                  <View layout={{ height: 54, width: '100%', alignItems: 'center', justifyContent: 'flex-end' }}>
                    {sampleCount > 0 && <View layout={{ width: '60%', maxWidth: 44, height: Math.max(4, 54 * avgDelaySec / maxDelay) }}
                      style={{ background: barColor, cornerRadius: 6 }} />}
                  </View>
                  <Text fontSize={type.labelSmall.fontSize} fontWeight={isFocus ? 'bold' : 'regular'} numberOfLines={1}
                    color={isFocus ? scheme.onSurface : scheme.onSurfaceVariant}>
                    {`${String(hour).padStart(2, '0')}:00`}
                  </Text>
                </View>
              );
            })}
          </View>
        </View>
      )}
      {data.activeAnomaly && <Text fontSize={type.bodySmall.fontSize} fontWeight="semibold" color={scheme.error}>{labels.activeJamFactor(
        data.activeAnomaly.locationName, Math.max(1, Math.round(data.activeAnomaly.avgDelaySec / 60)),
      )}</Text>}
      {data.hotspot && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurface}>
        {data.hotspot.deltaVsTypicalSec != null && data.hotspot.deltaVsTypicalSec >= 120
          ? labels.hotspotWithDelta(
              data.hotspot.name,
              Math.max(1, Math.round(data.hotspot.avgDelaySec / 60)),
              Math.round(data.hotspot.deltaVsTypicalSec / 60),
            )
          : labels.hotspotNow(
              data.hotspot.name,
              Math.max(1, Math.round(data.hotspot.avgDelaySec / 60)),
            )}
      </Text>}
      {data.transferRisks.slice(0, 2).map((risk) => (
        <Text key={`${risk.fromLine}:${risk.toLine}:${risk.stopName}`} fontSize={type.bodySmall.fontSize}
          fontWeight="semibold" color={risk.risk === 'risky' ? scheme.error : scheme.warning}>{labels.transferRisk(
          risk.stopName, Math.max(1, Math.round(risk.marginSec / 60)), risk.fromLine,
          Math.max(1, Math.round(risk.feederP90DelaySec / 60)),
        )}</Text>
      ))}
      {betterLater && (
        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
          {labels.betterLaterHour(betterLater.hour, betterLater.savingMin)}
        </Text>
      )}
    </View>
  );
}
