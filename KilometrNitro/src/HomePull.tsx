import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { GestureRecognizerState, PanGestureRecognizer, Text, View, useSafeAreaInsets, type ScrollEvent, type ViewRef } from 'nitro-ui-renderer';
import { useActiveCityId } from '../../src/services/cityStore';
import { nextPullOption, type LastTripOption } from '../../src/services/lastTripPull';
import { loadTripHistory, type TripHistoryItem } from '../../src/services/smartRanker';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { Icon } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { haptic } from './Motion';
import { useKilometrNavigation } from './navigation';
import { useFocusEffect } from './platform/focus';
import { routeQuery } from './routeQuery';
import { formatStopTitle } from './textFormat';
import { PLANNER_GUTTER, PLANNER_TOP, PLANNER_TOOLBAR_GAP } from './plannerLayout';

function Direction({ trip, reverse, activate }: { trip: TripHistoryItem; reverse: boolean; activate: () => void }) {
  const s = useStrings();
  const thumb = useRef<ViewRef>(null);
  const arrow = useRef<ViewRef>(null);
  useLayoutEffect(() => {
    const indicator = thumb.current;
    const icon = arrow.current;
    if (!indicator || !icon) return;
    const move = () => {
      indicator.setTranslation(0, reverse ? 42 : 0, 0);
      icon.setRotation(reverse ? 360 : 0);
    };
    if (!SystemPreferences.motionEnabled()) return move();
    const animation = indicator.animateSpring(0.35, 0.85, move);
    animation.startAnimation();
    return () => animation.stopAnimation(true);
  }, [reverse]);
  return (
    <Pressable label={s.lastTrip.lastA11y(trip.origin_title, trip.dest_title)} onPress={activate}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 6 }}>
      <View layout={{ padding: 4, gap: 8 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
        <View ref={thumb} layout={{ position: 'absolute', top: 4, left: 4, width: 34, height: 34 }}
          style={{ background: scheme.secondaryContainer, cornerRadius: 17 }} />
        {(['search', 'replay'] as const).map((name, i) => (
          <View key={name} layout={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }}
            style={{ opacity: Boolean(i) === reverse ? 1 : 0.45 }}>
            <Icon name={name} size={17} color={scheme.onSecondaryContainer} />
          </View>
        ))}
      </View>
      <Text fontSize={14} numberOfLines={1} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>
        {formatStopTitle(reverse ? trip.dest_title : trip.origin_title)}
      </Text>
      <View ref={arrow}><Icon name="arrow-forward" color={scheme.primary} /></View>
      <Text fontSize={15} fontWeight="bold" numberOfLines={1} layout={{ flex: 1 }} color={scheme.onSurface}>
        {formatStopTitle(reverse ? trip.origin_title : trip.dest_title)}
      </Text>
    </Pressable>
  );
}

export function HomePull({ header, children, enabled, extraBottom = 0 }: {
  header: ReactNode;
  children: ReactNode;
  enabled: boolean;
  extraBottom?: number;
}) {
  const nav = useKilometrNavigation();
  const city = useActiveCityId();
  const insets = useSafeAreaInsets();
  const [trip, setTrip] = useState<TripHistoryItem>();
  const [reverse, setReverse] = useState(false);
  const page = useRef<ViewRef>(null);
  const banner = useRef<ViewRef>(null);
  const atTop = useRef(true);
  const scroll = useCallback((event: ScrollEvent) => { atTop.current = event.contentOffset.y <= 1; }, []);
  useFocusEffect(useCallback(() => {
    let active = true;
    setTrip(undefined);
    void loadTripHistory().then(([last]) => { if (active) setTrip(last); }).catch(() => undefined);
    return () => { active = false; };
  }, [city]));
  const open = useCallback((back: boolean) => {
    if (!trip) return;
    const from = { id: trip.origin_title, title: trip.origin_title, lat: trip.origin_lat, lon: trip.origin_lon };
    const to = { id: trip.dest_id, title: trip.dest_title, lat: trip.dest_lat, lon: trip.dest_lon };
    nav.push('Connections', back ? routeQuery(to, from) : routeQuery(from, to));
  }, [nav, trip]);
  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let option: LastTripOption = 0;
    let threshold = 0;
    gesture.gestureRecognizerShouldBegin = (recognizer, view) => {
      const { x, y } = recognizer.translation(view);
      return atTop.current && y > 0 && Math.abs(x) < 14 && y > Math.abs(x);
    };
    gesture.onPan = (recognizer, view) => {
      const content = page.current;
      if (!content) return;
      if (recognizer.state === GestureRecognizerState.Began) {
        option = 0;
        threshold = Math.max(100, Math.round(view.getFrame().height * 0.36));
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const raw = Math.max(0, recognizer.translation(view).y);
        // Opór gumki po przekroczeniu progu informuje fizycznie o maksymalnym wychyleniu gestu.
        const height = raw <= threshold ? raw : threshold + 54 * (1 - Math.exp(-(raw - threshold) / 90));
        const next = nextPullOption(option, height, 70, threshold, threshold - 20);
        if (option !== next) {
          if (next === 2) haptic('medium');
          else if (next === 1 && option === 0) haptic('threshold');
          else haptic('thresholdReset');
          setReverse(next === 2);
        }
        option = next;
        content.setTranslation(0, height, 0);
        const reveal = banner.current;
        if (reveal) {
          const progress = Math.min(1, height / 70);
          reveal.opacity = 0.25 + 0.75 * progress;
          const scale = 0.94 + 0.06 * progress;
          reveal.setScale(scale, scale, 1);
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        const reset = () => {
          content.setTranslation(0, 0, 0);
          if (banner.current) {
            banner.current.opacity = 1;
            banner.current.setScale(1, 1, 1);
          }
        };
        if (SystemPreferences.motionEnabled()) content.animateSpring(0.36, 0.82, reset).startAnimation();
        else reset();
        if (recognizer.state === GestureRecognizerState.Ended && option) {
          haptic('confirm');
          open(option === 2);
        }
        option = 0;
        setReverse(false);
      }
    };
    return gesture;
  }, [open]);
  const gestures = useMemo(() => enabled && trip ? [pan] : [], [enabled, trip, pan]);
  return (
    <View layout={{ flex: 1, overflow: 'hidden' }} gestureRecognizers={gestures}>
      {trip && <View ref={banner} layout={{ position: 'absolute', left: insets.left, right: insets.right, top: insets.top }}>
        <Direction trip={trip} reverse={reverse} activate={() => open(false)} />
      </View>}
      <View ref={page} layout={{ flex: 1 }} style={{ background: scheme.surface }}>
        <View layout={{ paddingTop: insets.top + PLANNER_TOP, paddingLeft: insets.left + PLANNER_GUTTER,
          paddingRight: insets.right + PLANNER_GUTTER, gap: PLANNER_TOOLBAR_GAP }}>
          {header}
        </View>
        <Page horizontal={PLANNER_GUTTER} gap={11} top={11}
          bottom={Math.max(insets.bottom, 14) + 18 + extraBottom}
          showsVerticalScrollIndicator={false} onScroll={scroll}>{children}</Page>
      </View>
    </View>
  );
}
