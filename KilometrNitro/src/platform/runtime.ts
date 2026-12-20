import { SystemPreferences } from 'app-systempreferences';
import { Platform as NativePlatform } from 'nitro-ui-core';
import { Linking as NativeLinking } from 'nitro-links';

export const Platform: { OS: 'android' | 'ios' | 'web' } = NativePlatform;
export type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';

function appState(value: string): AppStateStatus {
  if (value === 'active' || value === 'background' || value === 'inactive') return value;
  return 'unknown';
}

export const AppState = {
  get currentState(): AppStateStatus {
    return appState(SystemPreferences.getAppState());
  },
  addEventListener(_type: 'change', listener: (state: AppStateStatus) => void) {
    return { remove: SystemPreferences.observeAppState((state) => listener(appState(state))) };
  },
};

export const Linking = {
  openURL: (url: string) => NativeLinking.openURL(url),
  openSettings: () => SystemPreferences.openSettings(),
};
