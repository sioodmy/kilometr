import { TripRuntime } from 'app-tripruntime';
import { Platform } from 'nitro-ui-core';
import type { NotificationsModule, TrackingNativeModule } from '../../../src/services/notifications/module';

const getPermissions = async () => ({ granted: await TripRuntime.hasPermission() });

export function loadNotificationsNative(): NotificationsModule {
  const notifications = {
    getPermissionsAsync: getPermissions,
    requestPermissionsAsync: async () => ({ granted: await TripRuntime.requestPermission() }),
    IosAuthorizationStatus: { PROVISIONAL: 3 },
    AndroidImportance: { LOW: 2, HIGH: 4 },
    AndroidNotificationVisibility: { PUBLIC: 1 },
    SchedulableTriggerInputTypes: { DATE: 'date' },
    async setNotificationChannelAsync(
      id: string, config: { name: string; description: string; importance: number },
    ) {
      await TripRuntime.configureChannel(id, config.name, config.description, config.importance);
    },
    async setNotificationCategoryAsync(id: string, actions: unknown[]) {
      await TripRuntime.configureCategory(id, JSON.stringify(actions));
    },
    async scheduleNotificationAsync(request: Parameters<NotificationsModule['scheduleNotificationAsync']>[0]) {
      const identifier = request.identifier ?? `kilometr.notification.${Date.now()}`;
      const trigger = request.trigger;
      const date = trigger && typeof trigger === 'object' && 'date' in trigger ? trigger.date : undefined;
      const fireAt = date instanceof Date ? date.getTime() : typeof date === 'number' ? date : undefined;
      const channel = trigger && typeof trigger === 'object' && 'channelId' in trigger ? trigger.channelId : undefined;
      await TripRuntime.schedule(identifier, JSON.stringify(request.content), fireAt, channel);
      return identifier;
    },
    cancelScheduledNotificationAsync: (id: string) => TripRuntime.cancel(id),
    dismissNotificationAsync: (id: string) => TripRuntime.dismiss(id),
    getAllScheduledNotificationsAsync: async () => (await TripRuntime.scheduledIds()).map((identifier) => ({ identifier })),
  };
  return notifications as unknown as NotificationsModule;
}

export function getAndroidDepartureAlarm() {
  return {
    getAlarm: async () => (await TripRuntime.departureAlarm()) ?? null,
    getPermissions: () => TripRuntime.departureAlarmAccess(),
    openPermission: (kind: string) => TripRuntime.openDepartureAlarmAccess(kind),
    schedule: (plan: string) => TripRuntime.scheduleDepartureAlarm(plan),
    cancel: () => TripRuntime.cancelDepartureAlarm(),
  };
}

export function loadTrackingNative(): TrackingNativeModule {
  const android = Platform.OS === 'android';
  return {
    isAvailable: () => true,
    canPromote: () => TripRuntime.canPromote(),
    openNotificationSettings: () => TripRuntime.openSettings(),
    startTrip: (plan) => TripRuntime.startTrip(plan),
    stopTrip: () => TripRuntime.stopTrip(),
    consumeStopRequest: () => TripRuntime.consumeStopRequest(),
    hasStopRequest: () => TripRuntime.hasStopRequest(),
    supportsTransferProtection: () => android,
    supportsTransferDecisions: () => android,
    configureTransferProtection: (id, path) => TripRuntime.configureTransfer(id, path),
    clearTransferProtection: android ? () => TripRuntime.clearTransfer() : undefined,
    getTransferProtectionState: async () => (await TripRuntime.transferState()) ?? null,
    subscribeTripLocation: (cb) => android ? TripRuntime.observeLocation((fix) => cb({
      ...fix,
      accuracy: fix.accuracy ?? null,
      speed: fix.speed ?? null,
      heading: fix.heading ?? null,
    })) : null,
  };
}
