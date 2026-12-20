// Material 3 (Material You) Dark scheme, seed: Wrocław MPK teal (#006A60).
// Hand-built M3 Dark tonal palette with deep surfaces and vibrant tonal containers.
//
// Paleta jest zmienna, bo na Androidzie 12+ podmieniamy ją na kolory z tapety
// (patrz `dynamic.ts`). Role, których nie da się przeliczyć z tapety (błędy,
// ostrzeżenia, kolory linii), zostają statyczne, kolor linii to informacja,
// a nie dekoracja.
import { Platform, StyleSheet } from 'react-native';

import type { SchemeKey } from './material';
import { onSchemeChanged, scheme } from './scheme';

export { defaultScheme, shape, type, type SchemeKey } from './material';

export { colors, scheme } from './scheme';

// Kopia zachowuje kolory źródłowe także po wielokrotnej zmianie palety.
type StyleSheetLike = Record<string, Record<string, unknown> | undefined>;
let currentPaletteSnapshot: Record<SchemeKey, string> = { ...scheme };
let originalCreate: ((obj: StyleSheetLike) => StyleSheetLike) | null = null;
const createdSheets: {
  sheet: StyleSheetLike;
  source: StyleSheetLike;
  palette: Record<SchemeKey, string>;
}[] = [];
let hookInstalled = false;

function hasHexColorValue(value: unknown): boolean {
  if (typeof value === 'string') return value.length >= 7 && value.charCodeAt(0) === 35;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasHexColorValue(value[i])) return true;
    }
    return false;
  }
  if (value && typeof value === 'object') {
    for (const k in value as Record<string, unknown>) {
      if (hasHexColorValue((value as Record<string, unknown>)[k])) return true;
    }
  }
  return false;
}

function installStyleSheetHook(): void {
  if (hookInstalled) return;
  hookInstalled = true;
  const original = StyleSheet.create.bind(StyleSheet) as (obj: StyleSheetLike) => StyleSheetLike;
  originalCreate = original;
  (StyleSheet as unknown as { create: (obj: StyleSheetLike) => StyleSheetLike }).create = (obj) => {
    const isWeb = Platform.OS === 'web';
    const hasColors = hasHexColorValue(obj);
    if (!hasColors) {
      // Arkusze bez kolorów nie muszą być klonowane ani przemalowywane przy zmianie motywu.
      if (isWeb) {
        try {
          return original(obj);
        } catch {
          return obj;
        }
      }
      return obj;
    }
    const source: StyleSheetLike = {};
    for (const key in obj) source[key] = { ...obj[key] };
    if (isWeb) {
      // Na Web zachowujemy atomowe klasy CSS z react-native-web zamiast wyrzucać wynik original().
      try {
        const compiled = original(obj);
        const sheet: StyleSheetLike = { ...compiled };
        createdSheets.push({ sheet, source, palette: currentPaletteSnapshot });
        return sheet;
      } catch {
        createdSheets.push({ sheet: obj, source, palette: currentPaletteSnapshot });
        return obj;
      }
    }
    createdSheets.push({ sheet: obj, source, palette: currentPaletteSnapshot });
    return obj;
  };
}
installStyleSheetHook();

/** Przemalowuje wcześniej utworzone arkusze stylów na nową paletę. */
function repaintStyles(next: Record<SchemeKey, string>): void {
  const isWeb = Platform.OS === 'web';
  const fromCache = new Map<Record<SchemeKey, string>, Map<string, string>>();
  for (const { sheet, source, palette } of createdSheets) {
    let from = fromCache.get(palette);
    if (!from) {
      from = new Map<string, string>();
      for (const key of Object.keys(palette) as SchemeKey[]) {
        const before = palette[key];
        const after = next[key];
        if (!from.has(before.toLowerCase())) from.set(before.toLowerCase(), after);
      }
      fromCache.set(palette, from);
    }
    const swap = (value: unknown): unknown => {
      if (typeof value === 'string') {
        if (value.charCodeAt(0) !== 35) return value;
        const exact = from.get(value.toLowerCase());
        if (exact) return exact;
        if (value.length === 9 && /^#[0-9a-f]{8}$/i.test(value)) {
          const base = from.get(value.slice(0, 7).toLowerCase());
          if (base) return base + value.slice(7);
        }
        return value;
      }
      if (Array.isArray(value)) return value.map(swap);
      if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const key in value as Record<string, unknown>)
          out[key] = swap((value as Record<string, unknown>)[key]);
        return out;
      }
      return value;
    };
    if (isWeb && originalCreate) {
      const rebuilt: StyleSheetLike = {};
      for (const key in source) {
        const style = source[key];
        if (!style || typeof style !== 'object') continue;
        rebuilt[key] = swap(style) as Record<string, unknown>;
      }
      try {
        const compiled = originalCreate(rebuilt);
        for (const key in compiled) sheet[key] = compiled[key];
      } catch {
        for (const key in rebuilt) sheet[key] = rebuilt[key];
      }
    } else {
      for (const key in source) {
        const style = source[key];
        if (!style || typeof style !== 'object') continue;
        sheet[key] = swap(style) as Record<string, unknown>;
      }
    }
  }
}

onSchemeChanged(() => {
  repaintStyles(scheme);
  currentPaletteSnapshot = { ...scheme };
  if (typeof document !== 'undefined') {
    document.documentElement.style.backgroundColor = scheme.surface;
    if (document.body) document.body.style.backgroundColor = scheme.surface;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', scheme.surface);
  }
});

export const spacing = { xs: 6, sm: 10, md: 14, lg: 18, xl: 24, xxl: 32 } as const;

// ─── M3 elevation: tonal surfaces do the heavy lifting, shadows stay subtle ─
export const elev = {
  level0: { elevation: 0 },
  level1: {
    shadowColor: '#000000',
    shadowOpacity: 0.08,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  level2: {
    shadowColor: '#000000',
    shadowOpacity: 0.1,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 3,
  },
  level3: {
    shadowColor: '#000000',
    shadowOpacity: 0.12,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 5 },
    elevation: 6,
  },
} as const;
