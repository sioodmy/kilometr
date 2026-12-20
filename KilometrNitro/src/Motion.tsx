import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { RouteLogo, SystemPreferences } from 'app-systempreferences';
import {
  AnimationCurve, registerView, View, viewPropsSetters, type SharedViewProps, type ViewRef,
} from 'nitro-ui-renderer';
import { defaultScheme } from '../../src/theme/material';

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

/** Delikatne wejście elementu: sprężysty ruch bez odbicia i krótkie rozjaśnienie. */
export function useEntrance(x = 0, y = 0, scale = 1, delay = 0) {
  const ref = useRef<ViewRef>(null);
  const faded = useRef(false);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || faded.current || !SystemPreferences.motionEnabled()) return;
    faded.current = true;
    view.opacity = 0;
    const fade = view.animate(0.22, AnimationCurve.EaseOut, () => { view.opacity = 1; });
    fade.startAnimation(delay);
    return () => fade.stopAnimation(true);
  }, [delay]);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || !SystemPreferences.motionEnabled()) return;
    view.setTranslation(x, y, 0);
    view.setScale(scale, scale, 1);
    const animator = view.animateSpring(0.46, 0.84, () => {
      view.setTranslation(0, 0, 0);
      view.setScale(1, 1, 1);
    });
    animator.startAnimation(delay);
    return () => animator.stopAnimation(true);
  }, [x, y, scale, delay]);
  return ref;
}

/** Element listy z opóźnieniem kaskadowym, animowany raz przy pierwszym montażu. */
export function Reveal({ children, index = 0, delay = 0, y = 14, scale = 0.985, style, layout }: {
  children: ReactNode;
  index?: number;
  delay?: number;
  y?: number;
  scale?: number;
  style?: SharedViewProps['style'];
  layout?: SharedViewProps['layout'];
}) {
  const ref = useRef<ViewRef>(null);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || !SystemPreferences.motionEnabled()) return;
    const startDelay = delay + Math.min(Math.max(index, 0), 8) * 0.035;
    view.opacity = 0;
    view.setTranslation(0, y, 0);
    view.setScale(scale, scale, 1);
    const fade = view.animate(0.24, AnimationCurve.EaseOut, () => { view.opacity = 1; });
    const slide = view.animateSpring(0.5, 0.82, () => {
      view.setTranslation(0, 0, 0);
      view.setScale(1, 1, 1);
    });
    fade.startAnimation(startDelay);
    slide.startAnimation(startDelay);
    return () => {
      fade.stopAnimation(true);
      slide.stopAnimation(true);
    };
  }, []);
  return <View ref={ref} layout={layout} style={style}>{children}</View>;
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
