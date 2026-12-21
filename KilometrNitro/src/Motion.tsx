import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { RouteLogo, SystemPreferences } from 'app-systempreferences';
import {
  AnimationCurve, registerView, Text, View, viewPropsSetters, type SharedViewProps, type ViewRef,
} from 'nitro-ui-renderer';
import { defaultScheme, shape, type } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { Icon, type IconName } from './icons';
import { Pressable } from './layout';

export type HapticStyle =
  | 'none'
  | 'soft'
  | 'light'
  | 'medium'
  | 'selection'
  | 'tick'
  | 'toggleOn'
  | 'toggleOff'
  | 'threshold'
  | 'thresholdReset'
  | 'confirm'
  | 'success'
  | 'warning'
  | 'error';

export function haptic(style: HapticStyle) {
  if (style !== 'none') SystemPreferences.haptic(style);
}

type LogoProps = SharedViewProps & { ink: string; badge: string };

declare module 'nitro-ui-renderer' {
  interface ViewDefinitionMap {
    KilometrRouteLogo: { view: RouteLogo; props: LogoProps };
  }
}

const Logo = registerView('KilometrRouteLogo', () => new RouteLogo(), {
  ...viewPropsSetters,
  ink: (view, value) => { view.ink = value; },
  badge: (view, value) => { view.badge = value; },
});

export function useEntrance(x = 0, y = 0, scale = 1, delay = 0, enabled = true, fade = false) {
  const ref = useRef<ViewRef>(null);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || !enabled || !SystemPreferences.motionEnabled() || (!x && !y && scale === 1 && !fade)) return;
    const moves = Boolean(x || y || scale !== 1);
    if (moves) {
      view.setTranslation(x, y, 0);
      view.setScale(scale, scale, 1);
    }
    if (fade) view.opacity = 0;
    const reset = () => {
      view.setTranslation(0, 0, 0);
      view.setScale(1, 1, 1);
    };
    const motion = moves
      ? Math.abs(y) > 160
        ? view.animate(0.26, AnimationCurve.EaseOut, reset)
        : view.animateSpring(0.28, 0.84, reset)
      : undefined;
    const reveal = fade ? view.animate(0.18, AnimationCurve.EaseOut, () => { view.opacity = 1; }) : undefined;
    motion?.startAnimation(delay);
    reveal?.startAnimation(delay);
    return () => {
      motion?.stopAnimation(false);
      reveal?.stopAnimation(false);
    };
  }, [x, y, scale, delay, enabled, fade]);
  return ref;
}

export function useValuePop(value: string | number, axis: 'y' | 'x' = 'y', direction = 1) {
  const ref = useRef<ViewRef>(null);
  const previous = useRef(value);
  useLayoutEffect(() => {
    const changed = previous.current !== value;
    previous.current = value;
    const view = ref.current;
    if (!changed || !view || !SystemPreferences.motionEnabled()) return;
    const offset = direction >= 0 ? 6 : -6;
    view.setTranslation(axis === 'x' ? offset : 0, axis === 'y' ? offset : 0, 0);
    view.setScale(0.94, 0.94, 1);
    const animation = view.animateSpring(0.22, 0.72, () => {
      view.setTranslation(0, 0, 0);
      view.setScale(1, 1, 1);
    });
    animation.startAnimation();
    return () => animation.stopAnimation(false);
  }, [value, axis, direction]);
  return ref;
}

export function Reveal({ children, index = 0, y = 10, delay = 0, fade = true, style, layout }: {
  children: ReactNode;
  index?: number;
  y?: number;
  delay?: number;
  fade?: boolean;
  style?: SharedViewProps['style'];
  layout?: SharedViewProps['layout'];
}) {
  const entrance = useRef({ y, index, delay, fade }).current;
  const stagger = Math.round(Math.log2(Math.max(0, entrance.index) + 1) * 32) / 1000;
  const ref = useEntrance(0, entrance.y, 1, entrance.delay + stagger, entrance.index < 6, entrance.fade);
  return <View ref={ref} layout={layout} style={style}>{children}</View>;
}

export function LivePulse({ children, active = true }: { children: ReactNode; active?: boolean }) {
  const ref = useRef<ViewRef>(null);
  useEffect(() => {
    const view = ref.current;
    if (!view) return;
    if (!active || !SystemPreferences.motionEnabled()) {
      view.opacity = 1;
      return;
    }
    let dim = true;
    let current: ReturnType<ViewRef['animate']> | undefined;
    const step = () => {
      current?.stopAnimation(true);
      const target = dim ? 0.44 : 1;
      dim = !dim;
      current = view.animate(0.75, AnimationCurve.EaseInOut, () => { view.opacity = target; });
      current.startAnimation();
    };
    step();
    const timer = setInterval(step, 820);
    return () => {
      clearInterval(timer);
      current?.stopAnimation(true);
      view.opacity = 1;
    };
  }, [active]);
  return <View ref={ref}>{children}</View>;
}

export function SkeletonPulse({ children, delay = 0, style, layout }: {
  children?: ReactNode;
  delay?: number;
  style?: SharedViewProps['style'];
  layout?: SharedViewProps['layout'];
}) {
  const ref = useRef<ViewRef>(null);
  useEffect(() => {
    const view = ref.current;
    if (!view || !SystemPreferences.motionEnabled()) return;
    let dim = true;
    let current: ReturnType<ViewRef['animate']> | undefined;
    const step = () => {
      current?.stopAnimation(true);
      const target = dim ? 0.46 : 0.96;
      dim = !dim;
      current = view.animate(0.68, AnimationCurve.EaseInOut, () => { view.opacity = target; });
      current.startAnimation();
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = setTimeout(() => {
      step();
      timer = setInterval(step, 740);
    }, delay);
    return () => {
      clearTimeout(start);
      if (timer !== undefined) clearInterval(timer);
      current?.stopAnimation(true);
      view.opacity = 1;
    };
  }, [delay]);
  return <View ref={ref} layout={layout} style={style}>{children}</View>;
}

export function AnimatedSegment<T extends string>({ options, value, onChange }: {
  options: readonly { value: T; label: string; icon?: IconName; badge?: number }[];
  value: T;
  onChange: (next: T) => void;
}) {
  const activeIndex = Math.max(0, options.findIndex((item) => item.value === value));
  const indicator = useRef<ViewRef>(null);
  const previous = useRef(activeIndex);
  useLayoutEffect(() => {
    const prev = previous.current;
    previous.current = activeIndex;
    const view = indicator.current;
    if (prev === activeIndex || !view || !SystemPreferences.motionEnabled()) return;
    const width = view.getFrame().width;
    if (width <= 0) return;
    view.setTranslation((prev - activeIndex) * (width + 4), 0, 0);
    const animation = view.animateSpring(0.28, 0.82, () => view.setTranslation(0, 0, 0));
    animation.startAnimation();
    return () => animation.stopAnimation(false);
  }, [activeIndex]);
  return (
    <View layout={{ flexDirection: 'row', padding: 5, gap: 4, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
      <View layout={{ position: 'absolute', top: 5, bottom: 5, left: 5, right: 5, flexDirection: 'row', gap: 4 }}>
        {options.map((option, index) => (
          index === activeIndex
            ? <View key={option.value} ref={indicator} layout={{ flex: 1 }}
              style={{ background: scheme.primaryContainer, cornerRadius: shape.full }} />
            : <View key={option.value} layout={{ flex: 1 }} />
        ))}
      </View>
      {options.map((option) => {
        const selected = option.value === value;
        const color = selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
        return (
          <Pressable key={option.value} label={option.label} selected={selected} haptic="selection"
            onPress={() => { if (!selected) onChange(option.value); }}
            layout={{ flex: 1, minHeight: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingHorizontal: 8 }}
            style={{ cornerRadius: shape.full }}>
            {option.icon && <Icon name={option.icon} size={17} color={color} />}
            <Text fontSize={type.labelLarge.fontSize} fontWeight={selected ? 'bold' : 'semibold'}
              numberOfLines={1} layout={{ flexShrink: 1 }} color={color}>{option.label}</Text>
            {option.badge !== undefined && option.badge > 0 && (
              <View layout={{ minWidth: 22, height: 22, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 }}
                style={{ background: selected ? scheme.surfaceContainerLow : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                <Text fontSize={type.labelSmall.fontSize} color={selected ? scheme.onSurface : scheme.onSurfaceVariant}>
                  {String(option.badge)}
                </Text>
              </View>
            )}
          </Pressable>
        );
      })}
    </View>
  );
}

export function DisclosureIcon({ expanded, size = 18, color }: { expanded: boolean; size?: number; color?: string }) {
  const ref = useRef<ViewRef>(null);
  const previous = useRef(expanded);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view) return;
    const turn = () => view.setRotation(expanded ? 180 : 0);
    const changed = previous.current !== expanded;
    previous.current = expanded;
    if (!changed || !SystemPreferences.motionEnabled()) {
      turn();
      return;
    }
    const animation = view.animateSpring(0.28, 0.72, turn);
    animation.startAnimation();
    return () => animation.stopAnimation(true);
  }, [expanded]);
  return <View ref={ref}><Icon name="expand-more" size={size} color={color} /></View>;
}

export function WelcomeLogo() {
  const ref = useEntrance(0, 8, 0.84, 0, true, true);
  return (
    <View ref={ref} layout={{ width: 104, height: 104, alignItems: 'center', justifyContent: 'center' }}
      style={{ background: defaultScheme.primary, cornerRadius: 28 }}>
      <Logo ink={defaultScheme.onPrimary} badge={defaultScheme.primary} layout={{ width: 90, height: 90 }} />
    </View>
  );
}
