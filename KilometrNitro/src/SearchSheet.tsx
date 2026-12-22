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
  useSafeAreaInsets,
  type SharedViewProps,
  type ViewRef,
} from 'nitro-ui-renderer';
import { distanceMeters, normalizePolish } from '../../src/gtfs/geo';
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
import { Pressable } from './layout';
import { RouteLineBadge } from './ConnectionVisuals';
import { useStrings } from './locale';
import { haptic, KineticRail, Reveal } from './Motion';
import { formatStopTitle } from './textFormat';
import {
  PLANNER_CARD_PADDING, PLANNER_CARD_TOP, PLANNER_DESTINATION_HEIGHT, PLANNER_FIELD_GAP,
  PLANNER_GUTTER, PLANNER_ORIGIN_HEIGHT, plannerCardLayout, plannerCardShape,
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
  | { type: 'header'; label: string }
  | { type: 'liveMap' }
  | { type: 'line'; line: TransitLine; subtitle: string }
  | {
    type: 'item';
    item: Suggestion;
    title: string;
    address: string;
    distance: string;
    meta: { icon: IconName; bg: string; fg: string };
    first: boolean;
    last: boolean;
    prominent: boolean;
  };

function suggestionIcon(item: Suggestion): { icon: IconName; bg: string; fg: string } {
  return suggestionIconMeta(item);
}

function displayTitle(item: Suggestion) {
  return formatStopTitle(item.title);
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
  onOpenLiveMap,
  sharedHeaderId,
}: {
  query: string;
  loading: boolean;
  error?: boolean;
  results: Suggestion[];
  recent: Suggestion[];
  savedQuick: Suggestion[];
  onQuery: (q: string) => void;
  onSelect: (s: Suggestion) => void;
  onSelectLine?: (line: TransitLine) => void;
  onClose: () => void;
  placeholder: string;
  field: 'from' | 'to';
  otherTitle?: string;
  onChangeOrigin?: () => void;
  onOpenLiveMap?: () => void;
  sharedHeaderId?: string;
}) {
  const s = useStrings();
  const cityId = useActiveCityId();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const typedQuery = useRef(query.trim());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mask = useRef<ViewRef>(null);
  const panel = useRef<ViewRef>(null);
  const backdrop = useRef<ViewRef>(null);
  const animation = useRef<ReturnType<ViewRef['animate']> | undefined>(undefined);
  const closing = useRef(false);
  const focused = keyboard > 0;
  const [hasText, setHasText] = useState(() => Boolean(query));
  const [lineMatches, setLineMatches] = useState<{ query: string; cityId: typeof cityId; items: TransitLine[] }>();
  const trimmed = query.trim();
  const targetCity = useMemo(() => searchCityScope(trimmed, cityId), [trimmed, cityId]);
  const formattedOther = otherTitle ? formatStopTitle(otherTitle) : undefined;

  // Przeciwne przesunięcia odsłaniają listę od góry, bez przesuwania jej wierszy.
  const setReveal = useCallback((hiddenHeight: number, backdropOpacity: number, panelOpacity = 1) => {
    mask.current?.setTranslation(0, -hiddenHeight, 0);
    if (panel.current) {
      panel.current.setTranslation(0, hiddenHeight, 0);
      panel.current.opacity = panelOpacity;
    }
    if (backdrop.current) backdrop.current.opacity = backdropOpacity;
  }, []);

  // Klawiatura aktualizuje natywny EditText natychmiast; rodzica powiadamiamy po krótkim debounce,
  // żeby szybkie pisanie nie przerenderowywało całego ekranu pod arkuszem przy każdym znaku.
  const emitQuery = useCallback((text: string) => {
    typedQuery.current = text.trim();
    setHasText((prev) => {
      const next = text.length > 0;
      return prev === next ? prev : next;
    });
    clearTimeout(debounceTimer.current);
    if (!typedQuery.current) {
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
    void Keyboard.dismiss();
    const view = mask.current;
    animation.current?.stopAnimation(true);
    if (immediate || !view || !SystemPreferences.motionEnabled()) {
      finishClose();
      return;
    }
    const height = view.getFrame().height;
    animation.current = view.animate(0.15, AnimationCurve.EaseIn, () => setReveal(height, 0, 0));
    animation.current.startAnimation();
    timer.current = setTimeout(finishClose, 160);
  }, [finishClose, setReveal]);

  // Ustaw pozycję przed pierwszą klatką. Zmiana insetu klawiatury skraca tylko listę.
  useLayoutEffect(() => {
    const animated = SystemPreferences.motionEnabled();
    if (animated) setReveal(0, 0, 0);
    const handle = requestAnimationFrame(() => {
      if (closing.current) return;
      const view = mask.current;
      if (animated && view) {
        const height = view.getFrame().height;
        setReveal(height, 0, height > 0 ? 1 : 0);
        animation.current = view.animate(0.22, AnimationCurve.EaseOut, () => setReveal(0, 0.58));
        animation.current.startAnimation();
      }
      input.current?.focus();
    });
    return () => {
      cancelAnimationFrame(handle);
      clearTimeout(timer.current);
      animation.current?.stopAnimation(true);
    };
  }, [setReveal]);

  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    let startHidden = 0;
    gesture.gestureRecognizerShouldBegin = (recognizer, view) => {
      const { x, y } = recognizer.translation(view);
      return !closing.current && y > Math.abs(x);
    };
    gesture.onPan = (recognizer, view) => {
      const dy = recognizer.translation(view).y;
      if (closing.current) return;
      if (recognizer.state === GestureRecognizerState.Began) {
        armed = false;
        animation.current?.stopAnimation(true);
        startHidden = -(mask.current?.translation.y ?? 0);
      }
      if (recognizer.state === GestureRecognizerState.Changed) {
        const height = mask.current?.getFrame().height || 1;
        const hidden = Math.max(0, Math.min(startHidden + dy, height));
        setReveal(hidden, 0.58 * (1 - hidden / height));
        const nextArmed = dy > 96;
        if (nextArmed !== armed) {
          armed = nextArmed;
          haptic(armed ? 'threshold' : 'thresholdReset');
        }
      }
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        armed = false;
        const velocity = recognizer.velocity(view).y;
        if (recognizer.state === GestureRecognizerState.Ended && (dy > 96 || velocity > 760)) requestClose();
        else if (mask.current && SystemPreferences.motionEnabled()) {
          animation.current = mask.current.animate(0.18, AnimationCurve.EaseOut, () => setReveal(0, 0.58));
          animation.current.startAnimation();
        } else {
          setReveal(0, 0.58);
        }
      }
    };
    return gesture;
  }, [requestClose, setReveal]);

  const showLines = Boolean(onSelectLine) && !targetCity && isPlausibleLineQuery(trimmed);
  const linesForQuery = showLines && lineMatches?.query === trimmed && lineMatches.cityId === cityId
    ? lineMatches.items : undefined;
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
    if (!trimmed || (savedQuick.length === 0 && recent.length === 0)) return [];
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
    const matches = matchSuggestions(trimmed, candidates);
    const matched = candidates.filter((item, index) => {
      const key = item.id || suggestionIdentity(item);
      return matches[index] >= (savedKeys.has(key) ? SAVED_MIN_SCORE : PERSONAL_MIN_SCORE);
    });
    if (matched.length === 0) return [];
    return rankWithFrecency(matched, recent, trimmed).slice(0, PERSONAL_MAX);
  }, [trimmed, savedQuick, recent]);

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
    return rankWithFrecency([...personal, ...rest], recent, trimmed).filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }, [personal, results, recent, trimmed]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    let hasItem = false;
    const append = (label: string, items: Suggestion[]) => {
      if (!items.length) return;
      out.push({ type: 'header', label });
      items.forEach((item, index) => {
        out.push({
          type: 'item',
          item,
          title: displayTitle(item),
          address: formatStopTitle(cleanAddress(item, s.suggestion.stopFallback)),
          distance: item.distanceM != null ? formatDistance(item.distanceM) : '',
          meta: suggestionIcon(item),
          first: index === 0,
          last: index === items.length - 1,
          prominent: Boolean(trimmed) && !hasItem,
        });
        hasItem = true;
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
      append(s.search.suggestedPlaces, ordered);
      return out;
    }
    if (linesForQuery?.length) {
      out.push({ type: 'header', label: s.lineTimetable.title });
      const seenRoutes = new Set<string>();
      for (const line of linesForQuery) {
        if (seenRoutes.has(line.routeId)) continue;
        seenRoutes.add(line.routeId);
        out.push({ type: 'line', line, subtitle: formatStopTitle(line.longName || s.lineTimetable.searchHint) });
      }
      hasItem = true;
    }
    append(s.search.resultsFor(trimmed, ranked.length), ranked);
    return out;
  }, [trimmed, recent, ranked, s, linesForQuery, onOpenLiveMap]);

  function selectSuggestion(item: Suggestion) {
    if (typedQuery.current === trimmed && !closing.current) onSelect(item);
  }

  const fieldLayout = (endpoint: 'from' | 'to') => ({
    flexDirection: 'row' as const, alignItems: 'center' as const, paddingLeft: 4, paddingRight: 6, gap: 10,
    height: endpoint === 'from' ? PLANNER_ORIGIN_HEIGHT : PLANNER_DESTINATION_HEIGHT,
  });
  const marker = (endpoint: 'from' | 'to') => (
    <View layout={{ width: 14, alignItems: 'center' }}>
      <View layout={{ width: 8, height: 8, borderWidth: 2 }}
        style={{ borderColor: scheme.primary, cornerRadius: 4,
          background: endpoint === 'to' ? scheme.primary : scheme.surfaceContainerHigh }} />
    </View>
  );
  const inputRow = (
    <View layout={fieldLayout(field)}>
      {marker(field)}
      <TextInput ref={input} defaultValue={query} placeholder={placeholder}
        onTextChanged={({ text }) => emitQuery(text)} layout={{ minHeight: 46, flex: 1 }} />
      {hasText ? (
        <Pressable label={s.search.clearA11y}
          onPress={() => { input.current?.setText(''); emitQuery(''); input.current?.focus(); }}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          style={{ cornerRadius: shape.full }}>
          <Icon name="close" size={18} color={scheme.onSurfaceVariant} />
        </Pressable>
      ) : null}
    </View>
  );
  const otherField = field === 'to' ? 'from' : 'to';
  const otherContent = (
    <>
      {marker(otherField)}
      <Text fontSize={14} fontWeight="medium" numberOfLines={1} layout={{ flex: 1, minWidth: 0 }}
        color={scheme.onSurfaceVariant}>{formattedOther}</Text>
      {onChangeOrigin && (
        <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={scheme.primary}>{s.search.change}</Text>
      )}
    </>
  );
  const otherRow = !formattedOther ? null : onChangeOrigin ? (
    <Pressable label={s.search.originA11y(formattedOther)} onPress={onChangeOrigin} layout={fieldLayout(otherField)}>
      {otherContent}
    </Pressable>
  ) : <View layout={fieldLayout(otherField)}>{otherContent}</View>;
  const divider = otherRow && (
    <View layout={{ height: PLANNER_FIELD_GAP, justifyContent: 'center', marginLeft: 28, marginRight: 6 }}>
      <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
    </View>
  );
  const header = (
    <View gestureRecognizers={[pan]} layout={{ ...plannerCardLayout, paddingHorizontal: 4, borderWidth: 1,
      paddingVertical: PLANNER_CARD_PADDING - 1, flexDirection: 'row', alignItems: 'center', gap: 6 }}
      style={{ ...plannerCardShape, maskedCorners: TOP_CORNERS, background: scheme.surfaceContainerHigh,
        borderColor: scheme.primary }}>
      <Pressable label={s.search.closeA11y} onPress={() => requestClose()}
        layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        style={{ cornerRadius: shape.full }}>
        <Icon name="arrow-back" size={20} color={scheme.onSurface} />
      </Pressable>
      <View layout={{ flex: 1, minWidth: 0 }}>
        {field === 'from' ? inputRow : otherRow}
        {divider}
        {field === 'from' ? otherRow : inputRow}
        <View layout={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
          <KineticRail active={searching && Boolean(trimmed)} height={2.5} />
        </View>
      </View>
    </View>
  );

  return (
    <View layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, paddingTop: insets.top + PLANNER_CARD_TOP,
      paddingBottom: keyboard }}>
      <Pressable label={s.search.closeA11y} haptic="none" onPress={() => requestClose()}
        layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}>
        <View ref={backdrop} layout={{ flex: 1 }} style={{ background: '#000000', opacity: 0.58 }} />
      </Pressable>
      <View layout={{ marginLeft: insets.left + PLANNER_GUTTER, marginRight: insets.right + PLANNER_GUTTER, flexShrink: 0 }}>
        {sharedHeaderId ? <SharedElement id={sharedHeaderId} layout={plannerCardLayout}>{header}</SharedElement> : header}
      </View>
      <View layout={{ flex: 1, minHeight: 0, overflow: 'hidden',
        marginLeft: insets.left + PLANNER_GUTTER, marginRight: insets.right + PLANNER_GUTTER }}>
        <View ref={mask} layout={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <View ref={panel} layout={{ flex: 1, minHeight: 0, overflow: 'hidden', paddingTop: 6 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.extraLarge,
              cornerCurve: 'continuous', maskedCorners: BOTTOM_CORNERS }}>
            {!trimmed && savedQuick.length > 0 && (
              <ScrollView layout={{ height: 48, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
                <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, paddingHorizontal: 8, paddingBottom: 4 }}>
                  {savedQuick.slice(0, QUICK_CHIPS).map((item) => {
                    const tone = item.savedIcon ? placeIconTone(item.savedIcon) : { bg: 'primaryContainer', fg: 'onPrimaryContainer' } as const;
                    return (
                      <Pressable key={item.id} label={s.search.savedA11y(item.title)} onPress={() => selectSuggestion(item)}
                        layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 42, paddingHorizontal: 13 }}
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
              <ScrollViewContent layout={{ paddingTop: 4, paddingBottom: focused ? 16 : 28 + insets.bottom, gap: 2 }}>
                {rows.map((row, index) => {
                  if (row.type === 'header') {
                    return (
                      <Text key={row.label} fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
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
                        onPress={() => {
                          if (typedQuery.current === trimmed && !closing.current) onSelectLine?.(row.line);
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
                  const { meta, title, address, distance } = row;
                  return (
                    <Pressable key={row.item.id} label={title} onPress={() => selectSuggestion(row.item)}
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, paddingHorizontal: 14,
                        paddingVertical: 11 }}
                      style={{
                        background: row.prominent ? scheme.secondaryContainer : scheme.surfaceContainer,
                        cornerRadius: row.first || row.last ? 22 : 6,
                        cornerCurve: 'continuous',
                        maskedCorners: row.first && row.last ? undefined
                          : row.first ? TOP_CORNERS
                            : row.last ? BOTTOM_CORNERS
                              : ALL_CORNERS,
                      }}>
                      <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                        style={{ background: row.prominent ? scheme.primaryContainer : meta.bg, cornerRadius: 13, cornerCurve: 'continuous' }}>
                        <Icon name={meta.icon} size={18} color={row.prominent ? scheme.onPrimaryContainer : meta.fg} />
                      </View>
                      <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text fontSize={15.5} lineHeight={20} fontWeight={row.prominent ? 'bold' : 'semibold'} numberOfLines={2}
                          color={row.prominent ? scheme.onSecondaryContainer : scheme.onSurface}>{title}</Text>
                        {address ? (
                          <Text fontSize={12.5} numberOfLines={1}
                            color={row.prominent ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>{address}</Text>
                        ) : null}
                      </View>
                      {distance ? (
                        <Text fontSize={12} fontWeight="semibold"
                          color={row.prominent ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>{distance}</Text>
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
                {!error && rows.length === 0 && (
                  <View layout={{ paddingHorizontal: 22, paddingVertical: 28, gap: 12, alignItems: 'center' }}
                    style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}>
                    <View layout={{ width: 56, height: 56, alignItems: 'center', justifyContent: 'center' }}
                      style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                      <Icon name="search" size={26} color={scheme.onPrimaryContainer} />
                    </View>
                    <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" textAlign="center" color={scheme.onSurface}>
                      {searching ? s.search.searching(s.city.loc(targetCity ?? cityId)) : trimmed ? s.search.noResultsFor(trimmed) : s.search.emptyTitle}
                    </Text>
                    <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} textAlign="center" color={scheme.onSurfaceVariant}>
                      {searching ? undefined : trimmed ? s.search.noResultsHint(targetCity ?? cityId) : s.search.emptyHint}
                    </Text>
                  </View>
                )}
              </ScrollViewContent>
            </ScrollView>
          </View>
        </View>
      </View>
    </View>
  );
}
