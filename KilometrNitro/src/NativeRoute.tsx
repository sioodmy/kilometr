import { useEffect, useState } from 'react';
import { Text } from 'nitro-ui-renderer';
import { resolveLocation, RoutingService } from '../../src/services/api';
import { getTrackedTripSync, restoreTrackedTrip } from '../../src/services/notifications/tripMonitor';
import { getDepartureAlarmSync, refreshDepartureAlarm } from '../../src/services/departureAlarm';
import { scheme } from '../../src/theme/scheme';
import { Action, Page } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { getCurrentPositionAsync, requestForegroundPermissionsAsync } from './platform/location';
import { routeQuery } from './routeQuery';

function endpoint(q: URLSearchParams, prefix: 'from' | 'to') {
  const title = q.get(`${prefix}Title`);
  const latitude = q.get(`${prefix}Lat`);
  const longitude = q.get(`${prefix}Lon`);
  if (!title || !latitude || !longitude) return undefined;
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return undefined;
  return { id: q.get(`${prefix}Id`) ?? title, title, lat, lon };
}

export function NativeRoute() {
  const { params: { url } } = useKilometrRoute<'NativeRoute'>();
  const navigation = useKilometrNavigation();
  const s = useStrings();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    async function open() {
      const link = new URL(url);
      const id = link.searchParams.get('open') ?? decodeURIComponent(link.pathname.slice(1));
      if (id) {
        const trip = getTrackedTripSync() ?? await restoreTrackedTrip();
        await refreshDepartureAlarm();
        const alarm = getDepartureAlarmSync();
        const connection = trip?.id === id ? trip.connection
          : alarm?.connectionId === id ? alarm.connection : (await RoutingService.getConnectionById(id))?.connection;
        if (!connection) throw new Error('Trip is unavailable');
        if (active) {
          if (link.searchParams.get('action') === 'ticket') navigation.replace('RailTicket', { connection });
          else navigation.replace('Connection', { connection });
        }
        return;
      }
      const destination = endpoint(link.searchParams, 'to');
      if (!destination) throw new Error('Destination is missing');
      const fallbackOrigin = endpoint(link.searchParams, 'from');
      let origin = fallbackOrigin;
      if (link.searchParams.get('fromGps') === '1') {
        try {
          if ((await requestForegroundPermissionsAsync()).granted) {
            const { coords } = await getCurrentPositionAsync();
            const fix = await resolveLocation(coords.latitude, coords.longitude, coords.accuracy);
            origin = { ...fix, id: fix.stopId ?? 'gps' };
          }
        } catch {
          // Zostajemy przy zapisanym punkcie startu jako awaryjnym, gdy GPS nie odpowiada.
        }
      }
      if (!origin) throw new Error('Origin is missing');
      if (active) navigation.replace('Connections', routeQuery(origin, destination));
    }

    void open().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [navigation, url]);

  return (
    <Page>
      <Text color={scheme.onSurface}>{failed ? s.routeDetails.loadFail : s.routeDetails.loading}</Text>
      {failed && <Action title={s.common.close} onPress={navigation.goBack} />}
    </Page>
  );
}
