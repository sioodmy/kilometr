import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { GestureRecognizerState, PanGestureRecognizer, Text, View, type ViewRef } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Icon, type IconName } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { haptic, KineticRail, useValuePop, type HapticStyle } from './Motion';

export function Card({ children, gap = 14, padding = 20, elevated = false }: {
  children: ReactNode;
  gap?: number;
  padding?: number;
  elevated?: boolean;
}) {
  return (
    <View layout={{ padding, gap }}
      style={{
        background: elevated ? scheme.surfaceContainer : scheme.surfaceContainerLow,
        cornerRadius: shape.extraLarge,
        cornerCurve: 'continuous',
      }}>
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

function getButtonColors(variant: ButtonVariant): { bg: string; fg: string; border?: string } {
  switch (variant) {
    case 'filled':
      return { bg: scheme.primary, fg: scheme.onPrimary };
    case 'tonal':
      return { bg: scheme.secondaryContainer, fg: scheme.onSecondaryContainer };
    case 'outlined':
      return { bg: scheme.surfaceContainer, fg: scheme.onSurface, border: scheme.outlineVariant };
    case 'ghost':
      return { bg: scheme.surfaceContainerHighest, fg: scheme.onSurfaceVariant };
    case 'error':
      return { bg: scheme.errorContainer, fg: scheme.onErrorContainer };
  }
}

export function Button({ title, icon, onPress, variant = 'tonal', disabled = false, label, haptic }: {
  title: string;
  icon?: IconName;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  label?: string;
  haptic?: HapticStyle;
}) {
  const colors = getButtonColors(variant);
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

export function TactileSlider({ label, value, min, max, step, formatValue, onChange, disabled = false }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  formatValue: (value: number) => string;
  onChange: (next: number) => void;
  disabled?: boolean;
}) {
  const s = useStrings();
  const trackRef = useRef<ViewRef>(null);
  const direction = useRef(1);
  const latest = useRef({ value, min, max, step, disabled, onChange });
  latest.current = { value, min, max, step, disabled, onChange };
  const valueText = formatValue(value);
  const valueRef = useValuePop(valueText, 'x', direction.current);
  const span = Math.max(step, max - min);
  const ratio = Math.max(0, Math.min(1, (value - min) / span));
  const stepCount = Math.round((max - min) / step);
  const showTicks = stepCount > 0 && stepCount <= 8;

  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let startRatio = 0;
    let lastValue = 0;
    let trackWidth = 220;
    gesture.onPan = (recognizer, view) => {
      const state = latest.current;
      if (state.disabled) return;
      if (recognizer.state === GestureRecognizerState.Began) {
        const range = Math.max(state.step, state.max - state.min);
        startRatio = (state.value - state.min) / range;
        lastValue = state.value;
        trackWidth = Math.max(80, (trackRef.current?.getFrame().width || view.getFrame().width || 220) - 22);
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const dx = recognizer.translation(view).x;
        const nextRatio = Math.max(0, Math.min(1, startRatio + dx / trackWidth));
        const raw = state.min + nextRatio * (state.max - state.min);
        const snapped = Math.min(state.max, Math.max(state.min, state.min + Math.round((raw - state.min) / state.step) * state.step));
        if (snapped !== lastValue) {
          direction.current = snapped >= lastValue ? 1 : -1;
          lastValue = snapped;
          haptic('selection');
          state.onChange(snapped);
        }
      }
    };
    return gesture;
  }, []);

  const stepBy = (delta: number) => {
    const next = Math.min(max, Math.max(min, value + delta * step));
    if (next === value) return;
    direction.current = delta;
    onChange(next);
  };

  return (
    <View layout={{ gap: 8 }} style={{ opacity: disabled ? 0.5 : 1 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" color={scheme.onSurface} layout={{ flex: 1 }}>
          {label}
        </Text>
        <View ref={valueRef} layout={{ paddingHorizontal: 11, paddingVertical: 4 }}
          style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
          <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.onPrimaryContainer}>
            {valueText}
          </Text>
        </View>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Pressable label={s.settings.decrease(label)} haptic="selection" disabled={disabled || value <= min}
          onPress={() => stepBy(-1)}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          style={{ opacity: disabled || value <= min ? 0.35 : 1 }}>
          <View layout={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Icon name="remove" size={16} color={scheme.onSurface} />
          </View>
        </Pressable>
        <View ref={trackRef} gestureRecognizers={[pan]}
          layout={{ flex: 1, height: 44, justifyContent: 'center', paddingHorizontal: 11 }}>
          <View layout={{ height: 6, width: '100%' }}
            style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
            <View layout={{ height: 6, width: `${Math.round(ratio * 100)}%` }}
              style={{ background: scheme.primary, cornerRadius: shape.full }} />
            {showTicks && (
              <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0,
                flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 2 }}>
                {Array.from({ length: stepCount + 1 }, (_, index) => (
                  <View key={index} layout={{ width: 3, height: 3 }}
                    style={{
                      background: index / stepCount <= ratio ? scheme.onPrimary : scheme.outline,
                      opacity: index / stepCount <= ratio ? 0.55 : 0.45,
                      cornerRadius: 1.5,
                    }} />
                ))}
              </View>
            )}
          </View>
          <View layout={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
            justifyContent: 'center', paddingHorizontal: 11 }} isUserInteractionEnabled={false}>
            <View layout={{ width: `${Math.round(ratio * 100)}%`, flexDirection: 'row', justifyContent: 'flex-end' }}>
              <View layout={{ width: 22, height: 22, marginRight: -11, borderWidth: 2.5 }}
                style={{
                  background: scheme.primary,
                  borderColor: scheme.surface,
                  cornerRadius: shape.full,
                  boxShadow: [{ offsetX: 0, offsetY: 2, blurRadius: 6, color: '#00000055' }],
                }} />
            </View>
          </View>
        </View>
        <Pressable label={s.settings.increase(label)} haptic="selection" disabled={disabled || value >= max}
          onPress={() => stepBy(1)}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          style={{ opacity: disabled || value >= max ? 0.35 : 1 }}>
          <View layout={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Icon name="add" size={16} color={scheme.onSurface} />
          </View>
        </Pressable>
      </View>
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

export function ProgressBar({ progress, indeterminate = false }: { progress: number; indeterminate?: boolean }) {
  if (indeterminate) {
    return (
      <View layout={{ height: 6, overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
        <KineticRail active height={6} />
      </View>
    );
  }
  return (
    <View layout={{ height: 6, overflow: 'hidden' }}
      style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
      <View layout={{ height: '100%', width: `${Math.round(Math.max(0.03, Math.min(1, progress)) * 100)}%` }}
        style={{
          cornerRadius: shape.full,
          background: {
            type: 'linear-gradient',
            colors: [scheme.primaryContainer, scheme.primary],
            start: { x: 0, y: 0.5 },
            end: { x: 1, y: 0.5 },
          },
        }} />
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
