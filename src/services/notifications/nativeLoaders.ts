import Constants from 'expo-constants';
import type { NotificationsModule, TrackingNativeModule } from './module';

export function loadNotificationsNative(): NotificationsModule | null {
  if (Constants.appOwnership === 'expo') return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('expo-notifications') as NotificationsModule;
}

export function loadTrackingNative(): TrackingNativeModule | null {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../../modules/kilometr-tracking').default as TrackingNativeModule;
}
