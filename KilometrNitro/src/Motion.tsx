import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { RouteLogo, SystemPreferences, TransitScene } from 'app-systempreferences';
import {
  AnimationCurve, registerView, Text, View, viewPropsSetters, type SharedViewProps, type ViewRef,
} from 'nitro-ui-renderer';
import { shape, type } from '../../src/theme/material';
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

type SceneProps = SharedViewProps & { routeColor: string; branchColor: string; surfaceColor: string };

declare module 'nitro-ui-renderer' {
  interface ViewDefinitionMap {
    KilometrTransitScene: { view: TransitScene; props: SceneProps };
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
        ? view.animate(0.28, AnimationCurve.EaseOut, reset)
        : view.animateSpring(0.36, 0.82, reset)
      : undefined;
    const reveal = fade ? view.animate(0.24, AnimationCurve.EaseOut, () => { view.opacity = 1; }) : undefined;
    motion?.startAnimation(delay);
    reveal?.startAnimation(delay);
    return () => {
      motion?.stopAnimation(false);
      reveal?.stopAnimation(false);
    };
  }, [x, y, scale, delay, enabled, fade]);
  return ref;
}

export function useSpringPop(trigger: unknown, scaleFrom = 0.86) {
  const ref = useRef<ViewRef>(null);
  const previous = useRef(trigger);
  useLayoutEffect(() => {
    const changed = previous.current !== trigger;
    previous.current = trigger;
    const view = ref.current;
    if (!changed || !trigger || !view || !SystemPreferences.motionEnabled()) return;
    view.setScale(scaleFrom, scaleFrom, 1);
    const animation = view.animateSpring(0.28, 0.66, () => view.setScale(1, 1, 1));
    animation.startAnimation();
    return () => animation.stopAnimation(false);
  }, [trigger, scaleFrom]);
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

export function KineticRail({ active, color = scheme.primary, height = 2.5 }: {
  active: boolean;
  color?: string;
  height?: number;
}) {
  const trackRef = useRef<ViewRef>(null);
  const runnerRef = useRef<ViewRef>(null);
  useEffect(() => {
    const track = trackRef.current;
    const runner = runnerRef.current;
    if (!track || !runner) return;
    if (!active) {
      runner.opacity = 0;
      return;
    }
    if (!SystemPreferences.motionEnabled()) {
      runner.setTranslation(0, 0, 0);
      runner.opacity = 0.55;
      return;
    }
    let cancelled = false;
    let anim: ReturnType<ViewRef['animate']> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sweep = () => {
      if (cancelled) return;
      const width = track.getFrame().width || 360;
      const barWidth = Math.max(96, Math.round(width * 0.42));
      runner.setTranslation(-barWidth, 0, 0);
      runner.opacity = 1;
      anim?.stopAnimation(true);
      anim = runner.animate(0.95, AnimationCurve.EaseInOut, () => {
        runner.setTranslation(width + 12, 0, 0);
      });
      anim.startAnimation();
      timer = setTimeout(sweep, 1020);
    };
    const startTimer = setTimeout(sweep, 140);
    return () => {
      cancelled = true;
      clearTimeout(startTimer);
      if (timer !== undefined) clearTimeout(timer);
      anim?.stopAnimation(true);
      runner.opacity = 0;
    };
  }, [active]);
  return (
    <View ref={trackRef} layout={{ height, overflow: 'hidden', width: '100%' }}
      style={{ background: active ? scheme.surfaceContainerHighest : '#00000000' }}>
      <View ref={runnerRef} layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: '42%' }}
        style={{
          opacity: 0,
          cornerRadius: height / 2,
          background: {
            type: 'linear-gradient',
            colors: ['#00000000', color, '#00000000'],
            start: { x: 0, y: 0.5 },
            end: { x: 1, y: 0.5 },
          },
        }} />
    </View>
  );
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

export function AnimatedSegment<T extends string>({ options, value, onChange, tone = 'primary', compact = false }: {
  options: readonly { value: T; label: string; icon?: IconName; badge?: number }[];
  value: T;
  onChange: (next: T) => void;
  tone?: 'primary' | 'surface';
  compact?: boolean;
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
  const activeBg = tone === 'surface' ? scheme.secondaryContainer : scheme.primaryContainer;
  const activeFg = tone === 'surface' ? scheme.onSecondaryContainer : scheme.onPrimaryContainer;
  return (
    <View layout={{ flexDirection: 'row', padding: 4, gap: 4 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full, cornerCurve: 'continuous' }}>
      <View layout={{ position: 'absolute', top: 4, bottom: 4, left: 4, right: 4, flexDirection: 'row', gap: 4 }}>
        {options.map((option, index) => (
          index === activeIndex
            ? <View key={option.value} ref={indicator} layout={{ flex: 1 }}
              style={{ background: activeBg, cornerRadius: shape.full }} />
            : <View key={option.value} layout={{ flex: 1 }} />
        ))}
      </View>
      {options.map((option) => {
        const selected = option.value === value;
        const color = selected ? activeFg : scheme.onSurfaceVariant;
        return (
          <Pressable key={option.value} label={option.label} selected={selected} haptic="selection"
            onPress={() => { if (!selected) onChange(option.value); }}
            layout={{ flex: 1, minHeight: compact ? 44 : 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: compact ? 6 : 8 }}
            style={{ cornerRadius: shape.full }}>
            {option.icon && <Icon name={option.icon} size={16} color={color} />}
            <Text fontSize={compact ? type.labelMedium.fontSize : type.labelLarge.fontSize}
              fontWeight={selected ? 'bold' : 'semibold'}
              numberOfLines={1} layout={{ flexShrink: 1 }} color={color}>{option.label}</Text>
            {option.badge !== undefined && option.badge > 0 && (
              <View layout={{ minWidth: 20, height: 20, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5 }}
                style={{ background: selected ? scheme.surfaceContainerLow : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                <Text fontSize={type.labelSmall.fontSize} fontWeight="bold"
                  color={selected ? scheme.onSurface : scheme.onSurfaceVariant}>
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
  const ref = useEntrance(0, 6, 0.82, 0, true, true);
  return (
    <View ref={ref} layout={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}
      style={{
        background: scheme.primary,
        cornerRadius: 13,
        cornerCurve: 'continuous',
        boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 14, color: `${scheme.primary}44` }],
      }}>
      <Logo ink={scheme.onPrimary} badge={scheme.primary} layout={{ width: 36, height: 36 }} />
    </View>
  );
}

const Scene = registerView('KilometrTransitScene', () => new TransitScene(), {
  ...viewPropsSetters,
  routeColor: (view, value) => { view.routeColor = value; },
  branchColor: (view, value) => { view.branchColor = value; },
  surfaceColor: (view, value) => { view.surfaceColor = value; },
});

export function WelcomeNetwork({ height }: { height: number }) {
  const ref = useEntrance(0, 0, 0.985, 0.02, true, true);
  return (
    <View ref={ref} layout={{ height, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' }}>
      <Scene layout={{ width: '100%', height: '100%' }}
        routeColor={scheme.primary} branchColor={scheme.tertiary} surfaceColor={scheme.surface} />
    </View>
  );
}

export function StepSegment({ active, complete }: { active: boolean; complete: boolean }) {
  const ref = useRef<ViewRef>(null);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!active || !view || !SystemPreferences.motionEnabled()) return;
    view.setScale(0.32, 1, 1);
    const expand = view.animateSpring(0.42, 0.78, () => view.setScale(1, 1, 1));
    expand.startAnimation();
    return () => expand.stopAnimation(true);
  }, [active]);
  return (
    <View ref={ref} layout={{ width: active ? 28 : 8, height: 7 }}
      style={{
        cornerRadius: shape.full,
        background: active || complete ? scheme.primary : scheme.outline,
        opacity: active ? 1 : complete ? 0.55 : 0.42,
      }} />
  );
}
