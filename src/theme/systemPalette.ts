import { getTrackingNative } from '../services/notifications/module';

export async function readAndroidPalette(): Promise<Record<string, string>> {
  return (await getTrackingNative()?.getSystemPalette?.()) ?? {};
}
