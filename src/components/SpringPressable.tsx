import { memo, useCallback } from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  type GestureResponderEvent,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { hapticSelection, hapticTap } from '../services/haptics';
import { motion } from '../theme/motion';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export interface SpringPressableProps extends Omit<PressableProps, 'style'> {
  style?: StyleProp<ViewStyle>;
  scaleDelta?: number;
  opacityDelta?: number;
  haptic?: 'selection' | 'light' | false;
}

/** Przycisk z natychmiastową, sprężystą reakcją M3 Expressive na wątku UI. */
export const SpringPressable = memo(function SpringPressable({
  children,
  style,
  scaleDelta = 0.025,
  opacityDelta = 0.08,
  haptic = false,
  disabled,
  onPress,
  onPressIn,
  onPressOut,
  ...rest
}: SpringPressableProps) {
  const press = useSharedValue(0);
  const reducedMotion = useReducedMotion();

  const animStyle = useAnimatedStyle(() => ({
    // Safari wyznacza cel kliknięcia po dotyku, więc na webie nie zmniejszamy obszaru przycisku.
    transform:
      Platform.OS === 'web' || reducedMotion ? [] : [{ scale: 1 - press.value * scaleDelta }],
    opacity: 1 - press.value * opacityDelta,
  }));

  const handlePressIn = useCallback(
    (e: GestureResponderEvent) => {
      if (!disabled) {
        press.value = reducedMotion ? 1 : withSpring(1, motion.spring.press);
      }
      onPressIn?.(e);
    },
    [disabled, onPressIn, press, reducedMotion],
  );

  const handlePressOut = useCallback(
    (e: GestureResponderEvent) => {
      press.value = reducedMotion ? 0 : withSpring(0, motion.spring.press);
      onPressOut?.(e);
    },
    [onPressOut, press, reducedMotion],
  );

  const handlePress = useCallback(
    (e: GestureResponderEvent) => {
      if (!disabled && haptic) {
        if (haptic === 'selection') {
          hapticSelection();
        } else {
          hapticTap();
        }
      }
      onPress?.(e);
    },
    [disabled, haptic, onPress],
  );

  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPress={onPress ? handlePress : undefined}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={[animStyle, style, Platform.OS === 'web' && styles.web]}
    >
      {children}
    </AnimatedPressable>
  );
});

const styles = StyleSheet.create({
  web: {
    // Zaznaczenie tekstu ikony przerywa onPress w React Native Web na iOS.
    userSelect: 'none',
  },
});
