import { SystemPreferences } from 'app-systempreferences';

export async function readAndroidPalette() {
  return SystemPreferences.getPalette();
}
