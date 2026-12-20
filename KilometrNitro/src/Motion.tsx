import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { RouteLogo, SystemPreferences } from 'app-systempreferences';
import {
  AnimationCurve, registerView, View, viewPropsSetters, type SharedViewProps, type ViewRef,
} from 'nitro-ui-renderer';
import { defaultScheme } from '../../src/theme/material';
import { Icon } from './icons';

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

export function useEntrance(x = 0, y = 0, scale = 1, delay = 0, enabled = true) {
  const ref = useRef<ViewRef>(null);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || !enabled || !SystemPreferences.motionEnabled() || (!x && !y && scale === 1)) return;
    view.setTranslation(x, y, 0);
    view.setScale(scale, scale, 1);
    const reset = () => {
      view.setTranslation(0, 0, 0);
      view.setScale(1, 1, 1);
    };
    const animator = Math.abs(y) > 80
      ? view.animate(0.25, AnimationCurve.EaseOut, reset)
      : view.animateSpring(0.27, 0.83, reset);
    animator.startAnimation(delay);
    return () => animator.stopAnimation(false);
  }, [x, y, scale, delay, enabled]);
  return ref;
}

export function Reveal({ children, index = 0, y = 10, style, layout }: {
  children: ReactNode;
  index?: number;
  y?: number;
  style?: SharedViewProps['style'];
  layout?: SharedViewProps['layout'];
}) {
  const entrance = useRef({ y, index }).current;
  const ref = useEntrance(0, entrance.y, 1, Math.max(0, entrance.index) * 0.018, entrance.index < 4);
  return <View ref={ref} layout={layout} style={style}>{children}</View>;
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
    const animation = view.animate(0.17, AnimationCurve.EaseOut, turn);
    animation.startAnimation();
    return () => animation.stopAnimation(true);
  }, [expanded]);
  return <View ref={ref}><Icon name="expand-more" size={size} color={color} /></View>;
}

export function WelcomeLogo() {
  const ref = useEntrance(0, 0, 0.84);
  return (
    <View ref={ref} layout={{ width: 104, height: 104, alignItems: 'center', justifyContent: 'center' }}
      style={{ background: defaultScheme.primary, cornerRadius: 28 }}>
      <Logo ink={defaultScheme.onPrimary} badge={defaultScheme.primary} layout={{ width: 90, height: 90 }} />
    </View>
  );
}
