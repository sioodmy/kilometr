import { CityTimetableDownload, searchCityScope } from './CityTimetableDownload';
import { SystemPreferences } from 'app-systempreferences';
import { suggestionCategory } from '../../src/theme/suggestionCategories';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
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
import { haptic, Reveal } from './Motion';

const QUICK_CHIPS = 4;
const PERSONAL_MAX = 4;
const SAVED_MIN_SCORE = 65;
const PERSONAL_MIN_SCORE = 85;
const SAME_PLACE_M = 60;

type Row =
  | { type: 'header'; label: string }
  | { type: 'liveMap' }
  | { type: 'line'; line: TransitLine }
  | { type: 'item'; item: Suggestion; first: boolean; last: boolean; prominent: boolean };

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
  return item.kind === 'stop' ? item.title.toUpperCase() : item.title;
}

function cleanAddress(item: Suggestion, stopFallback: string) {
  let address = (item.address || '')
    .replace(/\s*•\s*słup[a-ząćęłńóśźż.]*\s*\d+/gi, '')
    .replace(/\s*słup[a-ząćęłńóśźż.]*\s*\d+/gi, '')
    .trim();
  if (item.kind === 'stop' && (!address || address === 'Przystanek')) address = stopFallback;
  return address;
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
  const sheet = useRef<ViewRef>(null);
  const backdrop = useRef<ViewRef>(null);
  const closing = useRef(false);
  const focused = keyboard > 0;
  const [lines, setLines] = useState<TransitLine[]>([]);
  const sheetHeight = () => sheet.current?.getFrame().height || 1;
  const trimmed = query.trim();
  const targetCity = searchCityScope(trimmed, cityId);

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
    view.animate(0.15, AnimationCurve.EaseIn, () => { view.setTranslation(0, sheetHeight(), 0); }).startAnimation();
    timer.current = setTimeout(finishClose, 160);
  }, [finishClose]);

  useEffect(() => {
    const view = sheet.current;
    const fade = backdrop.current;
    if (view && fade && SystemPreferences.motionEnabled()) {
      view.setTranslation(0, Math.min(96, sheetHeight()), 0);
      view.setScale(0.99, 0.99, 1);
      view.animateSpring(0.26, 0.86, () => {
        view.setTranslation(0, 0, 0);
        view.setScale(1, 1, 1);
      }).startAnimation();
      fade.opacity = 0;
      fade.animate(0.17, AnimationCurve.EaseOut, () => { fade.opacity = 0.58; }).startAnimation();
    }
    const handle = requestAnimationFrame(() => { input.current?.focus(); });
    return () => {
      cancelAnimationFrame(handle);
      clearTimeout(timer.current);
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

  const showLines = Boolean(onSelectLine) && !targetCity;
  useEffect(() => {
    if (!showLines || !trimmed) {
      setLines([]);
      return;
    }
    let active = true;
    void searchTransitLines(trimmed).then((matches) => { if (active) setLines(matches); }).catch(() => {
      if (active) setLines([]);
    });
    return () => { active = false; };
  }, [showLines, trimmed]);

  const personal = useMemo(() => {
    if (!trimmed) return [];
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
    return rankWithFrecency(
      candidates.filter((item, index) => {
        const key = item.id || suggestionIdentity(item);
        return matches[index] >= (savedKeys.has(key) ? SAVED_MIN_SCORE : PERSONAL_MIN_SCORE);
      }),
      recent,
      trimmed,
    ).slice(0, PERSONAL_MAX);
  }, [trimmed, savedQuick, recent]);

  const ranked = useMemo(() => {
    const personalIds = new Set(personal.map((item) => item.id));
    const rest = results.filter((item) => {
      if (personalIds.has(item.id)) return false;
      const title = normalizePolish(item.title);
      return !personal.some((saved) =>
        normalizePolish(saved.title) === title && distanceMeters(saved.lat, saved.lon, item.lat, item.lon) < SAME_PLACE_M);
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
        out.push({ type: 'line', line });
      }
      hasItem = true;
    }
    append(s.search.resultsFor(trimmed, ranked.length), ranked);
    return out;
  }, [trimmed, recent, ranked, s, lines, onOpenLiveMap]);

  return (
    <View layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, paddingTop: insets.top,
      paddingBottom: keyboard > 0 ? keyboard + insets.bottom : 0 }}>
      <Pressable label={s.search.closeA11y} haptic="none" onPress={() => requestClose()}
        layout={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}>
        <View ref={backdrop} layout={{ flex: 1 }} style={{ background: '#000000', opacity: 0.58 }} />
      </Pressable>
      {!focused && <View layout={{ height: '7%' }} />}
      <View layout={{ flex: 1 }}>
        <View ref={sheet} layout={{ flex: 1, minHeight: 0, overflow: 'hidden' }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge,
            maskedCorners: ['topLeft', 'topRight'] }}>
          <View gestureRecognizers={[pan]} layout={{ alignItems: 'center', paddingTop: 12, paddingBottom: 10 }}>
            <View layout={{ width: 36, height: 4 }} style={{ background: scheme.outlineVariant, cornerRadius: 2 }} />
          </View>
          {originTitle && onChangeOrigin && (
            <View layout={{ paddingHorizontal: 16, paddingBottom: 10 }}>
              <Pressable label={s.search.originA11y(originTitle)} onPress={onChangeOrigin}
                layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: 8,
                  paddingVertical: 6, borderWidth: 0.5 }}
                style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
                <View layout={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                  <Icon name="my-location" size={14} color={scheme.onPrimaryContainer} />
                </View>
                <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.onSurfaceVariant}>{s.search.fromPrefix}</Text>
                <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" numberOfLines={1} layout={{ flex: 1 }}
                  color={scheme.onSurface}>{originTitle}</Text>
                <View layout={{ paddingHorizontal: 10, paddingVertical: 5 }}
                  style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                  <Text fontSize={type.labelSmall.fontSize} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.search.change}</Text>
                </View>
              </Pressable>
            </View>
          )}
          <View layout={{ paddingHorizontal: 16, paddingTop: 2, paddingBottom: 12 }}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 58, paddingLeft: 6, paddingRight: 10, gap: 6,
              borderWidth: 2 }}
              style={{ background: scheme.surfaceContainerHigh, borderColor: focused ? scheme.primary : scheme.outlineVariant,
                cornerRadius: shape.full }}>
              <Pressable label={s.search.closeA11y} onPress={() => requestClose()}
                layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
                <Icon name="arrow-back" size={21} color={scheme.onSurface} />
              </Pressable>
              <TextInput ref={input} defaultValue={query} placeholder={placeholder}
                onTextChanged={({ text }) => onQuery(text)} layout={{ minHeight: 52, flex: 1 }} />
              {query ? (
                <Pressable label={s.search.clearA11y} onPress={() => { input.current?.setText(''); onQuery(''); input.current?.focus(); }}
                  layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                  <Icon name="close" size={17} color={scheme.onSurfaceVariant} />
                </Pressable>
              ) : null}
            </View>
          </View>
          {!trimmed && savedQuick.length > 0 && (
            <ScrollView layout={{ height: 52, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
              <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingBottom: 6 }}>
                {savedQuick.slice(0, QUICK_CHIPS).map((item) => (
                  <Pressable key={item.id} label={s.search.savedA11y(item.title)} onPress={() => onSelect(item)}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 42, paddingHorizontal: 14, borderWidth: 0.5 }}
                    style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
                    <Icon name={item.savedIcon ? placeIcon(item.savedIcon) : 'place'} size={14} color={scheme.primary} />
                    <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>{item.title}</Text>
                  </Pressable>
                ))}
              </ScrollViewContent>
            </ScrollView>
          )}
          <ScrollView layout={{ flex: 1 }}>
            <ScrollViewContent layout={{ paddingHorizontal: 16, paddingTop: 18, paddingBottom: focused ? 16 : 28 + insets.bottom, gap: 3 }}>
              {rows.map((row, index) => {
                if (row.type === 'header') {
                  return (
                    <Text key={row.label} fontSize={11.5} fontWeight="bold" color={scheme.onSurfaceVariant}
                      layout={{ marginTop: 8, marginBottom: 4, paddingHorizontal: 10 }}>{row.label.toUpperCase()}</Text>
                  );
                }
                if (row.type === 'liveMap') {
                  return (
                    <Reveal key="live-map" index={index} y={10}>
                    <Pressable label={s.search.pickOnLiveMap} onPress={() => { requestClose(true); onOpenLiveMap?.(); }}
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 66, paddingHorizontal: 14,
                        paddingVertical: 12, borderWidth: 0.5, marginTop: 4 }}
                      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: 24 }}>
                      <View layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                        style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                        <Icon name="map" size={20} color={scheme.onPrimaryContainer} />
                      </View>
                      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>
                          {s.search.pickOnLiveMap}
                        </Text>
                        <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>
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
                    <Reveal key={row.line.routeId} index={index} y={10}>
                    <Pressable label={s.lineTimetable.open(row.line.shortName)}
                      onPress={() => onSelectLine?.(row.line)}
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 66, paddingHorizontal: 14,
                        paddingVertical: 12 }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: 16 }}>
                      <RouteLineBadge leg={{ mode: row.line.mode, line: row.line.shortName }} />
                      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>
                          {s.lineTimetable.line(row.line.shortName)}
                        </Text>
                        <Text fontSize={type.bodySmall.fontSize} numberOfLines={2} color={scheme.onSurfaceVariant}>
                          {row.line.longName || s.lineTimetable.searchHint}
                        </Text>
                      </View>
                      <Icon name="chevron-right" size={18} />
                    </Pressable>
                    </Reveal>
                  );
                }
                const meta = suggestionIcon(row.item);
                const address = cleanAddress(row.item, s.suggestion.stopFallback);
                const distance = row.item.distanceM != null ? formatDistance(row.item.distanceM) : '';
                return (
                  <Reveal key={row.item.id} index={index} y={10}>
                  <Pressable label={displayTitle(row.item)} onPress={() => onSelect(row.item)}
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 74, paddingHorizontal: 14,
                      paddingVertical: 13 }}
                    style={{
                      background: row.prominent ? scheme.secondaryContainer : scheme.surfaceContainer,
                      cornerRadius: row.first || row.last ? 24 : 6,
                      maskedCorners: row.first && row.last ? undefined
                        : row.first ? ['topLeft', 'topRight']
                          : row.last ? ['bottomLeft', 'bottomRight']
                            : ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'],
                    }}>
                    <View layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                      style={{ background: row.prominent ? scheme.primaryContainer : meta.bg, cornerRadius: 16 }}>
                      <Icon name={meta.icon} size={20} color={row.prominent ? scheme.onPrimaryContainer : meta.fg} />
                    </View>
                    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text fontSize={16} lineHeight={21} fontWeight={row.prominent ? "bold" : "semibold"} numberOfLines={2}
                        color={row.prominent ? scheme.onSecondaryContainer : scheme.onSurface}>{displayTitle(row.item)}</Text>
                      {address ? (
                        <Text fontSize={type.bodySmall.fontSize} numberOfLines={2}
                          color={row.prominent ? scheme.onSecondaryContainer : scheme.onSurfaceVariant}>{address}</Text>
                      ) : null}
                    </View>
                    {distance ? (
                      <View layout={{ paddingHorizontal: 9, paddingVertical: 4 }}
                        style={{ background: row.prominent ? scheme.surfaceContainerLow : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                        <Text fontSize={type.labelSmall.fontSize} fontWeight="bold" color={row.prominent ? scheme.onSurface : scheme.onSurfaceVariant}>{distance}</Text>
                      </View>
                    ) : null}
                  </Pressable>
                  </Reveal>
                );
              })}
              {loading && trimmed && rows.length > 0 && (
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant} layout={{ padding: 12 }}>
                  {s.search.searching(s.city.loc(targetCity ?? cityId))}
                </Text>
              )}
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
