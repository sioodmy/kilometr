import { useState, type ReactNode } from 'react';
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
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { Text, View } from 'nitro-ui-renderer';
import { Icon } from './icons';
import { Action, Pressable } from './layout';
import { JourneyActionTile } from './Controls';
import { useStrings } from './locale';
import { haptic } from './Motion';
import { requestForegroundPermissionsAsync } from './platform/location';
import { Linking } from './platform/runtime';

export function startConnectionTracking(connection: Connection, protectionEnabled = false) {
  const first = connection.legs[0];
  const last = connection.legs.at(-1);
  const fallback = defaultLocationForCity(getActiveCityIdSync());
  return startTracking({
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
    protectionEnabled,
  });
}

export function TripTracking({ connection, trackedId = connection.id, shared = false, guard = false, bar = false, trailing }: {
  connection: Connection;
  trackedId?: string;
  shared?: boolean;
  guard?: boolean;
  bar?: boolean;
  trailing?: ReactNode;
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
        haptic('light');
        return;
      }
      if (!(await ensureNotificationPermission())) {
        setError('notification');
        haptic('warning');
        return;
      }
      if (protect && (!(await requestForegroundPermissionsAsync()).granted || !LocationAccess.hasPrecisePermission())) {
        setError('location');
        haptic('warning');
        return;
      }
      if (active) {
        if (!(await setTransferProtectionEnabled(true))) {
          setError('failed');
          haptic('error');
        } else {
          haptic('success');
        }
        return;
      }
      await startConnectionTracking(connection, protect);
      haptic('success');
    } catch {
      setError('failed');
      haptic('error');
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
  const extras = (
    <>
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

  if (!guard && bar) {
    return (
      <View layout={{ gap: 8 }}>
        {extras}
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Pressable label={active ? s.share.following : s.share.follow}
            disabled={busy} selected={active}
            onPress={() => {
              if (shared && trip && !active) setConfirmShared(true);
              else void changeTracking(false);
            }}
            layout={{ flex: 1, minHeight: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 14 }}
            style={{
              background: active ? scheme.secondaryContainer : scheme.primary,
              cornerRadius: shape.full,
              opacity: busy ? 0.65 : 1,
            }}>
            <Icon name={active ? 'notifications-off' : 'notifications-active'} size={20}
              color={active ? scheme.onSecondaryContainer : scheme.onPrimary} />
            <Text fontSize={14.5} fontWeight="bold" numberOfLines={1}
              color={active ? scheme.onSecondaryContainer : scheme.onPrimary}>
              {active ? s.share.stopFollowShort : s.share.followShort}
            </Text>
          </Pressable>
          {trailing}
        </View>
      </View>
    );
  }

  return (
    <>
      {guard && <JourneyActionTile label={protectedTrip ? s.transferGuard.active : s.transferGuard.start}
        title={title} detail={protectedTrip ? hint : s.travelDeck.protectionEnable}
        icon="shield" selected={protectedTrip}
        iconBackground={tone === 'danger' ? scheme.errorContainer : tone === 'warning' ? scheme.warningContainer
          : protectedTrip ? scheme.primaryContainer : scheme.surfaceContainerHigh}
        iconColor={tone === 'danger' ? scheme.onErrorContainer : tone === 'warning' ? scheme.onWarningContainer
          : protectedTrip ? scheme.primary : scheme.onSurfaceVariant}
        disabled={busy} onPress={() => {
          if (protectedTrip) nav.push('TransferProtection');
          else void changeTracking(true);
        }} />}
      {!guard && <Action icon={active ? 'notifications-off' : 'notifications-active'}
        title={active ? s.share.followActiveTitle : s.share.follow}
        detail={active && progress ? progress.nextStop ?? progress.stopName : shared ? s.share.followHint : undefined}
        selected={active} disabled={busy} onPress={() => {
          if (shared && trip && !active) setConfirmShared(true);
          else void changeTracking(false);
        }} />}
      {extras}
    </>
  );
}
