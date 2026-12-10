// Material 3 (Material You) Dark scheme, seed: Wrocław MPK teal (#006A60).
// Hand-built M3 Dark tonal palette with deep surfaces and vibrant tonal containers.
//
// Paleta jest zmienna, bo na Androidzie 12+ podmieniamy ją na kolory z tapety
// (patrz `dynamic.ts`). Role, których nie da się przeliczyć z tapety (błędy,
// ostrzeżenia, kolory linii), zostają statyczne, kolor linii to informacja,
// a nie dekoracja.
import { Platform, StyleSheet } from 'react-native';

export type SchemeKey =
  | 'primary'
  | 'onPrimary'
  | 'primaryContainer'
  | 'onPrimaryContainer'
  | 'secondary'
  | 'onSecondary'
  | 'secondaryContainer'
  | 'onSecondaryContainer'
  | 'tertiary'
  | 'onTertiary'
  | 'tertiaryContainer'
  | 'onTertiaryContainer'
  | 'error'
  | 'onError'
  | 'errorContainer'
  | 'onErrorContainer'
  | 'surface'
  | 'onSurface'
  | 'onSurfaceVariant'
  | 'surfaceDim'
  | 'surfaceBright'
  | 'surfaceContainerLowest'
  | 'surfaceContainerLow'
  | 'surfaceContainer'
  | 'surfaceContainerHigh'
  | 'surfaceContainerHighest'
  | 'outline'
  | 'outlineVariant'
  | 'inverseSurface'
  | 'inverseOnSurface'
  | 'inversePrimary'
  | 'scrim'
  | 'success'
  | 'onSuccess'
  | 'successContainer'
  | 'onSuccessContainer'
  | 'warning'
  | 'onWarning'
  | 'warningContainer'
  | 'onWarningContainer';

export const scheme: Record<SchemeKey, string> = {
  // Primary (vibrant teal in dark mode for high accessibility and contrast)
  primary: '#5CDBBE',
  onPrimary: '#003831',
  primaryContainer: '#005047',
  onPrimaryContainer: '#7DF8DE',

  // Secondary (teal-tinted slate for secondary containers & chips)
  secondary: '#B1CCC5',
  onSecondary: '#1C3530',
  secondaryContainer: '#334B46',
  onSecondaryContainer: '#CDE8E1',

  // Tertiary (atmospheric blue tone for transit links and waypoints)
  tertiary: '#A5CCE8',
  onTertiary: '#07354B',
  tertiaryContainer: '#244C63',
  onTertiaryContainer: '#C4E7FF',

  // Error (M3 standard dark)
  error: '#FFB4AB',
  onError: '#690005',
  errorContainer: '#93000A',
  onErrorContainer: '#FFDAD6',

  // Surface scale (M3 dark elevation surfaces: deep obsidian with subtle cool undertones)
  surface: '#111414',
  onSurface: '#E0E3E1',
  onSurfaceVariant: '#BFC9C5',
  surfaceDim: '#0E1513',
  surfaceBright: '#373A39',
  surfaceContainerLowest: '#0C0F0E',
  surfaceContainerLow: '#171D1C',
  surfaceContainer: '#1B2120',
  surfaceContainerHigh: '#252B2A',
  surfaceContainerHighest: '#303635',

  // Outline & borders
  outline: '#899390',
  outlineVariant: '#3F4946',

  // Inverse
  inverseSurface: '#DEE4E1',
  inverseOnSurface: '#2B3230',
  inversePrimary: '#006A5F',
  scrim: '#000000',

  // Semantic transit statuses (tonal dark mode)
  success: '#7DD895',
  onSuccess: '#003914',
  successContainer: '#005321',
  onSuccessContainer: '#98F5AF',

  warning: '#FFB957',
  onWarning: '#452B00',
  warningContainer: '#633F00',
  onWarningContainer: '#FFDDB5',
};

export const defaultScheme: Readonly<Record<SchemeKey, string>> = { ...scheme };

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

// ─── Back-compat aliases ─────────────────────────────────────────────
type ColorKey =
  | 'bg'
  | 'card'
  | 'ink'
  | 'muted'
  | 'faint'
  | 'line'
  | 'primary'
  | 'primaryDark'
  | 'primarySoft'
  | 'accent'
  | 'accentSoft'
  | 'success'
  | 'successSoft'
  | 'danger'
  | 'dangerSoft'
  | 'warning'
  | 'warningSoft'
  | 'lineTram'
  | 'lineBus'
  | 'lineNight'
  | 'walk';

export const colors: Record<ColorKey, string> = {
  bg: scheme.surface,
  card: scheme.surfaceContainer,
  ink: scheme.onSurface,
  muted: scheme.onSurfaceVariant,
  faint: '#6E7875',
  line: scheme.outlineVariant,
  primary: scheme.primary,
  primaryDark: '#005047',
  primarySoft: scheme.secondaryContainer,
  accent: scheme.tertiary,
  accentSoft: scheme.tertiaryContainer,
  success: scheme.success,
  successSoft: scheme.successContainer,
  danger: scheme.error,
  dangerSoft: scheme.errorContainer,
  warning: scheme.warning,
  warningSoft: scheme.warningContainer,
  // Functional transit line coding (high legibility on dark surfaces)
  lineTram: '#71D8C2',
  lineBus: '#96CCFF',
  lineNight: '#DAB9FF',
  walk: scheme.onSurfaceVariant,
};

/** Podmienia role i arkusze stylów; odświeżeniem ekranów zajmuje się layout. */
export function applyScheme(next: Partial<Record<SchemeKey, string>>): void {
  let changed = false;
  for (const key of Object.keys(next) as SchemeKey[]) {
    const value = next[key];
    if (typeof value === 'string' && value && scheme[key] !== value) {
      scheme[key] = value;
      changed = true;
    }
  }
  if (!changed) return;
  colors.bg = scheme.surface;
  colors.card = scheme.surfaceContainer;
  colors.ink = scheme.onSurface;
  colors.muted = scheme.onSurfaceVariant;
  colors.faint = scheme.outline;
  colors.line = scheme.outlineVariant;
  colors.primary = scheme.primary;
  colors.primaryDark = scheme.primaryContainer;
  colors.primarySoft = scheme.secondaryContainer;
  colors.accent = scheme.tertiary;
  colors.accentSoft = scheme.tertiaryContainer;
  colors.success = scheme.success;
  colors.successSoft = scheme.successContainer;
  colors.danger = scheme.error;
  colors.dangerSoft = scheme.errorContainer;
  colors.warning = scheme.warning;
  colors.warningSoft = scheme.warningContainer;
  colors.walk = scheme.onSurfaceVariant;
  repaintStyles(scheme);
  currentPaletteSnapshot = { ...scheme };
  if (typeof document !== 'undefined') {
    document.documentElement.style.backgroundColor = scheme.surface;
    if (document.body) document.body.style.backgroundColor = scheme.surface;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', scheme.surface);
  }
}

// ─── M3 shape scale ──────────────────────────────────────────────────
export const shape = {
  extraSmall: 4,
  small: 8,
  medium: 12,
  large: 16,
  extraLarge: 28,
  full: 999,
  // Corner aliases for consistent design system usage
  cornerExtraSmall: 4,
  cornerSmall: 8,
  cornerMedium: 12,
  cornerLarge: 16,
  cornerExtraLarge: 28,
  cornerFull: 999,
} as const;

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

// ─── M3 type scale (sizes + weights; letterSpacing applied inline) ──────────
export const type = {
  displaySmall: { fontSize: 36, fontWeight: '400' },
  headlineSmall: { fontSize: 24, fontWeight: '400' },
  titleLarge: { fontSize: 22, fontWeight: '400' },
  titleMedium: { fontSize: 16, fontWeight: '500' },
  titleSmall: { fontSize: 14, fontWeight: '500' },
  bodyLarge: { fontSize: 16, fontWeight: '400' },
  bodyMedium: { fontSize: 14, fontWeight: '400' },
  bodySmall: { fontSize: 12, fontWeight: '400' },
  labelLarge: { fontSize: 14, fontWeight: '500' },
  labelMedium: { fontSize: 12, fontWeight: '500' },
  labelSmall: { fontSize: 11, fontWeight: '500' },
} as const;
