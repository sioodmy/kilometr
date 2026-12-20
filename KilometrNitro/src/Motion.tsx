import { useLayoutEffect, useRef } from 'react';
import { RouteLogo, SystemPreferences } from 'app-systempreferences';
import { registerView, View, viewPropsSetters, type SharedViewProps, type ViewRef } from 'nitro-ui-renderer';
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

export function useEntrance(x = 0, y = 0, scale = 1) {
  const ref = useRef<ViewRef>(null);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || !SystemPreferences.motionEnabled()) return;
    view.setTranslation(x, y, 0);
    view.setScale(scale, scale, 1);
    const animator = view.animateSpring(0.42, 0.84, () => {
      view.setTranslation(0, 0, 0);
      view.setScale(1, 1, 1);
    });
    animator.startAnimation();
    return () => animator.stopAnimation(true);
  }, [x, y, scale]);
  return ref;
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
