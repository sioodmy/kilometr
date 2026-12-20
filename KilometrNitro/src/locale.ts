import { useSyncExternalStore } from 'react';
import { MMKV } from 'nitro-mmkv';
import { initLocale, setLocaleSetting } from '../../src/i18n';
import { getLocaleSettingSync, LOCALE_STORE_KEY, subscribeLocale, tr } from '../../src/i18n/locale';
import { kvGet, kvSetStrict } from '../../src/services/storage';
import { useThemeSetting } from '../../src/theme/personalization';

export async function initializeLocale() {
  if (await kvGet(LOCALE_STORE_KEY) === null) {
    try {
      const previous = new MMKV({ id: 'kilometr' }).getString(LOCALE_STORE_KEY);
      if (previous !== undefined) await kvSetStrict(LOCALE_STORE_KEY, previous);
    } catch (error) {
      console.error(error);
    }
  }
  await initLocale();
}

export const selectLocale = setLocaleSetting;

export function useStrings() {
  useThemeSetting();
  return useSyncExternalStore(subscribeLocale, tr);
}

export function useSelectedLocale() {
  return useSyncExternalStore(subscribeLocale, getLocaleSettingSync);
}
