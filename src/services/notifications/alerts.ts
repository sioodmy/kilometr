import { Platform } from 'react-native';
import { tr } from '../../i18n';
import { kvGet, kvRemove, kvSet } from '../storage';
import { getNotifications } from './module';
import { ALERT_CATEGORY } from './categories';
import { ALERTS_CHANNEL_ID } from './channels';
import { buildTripCopy, tripNotificationData } from './content';
import { computeLegTimeline } from './tripProgress';
import { clockFromMs } from './format';
import type { NotificationPreferences, TripProgress, TrackedTrip } from './types';

const ALERT_IDS_KEY = 'kilometr.alertIds.v1';
const DELAY_ALERT_STEP_MIN = 5;
const DELAY_ALERT_COOLDOWN_MS = 10 * 60_000;
const DELAY_ALERT_URGENT_JUMP_MIN = 15;
let alertQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const next = alertQueue.then(work, work);
  alertQueue = next.catch(() => {});
  return next;
}

async function readAlertIds(): Promise<string[]> {
  try {
    return JSON.parse((await kvGet(ALERT_IDS_KEY)) ?? '[]') as string[];
  } catch {
    return [];
  }
}

export function cancelScheduledAlerts(): Promise<void> {
  return enqueue(async () => {
    const N = getNotifications();
    for (const id of await readAlertIds()) {
      await N?.cancelScheduledNotificationAsync(id).catch(() => {});
      await N?.dismissNotificationAsync(id).catch(() => {});
    }
    await kvRemove(ALERT_IDS_KEY);
  });
}

export function scheduleIOSTripAlerts(
  p: TripProgress,
  trip: TrackedTrip,
): Promise<void> {
  if (Platform.OS !== 'ios') return Promise.resolve();
  return enqueue(async () => {
    const N = getNotifications();
    if (!N) return;
    const s = tr();
    const now = Date.now();
    const alerts = computeLegTimeline(trip.connection, new Date(p.computedAt))
      .filter(({ leg }) => leg.mode !== 'walk')
      .map(({ leg, arriveMs }, index) => ({
        id: `kilometr.alert.ios.${trip.id}.alight.${index}`,
        at: arriveMs - 60_000,
        title: s.notification.alightAt(leg.toStop),
        body: `${leg.line ?? ''} • ${clockFromMs(arriveMs)}`,
        kind: 'alight',
      }));
    const arrived = buildTripCopy(
      { ...p, phase: 'arrived' },
      trip.connection,
      s,
      !!trip.sharedJourney,
    );
    // Dla pociągów nie planujemy sztywnego lokalnego alertu przyjazdu po rozkładzie,
    // bo przy opóźnieniu potrafi zadzwonić daleko od stacji.
    if (p.lineMode !== 'train') {
      alerts.push({
        id: `kilometr.alert.ios.${trip.id}.arrived`,
        at: p.arriveAtMs, title: arrived.title, body: arrived.subtitle, kind: 'arrived',
      });
    }
    const future = alerts.filter((alert) => alert.at > now).slice(0, 60);
    const ids = await readAlertIds();
    const wanted = new Set(future.map((alert) => alert.id));
    for (const id of ids.filter((id) => id.startsWith('kilometr.alert.ios.') && !wanted.has(id))) {
      await N.cancelScheduledNotificationAsync(id);
    }
    for (const alert of future) {
      await N.scheduleNotificationAsync({
        identifier: alert.id,
        content: {
          title: alert.title, body: alert.body, sound: 'default',
          categoryIdentifier: ALERT_CATEGORY,
          data: tripNotificationData(trip, alert.kind),
        },
        trigger: { type: N.SchedulableTriggerInputTypes.DATE, date: new Date(alert.at) },
      });
      await rememberAlert(alert.id);
    }
  });
}

// Po aktualizacji usuwamy także alerty „wyjdź” zapisane przez poprzednią wersję.
export function cancelLegacyDepartureAlerts(): Promise<void> {
  return enqueue(async () => {
    const N = getNotifications();
    const ids = await readAlertIds();
    if (ids.length === 0) return;
    const remaining: string[] = [];
    let removed = false;
    for (const id of ids) {
      if (id.startsWith('kilometr.alert.lead.') || id.startsWith('kilometr.alert.imminent.')) {
        await N?.cancelScheduledNotificationAsync(id).catch(() => {});
        await N?.dismissNotificationAsync(id).catch(() => {});
        removed = true;
      } else remaining.push(id);
    }
    if (removed) {
      await kvSet(ALERT_IDS_KEY, JSON.stringify(remaining));
    }
  });
}

async function showWebAlert(title: string, body: string, tag: string): Promise<boolean> {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  try {
    const opts: NotificationOptions = {
      body,
      tag,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
    };
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg?.showNotification) {
        await reg.showNotification(title, opts);
        return true;
      }
    }
    new Notification(title, opts);
    return true;
  } catch {
    return false;
  }
}

export function sendDisruptionAlert(
  p: TripProgress,
  trip: TrackedTrip,
  prefs: NotificationPreferences,
): Promise<boolean> {
  return enqueue(async () => {
    if (!prefs.disruptionAlertsEnabled) return false;
    const s = tr();
    const n = s.notification;
    const id = `kilometr.alert.disruption.${trip.id}`;
    const lineLabel = p.line || (p.lineMode === 'train' ? n.modeTrain : '');
    const title = n.delayAlertTitle(lineLabel, p.delayMin);
    const gps = p.gpsDelayMin != null && Number.isFinite(p.gpsDelayMin) ? Math.round(p.gpsDelayMin) : null;
    const pkp =
      p.reportedDelayMin != null && Number.isFinite(p.reportedDelayMin)
        ? Math.round(p.reportedDelayMin)
        : null;
    const sourceText =
      p.lineMode === 'train' && gps != null && pkp != null && Math.abs(gps - pkp) >= 1
        ? `${n.delaySourceGps(gps)} · ${n.delaySourcePkp(pkp)}`
        : p.lineMode === 'train' && p.delaySource === 'gps' && gps != null
          ? n.delaySourceGps(gps)
          : p.lineMode === 'train' && p.delaySource === 'feed' && pkp != null
            ? n.delaySourcePkp(pkp)
            : '';
    const riding = p.phase === 'riding' || p.departInSec <= 0;
    const body = riding
      ? [
          n.delayAlertArrival(p.leg?.toStop || p.toTitle, p.arriveAt),
          sourceText,
        ].filter(Boolean).join(' • ')
      : [
          p.leg ? (p.lineMode === 'train' ? n.stationHere(p.leg.fromStop) : n.stopHere(p.leg.fromStop)) : null,
          n.newDeparture(p.departAt),
          sourceText,
        ].filter(Boolean).join(' • ');
    if (Platform.OS === 'web') {
      return showWebAlert(title, body, id);
    }
    const N = getNotifications();
    if (!N) return false;
    try {
      await N.scheduleNotificationAsync({
        identifier: id,
        content: {
          title,
          body,
          data: tripNotificationData(trip, 'disruption'),
          sound: 'default',
          categoryIdentifier: ALERT_CATEGORY,
          ...(Platform.OS === 'ios' ? { interruptionLevel: 'timeSensitive' as const } : {}),
          ...(Platform.OS === 'android' ? { priority: 'high' as const } : {}),
        },
        trigger: Platform.OS === 'android' ? { channelId: ALERTS_CHANNEL_ID } : null,
      });
      await rememberAlert(id);
      return true;
    } catch (err) {
      console.warn('[Powiadomienia] alert o opóźnieniu nie wyszedł:', err);
      return false;
    }
  });
}

export function sendArrivedNotification(p: TripProgress, trip: TrackedTrip): Promise<void> {
  return enqueue(async () => {
    const copy = buildTripCopy(p, trip.connection, tr(), !!trip.sharedJourney);
    const id = `kilometr.alert.arrived.${trip.id}`;
    const body = [copy.subtitle, copy.body].filter(Boolean).join(' • ');
    if (Platform.OS === 'web') {
      await showWebAlert(copy.title, body, id);
      return;
    }
    const N = getNotifications();
    if (!N) return;
    try {
      await N.scheduleNotificationAsync({
        identifier: id,
        content: {
          title: copy.title,
          body,
          data: tripNotificationData(trip, 'arrived'),
          sound: 'default',
          categoryIdentifier: ALERT_CATEGORY,
          ...(Platform.OS === 'ios' ? { interruptionLevel: 'active' as const } : {}),
          ...(Platform.OS === 'android' ? { priority: 'high' as const } : {}),
        },
        trigger: Platform.OS === 'android' ? { channelId: ALERTS_CHANNEL_ID } : null,
      });
      await rememberAlert(id);
    } catch (err) {
      console.warn('[Powiadomienia] komunikat o przyjeździe:', err);
    }
  });
}

async function rememberAlert(id: string): Promise<void> {
  await kvSet(ALERT_IDS_KEY, JSON.stringify([...new Set([...(await readAlertIds()), id])]));
}

export function shouldAlertDelay(
  previousDelayMin: number,
  currentDelayMin: number,
  options?: { lastAlertAtMs?: number; nowMs?: number; cooldownMs?: number; riding?: boolean },
): boolean {
  const delta = currentDelayMin - previousDelayMin;
  if (currentDelayMin < DELAY_ALERT_STEP_MIN || delta < DELAY_ALERT_STEP_MIN) return false;
  if (options?.lastAlertAtMs && options.lastAlertAtMs > 0 && delta < DELAY_ALERT_URGENT_JUMP_MIN) {
    const now = options.nowMs ?? Date.now();
    const cooldown = options.cooldownMs ?? DELAY_ALERT_COOLDOWN_MS;
    if (now - options.lastAlertAtMs < cooldown) return false;
  }
  return true;
}
