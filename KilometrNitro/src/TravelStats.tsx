import { useCallback, useRef, useState } from 'react';
import { JourneyLinks } from 'app-journeylinks';
import { OfflineFiles } from 'app-offlinefiles';
import { SystemPreferences } from 'app-systempreferences';
import { Text, View, type ViewRef } from 'nitro-ui-renderer';
import { loadUserDataStats, type UserDataStats } from '../../src/services/userStats';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Action, Page } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation } from './navigation';
import { useFocusEffect } from './platform/focus';

export function TravelStats() {
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const card = useRef<ViewRef>(null);
  const [stats, setStats] = useState<UserDataStats>();
  const [showCard, setShowCard] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState(false);

  useFocusEffect(useCallback(() => {
    let active = true;
    void loadUserDataStats().then((value) => { if (active) setStats(value); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []));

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

  return (
    <Page>
      {stats?.hasAnyData ? (
        <>
          <Text color={scheme.onSurfaceVariant}>{s.yourData.localOnlyNote}</Text>
          <Stat label={s.yourData.distanceLabel} value={s.yourData.formatKm(stats.totalDistanceKm)} />
          <Stat label={s.yourData.tripsLabel} value={stats.totalTrips} />
          <Stat label={s.yourData.timeLabel} value={s.yourData.formatDuration(stats.totalDurationMin)} />
          <Stat label={s.yourData.stopsLabel} value={stats.totalStops} />
          <Stat label={s.yourData.walkLabel} value={s.yourData.formatKm(stats.totalWalkKm)} />
          <Stat label={s.yourData.railTitle} value={s.yourData.railTrips(stats.rail.trips)} />
          <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.yourData.topLinesTitle}</Text>
          {stats.topLines.length ? stats.topLines.slice(0, 8).map((line) => (
            <Stat key={line.key} label={line.line} value={s.yourData.lineTrips(line.count)} />
          )) : <Text color={scheme.onSurfaceVariant}>{s.yourData.topLinesEmpty}</Text>}
          <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.yourData.topDestinationsTitle}</Text>
          {stats.topDestinations.length ? stats.topDestinations.slice(0, 5).map((destination) => (
            <Stat key={destination.key} label={destination.title} value={s.yourData.avgTime(destination.avgDurationMin)} />
          )) : <Text color={scheme.onSurfaceVariant}>{s.yourData.topDestinationsEmpty}</Text>}
          <Action title={s.yourData.shareCardCta} onPress={() => setShowCard(!showCard)} />
          {showCard && (
            <>
              <View ref={card} layout={{ gap: 12, padding: 20 }}
                style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
                <Text fontSize={type.titleLarge.fontSize} color={scheme.primary}>{s.yourData.shareCardCta}</Text>
                <Text color={scheme.onSurface}>{s.yourData.archetypes[stats.wrapped.archetype]}</Text>
                <Stat label={s.yourData.distanceLabel} value={s.yourData.formatKm(stats.wrapped.totalDistanceKm)} />
                <Stat label={s.yourData.tripsLabel} value={stats.wrapped.totalTrips} />
                <Stat label={s.yourData.timeLabel} value={s.yourData.formatDuration(stats.wrapped.totalDurationMin)} />
                <Text color={scheme.onSurfaceVariant}>{`${s.yourData.wrappedFooter} · ${stats.wrapped.year}`}</Text>
              </View>
              <Action title={sharing ? s.yourData.sharePreparing : s.yourData.shareAction} disabled={sharing}
                onPress={() => { void share(); }} />
              {error && <Text color={scheme.error}>{s.yourData.shareError}</Text>}
            </>
          )}
        </>
      ) : stats && <Text color={scheme.onSurfaceVariant}>{s.yourData.emptyBody}</Text>}
      <Action title={s.yourData.backupSectionTitle} onPress={() => navigation.push('Backup')} />
    </Page>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <Text layout={{ flexShrink: 1 }} color={scheme.onSurfaceVariant}>{label}</Text>
      <Text color={scheme.onSurface}>{String(value)}</Text>
    </View>
  );
}
