import { SystemPreferences } from 'app-systempreferences';

export function getLocales() {
  return SystemPreferences.getLanguages().map((languageTag) => ({
    languageTag,
    languageCode: languageTag.split(/[-_]/, 1)[0],
  }));
}
