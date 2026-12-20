import { requireOptionalNativeModule } from 'expo';
import type { AlarmPermissions } from './departureAlarm';

interface AndroidDepartureAlarm {
  getAlarm(): Promise<string | null>;
  getPermissions(): Promise<AlarmPermissions>;
  openPermission(kind: keyof AlarmPermissions): Promise<boolean>;
  schedule(json: string): Promise<boolean>;
  cancel(): Promise<boolean>;
}

export function getAndroidDepartureAlarm(): AndroidDepartureAlarm | null {
  return requireOptionalNativeModule<AndroidDepartureAlarm>('KilometrAlarm');
}
