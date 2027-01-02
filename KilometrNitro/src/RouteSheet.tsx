import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import {
  AnimationCurve, GestureRecognizerState, PanGestureRecognizer, ScrollView, ScrollViewContent, Text, View,
  useSafeAreaInsets, type ViewRef,
} from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { Pressable, SheetHandle } from './layout';
import { useStrings } from './locale';
import { haptic, useEntrance } from './Motion';

const BACKDROP_OPACITY = 0.58;

export function useSheetPan(
  sheet: RefObject<ViewRef | null>,
  close: () => void,
  busy = false,
  backdrop?: RefObject<ViewRef | null>,
) {
  const dismiss = useRef(close);
  const blocked = useRef(busy);
  dismiss.current = close;
  blocked.current = busy;
  return useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    gesture.onPan = (recognizer, view) => {
      const current = sheet.current;
      if (!current || blocked.current) return;
      const dy = recognizer.translation(view).y;
      const height = current.getFrame().height || 360;
      if (recognizer.state === GestureRecognizerState.Began) {
        armed = false;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const offset = dy >= 0 ? dy : Math.max(-14, dy * 0.12);
        current.setTranslation(0, offset, 0);
        if (backdrop?.current) {
          backdrop.current.opacity = BACKDROP_OPACITY * Math.max(0, 1 - Math.max(0, offset) / height);
        }
        const nextArmed = dy > 96;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        armed = false;
        if (recognizer.state === GestureRecognizerState.Ended && (dy > 96 || recognizer.velocity(view).y > 760)) {
          dismiss.current();
        } else {
          const reset = () => {
            current.setTranslation(0, 0, 0);
            if (backdrop?.current) backdrop.current.opacity = BACKDROP_OPACITY;
          };
          if (SystemPreferences.motionEnabled()) current.animateSpring(0.28, 0.85, reset).startAnimation();
          else reset();
        }
      }
    };
    return gesture;
  }, [sheet, backdrop]);
}

export function RouteSheet({ height, header, children, footer, action, onClose, onConfirm, scrollable = true }: {
  height: number; header: ReactNode; children: ReactNode; footer?: ReactNode; action: string;
  onClose: () => void; onConfirm: () => void; scrollable?: boolean;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const sheet = useEntrance(0, Math.min(height, 120), 0.985, 0, true, false);
  const backdrop = useRef<ViewRef>(null);
  const closing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useLayoutEffect(() => {
    const fade = backdrop.current;
    if (!fade || !SystemPreferences.motionEnabled()) return;
    fade.opacity = 0;
    const anim = fade.animate(0.16, AnimationCurve.EaseOut, () => { fade.opacity = BACKDROP_OPACITY; });
    anim.startAnimation();
    return () => anim.stopAnimation(false);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  const requestClose = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const view = sheet.current;
    const fade = backdrop.current;
    if (!view || !SystemPreferences.motionEnabled()) {
      onClose();
      return;
    }
    const distance = Math.max(180, view.getFrame().height || height);
    fade?.animate(0.14, AnimationCurve.EaseIn, () => { fade.opacity = 0; }).startAnimation();
    view.animate(0.15, AnimationCurve.EaseIn, () => { view.setTranslation(0, distance, 0); }).startAnimation();
    timer.current = setTimeout(onClose, 155);
  }, [height, onClose, sheet]);

  const pan = useSheetPan(sheet, requestClose, false, backdrop);
  return (
    <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, justifyContent: 'flex-end' }}>
      <Pressable label={s.common.close} haptic="none" onPress={requestClose}
        layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
        <View ref={backdrop} layout={{ flex: 1 }} style={{ background: '#000000', opacity: BACKDROP_OPACITY }} />
      </Pressable>
      <View ref={sheet} layout={{ height, flexShrink: 1, marginTop: insets.top + 10, marginBottom: insets.bottom,
        paddingLeft: insets.left, paddingRight: insets.right, overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainer, cornerRadius: 32, maskedCorners: ['topLeft', 'topRight'] }}>
        <View gestureRecognizers={[pan]} layout={{ paddingHorizontal: 20, paddingBottom: 16 }}>
          <SheetHandle />
          {header}
        </View>
        {scrollable ? (
          <ScrollView layout={{ flex: 1 }} contentInsetAdjustmentBehavior="never">
            <ScrollViewContent layout={{ paddingHorizontal: 20, paddingBottom: 8, gap: 14 }}>{children}</ScrollViewContent>
          </ScrollView>
        ) : (
          <View layout={{ flex: 1, paddingHorizontal: 20, paddingBottom: 8, gap: 14 }}>{children}</View>
        )}
        <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant }} />
        <View layout={{ gap: 12, paddingVertical: 14, paddingHorizontal: 20 }}>
          {footer}
          <Pressable label={action} haptic="medium" onPress={onConfirm} layout={{ minHeight: 54, justifyContent: 'center', alignItems: 'center' }}
            style={{ background: scheme.primary, cornerRadius: shape.full }}>
            <Text fontSize={15} fontWeight="bold" color={scheme.onPrimary}>{action}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
