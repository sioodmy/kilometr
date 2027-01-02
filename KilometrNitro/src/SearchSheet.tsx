import { CityTimetableDownload, searchCityScope } from './CityTimetableDownload';
import { SystemPreferences } from 'app-systempreferences';
import { SharedElement } from 'nitro-ui-navigation';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  AnimationCurve,
  GestureRecognizerState,
  Keyboard,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  View,
  useKeyboardInset,
  useRootContext,
  useSafeAreaInsets,
  type SharedViewProps,
  type ViewRef,
} from 'nitro-ui-renderer';
import { distanceMeters, normalizePolish } from '../../src/gtfs/geo';
import { describeRequestStop } from '../../src/gtfs/requestStop';
import { searchTransitLines, type TransitLine } from '../../src/services/lineTimetable';
import { placeIconTone } from '../../src/services/placeIcons';
import {
  frecency,
  matchSuggestions,
  rankWithFrecency,
  suggestionIdentity,
} from '../../src/services/searchFrecency';
import { formatDistance } from '../../src/services/settings';
import { useActiveCityId } from '../../src/services/cityStore';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { SavedPlaceIcon, Suggestion } from '../../src/types/models';
import { Icon, placeIcon, suggestionIconMeta, type IconName } from './icons';
import { Pressable, RequestStopBadge } from './layout';
import { RouteLineBadge } from './ConnectionVisuals';
import { useStrings } from './locale';
import { haptic, KineticRail, Reveal } from './Motion';
import { formatStopTitle } from './textFormat';
import {
  PLANNER_CARD_PADDING, PLANNER_CARD_TOP, PLANNER_FIELD_GAP, PLANNER_GUTTER,
  PLANNER_TOOLBAR_HEIGHT, PLANNER_TOP, plannerCardLayout, plannerCardShape, plannerFieldLayout,
} from './plannerLayout';

const QUICK_CHIPS = 4;
const PERSONAL_MAX = 4;
const SAVED_MIN_SCORE = 65;
const PERSONAL_MIN_SCORE = 85;
const SAME_PLACE_M = 60;
const SEARCH_DEBOUNCE_MS = 55;
type Corners = NonNullable<NonNullable<SharedViewProps['style']>['maskedCorners']>;
const TOP_CORNERS: Corners = ['topLeft', 'topRight'];
const BOTTOM_CORNERS: Corners = ['bottomLeft', 'bottomRight'];
const ALL_CORNERS: Corners = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'];

type Row =
  | { type: 'header'; section: 'recent' | 'lines' | 'places'; label: string }
  | { type: 'liveMap' }
  | { type: 'line'; line: TransitLine; subtitle: string }
  | {
    type: 'item';
    item: Suggestion;
    title: string;
    address: string;
    distance: string;
    requestStop: boolean;
    meta: { icon: IconName; bg: string; fg: string };
    first: boolean;
    last: boolean;
  };

function suggestionIcon(item: Suggestion): { icon: IconName; bg: string; fg: string } {
  return suggestionIconMeta(item);
}

function cleanAddress(item: Suggestion, stopFallback: string) {
  let address = (item.address || '')
    .replace(/\s*•\s*słup[a-ząćęłńóśźż.]*\s*\d+/gi, '')
    .replace(/\s*słup[a-ząćęłńóśźż.]*\s*\d+/gi, '')
    .trim();
  if (item.kind === 'stop' && (!address || address === 'Przystanek')) address = stopFallback;
  return address;
}

function isPlausibleLineQuery(value: string): boolean {
  if (!value || value.length > 10 || /\s/.test(value)) return false;
  return /\d/.test(value) || value.length <= 4;
}

export function SearchSheet({
  query,
  loading,
  error = false,
  results,
  resultsQuery,
  recent,
  savedQuick,
  onQuery,
  onSelect,
  onSelectLine,
  onClose,
  placeholder,
  field,
  otherTitle,
  onChangeOrigin,
  returnsToDestination = false,
  onOpenLiveMap,
  sharedHeaderId,
  launchFromY,
}: {
  query: string;
  loading: boolean;
  error?: boolean;
  results: Suggestion[];
  resultsQuery: string;
  recent: Suggestion[];
  savedQuick: Suggestion[];
  onQuery: (q: string) => void;
  onSelect: (s: Suggestion) => void;
  onSelectLine?: (line: TransitLine) => void;
  onClose: () => void;
  placeholder: string;
  field: 'from' | 'to';
  otherTitle?: string;
  onChangeOrigin?: (draft: string) => void;
  returnsToDestination?: boolean;
  onOpenLiveMap?: () => void;
  sharedHeaderId?: string;
  launchFromY?: number;
}) {
  const s = useStrings();
  const cityId = useActiveCityId();
  const insets = useSafeAreaInsets();
  const root = useRootContext();
  const keyboard = useKeyboardInset();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const typedQuery = useRef(query);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const focusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mask = useRef<ViewRef>(null);
  const panel = useRef<ViewRef>(null);
  const backdrop = useRef<ViewRef>(null);
  const topNav = useRef<ViewRef>(null);
  const headerWrap = useRef<ViewRef>(null);
  const launchDelta = useRef(0);
  const animation = useRef<ReturnType<ViewRef['animate']> | undefined>(undefined);
  const closing = useRef(false);
  const focused = keyboard > 0;
  const [hasText, setHasText] = useState(() => Boolean(query));
  const [lineMatches, setLineMatches] = useState<{ query: string; cityId: typeof cityId; items: TransitLine[] }>();
  const trimmed = query.trim();
  const shownQuery = trimmed ? resultsQuery : '';
  const targetCity = useMemo(() => searchCityScope(trimmed, cityId), [trimmed, cityId]);
  const formattedOther = otherTitle ? formatStopTitle(otherTitle) : undefined;
  const otherValue = formattedOther ?? (onChangeOrigin ? s.home.pickStart : undefined);

  // Przeciwne przesunięcia odsłaniają listę od góry, bez przesuwania jej wierszy.
  const setReveal = useCallback((hiddenHeight: number, backdropOpacity: number, panelOpacity = 1) => {
    mask.current?.setTranslation(0, -hiddenHeight, 0);
    if (panel.current) {
      panel.current.setTranslation(0, hiddenHeight, 0);
      panel.current.opacity = panelOpacity;
    }
    if (backdrop.current) backdrop.current.opacity = backdropOpacity;
  }, []);

  // Płynny lot karty wyszukiwania między jej pozycją w bottom sheecie a górą ekranu.
  const setLaunchProgress = useCallback((rawP: number, extraY = 0) => {
    const p = Math.max(0, Math.min(1, rawP));
    const delta = launchDelta.current;
    const card = headerWrap.current;
    if (card) {
      card.setTranslation(0, delta * (1 - p) + extraY, 0);
      const scale = 0.985 + 0.015 * p;
      card.setScale(scale, scale, 1);
    }
    if (backdrop.current) backdrop.current.opacity = Math.min(1, p * 1.25);
    if (topNav.current) {
      const np = Math.max(0, Math.min(1, (p - 0.1) / 0.9));
      topNav.current.opacity = np;
      topNav.current.setTranslation(0, -8 * (1 - np), 0);
    }
    if (panel.current) {
      const pp = Math.max(0, Math.min(1, (p - 0.08) / 0.92));
      panel.current.opacity = pp;
      panel.current.setTranslation(0, 18 * (1 - pp), 0);
    }
  }, []);

  // Klawiatura aktualizuje natywny EditText natychmiast; rodzica powiadamiamy po krótkim debounce,
  // żeby szybkie pisanie nie przerenderowywało całego ekranu pod arkuszem przy każdym znaku.
  const emitQuery = useCallback((text: string) => {
    typedQuery.current = text;
    setHasText((prev) => {
      const next = text.length > 0;
      return prev === next ? prev : next;
    });
    clearTimeout(debounceTimer.current);
    if (!text.trim()) {
      onQuery('');
      return;
    }
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = undefined;
      onQuery(text);
    }, SEARCH_DEBOUNCE_MS);
  }, [onQuery]);

  useEffect(() => () => clearTimeout(debounceTimer.current), []);

  const finishClose = useCallback(() => {
    onClose();
  }, [onClose]);

  const requestClose = useCallback((immediate = false) => {
    if (closing.current) return;
    closing.current = true;
    clearTimeout(focusTimer.current);
    focusTimer.current = undefined;
    if (returnsToDestination && !immediate) {
      finishClose();
      return;
    }
    void Keyboard.dismiss();
    const delta = launchDelta.current;
    const view = delta > 0 ? headerWrap.current : mask.current;
    animation.current?.stopAnimation(true);
    if (immediate || !view || !SystemPreferences.motionEnabled()) {
      finishClose();
      return;
    }
    if (delta > 0) {
      haptic('soft');
      animation.current = view.animate(0.13, AnimationCurve.EaseIn, () => setLaunchProgress(0));
      animation.current.startAnimation();
      timer.current = setTimeout(finishClose, 135);
      return;
    }
    const height = view.getFrame().height;
    animation.current = view.animate(0.11, AnimationCurve.EaseIn, () => setReveal(height, 0, 0));
    animation.current.startAnimation();
    timer.current = setTimeout(finishClose, 115);
  }, [finishClose, returnsToDestination, setLaunchProgress, setReveal]);

  // Ustaw pozycję przed pierwszą klatką. Zmiana insetu klawiatury skraca tylko listę.
  useLayoutEffect(() => {
    const animated = SystemPreferences.motionEnabled();
    const targetY = insets.top + PLANNER_CARD_TOP + PLANNER_CARD_PADDING + plannerFieldLayout.height + PLANNER_FIELD_GAP;
    const delta = launchFromY !== undefined ? Math.max(0, Math.round(launchFromY - targetY)) : 0;
    launchDelta.current = delta;
    if (animated) {
      if (delta > 0) setLaunchProgress(0);
      else setReveal(0, 0, 0);
    }
    const handle = requestAnimationFrame(() => {
      if (closing.current) return;
      if (animated) {
        if (delta > 0 && headerWrap.current) {
          animation.current = headerWrap.current.animateSpring(0.19, 0.92, () => setLaunchProgress(1));
          animation.current.startAnimation();
          // Opóźnienie fokusu IME pozwala karcie dolecieć bez zacięcia od relayoutu klawiatury.
          focusTimer.current = setTimeout(() => {
            focusTimer.current = undefined;
            if (!closing.current) input.current?.focus();
          }, 90);
          return;
        } else if (mask.current) {
          const height = mask.current.getFrame().height;
          setReveal(height, 0, height > 0 ? 1 : 0);
          animation.current = mask.current.animate(0.15, AnimationCurve.EaseOut, () => setReveal(0, 1));
          animation.current.startAnimation();
        }
      }
      input.current?.focus();
    });
    return () => {
      cancelAnimationFrame(handle);
      clearTimeout(timer.current);
      clearTimeout(focusTimer.current);
      focusTimer.current = undefined;
      animation.current?.stopAnimation(true);
    };
  }, [insets.top, launchFromY, setLaunchProgress, setReveal]);

  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    let startHidden = 0;
    gesture.gestureRecognizerShouldBegin = (recognizer) => {
      const { x, y } = recognizer.translation(root.view);
      return !closing.current && y > Math.abs(x);
    };
    gesture.onPan = (recognizer) => {
      const dy = Math.max(0, recognizer.translation(root.view).y);
      if (closing.current) return;
      const delta = launchDelta.current;
      if (recognizer.state === GestureRecognizerState.Began) {
        armed = false;
        animation.current?.stopAnimation(true);
        startHidden = -(mask.current?.translation.y ?? 0);
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        if (delta > 0) {
          const travel = Math.max(160, delta);
          const p = Math.max(0, 1 - dy / travel);
          const extra = dy > travel ? 24 * (1 - Math.exp(-(dy - travel) / 90)) : 0;
          setLaunchProgress(p, extra);
        } else {
          const height = mask.current?.getFrame().height || 1;
          const hidden = Math.max(0, Math.min(startHidden + dy, height));
          setReveal(hidden, 1 - hidden / height);
        }
        const threshold = delta > 0 ? 84 : 96;
        const nextArmed = dy > threshold;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        armed = false;
        const velocity = recognizer.velocity(root.view).y;
        const threshold = delta > 0 ? 84 : 96;
        if (recognizer.state === GestureRecognizerState.Ended && (dy > threshold || velocity > 680)) requestClose();
        else if (delta > 0 && headerWrap.current && SystemPreferences.motionEnabled()) {
          animation.current = headerWrap.current.animateSpring(0.17, 0.92, () => setLaunchProgress(1));
          animation.current.startAnimation();
        } else if (delta > 0) {
          setLaunchProgress(1);
        } else if (mask.current && SystemPreferences.motionEnabled()) {
          animation.current = mask.current.animate(0.13, AnimationCurve.EaseOut, () => setReveal(0, 1));
          animation.current.startAnimation();
        } else {
          setReveal(0, 1);
        }
      }
    };
    return gesture;
  }, [requestClose, root, setLaunchProgress, setReveal]);

  const showLines = Boolean(onSelectLine) && !targetCity && isPlausibleLineQuery(trimmed);
  const linesForQuery = showLines && lineMatches?.query === trimmed && lineMatches.cityId === cityId
    ? lineMatches.items : undefined;
  const shownLines = linesForQuery ?? (lineMatches?.query === shownQuery && lineMatches.cityId === cityId
    ? lineMatches.items : undefined);
  const searching = loading || (showLines && !linesForQuery);
  useEffect(() => {
    if (!showLines) return;
    let active = true;
    const update = (items: TransitLine[]) => {
      if (active) setLineMatches({ query: trimmed, cityId, items });
    };
    void searchTransitLines(trimmed).then(update).catch(() => update([]));
    return () => { active = false; };
  }, [showLines, trimmed, cityId]);

  const personal = useMemo(() => {
    if (!shownQuery || (savedQuick.length === 0 && recent.length === 0)) return [];
    const seen = new Set<string>();
    const savedKeys = new Set<string>();
    const candidates: Suggestion[] = [];
    for (const item of savedQuick) {
      const key = item.id || suggestionIdentity(item);
      if (seen.has(key)) continue;
      seen.add(key);
      savedKeys.add(key);
      candidates.push(item.savedIcon ? item : { ...item, savedIcon: 'mapPin' as SavedPlaceIcon });
    }
    for (const item of recent) {
      const key = item.id || suggestionIdentity(item);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(item);
    }
    const matches = matchSuggestions(shownQuery, candidates);
    const matched = candidates.filter((item, index) => {
      const key = item.id || suggestionIdentity(item);
      return matches[index] >= (savedKeys.has(key) ? SAVED_MIN_SCORE : PERSONAL_MIN_SCORE);
    });
    if (matched.length === 0) return [];
    return rankWithFrecency(matched, recent, shownQuery).slice(0, PERSONAL_MAX);
  }, [shownQuery, savedQuick, recent]);

  const ranked = useMemo(() => {
    if (personal.length === 0) {
      if (results.length <= 1) return results;
      const seen = new Set<string>();
      return results.filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
    }
    const personalIds = new Set(personal.map((item) => item.id));
    const personalKeys = personal.map((saved) => ({
      title: normalizePolish(saved.title),
      lat: saved.lat,
      lon: saved.lon,
    }));
    const rest = results.filter((item) => {
      if (personalIds.has(item.id)) return false;
      const title = normalizePolish(item.title);
      return !personalKeys.some((saved) =>
        saved.title === title && distanceMeters(saved.lat, saved.lon, item.lat, item.lon) < SAME_PLACE_M);
    });
    const seen = new Set<string>();
    return rankWithFrecency([...personal, ...rest], recent, shownQuery).filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }, [personal, results, recent, shownQuery]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const append = (section: 'recent' | 'places', label: string, items: Suggestion[]) => {
      if (!items.length) return;
      out.push({ type: 'header', section, label });
      items.forEach((item, index) => {
        const stop = item.kind === 'stop' ? describeRequestStop(item.title, item.requestStop)
          : { name: item.title, onRequest: false };
        out.push({
          type: 'item',
          item,
          title: formatStopTitle(stop.name),
          requestStop: stop.onRequest,
          address: formatStopTitle(cleanAddress(item, s.suggestion.stopFallback)),
          distance: item.distanceM != null ? formatDistance(item.distanceM) : '',
          meta: suggestionIcon(item),
          first: index === 0,
          last: index === items.length - 1,
        });
      });
    };
    if (!trimmed) {
      if (onOpenLiveMap) out.push({ type: 'liveMap' });
      const now = Date.now();
      const seen = new Set<string>();
      const ordered = [...recent]
        .sort((a, b) => Number(b.id === '__gps') - Number(a.id === '__gps') || frecency(b, now) - frecency(a, now))
        .filter((item) => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });
      append('recent', s.search.suggestedPlaces, ordered);
      return out;
    }
    if (shownLines?.length) {
      out.push({ type: 'header', section: 'lines', label: s.lineTimetable.title });
      const seenRoutes = new Set<string>();
      for (const line of shownLines) {
        if (seenRoutes.has(line.routeId)) continue;
        seenRoutes.add(line.routeId);
        out.push({ type: 'line', line, subtitle: formatStopTitle(line.longName || s.lineTimetable.searchHint) });
      }
    }
    append('places', s.search.resultsFor(shownQuery, ranked.length), ranked);
    return out;
  }, [trimmed, shownQuery, recent, ranked, s, shownLines, onOpenLiveMap]);

  function selectSuggestion(item: Suggestion) {
    if (shownQuery === trimmed && typedQuery.current.trim() === trimmed && !closing.current) onSelect(item);
  }

  const headerLayout = otherValue ? plannerCardLayout
    : { ...plannerCardLayout, height: plannerFieldLayout.height + PLANNER_CARD_PADDING * 2 };
  const marker = (endpoint: 'from' | 'to') => (
    <View layout={{ width: 10, height: 10, borderWidth: 2, flexShrink: 0 }}
      style={{ borderColor: endpoint === field ? scheme.primary : scheme.onSurfaceVariant, cornerRadius: 5,
        background: endpoint === 'to' ? (endpoint === field ? scheme.primary : scheme.onSurfaceVariant) : 'transparent' }} />
  );
  const inputRow = (
    <View layout={{ ...plannerFieldLayout, borderWidth: 1 }}
      style={{ background: scheme.surface, borderColor: scheme.primary, cornerRadius: 17, cornerCurve: 'continuous' }}>
      {marker(field)}
      <TextInput ref={input} defaultValue={query} placeholder={placeholder}
        onTextChanged={({ text }) => emitQuery(text)} layout={{ minHeight: 46, flex: 1, minWidth: 0 }} />
      {hasText ? (
        <Pressable label={s.search.clearA11y}
          onPress={() => { input.current?.setText(''); emitQuery(''); input.current?.focus(); }}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          style={{ cornerRadius: shape.full }}>
          <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
        </Pressable>
      ) : null}
      <View layout={{ position: 'absolute', left: 36, right: 12, bottom: 1 }}>
        <KineticRail active={searching} height={2} />
      </View>
    </View>
  );
  const otherField = field === 'to' ? 'from' : 'to';
  const otherContent = (
    <>
      {marker(otherField)}
      <Text fontSize={15} fontWeight="medium" numberOfLines={1} layout={{ flex: 1, minWidth: 0 }}
        color={formattedOther ? scheme.onSurface : scheme.onSurfaceVariant}>{otherValue}</Text>
      {onChangeOrigin && (
        <Icon name="chevron-right" size={20} color={scheme.primary} />
      )}
    </>
  );
  const otherRow = !otherValue ? null : onChangeOrigin ? (
    <Pressable label={formattedOther ? s.search.originA11y(formattedOther) : s.home.pickStart}
      onPress={() => onChangeOrigin(typedQuery.current)} layout={{ ...plannerFieldLayout, paddingRight: 14 }}
      style={{ cornerRadius: 17 }}>
      {otherContent}
    </Pressable>
  ) : <View layout={plannerFieldLayout}>{otherContent}</View>;
  const header = (
    <View gestureRecognizers={[pan]} layout={{ ...headerLayout, padding: PLANNER_CARD_PADDING, gap: PLANNER_FIELD_GAP }}
      style={{ ...plannerCardShape, background: scheme.surfaceContainer }}>
      {field === 'from' ? inputRow : otherRow}
      {field === 'from' ? otherRow : inputRow}
    </View>
  );

  return (
    <View layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, paddingTop: insets.top + PLANNER_CARD_TOP,
      paddingBottom: Math.max(keyboard, insets.bottom) }}>
      <View ref={backdrop} layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
        paddingTop: insets.top + PLANNER_TOP, paddingLeft: insets.left + PLANNER_GUTTER, paddingRight: insets.right + PLANNER_GUTTER }}
        style={{ background: scheme.surface }}>
        <View ref={topNav} layout={{ flexDirection: 'row', height: PLANNER_TOOLBAR_HEIGHT, alignItems: 'center', gap: 12 }}>
          <Pressable label={s.search.closeA11y} onPress={() => requestClose()}
            layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
            <Icon name="arrow-back" size={21} color={scheme.onSurface} />
          </Pressable>
          <Text fontSize={17} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}
            layout={{ flex: 1 }}>{s.city.name(targetCity ?? cityId)}</Text>
        </View>
      </View>
      <View layout={{ flex: 1, minHeight: 0, overflow: 'hidden', marginTop: headerLayout.height,
        marginLeft: insets.left + PLANNER_GUTTER, marginRight: insets.right + PLANNER_GUTTER }}>
        <View ref={mask} layout={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <View ref={panel} layout={{ flex: 1, minHeight: 0, overflow: 'hidden', paddingTop: 6 }}>
            {!trimmed && savedQuick.length > 0 && (
              <ScrollView layout={{ height: 48, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
                <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, paddingHorizontal: 8, paddingBottom: 4 }}>
                  {savedQuick.slice(0, QUICK_CHIPS).map((item) => {
                    const tone = item.savedIcon ? placeIconTone(item.savedIcon) : { bg: 'primaryContainer', fg: 'onPrimaryContainer' } as const;
                    return (
                      <Pressable key={item.id} label={s.search.savedA11y(item.title)} onPress={() => selectSuggestion(item)}
                        layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 13 }}
                        style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
                        <Icon name={item.savedIcon ? placeIcon(item.savedIcon) : 'place'} size={15} color={scheme[tone.fg]} />
                        <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>{item.title}</Text>
                      </Pressable>
                    );
                  })}
                </ScrollViewContent>
              </ScrollView>
            )}
            <ScrollView layout={{ flex: 1 }} contentInsetAdjustmentBehavior="never">
              <ScrollViewContent layout={{ paddingTop: 4, paddingBottom: focused ? 16 : 28, gap: 2 }}>
                {rows.map((row, index) => {
                  if (row.type === 'header') {
                    return (
                      <Text key={row.section} fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
                        layout={{ marginTop: 10, marginBottom: 4, paddingHorizontal: 10 }}>{row.label}</Text>
                    );
                  }
                  if (row.type === 'liveMap') {
                    return (
                      <Reveal key="live-map" index={index} y={8}>
                        <Pressable label={s.search.pickOnLiveMap} onPress={() => { requestClose(true); onOpenLiveMap?.(); }}
                          layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 60, paddingHorizontal: 14,
                            paddingVertical: 10, marginTop: 2 }}
                          style={{ background: scheme.surfaceContainer, cornerRadius: 22, cornerCurve: 'continuous' }}>
                          <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
                            style={{ background: scheme.primaryContainer, cornerRadius: 13, cornerCurve: 'continuous' }}>
                            <Icon name="map" size={19} color={scheme.onPrimaryContainer} />
                          </View>
                          <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                            <Text fontSize={15} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>
                              {s.search.pickOnLiveMap}
                            </Text>
                            <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
                              {s.search.pickOnLiveMapSub}
                            </Text>
                          </View>
                          <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
                        </Pressable>
                      </Reveal>
                    );
                  }
                  if (row.type === 'line') {
                    return (
                      <Pressable key={row.line.routeId} label={s.lineTimetable.open(row.line.shortName)}
                        disabled={shownLines !== linesForQuery}
                        onPress={() => {
                          if (shownLines === linesForQuery && typedQuery.current.trim() === trimmed && !closing.current) onSelectLine?.(row.line);
                        }}
                        layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 60, paddingHorizontal: 14,
                          paddingVertical: 10 }}
                        style={{ background: scheme.surfaceContainer, cornerRadius: 18, cornerCurve: 'continuous' }}>
                        <RouteLineBadge leg={{ mode: row.line.mode, line: row.line.shortName }} />
                        <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                          <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>
                            {s.lineTimetable.line(row.line.shortName)}
                          </Text>
                          <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
                            {row.subtitle}
                          </Text>
                        </View>
                        <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
                      </Pressable>
                    );
                  }
                  const { meta, title, address, distance, requestStop } = row;
                  return (
                    <Pressable key={row.item.id} label={requestStop ? `${title}, ${s.suggestion.requestStop}` : title}
                      disabled={shownQuery !== trimmed}
                      onPress={() => selectSuggestion(row.item)}
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, paddingHorizontal: 14,
                        paddingVertical: 11 }}
                      style={{
                        background: scheme.surfaceContainer,
                        cornerRadius: row.first || row.last ? 18 : 4,
                        cornerCurve: 'continuous',
                        maskedCorners: row.first && row.last ? undefined
                          : row.first ? TOP_CORNERS
                            : row.last ? BOTTOM_CORNERS
                              : ALL_CORNERS,
                      }}>
                      <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                        style={{ background: meta.bg, cornerRadius: 13, cornerCurve: 'continuous' }}>
                        <Icon name={meta.icon} size={18} color={meta.fg} />
                      </View>
                      <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text fontSize={16} lineHeight={21} fontWeight="semibold" numberOfLines={2}
                          color={scheme.onSurface}>{title}</Text>
                        {requestStop ? <RequestStopBadge /> : address ? (
                          <Text fontSize={12.5} numberOfLines={1}
                            color={scheme.onSurfaceVariant}>{address}</Text>
                        ) : null}
                      </View>
                      {distance ? (
                        <Text fontSize={12} fontWeight="semibold"
                          color={scheme.onSurfaceVariant}>{distance}</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
                {error && (
                  <Text fontSize={type.bodySmall.fontSize} color={scheme.error} layout={{ padding: 12 }}>{s.search.errorHint}</Text>
                )}
                {targetCity && results.length === 0 && (
                  <CityTimetableDownload key={targetCity} cityId={targetCity} onlyMissing />
                )}
                {!error && !searching && rows.length === 0 && (
                  <View layout={{ paddingHorizontal: 12, paddingVertical: 14, gap: 12, flexDirection: 'row' }}>
                    <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: 13 }}>
                      <Icon name="search" size={20} color={scheme.primary} />
                    </View>
                    <View layout={{ flex: 1, minWidth: 0, gap: 4, justifyContent: 'center' }}>
                      {Boolean(trimmed) && (
                        <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>
                          {s.search.noResultsFor(trimmed)}
                        </Text>
                      )}
                      <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} color={scheme.onSurfaceVariant}>
                        {trimmed ? s.search.noResultsHint(targetCity ?? cityId) : s.search.emptyHint}
                      </Text>
                    </View>
                  </View>
                )}
              </ScrollViewContent>
            </ScrollView>
          </View>
        </View>
      </View>
      {/* Karta wyszukiwania renderowana na końcu, aby wyniki nigdy nie przebijały przez nią w locie ani przy scrollu. */}
      <View ref={headerWrap}
        layout={{
          position: 'absolute',
          top: insets.top + PLANNER_CARD_TOP,
          left: insets.left + PLANNER_GUTTER,
          right: insets.right + PLANNER_GUTTER,
        }}
        style={{
          ...plannerCardShape,
          background: scheme.surfaceContainer,
          boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 18, color: '#00000044' }],
        }}>
        {sharedHeaderId ? <SharedElement id={sharedHeaderId} layout={headerLayout}>{header}</SharedElement> : header}
      </View>
    </View>
  );
}
