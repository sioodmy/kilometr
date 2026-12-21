import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { Text, View, type ViewRef } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Icon, type IconName } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { useValuePop, type HapticStyle } from './Motion';

export function Card({ children, gap = 14, padding = 20 }: { children: ReactNode; gap?: number; padding?: number }) {
  return (
    <View layout={{ padding, gap }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }}>
      {children}
    </View>
  );
}

export function SectionLabel({ children }: { children: string }) {
  return (
    <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
      layout={{ marginTop: 8, marginBottom: 2, paddingHorizontal: 2 }}>
      {children}
    </Text>
  );
}

export function CardTitle({ children }: { children: string }) {
  return <Text fontSize={type.titleMedium.fontSize} fontWeight="medium" color={scheme.onSurface}>{children}</Text>;
}

type ButtonVariant = 'filled' | 'tonal' | 'outlined' | 'ghost' | 'error';

const buttonColors: Record<ButtonVariant, { bg: string; fg: string; border?: string }> = {
  filled: { bg: scheme.primary, fg: scheme.onPrimary },
  tonal: { bg: scheme.secondaryContainer, fg: scheme.onSecondaryContainer },
  outlined: { bg: scheme.surfaceContainer, fg: scheme.onSurface, border: scheme.outlineVariant },
  ghost: { bg: scheme.surfaceContainerHighest, fg: scheme.onSurfaceVariant },
  error: { bg: scheme.errorContainer, fg: scheme.onErrorContainer },
};

export function Button({ title, icon, onPress, variant = 'tonal', disabled = false, label, haptic }: {
  title: string;
  icon?: IconName;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  label?: string;
  haptic?: HapticStyle;
}) {
  const colors = buttonColors[variant];
  return (
    <Pressable label={label ?? title} onPress={onPress} disabled={disabled}
      haptic={haptic ?? (variant === 'filled' ? 'medium' : 'light')}
      layout={{ minHeight: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
        gap: 8, paddingVertical: 12, paddingHorizontal: 16, borderWidth: colors.border ? 0.5 : 0 }}
      style={{ background: colors.bg, borderColor: colors.border, cornerRadius: shape.medium, opacity: disabled ? 0.6 : 1 }}>
      {icon && <Icon name={icon} size={18} color={colors.fg} />}
      <Text fontSize={type.titleSmall.fontSize} fontWeight="semibold" textAlign="center" layout={{ flexShrink: 1 }}
        color={colors.fg}>{title}</Text>
    </Pressable>
  );
}

export function Stepper({ label, value, onMinus, onPlus, minusDisabled, plusDisabled }: {
  label: string;
  value: string;
  onMinus: () => void;
  onPlus: () => void;
  minusDisabled?: boolean;
  plusDisabled?: boolean;
}) {
  const s = useStrings();
  const direction = useRef(1);
  const valueRef = useValuePop(value, 'x', direction.current);
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4, padding: 4 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
      <Pressable label={s.settings.decrease(label)} haptic="selection"
        onPress={() => { direction.current = -1; onMinus(); }} disabled={minusDisabled}
        layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: minusDisabled ? scheme.surfaceContainerHigh : scheme.secondaryContainer,
          cornerRadius: shape.medium, opacity: minusDisabled ? 0.6 : 1 }}>
        <Icon name="remove" size={18} color={minusDisabled ? scheme.outline : scheme.onSecondaryContainer} />
      </Pressable>
      <View ref={valueRef} layout={{ flex: 1, minWidth: 0, paddingHorizontal: 4 }}>
        <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" textAlign="center" numberOfLines={1}
          color={scheme.onSurface}>{value}</Text>
      </View>
      <Pressable label={s.settings.increase(label)} haptic="selection"
        onPress={() => { direction.current = 1; onPlus(); }} disabled={plusDisabled}
        layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: plusDisabled ? scheme.surfaceContainerHigh : scheme.secondaryContainer,
          cornerRadius: shape.medium, opacity: plusDisabled ? 0.6 : 1 }}>
        <Icon name="add" size={18} color={plusDisabled ? scheme.outline : scheme.onSecondaryContainer} />
      </Pressable>
    </View>
  );
}

export function Toggle({ value, label, onChange, disabled = false }: {
  value: boolean;
  label: string;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  const thumb = useRef<ViewRef>(null);
  const previous = useRef(value);
  useLayoutEffect(() => {
    const view = thumb.current;
    if (!view) return;
    const apply = () => {
      view.setTranslation(value ? 20 : 0, 0, 0);
      const scale = value ? 1 : 0.78;
      view.setScale(scale, scale, 1);
    };
    const changed = previous.current !== value;
    previous.current = value;
    if (!changed || !SystemPreferences.motionEnabled()) {
      apply();
      return;
    }
    const animation = view.animateSpring(0.24, 0.72, apply);
    animation.startAnimation();
    return () => animation.stopAnimation(true);
  }, [value]);
  return (
    <Pressable label={label} selected={value} disabled={disabled}
      haptic={value ? 'toggleOff' : 'toggleOn'} onPress={() => onChange(!value)}
      layout={{ width: 54, height: 44, alignItems: 'center', justifyContent: 'center' }}
      style={{ opacity: disabled ? 0.5 : 1 }}>
      <View layout={{ width: 50, height: 30, justifyContent: 'center', paddingHorizontal: 3.5, borderWidth: 1.5 }}
        style={{ background: value ? scheme.primary : scheme.surfaceContainerHighest,
          borderColor: value ? scheme.primary : scheme.outline, cornerRadius: shape.full }}>
        <View ref={thumb} layout={{ width: 20, height: 20 }}
          style={{ background: value ? scheme.onPrimary : scheme.outline, cornerRadius: shape.full }} />
      </View>
    </Pressable>
  );
}

export function ToggleRow({ icon, title, hint, value, onChange, disabled = false }: {
  icon: IconName;
  title: string;
  hint: string;
  value: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 }}
      style={{ opacity: disabled ? 0.55 : 1 }}>
      <View layout={{ width: 20, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <Icon name={icon} size={18} color={scheme.onSurfaceVariant} />
      </View>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" color={scheme.onSurface}>{title}</Text>
        <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{hint}</Text>
      </View>
      <Toggle value={value} label={title} onChange={onChange} disabled={disabled} />
    </View>
  );
}

export function ProgressBar({ progress }: { progress: number }) {
  return (
    <View layout={{ height: 8, overflow: 'hidden' }}
      style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
      <View layout={{ height: '100%', width: `${Math.round(Math.max(0.02, Math.min(1, progress)) * 100)}%` }}
        style={{ background: scheme.primary, cornerRadius: shape.full }} />
    </View>
  );
}

export function Divider() {
  return <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant }} />;
}

export function JourneyActionTile({ title, detail, label, icon, iconColor, iconBackground,
  tonal = false, selected = false, disabled = false, onPress }: {
  title: string;
  detail: string;
  label?: string;
  icon: IconName;
  iconColor: string;
  iconBackground?: string;
  tonal?: boolean;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const color = tonal ? scheme.onPrimaryContainer : scheme.onSurface;
  const secondary = tonal ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
  return (
    <Pressable label={label ?? `${title}. ${detail}`} onPress={onPress} selected={selected} disabled={disabled}
      haptic="light"
      layout={{ flexGrow: 1, minHeight: 70, flexDirection: 'row', alignItems: 'center', padding: 12, gap: 8 }}
      style={{ background: tonal ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: 24 }}>
      <IconWell icon={icon} size={38} radius={14} color={iconColor} background={iconBackground} />
      <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text fontSize={15} fontWeight="bold" color={color}>{title}</Text>
        <Text fontSize={12} color={secondary}>{detail}</Text>
      </View>
      <Icon name="chevron-right" size={18} color={secondary} />
    </Pressable>
  );
}

export function IconWell({ icon, size = 40, iconSize = 20, background = scheme.surfaceContainerHigh, color = scheme.primary, radius }: {
  icon: IconName;
  size?: number;
  iconSize?: number;
  background?: string;
  color?: string;
  radius?: number;
}) {
  return (
    <View layout={{ width: size, height: size, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
      style={{ background, cornerRadius: radius ?? shape.medium }}>
      <Icon name={icon} size={iconSize} color={color} />
    </View>
  );
}
