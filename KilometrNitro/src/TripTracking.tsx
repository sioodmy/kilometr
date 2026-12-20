import { useState } from 'react';
import { LocationAccess } from 'app-locationaccess';
import { defaultLocationForCity } from '../../src/config';
import { getActiveCityIdSync } from '../../src/services/cityStore';
import { ensureNotificationPermission, openNotificationSettings } from '../../src/services/notifications/permissions';
import {
  setTransferProtectionEnabled,
  startTracking,
  stopTracking,
} from '../../src/services/notifications/tripMonitor';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { useKilometrNavigation } from './navigation';
import { formatSlackLabel, sanitizeFreshness, transferTitle, transferTone } from '../../src/services/notifications/transferPresentation';
import { hasTransfer } from '../../src/services/notifications/transferTypes';
import type { Connection } from '../../src/types/models';
import { Text, View } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { Action, Pressable } from './layout';
import { Icon } from './icons';
import { useStrings } from './locale';
import { requestForegroundPermissionsAsync } from './platform/location';
import { Linking } from './platform/runtime';

export function TripTracking({ connection, trackedId = connection.id, shared = false, guard = false }: {
  connection: Connection;
  trackedId?: string;
  shared?: boolean;
  guard?: boolean;
}) {
  const s = useStrings();
  const { trip, progress } = useTrackedTrip();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'notification' | 'location' | 'failed'>();
  const [confirmShared, setConfirmShared] = useState(false);
  const active = trip?.id === trackedId;
  const nav = useKilometrNavigation();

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

  if (guard && (!hasTransfer(connection) || (active && trip.sharedJourney))) return null;
  const protectedTrip = active && trip.protectionEnabled;
  const state = protectedTrip ? sanitizeFreshness(trip.transfer, Date.now()) : undefined;
  const tone = transferTone(state);
  const title = protectedTrip ? transferTitle(state, s) : s.travelDeck.protection;
  const hint = state?.alternatives?.length ? s.transferGuard.alternativesCount(state.alternatives.length)
    : formatSlackLabel(state, s) ?? s.travelDeck.protectionWatching;
  return (
    <>
      {guard && <Pressable label={protectedTrip ? s.transferGuard.active : s.transferGuard.start} selected={protectedTrip}
        disabled={busy} onPress={() => {
          if (protectedTrip) nav.push('TransferProtection');
          else void changeTracking(true);
        }} layout={{ flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 }}
        style={{ background: scheme.surfaceContainer, cornerRadius: 24 }}>
        <View layout={{ width: 42, height: 42, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: tone === 'danger' ? scheme.errorContainer : tone === 'warning' ? scheme.warningContainer
            : protectedTrip ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: 16 }}>
          <Icon name="shield" color={tone === 'danger' ? scheme.onErrorContainer : tone === 'warning' ? scheme.onWarningContainer
            : protectedTrip ? scheme.primary : scheme.onSurfaceVariant} />
        </View>
        <View layout={{ flex: 1, gap: 3 }}>
          <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{title}</Text>
          <Text fontSize={12} color={scheme.onSurfaceVariant}>
            {protectedTrip ? hint : s.travelDeck.protectionEnable}
          </Text>
        </View>
        <Icon name="chevron-right" size={18} />
      </Pressable>}
      {!guard && <Action icon={active ? 'notifications-off' : 'notifications-active'}
        title={active ? s.share.followActiveTitle : s.share.follow}
        detail={active && progress ? progress.nextStop ?? progress.stopName : shared ? s.share.followHint : undefined}
        selected={active} disabled={busy} onPress={() => {
          if (shared && trip && !active) setConfirmShared(true);
          else void changeTracking(false);
        }} />}
      {!guard && confirmShared && shared && trip && !active && (
        <>
          <Action icon="notifications-active" title={s.share.replaceTitle} detail={s.share.replaceBody}
            selected onPress={() => { setConfirmShared(false); void changeTracking(false); }} />
          <Action title={s.common.cancel} onPress={() => setConfirmShared(false)} />
        </>
      )}
      {!guard && shared && active && trip.protectionEnabled && (
        <Action title={s.transferGuard.active} detail={s.transferGuard.alternativesHeading}
          onPress={() => nav.push('TransferProtection')} />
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
          onPress={() => { void changeTracking(guard); }} />
      )}
    </>
  );
}
