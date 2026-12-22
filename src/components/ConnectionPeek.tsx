import { cloneElement, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  AccessibilityInfo,
  BackHandler,
  findNodeHandle,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type PressableProps,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  FadeIn,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowUp, Check, Footprints, X } from './icons';
import { RailPlatformSign } from './RailPlatformSign';
import { useStrings } from '../i18n';
import { hapticGestureArm, hapticGestureDisarm, hapticLongPress } from '../services/haptics';
import { formatWalkTime, useWalkSpeedMps, walkMinutesFor } from '../services/settings';
import { motion } from '../theme/motion';
import { elev, scheme, shape, type } from '../theme/tokens';
import type { Connection } from '../types/models';
import { ConnectionSummary } from './ConnectionSummary';
import { LineBadge } from './LineBadge';

const POP_DISTANCE = 72;
const POP_DISARM_DISTANCE = 58;
const peekSpring = { damping: 26, stiffness: 420, mass: 0.8, reduceMotion: ReduceMotion.System };

export interface ConnectionPeekHandlers {
  show: (item: Connection, sticky?: boolean) => void;
  ready: (ready: boolean) => void;
  release: (item: Connection, open: boolean) => void;
  dragY?: SharedValue<number>;
}

export function ConnectionPeekTarget({
  item,
  handlers,
  children,
}: {
  item: Connection;
  handlers?: ConnectionPeekHandlers;
  children: ReactElement<PressableProps>;
}) {
  const active = useRef(false);
  const ready = useRef(false);
  const peeked = useRef(false);
  const itemRef = useRef(item);
  itemRef.current = item;
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const enabled = Platform.OS !== 'web' && !!handlers;
  // Stabilny gest niezależny od podmiany referencji `item` przy odświeżaniu live.
  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enabled)
        .activateAfterLongPress(400)
        .maxPointers(1)
        .shouldCancelWhenOutside(false)
        .runOnJS(true)
        .onStart(() => {
          active.current = true;
          peeked.current = true;
          ready.current = false;
          const h = handlersRef.current;
          if (h?.dragY) h.dragY.value = 0;
          h?.show(itemRef.current);
          hapticLongPress();
        })
        .onUpdate(({ translationY }) => {
          const h = handlersRef.current;
          if (h?.dragY) {
            const clamped = Math.min(18, Math.max(-120, translationY));
            h.dragY.value = clamped;
          }
          const next = ready.current
            ? translationY <= -POP_DISARM_DISTANCE
            : translationY <= -POP_DISTANCE;
          if (ready.current !== next) {
            ready.current = next;
            h?.ready(next);
            if (next) hapticGestureArm();
            else hapticGestureDisarm();
          }
        })
        .onEnd(() => {
          active.current = false;
          const h = handlersRef.current;
          const shouldOpen = ready.current;
          ready.current = false;
          if (h?.dragY) h.dragY.value = withSpring(0, peekSpring);
          h?.release(itemRef.current, shouldOpen);
        })
        .onFinalize(() => {
          const h = handlersRef.current;
          if (h?.dragY) h.dragY.value = withSpring(0, peekSpring);
          if (active.current) h?.release(itemRef.current, false);
          active.current = false;
          ready.current = false;
        }),
    [enabled],
  );

  return Platform.OS !== 'web' && handlers ? (
    <GestureDetector gesture={gesture}>
      {cloneElement(children, {
        onPressIn: (event) => {
          if (!active.current) peeked.current = false;
          children.props.onPressIn?.(event);
        },
        onPress: (event) => {
          if (!peeked.current) children.props.onPress?.(event);
        },
      })}
    </GestureDetector>
  ) : (
    children
  );
}

export function ConnectionPeek({
  item,
  ready,
  sticky,
  offline,
  dragY,
  onClose,
  onOpen,
}: {
  item: Connection;
  ready: boolean;
  sticky: boolean;
  offline: boolean;
  dragY?: SharedValue<number>;
  onClose: () => void;
  onOpen: () => void;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const { height, width } = useWindowDimensions();
  const walkMps = useWalkSpeedMps();
  const titleRef = useRef<Text>(null);
  const [focused, setFocused] = useState<'close' | 'open' | null>(null);
  const entrance = useSharedValue(0);
  const lift = useSharedValue(0);

  useEffect(() => {
    entrance.value = withSpring(1, peekSpring);
  }, [entrance]);
  useEffect(() => {
    lift.value = withSpring(ready ? 1 : 0, peekSpring);
  }, [lift, ready]);
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [onClose]);

  const animatedStyle = useAnimatedStyle(() => {
    const followY = dragY ? Math.max(-28, Math.min(6, dragY.value * 0.24)) : 0;
    return {
      opacity: entrance.value,
      transform: [
        { scale: 0.94 + entrance.value * 0.06 + lift.value * 0.015 },
        { translateY: (1 - entrance.value) * 16 + followY - lift.value * 8 },
      ],
    };
  }, [dragY, entrance, lift]);

  const content = (
    <Animated.View
      entering={FadeIn.duration(120).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(motion.state.duration).reduceMotion(ReduceMotion.System)}
      pointerEvents={sticky ? 'auto' : 'none'}
      style={[styles.overlay, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }]}
      accessibilityViewIsModal={sticky}
      accessibilityElementsHidden={!sticky}
      importantForAccessibility={sticky ? 'yes' : 'no-hide-descendants'}
      onAccessibilityEscape={onClose}
    >
      <View style={[StyleSheet.absoluteFill, styles.scrim]} />
      {sticky && (
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessible={false}
          focusable={false}
        />
      )}
      <Animated.View
        style={[
          styles.preview,
          { maxHeight: height - insets.top - insets.bottom - 48 },
          animatedStyle,
        ]}
      >
        <View style={styles.header}>
          <Text ref={titleRef} style={styles.title} accessibilityRole="header">
            {s.connection.previewTitle}
          </Text>
          {sticky && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={s.common.close}
              onPress={onClose}
              onFocus={() => setFocused('close')}
              onBlur={() => setFocused(null)}
              style={({ pressed }) => [
                styles.close,
                focused === 'close' && styles.focused,
                pressed && styles.pressed,
              ]}
            >
              <X size={20} color={scheme.onSurface} />
            </Pressable>
          )}
        </View>
        <ScrollView contentContainerStyle={styles.content} bounces={false}>
          <ConnectionSummary
            item={item}
            offline={offline}
            availableWidth={Math.min(width - 48, 464)}
            showLegStrip={false}
          />
          <View style={styles.legs}>
            {item.legs.map((leg, index) => {
              const boardedFirstLeg = Boolean(item.boarded) && index === 0 && leg.mode !== 'walk';
              return (
                <View key={`${leg.id}-${index}`} style={styles.leg}>
                  <View style={styles.legHeading}>
                    {leg.mode === 'walk' ? (
                      <Footprints size={18} color={scheme.onSurfaceVariant} />
                    ) : (
                      <LineBadge leg={leg} compact />
                    )}
                    <Text style={styles.legMeta}>
                      {leg.mode === 'walk'
                        ? leg.walkM != null && leg.walkM > 0
                          ? formatWalkTime(walkMinutesFor(leg.walkM, walkMps))
                          : s.connection.walkLeg
                        : leg.direction
                          ? s.notification.directionTo(leg.direction)
                          : s.notification.stops(leg.stopsCount)}
                    </Text>
                  </View>
                  <View style={styles.stopRow}>
                    <Text style={styles.stopTime}>
                      {boardedFirstLeg ? item.departAt : leg.departAt}
                    </Text>
                    <Text style={styles.stopName}>
                      {boardedFirstLeg ? s.home.boardedInVehicle : leg.fromStop}
                    </Text>
                  </View>
                  <View style={styles.stopRow}>
                    <Text style={[styles.stopTime, styles.secondary]}>{leg.arriveAt}</Text>
                    <Text style={[styles.stopName, styles.secondary]}>{leg.toStop}</Text>
                  </View>
                  {(leg.platformCode || leg.trackCode) && leg.mode !== 'walk' && !boardedFirstLeg && (
                    leg.mode === 'train' ? (
                      <View style={styles.railPlatformWrap}>
                        <RailPlatformSign
                          platform={leg.platformCode}
                          track={leg.trackCode}
                          size="compact"
                        />
                      </View>
                    ) : (
                      <Text style={styles.platform}>
                        {s.notification.platform(leg.platformCode ?? '')}
                      </Text>
                    )
                  )}
                </View>
              );
            })}
          </View>
        </ScrollView>
        {sticky ? (
          <Pressable
            accessibilityRole="button"
            onPress={onOpen}
            onFocus={() => setFocused('open')}
            onBlur={() => setFocused(null)}
            style={({ pressed }) => [
              styles.open,
              focused === 'open' && styles.openFocused,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.openLabel}>{s.connection.previewOpen}</Text>
          </Pressable>
        ) : (
          <View style={[styles.gestureHint, ready && styles.gestureReady]}>
            {ready ? (
              <Check size={20} color={scheme.onPrimaryContainer} />
            ) : (
              <ArrowUp size={20} color={scheme.onSurfaceVariant} />
            )}
            <Text style={[styles.hintText, ready && styles.readyText]}>
              {ready ? s.connection.previewRelease : s.connection.previewSwipe}
            </Text>
          </View>
        )}
      </Animated.View>
    </Animated.View>
  );

  return sticky ? (
    <Modal
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
      onShow={() => {
        const tag = findNodeHandle(titleRef.current);
        if (tag) AccessibilityInfo.setAccessibilityFocus(tag);
      }}
    >
      {content}
    </Modal>
  ) : (
    content
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 20,
    elevation: 20,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  scrim: { backgroundColor: scheme.scrim, opacity: 0.64 },
  preview: {
    width: '100%',
    maxWidth: 480,
    flexShrink: 1,
    backgroundColor: scheme.surfaceContainerLow,
    borderRadius: 32,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    padding: 10,
    ...elev.level3,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 8,
  },
  title: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '800',
    letterSpacing: -0.2,
    color: scheme.onSurface,
    flex: 1,
    minWidth: 0,
  },
  close: {
    width: 44,
    height: 44,
    flexShrink: 0,
    borderRadius: shape.full,
    backgroundColor: scheme.surfaceContainerHigh,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: { gap: 10 },
  legs: {
    paddingHorizontal: 14,
    backgroundColor: scheme.surfaceContainer,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: scheme.outlineVariant,
  },
  leg: {
    paddingVertical: 13,
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: scheme.outlineVariant,
  },
  legHeading: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  legMeta: { ...type.bodyMedium, color: scheme.onSurfaceVariant, flexShrink: 1 },
  stopRow: { flexDirection: 'row', alignItems: 'baseline', gap: 12 },
  stopTime: {
    ...type.bodyMedium,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    color: scheme.onSurface,
    flexShrink: 0,
  },
  stopName: { ...type.bodyMedium, color: scheme.onSurface, flex: 1, minWidth: 0 },
  secondary: { color: scheme.onSurfaceVariant, fontWeight: '400' },
  platform: { ...type.bodySmall, color: scheme.onSurfaceVariant },
  railPlatformWrap: { marginTop: 4 },
  gestureHint: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: shape.full,
    overflow: 'hidden',
    backgroundColor: scheme.surfaceContainer,
    marginTop: 10,
  },
  gestureReady: {
    backgroundColor: scheme.primaryContainer,
  },
  hintText: { ...type.labelLarge, fontWeight: '600', color: scheme.onSurfaceVariant, flexShrink: 1 },
  readyText: { color: scheme.onPrimaryContainer, fontWeight: '800' },
  open: {
    minHeight: 54,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: scheme.primary,
    borderRadius: shape.full,
    padding: 14,
    borderWidth: 2,
    borderColor: 'transparent',
    marginTop: 10,
    overflow: 'hidden',
  },
  openLabel: {
    ...type.labelLarge,
    fontSize: 15,
    fontWeight: '800',
    color: scheme.onPrimary,
    textAlign: 'center',
  },
  focused: { borderColor: scheme.primary, borderWidth: 2 },
  openFocused: { borderColor: scheme.onPrimary },
  pressed: { opacity: 0.85 },
});
