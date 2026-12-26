import { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import {
  planStationAccess,
  type AccessOrigin,
  type SmartStationAccessTarget,
  type StationAccessOption,
  type StationAccessResult,
  type StationAccessSafety,
} from '../../src/services/stationAccess';
import { useRoutingSettings } from '../../src/services/settings';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { RouteLineBadge } from './ConnectionVisuals';
import { Icon } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { haptic } from './Motion';
import { formatStopTitle } from './textFormat';

export function formatShortDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
  return `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0).replace('.', ',')} km`;
}

function bufferPalette(safety: StationAccessSafety): { bg: string; fg: string; dot: string } {
  if (safety === 'comfortable') {
    return {
      bg: scheme.successContainer,
      fg: scheme.onSuccessContainer,
      dot: scheme.success,
    };
  }
  if (safety === 'balanced') {
    return {
      bg: scheme.primaryContainer,
      fg: scheme.onPrimaryContainer,
      dot: scheme.primary,
    };
  }
  return {
    bg: scheme.warningContainer,
    fg: scheme.onWarningContainer,
    dot: scheme.warning,
  };
}

function safetyCaption(safety: StationAccessSafety, s: ReturnType<typeof useStrings>): string {
  if (safety === 'comfortable') return s.railTickets.accessBufferComfortable;
  if (safety === 'balanced') return s.railTickets.accessBufferBalanced;
  return s.railTickets.accessBufferTight;
}

/** Lista wariantów dojazdu na dworzec z wyraźnym wskaźnikiem zapasu czasu. */
export function StationAccessVariantList({
  options,
  selectedId,
  onSelect,
}: {
  options: readonly StationAccessOption[];
  selectedId?: string;
  onSelect: (option: StationAccessOption) => void;
}) {
  const s = useStrings();
  const rt = s.railTickets;
  return (
    <View layout={{ gap: 8 }}>
      {options.map((option) => {
        const selected = selectedId === option.id;
        const palette = bufferPalette(option.safety);
        const transitLegs = option.connection.legs.filter((l) => l.mode !== 'walk');
        const visibleLegs = transitLegs.slice(0, 3);
        const hiddenLegs = transitLegs.length - visibleLegs.length;
        const caption = safetyCaption(option.safety, s);
        const bufferLabel = rt.accessBufferMin(option.bufferMin);
        const a11y = [
          rt.accessLeaveAt(option.connection.departAt),
          rt.accessArriveStation(option.connection.arriveAt),
          option.walkOnly
            ? rt.accessWalkOnly(option.connection.durationMin)
            : option.bikeOnly
              ? rt.accessBikeOnly(option.connection.durationMin)
              : '',
          bufferLabel,
          caption,
          option.recommended ? rt.accessRecommended : '',
        ].filter(Boolean).join(', ');

        // Koncentryczny pierścień z paddingu zamiast borderWidth + cornerCurve: 'continuous',
        // bo na Androidzie Nitro UI obramowanie przy ciągłym promieniu jest krzywo przycinane.
        return (
          <View
            key={option.id}
            layout={{ padding: selected ? 1.5 : 0 }}
            style={{
              background: selected ? scheme.primary : undefined,
              cornerRadius: 21.5,
            }}
          >
            <Pressable
              label={a11y}
              selected={selected}
              haptic="selection"
              onPress={() => onSelect(option)}
              layout={{
                flexDirection: 'row',
                alignItems: 'center',
                paddingHorizontal: 14,
                paddingVertical: 12,
                minHeight: 74,
                gap: 12,
              }}
              style={{
                background: selected ? scheme.surfaceContainerHigh : scheme.surfaceContainer,
                cornerRadius: 20,
              }}
            >
              <View
                layout={{
                  width: 22,
                  height: 22,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderWidth: selected ? 0 : 1.5,
                  flexShrink: 0,
                }}
                style={{
                  background: selected ? scheme.primary : undefined,
                  borderColor: scheme.outline,
                  cornerRadius: shape.full,
                }}
              >
                {selected && <Icon name="check" size={14} color={scheme.onPrimary} />}
              </View>

              <View layout={{ flex: 1, minWidth: 0, gap: 6 }}>
                <View layout={{ flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: 6 }}>
                  <Text fontSize={18} fontWeight="bold" color={scheme.onSurface}>
                    {option.connection.departAt}
                  </Text>
                  <Icon name="arrow-forward" size={13} color={scheme.onSurfaceVariant} />
                  <Text fontSize={14} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                    {option.connection.arriveAt}
                  </Text>
                  <Text fontSize={12.5} color={scheme.onSurfaceVariant}>
                    {s.common.durMin(option.connection.durationMin)}
                  </Text>
                </View>

                <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 5 }}>
                  {option.walkOnly ? (
                    <View
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3 }}
                      style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}
                    >
                      <Icon name="directions-walk" size={14} color={scheme.onSurfaceVariant} />
                      <Text fontSize={12} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                        {rt.accessWalkOnly(option.connection.durationMin)}
                      </Text>
                    </View>
                  ) : (
                    <>
                      {visibleLegs.map((leg) => (
                        <RouteLineBadge key={leg.id} leg={leg} compact />
                      ))}
                      {hiddenLegs > 0 && (
                        <Text fontSize={12} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                          {`+${hiddenLegs}`}
                        </Text>
                      )}
                    </>
                  )}
                  {option.recommended && (
                    <View
                      layout={{ paddingHorizontal: 8, paddingVertical: 2 }}
                      style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}
                    >
                      <Text fontSize={11} fontWeight="bold" color={scheme.onSecondaryContainer}>
                        {rt.accessRecommended}
                      </Text>
                    </View>
                  )}
                </View>
              </View>

              <View layout={{ alignItems: 'flex-end', gap: 3, flexShrink: 0 }}>
                <View
                  layout={{ paddingHorizontal: 9, paddingVertical: 4 }}
                  style={{ background: palette.bg, cornerRadius: shape.full }}
                >
                  <Text fontSize={12.5} fontWeight="bold" color={palette.fg}>
                    {bufferLabel}
                  </Text>
                </View>
                <Text fontSize={11.5} color={scheme.onSurfaceVariant}>
                  {caption}
                </Text>
              </View>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

/**
 * Kontekstowy komponent w szczegółach połączenia kolejowego:
 * gdy użytkownik wyszukał trasę od dworca (np. Katowice -> Wrocław Główny),
 * a sam znajduje się w innym miejscu (np. Sosnowiec), proponuje jednym kliknięciem
 * dobranie wariantu dojazdu na dworzec i doklejenie go jako początkowego elementu trasy.
 */
export function SmartStationAccessCard({
  target,
  origin,
  appliedOption,
  onApply,
  onClear,
}: {
  target: SmartStationAccessTarget;
  origin: AccessOrigin;
  appliedOption: StationAccessOption | null;
  onApply: (option: StationAccessOption) => void;
  onClear: () => void;
}) {
  const s = useStrings();
  const rt = s.railTickets;
  const { settings } = useRoutingSettings();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<StationAccessResult | null>(null);

  const stationTitle = formatStopTitle(target.station.name);
  const distLabel = formatShortDistance(target.distanceM);

  // Reset wyników przy zmianie stacji docelowej lub godziny pociągu.
  const targetKey = `${target.station.stopId ?? target.station.name}:${target.trainDepartSec}`;
  useEffect(() => {
    setResult(null);
    setExpanded(false);
  }, [targetKey]);

  const loadOptions = useCallback(async () => {
    setLoading(true);
    try {
      const next = await planStationAccess({
        origin,
        station: target.station,
        trainDepartSec: target.trainDepartSec,
        serviceDate: target.serviceDate,
        settings,
      });
      setResult(next);
      // Jeśli jeszcze nic nie jest zastosowane i znaleźliśmy warianty, pokaż listę wyboru.
      setExpanded(true);
    } catch {
      setResult({
        status: 'noRoutes',
        station: target.station,
        distanceM: target.distanceM,
      });
      setExpanded(true);
    } finally {
      setLoading(false);
    }
  }, [origin, settings, target.distanceM, target.serviceDate, target.station, target.trainDepartSec]);

  const handleOpen = useCallback(() => {
    if (loading) return;
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (result && result.status === 'ready') {
      setExpanded(true);
      return;
    }
    void loadOptions();
  }, [expanded, loadOptions, loading, result]);

  const handleSelect = useCallback((option: StationAccessOption) => {
    haptic('confirm');
    onApply(option);
    setExpanded(false);
  }, [onApply]);

  if (appliedOption) {
    const palette = bufferPalette(appliedOption.safety);
    return (
      <View layout={{ gap: 8, marginBottom: 4 }}>
        <View
          layout={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingLeft: 14,
            paddingRight: 8,
            minHeight: 50,
          }}
          style={{
            background: scheme.surfaceContainerHigh,
            cornerRadius: 18,
          }}
        >
          <View
            layout={{ width: 9, height: 9, flexShrink: 0 }}
            style={{ background: palette.dot, cornerRadius: shape.full }}
          />
          <Text fontSize={13.5} fontWeight="semibold" numberOfLines={1} layout={{ flex: 1, minWidth: 0 }} color={scheme.onSurface}>
            {rt.smartAppliedBar(appliedOption.bufferMin)}
          </Text>
          <Pressable
            label={expanded ? rt.smartCloseVariants : rt.smartChangeVariant}
            onPress={handleOpen}
            disabled={loading}
            haptic="selection"
            layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 }}
          >
            <View
              layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
              style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}
            >
              <Text fontSize={12.5} fontWeight="semibold" color={scheme.onSecondaryContainer}>
                {loading ? '…' : expanded ? rt.smartCloseVariants : rt.smartChangeVariant}
              </Text>
            </View>
          </Pressable>
          <Pressable
            label={rt.smartRemove}
            onPress={() => {
              haptic('light');
              setExpanded(false);
              onClear();
            }}
            layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
          </Pressable>
        </View>
        {expanded && result?.status === 'ready' && (
          <StationAccessVariantList
            options={result.options}
            selectedId={appliedOption.id}
            onSelect={handleSelect}
          />
        )}
      </View>
    );
  }

  return (
    <View layout={{ marginBottom: 4 }}>
      <View
        layout={{ padding: expanded ? 1.5 : 0 }}
        style={{
          background: expanded ? scheme.primary : undefined,
          cornerRadius: 23.5,
        }}
      >
        <View
          layout={{ overflow: 'hidden' }}
          style={{
            background: scheme.surfaceContainer,
            cornerRadius: 22,
          }}
        >
        <Pressable
          label={`${rt.smartPromptTitle(stationTitle)}, ${rt.smartPromptDetail(distLabel, target.trainLeg.departAt)}`}
          disabled={loading}
          onPress={handleOpen}
          haptic="light"
          layout={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            paddingHorizontal: 14,
            paddingVertical: 12,
            minHeight: 68,
          }}
        >
          <View
            layout={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
            style={{ background: scheme.primaryContainer, cornerRadius: 14, cornerCurve: 'continuous' }}
          >
            <Icon name="directions-transit" size={20} color={scheme.onPrimaryContainer} />
          </View>
          <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text fontSize={15} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>
              {rt.smartPromptTitle(stationTitle)}
            </Text>
            <Text fontSize={12.5} numberOfLines={2} color={scheme.onSurfaceVariant}>
              {loading ? rt.accessLoading : rt.smartPromptDetail(distLabel, target.trainLeg.departAt)}
            </Text>
          </View>
          <View
            layout={{ paddingHorizontal: 13, paddingVertical: 8, flexShrink: 0 }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}
          >
            <Text fontSize={13} fontWeight="bold" color={scheme.onPrimaryContainer}>
              {loading ? '…' : expanded ? rt.smartCloseVariants : rt.smartPromptCta}
            </Text>
          </View>
        </Pressable>

        {expanded && result && (
          <View layout={{ paddingHorizontal: 12, paddingBottom: 12, gap: 8 }}>
            {result.status === 'ready' ? (
              <StationAccessVariantList options={result.options} onSelect={handleSelect} />
            ) : result.status === 'missingCityDb' ? (
              <View
                layout={{ padding: 12, gap: 4 }}
                style={{ background: scheme.surfaceContainerHigh, cornerRadius: 14 }}
              >
                <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>
                  {rt.accessMissingCityTitle(s.city.name(result.cityId))}
                </Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                  {rt.accessMissingCityBody}
                </Text>
              </View>
            ) : (
              <View
                layout={{ padding: 12, gap: 4 }}
                style={{ background: scheme.surfaceContainerHigh, cornerRadius: 14 }}
              >
                <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>
                  {rt.accessNoRoutesTitle}
                </Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                  {rt.accessNoRoutesBody}
                </Text>
              </View>
            )}
          </View>
        )}
        </View>
      </View>

      {/* Dyskretny łącznik osi trasy prowadzący do dworca odjazdu pociągu. */}
      <View layout={{ alignItems: 'flex-start', paddingLeft: 32, height: 14, justifyContent: 'center' }}>
        <View
          layout={{ width: 2, height: 14 }}
          style={{ background: scheme.primary, opacity: 0.45, cornerRadius: 1 }}
        />
      </View>
    </View>
  );
}
