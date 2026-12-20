import { useEffect, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import type { CityId } from '../../src/cities';
import { matchCityStopQuery } from '../../src/services/cityRouteScope';
import { downloadCityTimetable, getCityDownload, subscribeCityDownloads } from '../../src/services/dataManager';
import { hasCityDb } from '../../src/services/gtfsDatabase';
import { scheme } from '../../src/theme/scheme';
import { ProgressBar } from './Controls';
import { Action } from './layout';
import { useStrings } from './locale';

export function searchCityScope(query: string, activeCity: CityId): CityId | undefined {
  const match = matchCityStopQuery(query);
  return match && match.cityId !== activeCity ? match.cityId : undefined;
}

export function useSearchCityReady(query: string, activeCity: CityId): boolean {
  const city = searchCityScope(query, activeCity);
  return useSyncExternalStore(subscribeCityDownloads, () => getCityDownload(city)?.phase === 'ready');
}

export function CityTimetableDownload({ cityId, onlyMissing = false, onReady }: {
  cityId: CityId; onlyMissing?: boolean; onReady?: () => void;
}) {
  const s = useStrings();
  const status = useSyncExternalStore(subscribeCityDownloads, () => getCityDownload(cityId));
  const [present, setPresent] = useState<boolean>();
  useEffect(() => {
    let current = true;
    void hasCityDb(cityId).then((value) => { if (current) setPresent(value); });
    return () => { current = false; };
  }, [cityId, status?.phase]);

  const city = s.city.name(cityId);
  if (status?.phase === 'downloading') {
    return <View layout={{ paddingHorizontal: 16, paddingVertical: 8, gap: 6 }}>
      <Text color={scheme.onSurface}>{city}</Text>
      <Text color={scheme.onSurfaceVariant}>{s.settings.dataDownloading(Math.round(status.progress * 100))}</Text>
      <ProgressBar progress={status.progress} />
    </View>;
  }
  if (present === undefined && !status) return null;
  if (present || status?.phase === 'ready') {
    return onlyMissing ? null : <Text layout={{ paddingHorizontal: 16, paddingVertical: 8 }}
      color={scheme.onSurfaceVariant}>{s.settings.cityTimetableSaved}</Text>;
  }
  return <Action icon="download" title={s.settings.cityTimetableDownload(city)}
    detail={status?.phase === 'error' ? s.settings.downloadFailTitle : undefined}
    onPress={() => { void downloadCityTimetable(cityId).then(() => onReady?.()).catch(() => undefined); }} />;
}
