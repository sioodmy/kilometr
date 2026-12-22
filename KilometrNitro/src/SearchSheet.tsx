import { CityTimetableDownload, searchCityScope } from './CityTimetableDownload';
import { SystemPreferences } from 'app-systempreferences';
import { suggestionCategory } from '../../src/theme/suggestionCategories';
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
import { Icon, placeIcon, type IconName } from './icons';
import { Pressable } from './layout';
import { RouteLineBadge } from './ConnectionVisuals';
import { useStrings } from './locale';
import { haptic, KineticRail, Reveal } from './Motion';
import { formatStopTitle } from './textFormat';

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

const categoryIcons = {
  Beer: 'sports-bar', Briefcase: 'work', Church: 'church', Coffee: 'local-cafe', Dumbbell: 'fitness-center',
  Film: 'theaters', Fuel: 'local-gas-station', GraduationCap: 'school', Hotel: 'hotel', Landmark: 'account-balance',
  Mountain: 'terrain', Pill: 'medication', Train: 'train', Utensils: 'restaurant',
} as const;

function suggestionIcon(item: Suggestion): { icon: IconName; bg: string; fg: string } {
  if (item.id === '__gps') return { icon: 'my-location', bg: scheme.primaryContainer, fg: scheme.onPrimaryContainer };
  if (item.savedIcon) {
    const tone = placeIconTone(item.savedIcon);
    return { icon: placeIcon(item.savedIcon), bg: scheme[tone.bg], fg: scheme[tone.fg] };
  }
  const key = item.category || item.kind;
  const category = suggestionCategory(key);
  if (category) return { ...category, icon: categoryIcons[category.icon] };
  if (key === 'shop') return { icon: 'storefront', bg: scheme.primaryContainer, fg: scheme.onPrimaryContainer };
  if (key === 'stop') return { icon: 'directions-bus', bg: scheme.secondaryContainer, fg: scheme.onSecondaryContainer };
  if (key === 'history') return { icon: 'history', bg: scheme.surfaceContainerHigh, fg: scheme.onSurfaceVariant };
  if (key === 'address') return { icon: 'place', bg: scheme.tertiaryContainer, fg: scheme.onTertiaryContainer };
  return { icon: 'shopping-bag', bg: scheme.primaryContainer, fg: scheme.onPrimaryContainer };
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
  originTitle,
  onChangeOrigin,
  onOpenLiveMap,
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
  originTitle?: string;
  onChangeOrigin?: () => void;
  onOpenLiveMap?: () => void;
}) {
  const s = useStrings();
  const cityId = useActiveCityId();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sheet = useRef<ViewRef>(null);
  const backdrop = useRef<ViewRef>(null);
  const closing = useRef(false);
  const focused = keyboard > 0;
  const [hasText, setHasText] = useState(() => Boolean(query));
  const [lines, setLines] = useState<TransitLine[]>([]);
  const sheetHeight = () => sheet.current?.getFrame().height || 1;
  const trimmed = query.trim();
  const targetCity = useMemo(() => searchCityScope(trimmed, cityId), [trimmed, cityId]);
  const formattedOrigin = useMemo(
    () => (originTitle ? formatStopTitle(originTitle) : undefined),
    [originTitle],
  );

  // Klawiatura aktualizuje natywny EditText natychmiast; rodzica powiadamiamy po krótkim debounce,
  // żeby szybkie pisanie nie przerenderowywało całego ekranu pod arkuszem przy każdym znaku.
  const emitQuery = useCallback((text: string) => {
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
    void Keyboard.dismiss();
    const view = sheet.current;
    const fade = backdrop.current;
    if (immediate || !view || !SystemPreferences.motionEnabled()) {
      finishClose();
      return;
    }
    fade?.animate(0.14, AnimationCurve.EaseIn, () => { fade.opacity = 0; }).startAnimation();
    view.animate(0.15, AnimationCurve.EaseIn, () => {
      view.setTranslation(0, 44, 0);
      view.opacity = 0;
    }).startAnimation();
    timer.current = setTimeout(finishClose, 160);
  }, [finishClose]);

  // Ustaw pozycję przed pierwszą klatką. Zmiana insetu klawiatury skraca tylko listę.
  useLayoutEffect(() => {
    const view = sheet.current;
    const fade = backdrop.current;
    let slide: ReturnType<ViewRef['animate']> | undefined;
    let dim: ReturnType<ViewRef['animate']> | undefined;
    if (view && fade && SystemPreferences.motionEnabled()) {
      view.setTranslation(0, 44, 0);
      view.opacity = 0;
      fade.opacity = 0;
      slide = view.animate(0.22, AnimationCurve.EaseOut, () => {
        view.setTranslation(0, 0, 0);
        view.opacity = 1;
      });
      dim = fade.animate(0.2, AnimationCurve.EaseOut, () => { fade.opacity = 0.58; });
      slide.startAnimation();
      dim.startAnimation();
    }
    const handle = requestAnimationFrame(() => { if (!closing.current) input.current?.focus(); });
    return () => {
      cancelAnimationFrame(handle);
      clearTimeout(timer.current);
      slide?.stopAnimation(true);
      dim?.stopAnimation(true);
    };
  }, []);

  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let armed = false;
    gesture.onPan = (recognizer, view) => {
      const dy = recognizer.translation(view).y;
      if (recognizer.state === GestureRecognizerState.Began) armed = false;
      if (recognizer.state === GestureRecognizerState.Changed) {
        const offset = dy >= 0 ? dy : Math.max(-14, dy * 0.12);
        sheet.current?.setTranslation(0, offset, 0);
        if (backdrop.current) backdrop.current.opacity = 0.58 * Math.max(0, 1 - Math.max(0, offset) / sheetHeight());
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
        else {
          sheet.current?.animateSpring(0.24, 0.86, () => {
            sheet.current?.setTranslation(0, 0, 0);
            sheet.current?.setScale(1, 1, 1);
          }).startAnimation();
          if (backdrop.current) backdrop.current.opacity = 0.58;
        }
      }
    };
    return gesture;
  }, [requestClose]);

  const showLines = Boolean(onSelectLine) && !targetCity && isPlausibleLineQuery(trimmed);
  useEffect(() => {
    if (!showLines || !trimmed) {
      setLines((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let active = true;
    void searchTransitLines(trimmed).then((matches) => { if (active) setLines(matches); }).catch(() => {
      if (active) setLines([]);
    });
    return () => { active = false; };
  }, [showLines, trimmed]);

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
    if (lines.length) {
      out.push({ type: 'header', label: s.lineTimetable.title });
      const seenRoutes = new Set<string>();
      for (const line of lines) {
        if (seenRoutes.has(line.routeId)) continue;
        seenRoutes.add(line.routeId);
        out.push({ type: 'line', line, subtitle: formatStopTitle(line.longName || s.lineTimetable.searchHint) });
      }
      hasItem = true;
    }
    append(s.search.resultsFor(trimmed, ranked.length), ranked);
    return out;
  }, [trimmed, recent, ranked, s, lines, onOpenLiveMap]);

  return (
    <View layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, paddingTop: insets.top + 10,
      paddingBottom: keyboard }}>
      <Pressable label={s.search.closeA11y} haptic="none" onPress={() => requestClose()}
        layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}>
        <View ref={backdrop} layout={{ flex: 1 }} style={{ background: '#000000', opacity: 0.58 }} />
      </Pressable>
      <View layout={{ flex: 1 }}>
        <View ref={sheet} layout={{ flex: 1, minHeight: 0, overflow: 'hidden' }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge,
            maskedCorners: TOP_CORNERS }}>
          <View gestureRecognizers={[pan]} layout={{ alignItems: 'center', paddingTop: 10, paddingBottom: 8 }}>
            <View layout={{ width: 36, height: 4 }} style={{ background: scheme.outlineVariant, cornerRadius: 2 }} />
          </View>
          <View layout={{ marginHorizontal: 16, marginBottom: 10, paddingHorizontal: 4, borderWidth: 1,
            flexDirection: 'row', alignItems: 'center', gap: 6, overflow: 'hidden' }}
            style={{ background: scheme.surfaceContainerHigh, borderColor: scheme.primary,
              cornerRadius: 24, cornerCurve: 'continuous' }}>
            <Pressable label={s.search.closeA11y} onPress={() => requestClose()}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
              style={{ cornerRadius: shape.full }}>
              <Icon name="arrow-back" size={20} color={scheme.onSurface} />
            </Pressable>
            <View layout={{ flex: 1, minWidth: 0 }}>
              {formattedOrigin && onChangeOrigin ? (
                <>
                  <Pressable label={s.search.originA11y(formattedOrigin)} onPress={onChangeOrigin}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44, paddingLeft: 4, paddingRight: 12 }}>
                    <View layout={{ width: 14, alignItems: 'center', justifyContent: 'center' }}>
                      <View layout={{ width: 8, height: 8, borderWidth: 2 }}
                        style={{ borderColor: scheme.primary, background: scheme.surfaceContainerHigh, cornerRadius: 4 }} />
                    </View>
                    <Text fontSize={13.5} fontWeight="medium" numberOfLines={1} layout={{ flex: 1 }}
                      color={scheme.onSurfaceVariant}>{formattedOrigin}</Text>
                    <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={scheme.primary}>
                      {s.search.change}
                    </Text>
                  </Pressable>
                  <View layout={{ height: 0.5, marginLeft: 28, marginRight: 12 }}
                    style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
                </>
              ) : null}
              <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 50, paddingLeft: 4, paddingRight: 6, gap: 10 }}>
                <View layout={{ width: 14, alignItems: 'center', justifyContent: 'center' }}>
                  <View layout={{ width: 8, height: 8 }}
                    style={{ background: scheme.primary, cornerRadius: 4 }} />
                </View>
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
              <KineticRail active={loading && Boolean(trimmed)} height={2.5} />
            </View>
          </View>
          {!trimmed && savedQuick.length > 0 && (
            <ScrollView layout={{ height: 48, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
              <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingBottom: 4 }}>
                {savedQuick.slice(0, QUICK_CHIPS).map((item) => {
                  const tone = item.savedIcon ? placeIconTone(item.savedIcon) : { bg: 'primaryContainer', fg: 'onPrimaryContainer' } as const;
                  return (
                    <Pressable key={item.id} label={s.search.savedA11y(item.title)} onPress={() => onSelect(item)}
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
          <ScrollView layout={{ flex: 1 }}>
            <ScrollViewContent layout={{ paddingHorizontal: 16, paddingTop: 10, paddingBottom: focused ? 16 : 28 + insets.bottom, gap: 2 }}>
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
                      onPress={() => onSelectLine?.(row.line)}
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
                  <Pressable key={row.item.id} label={title} onPress={() => onSelect(row.item)}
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
                    {loading ? s.search.searching(s.city.loc(targetCity ?? cityId)) : trimmed ? s.search.noResultsFor(trimmed) : s.search.emptyTitle}
                  </Text>
                  <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} textAlign="center" color={scheme.onSurfaceVariant}>
                    {loading ? undefined : trimmed ? s.search.noResultsHint(targetCity ?? cityId) : s.search.emptyHint}
                  </Text>
                </View>
              )}
            </ScrollViewContent>
          </ScrollView>
        </View>
      </View>
    </View>
  );
}
