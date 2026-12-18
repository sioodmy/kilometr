import { useSyncExternalStore } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { MMKV } from 'nitro-mmkv';
import {
  getLocaleSettingSync,
  loadLocaleDict,
  LOCALE_STORE_KEY,
  parseLocaleSetting,
  resolveDeviceLocale,
  setLocaleInternal,
  subscribeLocale,
  tr,
  type LocaleSetting,
} from '../../src/i18n/locale';

let preferences: MMKV | undefined;
let revision = 0;

function getPreferences(): MMKV {
  preferences ??= new MMKV({ id: 'kilometr' });
  return preferences;
}

function resolve(setting: LocaleSetting) {
  return setting === 'system' ? resolveDeviceLocale(SystemPreferences.getLanguages()) : setting;
}

export async function initializeLocale() {
  let setting: LocaleSetting = 'system';
  try {
    setting = parseLocaleSetting(getPreferences().getString(LOCALE_STORE_KEY));
  } catch (error) {
    console.error(error);
  }
  const locale = resolve(setting);
  await loadLocaleDict(locale);
  setLocaleInternal(setting, locale);
}

export async function selectLocale(setting: LocaleSetting) {
  const request = ++revision;
  const locale = resolve(setting);
  await loadLocaleDict(locale);
  if (request === revision) {
    try {
      getPreferences().set(LOCALE_STORE_KEY, setting);
    } catch (error) {
      console.error(error);
    }
    setLocaleInternal(setting, locale);
  }
}

export function useStrings() {
  return useSyncExternalStore(subscribeLocale, tr);
}

export function useSelectedLocale() {
  return useSyncExternalStore(subscribeLocale, getLocaleSettingSync);
}
