import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Animated, {
  interpolate,
  interpolateColor,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { motion } from '../theme/motion';
import { scheme, shape, type } from '../theme/tokens';
import { useWebLayout } from '../theme/layout';
import { parseDestinationSource } from '../services/destinationTransition';

/** Wspólna powierzchnia prowadzi od wybranego miejsca do wyników, bez nakładania tekstów ekranów. */
export function DestinationEntry({
  source,
  title,
  children,
  onSettled,
}: {
  source?: string;
  title: string;
  children: ReactNode;
  onSettled: () => void;
}) {
  const reduceMotion = useReducedMotion();
  const layout = useWebLayout();
  const [rect] = useState(() => parseDestinationSource(source));
  const enabled = !!rect && !reduceMotion && !layout.isMedium;
  const [active, setActive] = useState(enabled);
  const progress = useSharedValue(enabled ? 0 : 1);
  const width = useSharedValue(0);
  const height = useSharedValue(0);
  const originY = useSharedValue(0);
  const rootRef = useRef<View>(null);
  const finish = useCallback(() => {
    setActive(false);
    onSettled();
  }, [onSettled]);

  useEffect(() => {
    if (!enabled) {
      progress.value = 1;
      finish();
      return;
    }
    progress.value = withSpring(
      1,
      {
        ...motion.spring.spatialDefault,
        overshootClamping: true,
      },
      (finished) => {
        if (finished) runOnJS(finish)();
      },
    );
  }, [enabled, finish, progress]);

  const onLayout = (event: LayoutChangeEvent) => {
    width.value = event.nativeEvent.layout.width;
    height.value = event.nativeEvent.layout.height;
    rootRef.current?.measureInWindow((_x, y) => {
      originY.value = y;
    });
  };

  const surfaceStyle = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, progress.value));
    return {
      left: (rect?.x ?? 0) * (1 - p),
      top: ((rect?.y ?? 0) - originY.value) * (1 - p),
      width: interpolate(p, [0, 1], [rect?.width ?? width.value, width.value]),
      height: interpolate(p, [0, 1], [rect?.height ?? height.value, height.value]),
      borderRadius: shape.extraLarge * (1 - p),
      backgroundColor: interpolateColor(p, [0, 1], [scheme.surfaceContainer, scheme.surface]),
    };
  });
  const labelStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 0.18, 0.38], [1, 1, 0], 'clamp'),
  }));
  const contentStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.28, 0.78], [0, 1], 'clamp'),
    transform: [{ translateY: interpolate(progress.value, [0.25, 1], [18, 0], 'clamp') }],
  }));

  return (
    <View ref={rootRef} style={styles.root} onLayout={onLayout}>
      {active && (
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.surface, surfaceStyle]}
        >
          <Animated.View style={[styles.label, labelStyle]}>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
          </Animated.View>
        </Animated.View>
      )}
      <Animated.View
        style={[styles.content, contentStyle]}
        pointerEvents={active ? 'none' : 'auto'}
      >
        {children}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: scheme.surface, overflow: 'hidden' },
  surface: { position: 'absolute', overflow: 'hidden' },
  label: { paddingLeft: 70, paddingRight: 16, minHeight: 60, justifyContent: 'center' },
  title: { ...type.titleMedium, color: scheme.onSurface, fontWeight: '700' },
  content: { flex: 1 },
});
