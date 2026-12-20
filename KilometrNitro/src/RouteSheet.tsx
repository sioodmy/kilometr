import { useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { GestureRecognizerState, PanGestureRecognizer, ScrollView, ScrollViewContent, Text, View,
  useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { useEntrance } from './Motion';

export function useSheetPan(sheet: RefObject<ViewRef | null>, close: () => void, busy = false) {
  const dismiss = useRef(close);
  const blocked = useRef(busy);
  dismiss.current = close;
  blocked.current = busy;
  return useMemo(() => {
    const gesture = new PanGestureRecognizer();
    gesture.onPan = (recognizer, view) => {
      const current = sheet.current;
      if (!current || blocked.current) return;
      const dy = recognizer.translation(view).y;
      if (recognizer.state === GestureRecognizerState.Changed) current.setTranslation(0, Math.max(0, dy), 0);
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        if (recognizer.state === GestureRecognizerState.Ended && (dy > 96 || recognizer.velocity(view).y > 760)) dismiss.current();
        else current.animateSpring(0.3, 0.9, () => { current.setTranslation(0, 0, 0); }).startAnimation();
      }
    };
    return gesture;
  }, [sheet]);
}

export function RouteSheet({ height, header, children, footer, action, onClose, onConfirm }: {
  height: number; header: ReactNode; children: ReactNode; footer?: ReactNode; action: string;
  onClose: () => void; onConfirm: () => void;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const sheet = useEntrance(0, height);
  const pan = useSheetPan(sheet, onClose);
  return (
    <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, justifyContent: 'flex-end' }}>
      <Pressable label={s.common.close} onPress={onClose} layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
        style={{ background: '#000000', opacity: 0.6 }} />
      <View ref={sheet} layout={{ height, flexShrink: 1, marginTop: insets.top + 10, marginBottom: insets.bottom,
        paddingLeft: insets.left, paddingRight: insets.right, overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainer, cornerRadius: 32, maskedCorners: ['topLeft', 'topRight'] }}>
        <View gestureRecognizers={[pan]} layout={{ paddingHorizontal: 20, paddingBottom: 16 }}>
          <View layout={{ height: 24, justifyContent: 'center', alignItems: 'center' }}>
            <View layout={{ width: 36, height: 4 }} style={{ background: scheme.outlineVariant, cornerRadius: 2 }} />
          </View>
          {header}
        </View>
        <ScrollView layout={{ flex: 1 }} contentInsetAdjustmentBehavior="never">
          <ScrollViewContent layout={{ paddingHorizontal: 20, paddingBottom: 8, gap: 14 }}>{children}</ScrollViewContent>
        </ScrollView>
        <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant }} />
        <View layout={{ gap: 12, paddingVertical: 14, paddingHorizontal: 20 }}>
          {footer}
          <Pressable label={action} onPress={onConfirm} layout={{ minHeight: 54, justifyContent: 'center', alignItems: 'center' }}
            style={{ background: scheme.primary, cornerRadius: shape.full }}>
            <Text fontSize={15} fontWeight="bold" color={scheme.onPrimary}>{action}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
