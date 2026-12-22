import { useCallback, useRef, useState } from 'react';
import { JourneyLinks } from 'app-journeylinks';
import { OfflineFiles } from 'app-offlinefiles';
import { SystemPreferences } from 'app-systempreferences';
import { Text, View, type ViewRef } from 'nitro-ui-renderer';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { loadUserDataStats, type UserDataStats } from '../../src/services/userStats';
import type { LegMode } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, IconWell } from './Controls';
import { BackupCard } from './Backup';
import { Icon, modeIcons, type IconName } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { useFocusEffect } from './platform/focus';
import { ScreenHeader } from './ConnectionVisuals';
import { useKilometrNavigation } from './navigation';

const MODE_COLORS: Record<LegMode, string> = {
  tram: '#71D8C2', bus: '#96CCFF', train: '#FFB957', subway: '#CBBEFF',
  trolleybus: '#97D77D', cable: '#FFB1C5', bike: '#22A86B', walk: '#BFC9C5',
};

export function TravelStats() {
  const strings = useStrings();
  const s = strings.settings;
  const y = strings.yourData;
  const nav = useKilometrNavigation();
  const card = useRef<ViewRef>(null);
  const [stats, setStats] = useState<UserDataStats>();
  const [showCard, setShowCard] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState(false);

  const refresh = useCallback(() => {
    let active = true;
    void loadUserDataStats().then((value) => { if (active) setStats(value); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  useFocusEffect(refresh);

  async function share() {
    if (!card.current || !stats || sharing) return;
    setSharing(true);
    setError(false);
    try {
      const png = await SystemPreferences.capturePng(card.current);
      const directory = `${OfflineFiles.cacheDirectory}graphics/`;
      await OfflineFiles.mkdir(directory, true);
      const uri = `${directory}kilometr-${stats.wrapped.year}.png`;
      await OfflineFiles.write(uri, png, false);
      await JourneyLinks.shareDocument(uri, 'image/png');
    } catch {
      setError(true);
    } finally {
      setSharing(false);
    }
  }

  if (!stats) return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.backupTitle} back={nav.goBack} />
      <Page horizontal={16}><View /></Page>
    </View>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.backupTitle} back={nav.goBack} />
    <Page horizontal={16} gap={14}>
      {stats.hasAnyData ? (
        <>
          <Card gap={18}>
            <View layout={{ gap: 4 }}>
              <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{y.distanceLabel}</Text>
              <Text fontSize={40} lineHeight={46} fontWeight="bold" color={scheme.onSurface}
                numberOfLines={1}>{y.formatKm(stats.totalDistanceKm)}</Text>
              <View layout={{ alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 5, marginTop: 4 }}
                style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onPrimaryContainer}>
                  {y.archetypes[stats.archetype]}
                </Text>
              </View>
            </View>
            <View layout={{ flexDirection: 'row', gap: 10 }}>
              <KpiTile value={String(stats.totalTrips)} label={y.tripsLabel} />
              <KpiTile value={y.formatDuration(stats.totalDurationMin)} label={y.timeLabel} flex={1.55} />
              <KpiTile value={String(Math.max(1, stats.citiesCount))} label={y.citiesLabel} />
            </View>
            <Pressable label={y.shareCardCta} selected={showCard} onPress={() => setShowCard((open) => !open)}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 58, paddingVertical: 12, paddingHorizontal: 14 }}
              style={{ background: scheme.primaryContainer, cornerRadius: shape.large }}>
              <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: scheme.primary, cornerRadius: shape.medium }}>
                <Icon name="image" size={20} color={scheme.onPrimary} />
              </View>
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onPrimaryContainer}>{y.shareCardCta}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onPrimaryContainer}>{y.shareCardSub}</Text>
              </View>
              <Icon name={showCard ? 'expand-less' : 'expand-more'} size={18} color={scheme.onPrimaryContainer} />
            </Pressable>
            {showCard && (
              <>
                <View ref={card} layout={{ gap: 12, padding: 20 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
                  <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.primary}>{y.shareCardCta}</Text>
                  <Text color={scheme.onSurface}>{y.archetypes[stats.wrapped.archetype]}</Text>
                  <Text fontSize={32} fontWeight="bold" color={scheme.onSurface}>{y.formatKm(stats.wrapped.totalDistanceKm)}</Text>
                  <Text color={scheme.onSurfaceVariant}>{`${y.lineTrips(stats.wrapped.totalTrips)} · ${y.formatDuration(stats.wrapped.totalDurationMin)}`}</Text>
                  <Text color={scheme.onSurfaceVariant}>{`${y.wrappedFooter} · ${stats.wrapped.year}`}</Text>
                </View>
                <Button title={sharing ? y.sharePreparing : y.shareAction} icon="share" variant="filled" disabled={sharing}
                  onPress={() => { void share(); }} />
                {error && <Text color={scheme.error}>{y.shareError}</Text>}
              </>
            )}
          </Card>

          <Card gap={14}>
            <View layout={{ gap: 3 }}>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>{y.topLinesTitle}</Text>
              {stats.hasDetailedLines && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{y.topLinesSubtitle}</Text>}
            </View>
            {stats.hasDetailedLines ? (
              <View layout={{ gap: 10 }}>
                {stats.topLines.slice(0, 6).map((item) => {
                  const identity = resolveLineBadgeIdentity({
                    mode: item.mode, line: item.line, cityId: item.cityId, railAgencyOverride: item.railAgency,
                  });
                  const pct = Math.round(item.share * 100);
                  return (
                    <View key={item.key} layout={{ gap: 5 }}>
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, minHeight: 26 }}
                          style={{ background: identity.bg, cornerRadius: 8 }}>
                          <Icon name={modeIcons[item.mode]} size={13} color={identity.fg} />
                          <Text fontSize={12} fontWeight="bold" color={identity.fg}>{item.line}</Text>
                        </View>
                        <Text fontSize={type.bodySmall.fontSize} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>
                          {y.lineTrips(item.count)}
                        </Text>
                        <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{`${pct}%`}</Text>
                      </View>
                      <View layout={{ height: 6, overflow: 'hidden' }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: 3 }}>
                        <View layout={{ height: '100%', width: `${Math.max(3, pct)}%` }}
                          style={{ background: identity.bg, cornerRadius: 3 }} />
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} color={scheme.onSurfaceVariant}>{y.topLinesEmpty}</Text>}
          </Card>

          <Card gap={14}>
            <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>{y.railSectionTitle}</Text>
            {stats.modes.length > 0 && (
              <>
                <View layout={{ flexDirection: 'row', height: 12, gap: 3, overflow: 'hidden', padding: 0 }}
                  style={{ background: scheme.surfaceContainerHigh, cornerRadius: 6 }}>
                  {stats.modes.map((mode) => (
                    <View key={mode.mode} layout={{ flex: Math.max(0.06, mode.share), height: 12 }}
                      style={{ background: MODE_COLORS[mode.mode] ?? scheme.primary, cornerRadius: 6 }} />
                  ))}
                </View>
                <View layout={{ gap: 8 }}>
                  {stats.modes.map((mode) => {
                    const color = MODE_COLORS[mode.mode] ?? scheme.primary;
                    return (
                      <View key={mode.mode} layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 4 }}>
                        <IconWell icon={modeIcons[mode.mode]} size={36} iconSize={18} background={scheme.surfaceContainerHigh} color={color} />
                        <View layout={{ flex: 1, gap: 1 }}>
                          <Text fontSize={type.titleSmall.fontSize} color={scheme.onSurface}>{y.modes[mode.mode]}</Text>
                          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                            {mode.distanceKm > 0 ? `${y.formatKm(mode.distanceKm)} · ${y.lineTrips(mode.trips)}` : y.lineTrips(mode.trips)}
                          </Text>
                        </View>
                        <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>
                          {`${Math.max(1, Math.round(mode.share * 100))}%`}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </>
            )}
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: 0.5 }}
              style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
              <IconWell icon="train" size={40} iconSize={20} background={scheme.surfaceContainerHigh} color="#FFB957" />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" color={scheme.onSurface}>{y.railTitle}</Text>
                {stats.rail.trips > 0 ? (
                  <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                    {stats.rail.distanceKm > 0
                      ? `${y.railTrips(stats.rail.trips)} · ${y.formatKm(stats.rail.distanceKm)}`
                      : y.railTrips(stats.rail.trips)}
                    {stats.rail.durationMin > 0 ? ` · ${y.formatDuration(stats.rail.durationMin)}` : ''}
                  </Text>
                ) : <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{y.railEmpty}</Text>}
              </View>
              {stats.rail.ticketsCount > 0 && (
                <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 5 }}
                  style={{ background: scheme.tertiaryContainer, cornerRadius: shape.full }}>
                  <Icon name="confirmation-number" size={14} color={scheme.onTertiaryContainer} />
                  <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={scheme.onTertiaryContainer}>
                    {y.railTickets(stats.rail.ticketsCount)}
                  </Text>
                </View>
              )}
            </View>
            <View layout={{ flexDirection: 'row', gap: 8 }}>
              <ExtraTile icon="directions-walk" color={scheme.primary} value={y.formatKm(stats.totalWalkKm)} label={y.walkLabel} />
              <ExtraTile icon="layers" color={scheme.tertiary} value={String(stats.totalStops)} label={y.stopsLabel} />
              <ExtraTile icon="eco" color={scheme.success} value={y.formatCo2(stats.estimatedCo2SavedKg)} label={y.co2Label} />
            </View>
          </Card>

          <Card gap={14}>
            <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>{y.topDestinationsTitle}</Text>
            {stats.topDestinations.length > 0 ? (
              <View layout={{ gap: 12 }}>
                {stats.topDestinations.map((dest, index) => {
                  const max = stats.topDestinations[0]?.count || 1;
                  const pct = Math.max(10, Math.round((dest.count / max) * 100));
                  const lead = index === 0;
                  return (
                    <View key={dest.key} layout={{ gap: 7 }}>
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <View layout={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}
                          style={{ background: lead ? scheme.primary : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                          {lead ? <Icon name="place" size={16} color={scheme.onPrimary} />
                            : <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.onSurfaceVariant}>{String(index + 1)}</Text>}
                        </View>
                        <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                          <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" numberOfLines={1} color={scheme.onSurface}>{dest.title}</Text>
                          {dest.address && <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{dest.address}</Text>}
                        </View>
                        <View layout={{ alignItems: 'flex-end', gap: 1 }}>
                          <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>{y.lineTrips(dest.count)}</Text>
                          {dest.avgDurationMin > 0 && <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{y.avgTime(dest.avgDurationMin)}</Text>}
                        </View>
                      </View>
                      <View layout={{ height: 6, overflow: 'hidden' }} style={{ background: scheme.surfaceContainerHigh, cornerRadius: 3 }}>
                        <View layout={{ height: '100%', width: `${pct}%` }}
                          style={{ background: lead ? scheme.primary : scheme.secondary, cornerRadius: 3 }} />
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} color={scheme.onSurfaceVariant}>{y.topDestinationsEmpty}</Text>}
          </Card>

        </>
      ) : (
        <Card gap={14} padding={24}>
          <View layout={{ alignItems: 'center', gap: 10 }}>
            <IconWell icon="tram" size={64} iconSize={28} background={scheme.primaryContainer} color={scheme.primary} radius={shape.full} />
            <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" textAlign="center" color={scheme.onSurface}>{y.emptyTitle}</Text>
            <Text fontSize={type.bodyMedium.fontSize} lineHeight={21} textAlign="center" color={scheme.onSurfaceVariant}>{y.emptyBody}</Text>
          </View>
        </Card>
      )}
      <BackupCard onDataChanged={refresh} />
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 4 }}>
        <Icon name="verified-user" size={15} color={scheme.onSurfaceVariant} />
        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{y.localOnlyNote}</Text>
      </View>
    </Page>
    </View>
  );
}

function KpiTile({ value, label, flex = 1 }: { value: string; label: string; flex?: number }) {
  return (
    <View layout={{ flex, paddingVertical: 12, paddingHorizontal: 11, gap: 3 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
      <Text fontSize={18} lineHeight={24} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{value}</Text>
      <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{label}</Text>
    </View>
  );
}

function ExtraTile({ icon, color, value, label }: { icon: IconName; color: string; value: string; label: string }) {
  return (
    <View layout={{ flex: 1, padding: 12, gap: 4 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
      <Icon name={icon} size={16} color={color} />
      <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{value}</Text>
      <Text fontSize={type.labelSmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{label}</Text>
    </View>
  );
}
