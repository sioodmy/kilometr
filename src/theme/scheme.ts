import { defaultScheme, type SchemeKey } from './material';

export const scheme: Record<SchemeKey, string> = { ...defaultScheme };

const listeners = new Set<() => void>();

export function onSchemeChanged(listener: () => void): void {
  listeners.add(listener);
}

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

/** Aktualizuje kolory współdzielone przez widoki aplikacji i dokumenty mapy. */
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
  for (const listener of listeners) listener();
}
