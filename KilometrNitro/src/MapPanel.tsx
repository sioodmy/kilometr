import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { GestureRecognizerState, PanGestureRecognizer, View, useRootContext, type ViewRef } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { Pressable } from './layout';
import { haptic } from './Motion';

export function useWindowHeight() {
  const root = useRootContext();
  const subscribe = useCallback((update: () => void) => root.addOnSizeChangedListener(update).remove, [root]);
  return useSyncExternalStore(subscribe, () => root.view.getFrame().height);
}

export function MapPanel({ top, upper, lower, label, onSnap, onToggle, disabled = false, children }: {
  top: number;
  upper?: number;
  lower?: number;
  label: string;
  disabled?: boolean;
  onSnap: (top: number) => void;
  onToggle?: () => void;
  children: ReactNode;
}) {
  const root = useRootContext();
  const sheet = useRef<ViewRef>(null);
  const dragOffset = useRef(0);
  const previous = useRef(top);
  const lastDrag = useRef(0);
  const animation = useRef<{ stopAnimation: (finish: boolean) => void }>(null);
  const config = useRef({ top, upper, lower, onSnap });
  config.current = { top, upper, lower, onSnap };

  const settle = useCallback((start: number) => {
    const view = sheet.current;
    if (!view) return;
    animation.current?.stopAnimation(true);
    if (!start || !SystemPreferences.motionEnabled()) {
      view.setTranslation(0, 0, 0);
      return;
    }
    view.setTranslation(0, start, 0);
    const next = view.animateSpring(0.35, 0.88, () => view.setTranslation(0, 0, 0));
    animation.current = next;
    next.startAnimation();
  }, []);

  useLayoutEffect(() => {
    const offset = previous.current - top + dragOffset.current;
    previous.current = top;
    dragOffset.current = 0;
    settle(offset);
    return () => animation.current?.stopAnimation(true);
  }, [top, settle]);

  const gesture = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      const { x, y } = recognizer.translation(view);
      return (config.current.upper !== undefined || config.current.lower !== undefined) && Math.abs(y) > Math.abs(x);
    };
    pan.onPan = (recognizer) => {
      const surface = sheet.current;
      if (!surface) return;
      const { top, upper, lower, onSnap } = config.current;
      // Współrzędne roota pozostają stałe podczas przesuwania panelu.
      const container = root.view;
      const distance = recognizer.translation(container).y;
      if (recognizer.state === GestureRecognizerState.Began) {
        animation.current?.stopAnimation(true);
        dragOffset.current = 0;
      } else if (recognizer.state === GestureRecognizerState.Changed) {
        const limit = distance < 0 ? (upper ?? top) - top : (lower ?? top) - top;
        const offset = Math.abs(distance) > Math.abs(limit) ? limit + (distance - limit) * 0.16 : distance;
        dragOffset.current = offset;
        surface.setTranslation(0, offset, 0);
      } else if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        lastDrag.current = Date.now();
        const velocity = recognizer.velocity(container).y;
        const projected = dragOffset.current + Math.max(-65, Math.min(65, velocity * 0.11));
        const target = projected < -42 ? upper : projected > 42 ? lower : undefined;
        if (recognizer.state === GestureRecognizerState.Ended && target !== undefined && target !== top) {
          haptic('selection');
          onSnap(target);
        } else {
          settle(dragOffset.current);
          dragOffset.current = 0;
        }
      }
    };
    return pan;
  }, [root, settle]);
  const gestures = useMemo(() => [gesture], [gesture]);

  return (
    <View ref={sheet} layout={{ position: 'absolute', top, bottom: 0, left: 0, right: 0 }}>
      <View isUserInteractionEnabled={false} layout={{ position: 'absolute', top: 28,
        bottom: -root.view.getFrame().height, left: 0, right: 0 }} style={{ background: scheme.surface }} />
      <View layout={{ flex: 1, overflow: 'hidden' }}
        style={{ background: scheme.surface, cornerRadius: 28, cornerCurve: 'continuous', maskedCorners: ['topLeft', 'topRight'] }}>
        {!disabled && <View gestureRecognizers={gestures} layout={{ height: 44, flexShrink: 0 }}>
          <Pressable label={label} haptic="selection" onPress={() => {
            if (Date.now() - lastDrag.current < 180) return;
            if (onToggle) { onToggle(); return; }
            const target = lower ?? upper;
            if (target !== undefined) onSnap(target);
          }} layout={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <View layout={{ width: 36, height: 4 }} style={{ background: scheme.outlineVariant, cornerRadius: 2 }} />
          </Pressable>
        </View>}
        {children}
      </View>
    </View>
  );
}
