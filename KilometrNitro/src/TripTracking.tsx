import { useState } from 'react';
import { LocationAccess } from 'app-locationaccess';
import { defaultLocationForCity } from '../../src/config';
import { getActiveCityIdSync } from '../../src/services/cityStore';
import { ensureNotificationPermission, openNotificationSettings } from '../../src/services/notifications/permissions';
import {
  acceptTransferAlternative,
  refreshTransferAlternatives,
  setTransferProtectionEnabled,
  startTracking,
  stopTracking,
} from '../../src/services/notifications/tripMonitor';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { hasTransfer } from '../../src/services/notifications/transferTypes';
import type { Connection } from '../../src/types/models';
import { Action } from './layout';
import { useStrings } from './locale';
import { requestForegroundPermissionsAsync } from './platform/location';
import { Linking } from './platform/runtime';

export function TripTracking({ connection, trackedId = connection.id, shared = false }: {
  connection: Connection;
  trackedId?: string;
  shared?: boolean;
}) {
  const s = useStrings();
  const { trip, progress } = useTrackedTrip();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'notification' | 'location' | 'failed'>();
  const [confirmShared, setConfirmShared] = useState(false);
  const active = trip?.id === trackedId;
  const alternative = active ? trip.transfer?.alternative : undefined;

  async function changeTracking(protect: boolean) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (active && !protect) {
        await stopTracking();
        return;
      }
      if (!(await ensureNotificationPermission())) {
        setError('notification');
        return;
      }
      if (protect && (!(await requestForegroundPermissionsAsync()).granted || !LocationAccess.hasPrecisePermission())) {
        setError('location');
        return;
      }
      if (active) {
        if (!(await setTransferProtectionEnabled(true))) setError('failed');
        return;
      }
      const first = connection.legs[0];
      const last = connection.legs.at(-1);
      const fallback = defaultLocationForCity(getActiveCityIdSync());
      await startTracking({
        id: connection.id,
        fromTitle: connection.fromTitle,
        fromLat: first?.fromLat ?? fallback.lat,
        fromLon: first?.fromLon ?? fallback.lon,
        toId: connection.toTitle,
        toTitle: connection.toTitle,
        toLat: last?.toLat ?? fallback.lat,
        toLon: last?.toLon ?? fallback.lon,
        anchorStopId: first?.fromStopId,
        anchorStopLat: first?.fromLat,
        anchorStopLon: first?.fromLon,
        connection,
        startedAt: Date.now(),
        protectionEnabled: protect,
      });
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Action icon={active ? 'notifications-off' : 'notifications-active'}
        title={shared ? active ? s.share.followActiveTitle : s.share.follow
          : active ? s.routes.stopTrackingTripA11y : s.routes.trackTripA11y}
        detail={active && progress ? progress.nextStop ?? progress.stopName : shared ? s.share.followHint : undefined}
        selected={active} disabled={busy} onPress={() => {
          if (shared && trip && !active) setConfirmShared(true);
          else void changeTracking(false);
        }} />
      {confirmShared && shared && trip && !active && (
        <>
          <Action icon="notifications-active" title={s.share.replaceTitle} detail={s.share.replaceBody}
            selected onPress={() => { setConfirmShared(false); void changeTracking(false); }} />
          <Action title={s.common.cancel} onPress={() => setConfirmShared(false)} />
        </>
      )}
      {!shared && hasTransfer(connection) && !(active && trip.protectionEnabled) && (
        <Action icon="verified-user" title={s.transferGuard.start} detail={s.transferGuard.startBody}
          onPress={() => { void changeTracking(true); }} />
      )}
      {active && trip.protectionEnabled && (
        <Action title={s.transferGuard.active} detail={s.transferGuard.alternativesHeading}
          onPress={() => { void refreshTransferAlternatives().catch(() => setError('failed')); }} />
      )}
      {alternative && (
        <Action title={s.transferGuard.alternativeTitle} detail={s.transferGuard.alternativeBody}
          onPress={() => { void acceptTransferAlternative(alternative.id).then((accepted) => {
            if (!accepted) setError('failed');
          }).catch(() => setError('failed')); }} />
      )}
      {error === 'notification' && (
        <Action title={s.routes.notifOffTitle} detail={s.compass.openSettingsA11y}
          onPress={() => { void openNotificationSettings(); }} />
      )}
      {error === 'location' && (
        <Action title={s.compass.openSettingsA11y} detail={s.transferGuard.locationRequired}
          onPress={() => { void Linking.openSettings(); }} />
      )}
      {error === 'failed' && (
        <Action title={s.routes.trackFailTitle} detail={s.routes.trackFailBody}
          onPress={() => { void changeTracking(false); }} />
      )}
    </>
  );
}
