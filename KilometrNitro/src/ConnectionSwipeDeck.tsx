import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import {
  AnimationCurve,
  GestureRecognizerState,
  PanGestureRecognizer,
  View,
  useRootContext,
  useSafeAreaInsets,
  type ViewRef,
} from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import type { Connection } from '../../src/types/models';
import type { ConnectionDeckItem } from './connectionDeck';
import {
  ConnectionSummary,
  primaryLineAmbientColor,
  type ConnectionSummaryParallaxRefs,
} from './ConnectionVisuals';
import { Icon } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { haptic, SkeletonPulse } from './Motion';

export type DeckMotionPhase = 'drag' | 'exit' | 'enter' | 'cancel';

export type DeckStepCommand = {
  seq: number;
  direction: -1 | 1;
};

const MAX_DOTS = 7;
const DOT_SIZE = 5;
const ACTIVE_PILL_WIDTH = 20;
const DOT_GAP = 6;
const DOT_STEP = DOT_SIZE + DOT_GAP;
const CARD_GUTTER = 14;
const COMMIT_RATIO = 0.24;
const COMMIT_MAX_PX = 84;
const COMMIT_VELOCITY = 460;
const EDGE_TRIGGER_PX = 52;
const EDGE_TRIGGER_VELOCITY = 360;
const EXIT_DURATION_S = 0.11;
const CROSSOVER_MS = 100;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function rubberBand(dx: number): number {
  const abs = Math.abs(dx);
  return Math.sign(dx) * 34 * (1 - Math.exp(-abs / 96));
}

type StoppableAnimation = { stopAnimation: (immediately?: boolean) => void };

function stopAnims(list: (StoppableAnimation | undefined)[]) {
  for (const anim of list) anim?.stopAnimation(true);
  list.length = 0;
}

function resetLayer(view: ViewRef | null, opacity = 1) {
  if (!view) return;
  view.setTranslation(0, 0, 0);
  view.setScale(1, 1, 1);
  view.setRotation(0);
  view.opacity = opacity;
}

function resetParallax(refs: ConnectionSummaryParallaxRefs) {
  refs.header?.current?.setTranslation(0, 0, 0);
  refs.meta?.current?.setTranslation(0, 0, 0);
  refs.strip?.current?.setTranslation(0, 0, 0);
}

export const ConnectionSwipeDeck = memo(function ConnectionSwipeDeck({
  items,
  activeIndex,
  activeConnection,
  sharedId,
  now,
  cityId,
  canLoadEarlier,
  canLoadLater,
  stepCommand,
  onSelectConnection,
  onRequestLoadEdge,
  onMotion,
}: {
  items: readonly ConnectionDeckItem[];
  activeIndex: number;
  activeConnection: Connection;
  sharedId?: string;
  now: number;
  cityId: string;
  canLoadEarlier: boolean;
  canLoadLater: boolean;
  stepCommand?: DeckStepCommand;
  onSelectConnection: (connection: Connection) => void;
  onRequestLoadEdge: (edge: 'earlier' | 'later') => void;
  onMotion?: (dx: number, progress: number, phase: DeckMotionPhase) => void;
}) {
  const insets = useSafeAreaInsets();
  const root = useRootContext();

  const prevConnection = activeIndex > 0 ? items[activeIndex - 1]?.connection : undefined;
  const nextConnection = activeIndex >= 0 && activeIndex < items.length - 1
    ? items[activeIndex + 1]?.connection
    : undefined;

  const activeAmbient = useMemo(() => primaryLineAmbientColor(activeConnection, cityId), [activeConnection, cityId]);
  const prevAmbient = useMemo(() => (prevConnection ? primaryLineAmbientColor(prevConnection, cityId) : undefined), [prevConnection, cityId]);
  const nextAmbient = useMemo(() => (nextConnection ? primaryLineAmbientColor(nextConnection, cityId) : undefined), [nextConnection, cityId]);

  const deckRef = useRef<ViewRef>(null);
  const activeCardRef = useRef<ViewRef>(null);
  const prevCardRef = useRef<ViewRef>(null);
  const nextCardRef = useRef<ViewRef>(null);

  const activeHeaderRef = useRef<ViewRef>(null);
  const activeMetaRef = useRef<ViewRef>(null);
  const activeStripRef = useRef<ViewRef>(null);
  const prevStripRef = useRef<ViewRef>(null);
  const nextStripRef = useRef<ViewRef>(null);

  const activeParallax = useMemo<ConnectionSummaryParallaxRefs>(
    () => ({ header: activeHeaderRef, meta: activeMetaRef, strip: activeStripRef }),
    [],
  );
  const prevParallax = useMemo<ConnectionSummaryParallaxRefs>(() => ({ strip: prevStripRef }), []);
  const nextParallax = useMemo<ConnectionSummaryParallaxRefs>(() => ({ strip: nextStripRef }), []);

  const animsRef = useRef<StoppableAnimation[]>([]);
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const committingRef = useRef(false);
  const pendingEnterDirRef = useRef<-1 | 1 | 0>(0);
  const lastDragXRef = useRef(0);
  const handledCommandSeqRef = useRef(0);

  const stateRef = useRef({
    items,
    activeIndex,
    canLoadEarlier,
    canLoadLater,
    onSelectConnection,
    onRequestLoadEdge,
    onMotion,
  });
  stateRef.current = {
    items,
    activeIndex,
    canLoadEarlier,
    canLoadLater,
    onSelectConnection,
    onRequestLoadEdge,
    onMotion,
  };

  const widthOf = useCallback(() => {
    const measured = deckRef.current?.getFrame().width ?? 0;
    if (measured > 120) return measured;
    return root.view.getFrame().width || 390;
  }, [root]);

  const applyDrag = useCallback((rawDx: number) => {
    const width = widthOf();
    const { activeIndex: idx, items: list } = stateRef.current;
    const itemCount = list.length;
    const hasPrev = idx > 0;
    const hasNext = idx < itemCount - 1;
    const goingPrev = rawDx > 0;
    const allowed = goingPrev ? hasPrev : hasNext;
    const active = activeCardRef.current;
    const prev = prevCardRef.current;
    const next = nextCardRef.current;

    if (!allowed) {
      const dx = rubberBand(rawDx);
      const p = clamp(Math.abs(dx) / width, 0, 1);
      lastDragXRef.current = dx;
      if (active) {
        active.setTranslation(dx, 0, 0);
        active.setRotation((dx / 34) * 1.15);
        active.setScale(1 - p * 0.02, 1 - p * 0.02, 1);
        active.opacity = 1;
      }
      activeHeaderRef.current?.setTranslation(-dx * 0.14, 0, 0);
      activeStripRef.current?.setTranslation(dx * 0.2, 0, 0);
      if (prev) prev.opacity = 0;
      if (next) next.opacity = 0;
      stateRef.current.onMotion?.(dx, p * 0.25, 'drag');
      return;
    }

    const dx = clamp(rawDx, -width, width);
    const progress = clamp(dx / width, -1, 1);
    const absP = Math.abs(progress);
    lastDragXRef.current = dx;

    if (active) {
      active.setTranslation(dx * 0.92, 0, 0);
      active.setRotation(progress * 3.8);
      const scale = 1 - absP * 0.055;
      active.setScale(scale, scale, 1);
      active.opacity = Math.max(0.18, 1 - absP * 1.12);
    }
    // Różnicowy paralaks wewnątrz karty odwzorowuje głębię warstw z referencji Plasma.
    activeHeaderRef.current?.setTranslation(-dx * 0.14, 0, 0);
    activeMetaRef.current?.setTranslation(0, 0, 0);
    activeStripRef.current?.setTranslation(dx * 0.22, 0, 0);

    const enterSign = goingPrev ? -1 : 1;
    const incoming = goingPrev ? prev : next;
    const hidden = goingPrev ? next : prev;
    const incomingStrip = goingPrev ? prevStripRef.current : nextStripRef.current;

    if (hidden) hidden.opacity = 0;
    if (incoming) {
      const offset = enterSign * Math.min(width * 0.3, 112) * (1 - absP);
      const inScale = 0.935 + 0.065 * absP;
      incoming.setTranslation(offset, 0, 0);
      incoming.setRotation(enterSign * 3.2 * (1 - absP));
      incoming.setScale(inScale, inScale, 1);
      incoming.opacity = clamp((absP - 0.06) / 0.72, 0, 1);
    }
    incomingStrip?.setTranslation(enterSign * 22 * (1 - absP), 0, 0);

    stateRef.current.onMotion?.(dx, absP, 'drag');
  }, [widthOf]);

  const snapBack = useCallback(() => {
    stopAnims(animsRef.current);
    const active = activeCardRef.current;
    const prev = prevCardRef.current;
    const next = nextCardRef.current;
    lastDragXRef.current = 0;

    if (!SystemPreferences.motionEnabled()) {
      resetLayer(active, 1);
      resetParallax(activeParallax);
      resetLayer(prev, 0);
      resetLayer(next, 0);
      prevStripRef.current?.setTranslation(0, 0, 0);
      nextStripRef.current?.setTranslation(0, 0, 0);
      stateRef.current.onMotion?.(0, 0, 'cancel');
      return;
    }

    if (active) {
      const anim = active.animateSpring(0.32, 0.84, () => {
        active.setTranslation(0, 0, 0);
        active.setRotation(0);
        active.setScale(1, 1, 1);
        active.opacity = 1;
      });
      animsRef.current.push(anim);
      anim.startAnimation();
    }
    for (const ref of [activeHeaderRef, activeMetaRef, activeStripRef, prevStripRef, nextStripRef]) {
      const view = ref.current;
      if (!view) continue;
      const anim = view.animateSpring(0.34, 0.86, () => view.setTranslation(0, 0, 0));
      animsRef.current.push(anim);
      anim.startAnimation();
    }
    for (const view of [prev, next]) {
      if (!view) continue;
      const anim = view.animate(0.16, AnimationCurve.EaseOut, () => {
        view.opacity = 0;
      });
      animsRef.current.push(anim);
      anim.startAnimation();
    }
    stateRef.current.onMotion?.(0, 0, 'cancel');
  }, [activeParallax]);

  const commitStep = useCallback((direction: -1 | 1) => {
    if (committingRef.current) return;
    const { activeIndex: idx, items: list, canLoadEarlier: moreEarlier, canLoadLater: moreLater } = stateRef.current;
    const itemCount = list.length;
    const target = idx + direction;
    if (target < 0) {
      if (moreEarlier) stateRef.current.onRequestLoadEdge('earlier');
      snapBack();
      return;
    }
    if (target >= itemCount) {
      if (moreLater) stateRef.current.onRequestLoadEdge('later');
      snapBack();
      return;
    }
    const targetConnection = list[target]?.connection;
    if (!targetConnection) {
      snapBack();
      return;
    }

    haptic('selection');
    stopAnims(animsRef.current);
    clearTimeout(commitTimerRef.current);
    commitTimerRef.current = undefined;

    if (!SystemPreferences.motionEnabled()) {
      pendingEnterDirRef.current = 0;
      lastDragXRef.current = 0;
      stateRef.current.onSelectConnection(targetConnection);
      return;
    }

    committingRef.current = true;
    pendingEnterDirRef.current = direction;
    const width = widthOf();
    const exitX = -direction * Math.min(width * 0.34, 132);
    const active = activeCardRef.current;
    const header = activeHeaderRef.current;
    const strip = activeStripRef.current;
    const incoming = direction === 1 ? nextCardRef.current : prevCardRef.current;

    if (active) {
      const anim = active.animate(EXIT_DURATION_S, AnimationCurve.EaseOut, () => {
        active.setTranslation(exitX, 0, 0);
        active.setRotation(-direction * 4.2);
        active.setScale(0.93, 0.93, 1);
        active.opacity = 0;
      });
      animsRef.current.push(anim);
      anim.startAnimation();
    }
    if (header) {
      const anim = header.animate(EXIT_DURATION_S, AnimationCurve.EaseOut, () => {
        header.setTranslation(direction * 10, 0, 0);
      });
      animsRef.current.push(anim);
      anim.startAnimation();
    }
    if (strip) {
      const anim = strip.animate(EXIT_DURATION_S, AnimationCurve.EaseOut, () => {
        strip.setTranslation(-direction * 18, 0, 0);
      });
      animsRef.current.push(anim);
      anim.startAnimation();
    }
    if (incoming) {
      const anim = incoming.animate(EXIT_DURATION_S, AnimationCurve.EaseOut, () => {
        incoming.setTranslation(direction * 42, 0, 0);
        incoming.setRotation(direction * 2.2);
        incoming.setScale(0.96, 0.96, 1);
        incoming.opacity = 0.28;
      });
      animsRef.current.push(anim);
      anim.startAnimation();
    }

    stateRef.current.onMotion?.(direction, 1, 'exit');

    commitTimerRef.current = setTimeout(() => {
      commitTimerRef.current = undefined;
      committingRef.current = false;
      lastDragXRef.current = 0;
      stateRef.current.onSelectConnection(targetConnection);
    }, CROSSOVER_MS);
  }, [snapBack, widthOf]);

  useEffect(() => {
    if (!stepCommand || stepCommand.seq === handledCommandSeqRef.current) return;
    handledCommandSeqRef.current = stepCommand.seq;
    commitStep(stepCommand.direction);
  }, [stepCommand, commitStep]);

  useLayoutEffect(() => {
    const dir = pendingEnterDirRef.current;
    pendingEnterDirRef.current = 0;
    stopAnims(animsRef.current);
    resetLayer(prevCardRef.current, 0);
    resetLayer(nextCardRef.current, 0);
    prevStripRef.current?.setTranslation(0, 0, 0);
    nextStripRef.current?.setTranslation(0, 0, 0);

    const active = activeCardRef.current;
    if (!dir || !active || !SystemPreferences.motionEnabled()) {
      resetLayer(active, 1);
      resetParallax(activeParallax);
      return;
    }

    active.setTranslation(dir * 68, 0, 0);
    active.setRotation(dir * 3.0);
    active.setScale(0.94, 0.94, 1);
    active.opacity = 0.22;
    activeHeaderRef.current?.setTranslation(dir * 10, 0, 0);
    activeMetaRef.current?.setTranslation(0, 0, 0);
    activeStripRef.current?.setTranslation(dir * 24, 0, 0);

    const moveAnim = active.animateSpring(0.38, 0.84, () => {
      active.setTranslation(0, 0, 0);
      active.setRotation(0);
      active.setScale(1, 1, 1);
    });
    const fadeAnim = active.animate(0.24, AnimationCurve.EaseOut, () => {
      active.opacity = 1;
    });
    animsRef.current.push(moveAnim, fadeAnim);
    moveAnim.startAnimation();
    fadeAnim.startAnimation();

    if (activeHeaderRef.current) {
      const headerAnim = activeHeaderRef.current.animateSpring(0.36, 0.86, () => {
        activeHeaderRef.current?.setTranslation(0, 0, 0);
      });
      animsRef.current.push(headerAnim);
      headerAnim.startAnimation();
    }
    if (activeStripRef.current) {
      // Minimalne opóźnienie dolnego paska linii powtarza kaskadowe osiadanie z referencji.
      const stripAnim = activeStripRef.current.animateSpring(0.42, 0.84, () => {
        activeStripRef.current?.setTranslation(0, 0, 0);
      });
      animsRef.current.push(stripAnim);
      stripAnim.startAnimation(0.04);
    }

    stateRef.current.onMotion?.(dir, 1, 'enter');
  }, [activeConnection.id, activeParallax]);

  const swipePan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    gesture.gestureRecognizerShouldBegin = (recognizer) => {
      if (committingRef.current) return false;
      const { x, y } = recognizer.translation(root.view);
      return Math.abs(x) > 8 && Math.abs(x) > Math.abs(y) * 1.25;
    };
    gesture.onPan = (recognizer) => {
      if (committingRef.current) return;
      const dx = recognizer.translation(root.view).x;
      const width = widthOf();
      const threshold = Math.min(COMMIT_MAX_PX, width * COMMIT_RATIO);
      const { activeIndex: idx, items: list } = stateRef.current;
      const itemCount = list.length;
      const canGoInDir = dx > 0 ? idx > 0 : idx < itemCount - 1;

      if (recognizer.state === GestureRecognizerState.Began) {
        stopAnims(animsRef.current);
        armed = false;
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        applyDrag(dx);
        const nextArmed = canGoInDir && Math.abs(dx) > threshold;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        armed = false;
        const vx = recognizer.velocity(root.view).x;
        if (recognizer.state === GestureRecognizerState.Ended) {
          if (dx < 0) {
            if (idx < itemCount - 1 && (Math.abs(dx) > threshold || vx < -COMMIT_VELOCITY)) {
              commitStep(1);
              return;
            }
            if (idx === itemCount - 1 && stateRef.current.canLoadLater &&
              (Math.abs(dx) > EDGE_TRIGGER_PX || vx < -EDGE_TRIGGER_VELOCITY)) {
              stateRef.current.onRequestLoadEdge('later');
            }
          } else if (dx > 0) {
            if (idx > 0 && (dx > threshold || vx > COMMIT_VELOCITY)) {
              commitStep(-1);
              return;
            }
            if (idx === 0 && stateRef.current.canLoadEarlier &&
              (dx > EDGE_TRIGGER_PX || vx > EDGE_TRIGGER_VELOCITY)) {
              stateRef.current.onRequestLoadEdge('earlier');
            }
          }
        }
        snapBack();
      }
    };
    return gesture;
  }, [root, widthOf, applyDrag, commitStep, snapBack]);

  useEffect(() => () => {
    clearTimeout(commitTimerRef.current);
    stopAnims(animsRef.current);
    swipePan.dispose();
  }, [swipePan]);

  const gestures = useMemo(() => [swipePan], [swipePan]);
  const padLeft = insets.left + CARD_GUTTER;
  const padRight = insets.right + CARD_GUTTER;

  return (
    <View ref={deckRef} gestureRecognizers={gestures}
      layout={{ paddingLeft: padLeft, paddingRight: padRight }}>
      {prevConnection && (
        <View ref={prevCardRef} isUserInteractionEnabled={false}
          layout={{ position: 'absolute', top: 0, left: padLeft, right: padRight }}
          style={{ opacity: 0 }}>
          <ConnectionSummary connection={prevConnection} now={now}
            ambientColor={prevAmbient} suppressPop parallaxRefs={prevParallax} />
        </View>
      )}
      {nextConnection && (
        <View ref={nextCardRef} isUserInteractionEnabled={false}
          layout={{ position: 'absolute', top: 0, left: padLeft, right: padRight }}
          style={{ opacity: 0 }}>
          <ConnectionSummary connection={nextConnection} now={now}
            ambientColor={nextAmbient} suppressPop parallaxRefs={nextParallax} />
        </View>
      )}
      <View ref={activeCardRef}>
        <ConnectionSummary connection={activeConnection} sharedId={sharedId} now={now}
          ambientColor={activeAmbient} suppressPop parallaxRefs={activeParallax} />
      </View>
    </View>
  );
});

export const ConnectionDeckPager = memo(function ConnectionDeckPager({
  activeIndex,
  total,
  canLoadEarlier,
  canLoadLater,
  loadingEdge,
  onStep,
}: {
  activeIndex: number;
  total: number;
  canLoadEarlier: boolean;
  canLoadLater: boolean;
  loadingEdge: 'earlier' | 'later' | null;
  onStep: (direction: -1 | 1) => void;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const count = Math.min(MAX_DOTS, Math.max(1, total));
  const windowStart = total <= MAX_DOTS
    ? 0
    : clamp(activeIndex - Math.floor(MAX_DOTS / 2), 0, total - MAX_DOTS);
  const activeSlot = clamp(activeIndex - windowStart, 0, count - 1);
  const capsuleRef = useRef<ViewRef>(null);
  const prevSlotRef = useRef(activeSlot);

  useLayoutEffect(() => {
    const prev = prevSlotRef.current;
    prevSlotRef.current = activeSlot;
    const view = capsuleRef.current;
    if (prev === activeSlot || !view || !SystemPreferences.motionEnabled()) return;
    view.setTranslation((prev - activeSlot) * DOT_STEP, 0, 0);
    const anim = view.animateSpring(0.32, 0.8, () => view.setTranslation(0, 0, 0));
    anim.startAnimation();
    return () => anim.stopAnimation(false);
  }, [activeSlot]);

  const canPrev = activeIndex > 0 || canLoadEarlier;
  const canNext = activeIndex < total - 1 || canLoadLater;
  const trackWidth = (count - 1) * DOT_STEP + ACTIVE_PILL_WIDTH;
  const positionLabel = s.routeDetails.connectionPagerA11y(activeIndex + 1, total);

  return (
    <View layout={{
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: insets.left + 8,
      paddingRight: insets.right + 8,
      minHeight: 44,
    }}>
      <Pressable
        label={`${s.routeDetails.previousConnectionA11y}, ${positionLabel}`}
        disabled={!canPrev || loadingEdge === 'earlier'}
        haptic="none"
        onPress={() => onStep(-1)}
        layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        style={{ opacity: canPrev ? 0.72 : 0.24, cornerRadius: shape.full }}>
        {loadingEdge === 'earlier'
          ? <SkeletonPulse layout={{ width: 10, height: 10 }} style={{ background: scheme.primary, cornerRadius: shape.full }} />
          : <Icon name="chevron-left" size={20} color={scheme.onSurfaceVariant} />}
      </Pressable>

      <View
        layout={{ width: trackWidth, height: 14, flexDirection: 'row', alignItems: 'center', gap: DOT_GAP }}>
        {Array.from({ length: count }, (_, slot) => {
          const active = slot === activeSlot;
          if (active) {
            return (
              <View key="active" ref={capsuleRef}
                layout={{ width: ACTIVE_PILL_WIDTH, height: DOT_SIZE }}
                style={{ background: scheme.primary, cornerRadius: shape.full }} />
            );
          }
          return (
            <View key={slot}
              layout={{ width: DOT_SIZE, height: DOT_SIZE }}
              style={{ background: scheme.outlineVariant, opacity: 0.75, cornerRadius: shape.full }} />
          );
        })}
      </View>

      <Pressable
        label={`${s.routeDetails.nextConnectionA11y}, ${positionLabel}`}
        disabled={!canNext || loadingEdge === 'later'}
        haptic="none"
        onPress={() => onStep(1)}
        layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        style={{ opacity: canNext ? 0.72 : 0.24, cornerRadius: shape.full }}>
        {loadingEdge === 'later'
          ? <SkeletonPulse layout={{ width: 10, height: 10 }} style={{ background: scheme.primary, cornerRadius: shape.full }} />
          : <Icon name="chevron-right" size={20} color={scheme.onSurfaceVariant} />}
      </Pressable>
    </View>
  );
});

export function applyDetailsMotion(
  ref: RefObject<ViewRef | null>,
  animRef: RefObject<StoppableAnimation[]>,
  dx: number,
  progress: number,
  phase: DeckMotionPhase,
) {
  const view = ref.current;
  if (!view) return;
  if (phase === 'drag') {
    stopAnims(animRef.current);
    view.setTranslation(clamp(dx * 0.32, -42, 42), 0, 0);
    view.opacity = Math.max(0.32, 1 - progress * 0.82);
    return;
  }
  if (!SystemPreferences.motionEnabled()) {
    stopAnims(animRef.current);
    view.setTranslation(0, 0, 0);
    view.opacity = 1;
    return;
  }
  if (phase === 'exit') {
    stopAnims(animRef.current);
    const anim = view.animate(EXIT_DURATION_S, AnimationCurve.EaseOut, () => {
      view.setTranslation(-dx * 24, 0, 0);
      view.opacity = 0.22;
    });
    animRef.current.push(anim);
    anim.startAnimation();
    return;
  }
  if (phase === 'enter') {
    stopAnims(animRef.current);
    view.setTranslation(dx * 26, 0, 0);
    view.opacity = 0.22;
    const move = view.animateSpring(0.4, 0.86, () => view.setTranslation(0, 0, 0));
    const fade = view.animate(0.28, AnimationCurve.EaseOut, () => { view.opacity = 1; });
    animRef.current.push(move, fade);
    move.startAnimation(0.045);
    fade.startAnimation(0.045);
    return;
  }
  stopAnims(animRef.current);
  const move = view.animateSpring(0.32, 0.84, () => view.setTranslation(0, 0, 0));
  const fade = view.animate(0.18, AnimationCurve.EaseOut, () => { view.opacity = 1; });
  animRef.current.push(move, fade);
  move.startAnimation();
  fade.startAnimation();
}
