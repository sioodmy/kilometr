import { useCallback, useState } from 'react';
import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { clockFromMs } from '../../src/services/notifications/format';
import { formatSlackLabel, sanitizeFreshness, transferNeedsAttention, transferTitle, transferTone } from '../../src/services/notifications/transferPresentation';
import {
  acceptTransferAlternative, refreshTransferAlternatives, setTransferProtectionEnabled, stopTracking,
} from '../../src/services/notifications/tripMonitor';
import { useTrackedTrip } from '../../src/services/notifications/useTrackedTrip';
import { scheme } from '../../src/theme/scheme';
import { Button } from './Controls';
import { Icon } from './icons';
import { Action, IconButton, Page, Pressable, SheetHandle } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation } from './navigation';
import { useFocusEffect } from './platform/focus';
import { Reveal } from './Motion';

export function TransferProtection() {
  const s = useStrings();
  const t = s.transferGuard;
  const nav = useKilometrNavigation();
  const { trip } = useTrackedTrip();
  const [now, setNow] = useState(Date.now);
  const [chosen, setChosen] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useFocusEffect(useCallback(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []));
  const state = sanitizeFreshness(trip?.transfer, now);
  const options = state?.alternatives ?? [];
  const selected = options.find((option) => option.id === chosen);
  const tone = transferTone(state);
  const color = tone === 'danger' ? scheme.onErrorContainer
    : tone === 'warning' ? scheme.onWarningContainer : scheme.onPrimaryContainer;
  const background = tone === 'danger' ? scheme.errorContainer
    : tone === 'warning' ? scheme.warningContainer : scheme.primaryContainer;
  const status = state?.status;
  const detail = status === 'unavailable' ? state?.reason === 'routing' ? t.routingError : t.unavailableBody
    : status === 'conductor' ? t.conductorBody : status === 'noAlternative' ? t.noAlternative
    : status === 'risk' || status === 'rerouting' ? t.riskBody : status === 'alternative' ? t.alternativeBody
    : status === 'complete' ? undefined : formatSlackLabel(state, s) ?? t.waiting;

  async function perform(action: 'refresh' | 'pause' | 'end' | 'accept') {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (action === 'refresh') {
        await refreshTransferAlternatives();
        setNow(Date.now());
        return;
      }
      if (action === 'end') await stopTracking();
      if (action === 'pause') await setTransferProtectionEnabled(false);
      if (action === 'accept' && (!selected || !await acceptTransferAlternative(selected.id))) {
        setError(t.expired);
        setChosen(undefined);
        return;
      }
      nav.goBack();
    } catch {
      setError(action === 'accept' ? t.acceptError : t.routingError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Page top={0}>
      <SheetHandle />
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <Icon name="shield" color={scheme.primary} />
        <View layout={{ flex: 1 }}>
          <Text fontSize={20} fontWeight="bold" color={scheme.onSurface}>{trip?.protectionEnabled ? t.title : s.widgets.trackingTitle}</Text>
        </View>
        <IconButton icon="close" label={s.common.close} onPress={nav.goBack} />
      </View>
      {trip?.protectionEnabled && <View layout={{ padding: 18, gap: 6 }} style={{ background, cornerRadius: 24 }}>
        <Text fontWeight="bold" fontSize={20} color={color}>{trip ? transferTitle(state, s) : t.complete}</Text>
        {trip && detail && <Text color={color}>{detail}</Text>}
        {state?.scope && <Text fontSize={12} color={color}>{state.scope === 'background' ? t.background : t.foreground}</Text>}
      </View>}
      {trip && <View layout={{ gap: 10, padding: 16 }} style={{ background: scheme.surfaceContainer, cornerRadius: 22 }}>
        <Text color={scheme.onSurfaceVariant} fontWeight="bold">{t.originalPlan}</Text>
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
          <Text color={scheme.onSurface} fontSize={19} fontWeight="bold">{trip.connection.departAt}</Text>
          <Icon name="arrow-forward" size={16} color={scheme.primary} />
          <Text color={scheme.onSurface} fontSize={19} fontWeight="bold">{trip.connection.arriveAt}</Text>
          <Text color={scheme.onSurface} fontSize={19} fontWeight="bold">{`· ${trip.toTitle}`}</Text>
        </View>
        {state?.nextLine && <Text color={scheme.primary}>{t.next(state.nextLine, state.transferStop ?? trip.toTitle)}</Text>}
        {state?.departureAtMs != null && <Text color={scheme.onSurface}>
          {t.departure} {clockFromMs(state.departureAtMs)} · {state.departureSource === 'live' ? t.live : t.schedule}
        </Text>}
        {state?.delaySec != null && state.delaySec >= 60 && <Text color={scheme.error}>{t.delay(Math.round(state.delaySec / 60))}</Text>}
        {state?.transfers?.map((segment) => (
          <View key={segment.legIndex} layout={{ gap: 4, padding: 12 }} style={{
            background: segment.state === 'active' ? scheme.primaryContainer : scheme.surfaceContainerHigh, cornerRadius: 16,
          }}>
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
              <Text fontWeight="bold" color={scheme.onSurface}>{segment.fromLine}</Text>
              <Icon name="arrow-forward" size={14} color={scheme.onSurface} />
              <Text fontWeight="bold" color={scheme.onSurface}>{segment.toLine}</Text>
              <Text fontWeight="bold" color={scheme.onSurface}>{`· ${segment.transferStop}`}</Text>
            </View>
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
              <Text color={scheme.onSurfaceVariant}>{clockFromMs(segment.arrivalAtMs)}</Text>
              <Icon name="arrow-forward" size={12} color={scheme.onSurfaceVariant} />
              <Text color={scheme.onSurfaceVariant}>{clockFromMs(segment.departureAtMs)}</Text>
              <Text color={scheme.onSurfaceVariant}>{`· ${
                segment.state === 'passed' ? t.transferStatusDone : segment.state === 'active' ? t.transferStatusNow : t.transferStatusUpcoming
              }`}</Text>
            </View>
            <Text color={scheme.onSurfaceVariant}>{segment.walkM ? t.walkTransfer(Math.ceil(segment.walkSec / 60), Math.round(segment.walkM)) : t.samePlatform}</Text>
          </View>
        ))}
        {state?.nextTrain && <Text color={scheme.primary}>{t.nextTrainLabel} · {state.nextTrain.label} · {t.nextTrainAt(clockFromMs(state.nextTrain.departAtMs))}</Text>}
      </View>}
      {options.length > 0 && <>
        <Text fontWeight="bold" color={scheme.onSurface}>{t.alternativesHeading}</Text>
        {options.map((option) => (
          <Action key={option.id} icon="directions" title={t.next(option.nextLine, option.transferStop)}
            detail={clockFromMs(option.departureAtMs) + ' → ' + clockFromMs(option.arrivalAtMs) + ' · ' +
              (option.kind === 'fromHere' ? t.fromHere : option.kind === 'sameStop' ? t.sameStop : t.strategyStayOn)}
            disabled={busy} selected={option.id === chosen} onPress={() => { setError(undefined); setChosen(option.id); }} />
        ))}
        <Text fontSize={13} color={scheme.onSurfaceVariant}>{t.unchanged}</Text>
        <Button variant="filled" title={t.choose} disabled={!selected || busy} onPress={() => void perform('accept')} />
        <Button title={t.keepPlan} disabled={busy} onPress={nav.goBack} />
      </>}
      {(error || (chosen && !selected)) && <Text color={scheme.error}>{error ?? t.expired}</Text>}
      {trip?.protectionEnabled && <>
        <Button title={t.refreshAction} disabled={busy} onPress={() => void perform('refresh')} />
        <Button title={t.pauseProtection} variant="outlined" disabled={busy} onPress={() => void perform('pause')} />
      </>}
      {trip && <Button title={t.stop} variant="ghost" disabled={busy} onPress={() => void perform('end')} />}
    </Page>
  );
}

export function TransferAlert({ onOpen }: { onOpen: () => void }) {
  const { trip } = useTrackedTrip();
  const insets = useSafeAreaInsets();
  const s = useStrings();
  const [dismissed, setDismissed] = useState<string>();
  const state = trip?.protectionEnabled ? sanitizeFreshness(trip.transfer, Date.now()) : undefined;
  if (!trip || !state || !transferNeedsAttention(state)) return null;
  const key = [trip.id, trip.startedAt, state.activeLegIndex, state.status, state.alternative?.id].join(':');
  if (dismissed === key) return null;
  const danger = transferTone(state) === 'danger';
  const color = danger ? scheme.onErrorContainer : scheme.onWarningContainer;
  const title = transferTitle(state, s);
  const count = state.alternatives?.length ?? 0;
  return (
    <Reveal y={18} layout={{ position: 'absolute', bottom: insets.bottom + 12, left: insets.left + 12, right: insets.right + 12,
      flexDirection: 'row', alignItems: 'center', paddingRight: 10 }}
      style={{ background: danger ? scheme.errorContainer : scheme.warningContainer, cornerRadius: 26 }}>
      <Pressable label={title + '. ' + s.transferGuard.dockOpenAction} onPress={onOpen}
        layout={{ flexDirection: 'row', alignItems: 'center', flex: 1, gap: 12, padding: 14 }}>
        <Icon name="shield" color={color} />
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontWeight="bold" color={color}>{title}</Text>
          <Text fontSize={13} color={color}>{count ? s.transferGuard.alternativesCount(count)
            : formatSlackLabel(state, s) ?? s.transferGuard.showOptions}</Text>
        </View>
        <Icon name="chevron-right" color={color} />
      </Pressable>
      <IconButton icon="close" label={s.transferGuard.later} onPress={() => setDismissed(key)} />
    </Reveal>
  );
}
