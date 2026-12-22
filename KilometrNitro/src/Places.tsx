import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { GestureRecognizerState, PanGestureRecognizer, ScrollView, ScrollViewContent, Text, TextInput, View,
  useKeyboardInset, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { FavoritesService, SearchService, fetchNearestStops } from '../../src/services/api';
import { getCurrentLocationSnapshot } from '../../src/services/currentLocation';
import { useActiveCityId } from '../../src/services/cityStore';
import { PLACE_ICON_CATALOG, PLACE_ICON_CATEGORY_KEYS, buildQuickIcons, filterPlaceIcons, placeIconTone, suggestPlaceIcon, type PlaceIconCategory } from '../../src/services/placeIcons';
import type { SavedPlace, SavedPlaceIcon, Suggestion } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, Divider } from './Controls';
import { Icon, placeIcon, type IconName } from './icons';
import { Action, IconButton, Page, Pressable } from './layout';
import { useStrings } from './locale';
import { KineticRail } from './Motion';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { SearchField } from './Planner';
import { ScreenHeader } from './ConnectionVisuals';
import { formatStopTitle } from './textFormat';

const PRESET_ICONS: SavedPlaceIcon[] = ['home', 'work', 'university', 'gym'];

export function Places() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const city = useActiveCityId();
  const insets = useSafeAreaInsets();
  const [places, setPlaces] = useState<SavedPlace[]>([]);
  const [deleting, setDeleting] = useState<string>();
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [reordering, setReordering] = useState(false);
  const cards = useRef(new Map<string, ViewRef>());
  const sheet = useRef<ViewRef>(null);

  useEffect(() => {
    const refresh = () => { void FavoritesService.list().then(setPlaces).catch(() => undefined); };
    refresh();
    return nav.addListener('focus', refresh);
  }, [nav, city]);

  function reorder(placeId: string, delta?: number) {
    if (reordering || deletePending) return;
    const from = places.findIndex(({ id }) => id === placeId);
    if (from < 0) return;
    let to = from === places.length - 1 ? from - 1 : from + 1;
    if (delta !== undefined) {
      const frame = cards.current.get(placeId)?.getFrameInWindow();
      if (!frame) return;
      const end = frame.y + frame.height / 2 + delta;
      to = from;
      places.forEach(({ id }, index) => {
        if (index === from) return;
        const other = cards.current.get(id)?.getFrameInWindow();
        if (!other) return;
        const middle = other.y + other.height / 2;
        if (delta < 0 && index < from && end <= middle) to = Math.min(to, index);
        if (delta > 0 && index > from && end >= middle) to = Math.max(to, index);
      });
    }
    if (to < 0 || from === to) return;
    const next = places.slice();
    const [moving] = next.splice(from, 1);
    next.splice(to, 0, moving);
    setReordering(true);
    setDeleteFailed(false);
    setPlaces(next);
    void FavoritesService.reorderPlaces(next.map(({ id }) => id)).then((saved) => {
      if (!saved) throw new Error();
    }).catch(() => {
      setPlaces(places);
      setDeleteFailed(true);
    }).finally(() => setReordering(false));
  }

  const missingPresets = PRESET_ICONS.filter((presetIcon) => !places.some((p) => p.icon === presetIcon));

  return (
    <View ref={sheet} layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.places.manageTitle} subtitle={s.places.manageSub}>
        <IconButton grouped icon="close" label={s.common.close} onPress={nav.goBack} />
      </ScreenHeader>
      <Page horizontal={14} gap={10} bottom={88 + insets.bottom}>
        {missingPresets.length > 0 && (
          <View layout={{ gap: 6 }}>
            <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
              layout={{ paddingHorizontal: 4 }}>{s.places.presetsTitle}</Text>
            <ScrollView layout={{ height: 46, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
              <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                {missingPresets.map((presetIcon) => {
                  const tone = placeIconTone(presetIcon);
                  const label = s.places.iconName[presetIcon];
                  return (
                    <Pressable key={presetIcon} label={`${s.places.addShort}: ${label}`}
                      onPress={() => nav.push('Place', { preset: { name: label, icon: presetIcon } })}
                      layout={{ flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 42, paddingLeft: 6, paddingRight: 13 }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
                      <View layout={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center' }}
                        style={{ background: scheme[tone.bg], cornerRadius: 15 }}>
                        <Icon name={placeIcon(presetIcon)} size={16} color={scheme[tone.fg]} />
                      </View>
                      <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>{label}</Text>
                    </Pressable>
                  );
                })}
              </ScrollViewContent>
            </ScrollView>
          </View>
        )}

        {deleteFailed && <Text color={scheme.error} layout={{ paddingHorizontal: 4 }}>{s.places.saveFail}</Text>}
        {!places.length && (
          <Card gap={8} padding={22}>
            <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" textAlign="center" color={scheme.onSurface}>
              {s.places.emptyTitle}
            </Text>
            <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} textAlign="center" color={scheme.onSurfaceVariant}>
              {s.places.emptyBody}
            </Text>
          </Card>
        )}

        {places.map((place) => {
          const tone = placeIconTone(place.icon);
          const confirming = deleting === place.id;
          return (
            <View key={place.id} ref={(view) => {
              if (view) cards.current.set(place.id, view);
              else cards.current.delete(place.id);
            }} layout={{ paddingHorizontal: 12, paddingVertical: 10, gap: 10 }}
              style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                <Pressable label={s.home.searchToA11y(place.name)} onPress={() => nav.popTo('Planner', {
                  selection: { field: 'to', place: { ...place, id: place.placeId, title: place.name, kind: 'place' } },
                })} layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 54 }}>
                  <PlaceBadge icon={placeIcon(place.icon)} background={scheme[tone.bg]} color={scheme[tone.fg]} size={44} />
                  <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text fontSize={15.5} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{place.name}</Text>
                    <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
                      {formatStopTitle(place.address)}
                    </Text>
                    {place.anchorStopName ? (
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                        <Icon name="departure-board" size={13} color={scheme.primary} />
                        <Text fontSize={11.5} fontWeight="medium" numberOfLines={1} color={scheme.primary}>
                          {formatStopTitle(place.anchorStopName)}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </Pressable>
                <IconButton grouped icon="edit" label={s.places.editA11y(place.name)}
                  onPress={() => nav.push('Place', { id: place.id })} />
                <IconButton grouped icon="delete" label={s.places.removeA11y(place.name)}
                  disabled={deletePending} onPress={() => setDeleting(confirming ? undefined : place.id)} />
                {places.length > 1 && (
                  <PlaceDragHandle label={s.places.reorderA11y(place.name)}
                    disabled={reordering || deletePending} getSheet={() => sheet.current} getCard={() => cards.current.get(place.id)}
                    onMove={(delta) => reorder(place.id, delta)} />
                )}
              </View>
              {confirming && (
                <View layout={{ gap: 8, paddingTop: 4 }}>
                  <Divider />
                  <Text fontSize={14} color={scheme.onSurface}>{s.places.removeTitle(place.name)}</Text>
                  <View layout={{ flexDirection: 'row', gap: 8 }}>
                    <View layout={{ flex: 1 }}>
                      <Button variant="ghost" title={s.common.cancel} disabled={deletePending} onPress={() => setDeleting(undefined)} />
                    </View>
                    <View layout={{ flex: 1 }}>
                      <Button variant="error" title={s.places.removeConfirm} disabled={deletePending} onPress={() => {
                        setDeletePending(true);
                        setDeleteFailed(false);
                        void FavoritesService.deletePlace(place.id).then((removed) => {
                          if (!removed) {
                            setDeleteFailed(true);
                            return;
                          }
                          setDeleting(undefined);
                          setPlaces((items) => items.filter((item) => item.id !== place.id));
                        }).catch(() => setDeleteFailed(true)).finally(() => setDeletePending(false));
                      }} />
                    </View>
                  </View>
                </View>
              )}
            </View>
          );
        })}
      </Page>
      <View layout={{ position: 'absolute', left: 0, right: 0, bottom: 0,
        paddingTop: 10, paddingBottom: Math.max(insets.bottom, 12),
        paddingLeft: insets.left + 16, paddingRight: insets.right + 16 }}
        style={{ background: scheme.surface }}>
        <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: 0.5 }}
          style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
        <Pressable label={s.places.addNew} onPress={() => nav.push('Place', {})}
          layout={{ minHeight: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}
          style={{ background: scheme.primary, cornerRadius: shape.full }}>
          <Icon name="add" size={20} color={scheme.onPrimary} />
          <Text fontSize={15} fontWeight="bold" color={scheme.onPrimary}>{s.places.addNew}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function PlaceDragHandle({ label, disabled, getSheet, getCard, onMove }: {
  label: string; disabled: boolean; getSheet: () => ViewRef | null; getCard: () => ViewRef | undefined;
  onMove: (delta?: number) => void;
}) {
  const latest = useRef({ disabled, getSheet, getCard, onMove });
  latest.current = { disabled, getSheet, getCard, onMove };
  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    gesture.onPan = (recognizer) => {
      const { getSheet, getCard, onMove, disabled } = latest.current;
      const sheet = getSheet();
      const card = getCard();
      if (disabled || !sheet || !card) return;
      const delta = recognizer.translation(sheet).y;
      if (recognizer.state === GestureRecognizerState.Changed) card.setTranslation(0, delta, 0);
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        if (SystemPreferences.motionEnabled()) {
          card.animateSpring(0.24, 0.85, () => card.setTranslation(0, 0, 0)).startAnimation();
        } else card.setTranslation(0, 0, 0);
        if (recognizer.state === GestureRecognizerState.Ended) onMove(delta);
      }
    };
    return gesture;
  }, []);

  return (
    <Pressable gestureRecognizers={[pan]} label={label} disabled={disabled} onPress={() => onMove()}
      layout={{ width: 44, height: 44, justifyContent: 'center', alignItems: 'center' }}>
      <Icon name="drag-indicator" size={20} color={scheme.onSurfaceVariant} />
    </Pressable>
  );
}

function PlaceBadge({ icon, background, color, size = 44 }: {
  icon: IconName; background: string; color: string; size?: number;
}) {
  return (
    <View layout={{ width: size, height: size, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
      style={{ background, cornerRadius: Math.round(size * 0.34), cornerCurve: 'continuous' }}>
      <Icon name={icon} size={Math.round(size * 0.48)} color={color} />
    </View>
  );
}

type PlaceView = 'location' | 'form' | 'icon' | 'anchor';
type Anchor = { id?: string; title: string; lat?: number; lon?: number };

function PlaceSearch({ anchor, near, onSelect }: {
  anchor: boolean; near?: { lat: number; lon: number }; onSelect: (item: Suggestion) => void;
}) {
  const s = useStrings();
  const [query, setQuery] = useState('');
  const [nearby, setNearby] = useState<Suggestion[]>([]);
  const [results, setResults] = useState<Suggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const scope = anchor ? 'nitro-place-anchor' : 'nitro-place-address';
  const lat = near?.lat;
  const lon = near?.lon;
  const trimmed = query.trim();

  useEffect(() => {
    if (lat === undefined || lon === undefined) return;
    let active = true;
    void fetchNearestStops(lat, lon, anchor ? 6 : 5).then((stops) => {
      if (active) setNearby(stops.map(({ id, name, lat, lon, distanceM }) => ({
        id, title: name, address: s.suggestion.stopFallback, lat, lon, distanceM, kind: 'stop',
      })));
    });
    return () => { active = false; };
  }, [anchor, lat, lon, s.suggestion.stopFallback]);

  useEffect(() => {
    setResults([]);
    if (trimmed.length < 2) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    const update = (items: Suggestion[]) => {
      if (active) setResults(anchor ? items.filter((item) => item.kind === 'stop') : items);
    };
    void SearchService.search(trimmed, lat !== undefined && lon !== undefined ? { lat, lon } : undefined,
      scope, update).then(update).catch(() => undefined).finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      SearchService.cancel(scope);
    };
  }, [anchor, lat, lon, scope, trimmed]);

  const items = trimmed ? results : nearby;
  const useCurrentGps = () => {
    if (lat === undefined || lon === undefined) return;
    const nearest = nearby[0];
    onSelect({
      id: nearest?.id ?? `gps:${lat.toFixed(5)}:${lon.toFixed(5)}`,
      title: nearest ? nearest.title : s.home.locationFallback,
      address: nearest ? formatStopTitle(nearest.title) : s.home.gpsAddressHome,
      lat,
      lon,
      kind: nearest ? 'stop' : 'address',
    });
  };

  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ overflow: 'hidden' }} style={{ cornerRadius: 20 }}>
        <SearchField label={anchor ? s.places.searchStop : s.places.queryHint} value={query} onChange={setQuery} autoFocus />
        <KineticRail active={loading} height={2.5} />
      </View>
      {!anchor && !trimmed && lat !== undefined && lon !== undefined && (
        <Pressable label={s.places.useCurrentLocation} onPress={useCurrentGps}
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, minHeight: 62 }}
          style={{ background: scheme.primaryContainer, cornerRadius: 22, cornerCurve: 'continuous' }}>
          <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainerLow, cornerRadius: 13 }}>
            <Icon name="my-location" size={19} color={scheme.primary} />
          </View>
          <View layout={{ flex: 1, gap: 1 }}>
            <Text fontSize={15} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.places.useCurrentLocation}</Text>
            <Text fontSize={12.5} color={scheme.onPrimaryContainer}>{s.places.useCurrentLocationSub}</Text>
          </View>
          <Icon name="chevron-right" size={18} color={scheme.onPrimaryContainer} />
        </Pressable>
      )}
      {!trimmed && items.length > 0 && (
        <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
          layout={{ paddingHorizontal: 4, paddingTop: 4 }}>
          {anchor ? s.places.nearStops : s.places.nearbyStopsTitle}
        </Text>
      )}
      {!items.length && !loading && (!trimmed || trimmed.length >= 2) && (
        <Card>
          <Text color={scheme.onSurfaceVariant}>
            {trimmed ? s.search.noResultsFor(trimmed) : anchor ? s.places.typeStopAbove : s.places.searchPromptHint}
          </Text>
        </Card>
      )}
      {items.slice(0, 20).map((item) => (
        <Action key={item.id} icon={item.kind === 'stop' ? 'directions-bus' : 'place'}
          title={formatStopTitle(item.title)}
          detail={anchor && item.distanceM != null ? s.places.metersAway(Math.round(item.distanceM)) : formatStopTitle(item.address)}
          onPress={() => onSelect(item)} />
      ))}
    </View>
  );
}

export function EditPlace() {
  const { params } = useKilometrRoute<'Place'>();
  const nav = useKilometrNavigation();
  const strings = useStrings();
  const s = strings.places;
  const [view, setView] = useState<PlaceView>(params.id ? 'form' : 'location');
  const [name, setName] = useState(params.preset?.name ?? '');
  const nameInput = useRef<ComponentRef<typeof TextInput>>(null);
  const [manualIcon, setManualIcon] = useState<SavedPlaceIcon | undefined>(params.preset?.icon);
  const [category, setCategory] = useState<PlaceIconCategory>('all');
  const [iconQuery, setIconQuery] = useState('');
  const [selected, setSelected] = useState<Suggestion>();
  const [anchor, setAnchor] = useState<Anchor>();
  const [loaded, setLoaded] = useState(!params.id);
  const [error, setError] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const keyboard = useKeyboardInset();
  const insets = useSafeAreaInsets();
  const [origin] = useState(() => getCurrentLocationSnapshot().location);

  useEffect(() => {
    if (!params.id) return;
    let active = true;
    void FavoritesService.list().then((items) => {
      if (!active) return;
      const place = items.find((item) => item.id === params.id);
      if (!place) {
        setError(true);
        return;
      }
      setName(place.name);
      setManualIcon(place.icon);
      setSelected({ ...place, id: place.placeId || place.id, title: place.name, kind: 'address' });
      if (place.anchorStopName) {
        setAnchor({ id: place.anchorStopId, title: place.anchorStopName, lat: place.anchorStopLat, lon: place.anchorStopLon });
      }
      setLoaded(true);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [params.id]);

  const suggested = useMemo(() => suggestPlaceIcon({ name, location: selected })?.icon, [name, selected]);
  const icon = manualIcon ?? suggested ?? 'mapPin';
  const quickIcons = buildQuickIcons(icon, suggested);
  const filteredIcons = useMemo(() => filterPlaceIcons(iconQuery, category, s.iconName), [iconQuery, category, s.iconName]);
  const tone = placeIconTone(icon);
  const title = params.id ? s.editPlace : s.newPlace;
  const subview = view === 'icon' || view === 'anchor' || (view === 'location' && !!selected);

  const backToForm = useCallback(() => setView('form'), []);
  useEffect(() => {
    nav.setOptions({ onAndroidBackPress: subview ? backToForm : undefined });
    return () => nav.setOptions({ onAndroidBackPress: undefined });
  }, [backToForm, nav, subview]);

  async function commit(remove = false) {
    if (pending.current || !selected || (!remove && !name.trim())) return;
    pending.current = true;
    setSaving(true);
    setError(false);
    try {
      const fields = {
        name: name.trim(), icon, address: selected.address, lat: selected.lat, lon: selected.lon,
        anchorStopId: anchor?.id, anchorStopName: anchor?.title,
        anchorStopLat: anchor?.lat, anchorStopLon: anchor?.lon,
      };
      const saved = params.id
        ? remove ? await FavoritesService.deletePlace(params.id) : await FavoritesService.updatePlace(params.id, fields)
        : await FavoritesService.addPlace(fields);
      if (saved) nav.goBack();
      else setError(true);
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  function openIcons() {
    setIconQuery('');
    setCategory('all');
    setView('icon');
  }

  function iconTile(value: SavedPlaceIcon, close: boolean) {
    const active = icon === value;
    const label = s.iconName[value] ?? s.iconForFallback;
    const colors = placeIconTone(value);
    return (
      <Pressable key={value} label={label} selected={active} onPress={() => {
        setManualIcon(value);
        if (close) backToForm();
      }} layout={{ width: 68, minHeight: 68, alignItems: 'center', justifyContent: 'center', gap: 4, padding: 4 }}
        style={{
          background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
          cornerRadius: 18,
          cornerCurve: 'continuous',
        }}>
        <Icon name={placeIcon(value)} size={21} color={active ? scheme.onPrimaryContainer : scheme[colors.fg]} />
        <Text fontSize={11} fontWeight={active ? 'bold' : 'medium'}
          color={active ? scheme.onPrimaryContainer : scheme.onSurface} textAlign="center" numberOfLines={1}>
          {label}
        </Text>
      </Pressable>
    );
  }

  const context = name.trim() || selected?.title || s.iconForFallback;
  const heading = view === 'icon' ? s.chooseIcon : view === 'anchor' ? s.anchorTitle : title;
  const subtitle = view === 'location' ? s.chooseTarget : view === 'icon' ? s.iconFor(context)
    : view === 'anchor' ? s.anchorFor(context) : params.id ? s.editHint : s.newHint;

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={heading} subtitle={subtitle} back={subview ? backToForm : undefined}>
        <IconButton grouped icon="close" label={strings.common.close} onPress={nav.goBack} />
      </ScreenHeader>
      <Page horizontal={16} gap={12} bottom={view === 'form' ? 110 + Math.max(insets.bottom, keyboard) : 24}>
        {error && <Text color={scheme.error}>{s.saveFail}</Text>}
        {loaded && (view === 'location' || view === 'anchor') && (
          <PlaceSearch key={view} anchor={view === 'anchor'} near={view === 'anchor' ? selected : origin ?? undefined}
            onSelect={(item) => {
              if (view === 'anchor') setAnchor(item);
              else {
                setSelected(item);
                if (item.kind === 'stop' && !anchor) setAnchor(item);
              }
              backToForm();
            }} />
        )}
        {loaded && view === 'icon' && (
          <>
            <SearchField label={s.searchIcon} value={iconQuery} onChange={setIconQuery} />
            <ScrollView layout={{ height: 44, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
              <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                {PLACE_ICON_CATEGORY_KEYS.map((value) => {
                  const active = category === value;
                  return (
                    <Pressable key={value} label={s.iconCategories[value]} selected={active}
                      onPress={() => setCategory(value)}
                      layout={{ minHeight: 40, justifyContent: 'center', paddingHorizontal: 13 }}
                      style={{
                        background: active ? scheme.primaryContainer : scheme.surfaceContainer,
                        cornerRadius: shape.full,
                      }}>
                      <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                        {s.iconCategories[value]}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollViewContent>
            </ScrollView>
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {filteredIcons.map(({ key }) => iconTile(key, true))}
            </View>
            {!filteredIcons.length && <Text color={scheme.onSurfaceVariant}>{strings.search.noResultsFor(iconQuery.trim())}</Text>}
          </>
        )}
        {loaded && view === 'form' && selected && (
          <>
            <View layout={{ gap: 6 }}>
              <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
                layout={{ paddingHorizontal: 4 }}>{s.previewCaption}</Text>
              <View layout={{ padding: 14, minHeight: 96, justifyContent: 'space-between', gap: 10 }}
                style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
                <PlaceBadge icon={placeIcon(icon)} background={scheme[tone.bg]} color={scheme[tone.fg]} size={40} />
                <View layout={{ gap: 2 }}>
                  <Text fontSize={16} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>
                    {name.trim() || s.iconName[icon]}
                  </Text>
                  <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
                    {formatStopTitle(selected.address || selected.title)}
                  </Text>
                </View>
              </View>
            </View>

            {!params.id && (
              <ScrollView layout={{ height: 44, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
                <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  {PRESET_ICONS.map((presetIcon) => {
                    const label = s.iconName[presetIcon];
                    const active = name.trim() === label && manualIcon === presetIcon;
                    return (
                      <Pressable key={presetIcon} label={s.quickNameA11y(label)} selected={active}
                        onPress={() => {
                          nameInput.current?.setText(label);
                          setName(label);
                          setManualIcon(presetIcon);
                        }}
                        layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 12 }}
                        style={{
                          background: active ? scheme.primaryContainer : scheme.surfaceContainer,
                          cornerRadius: shape.full,
                        }}>
                        <Icon name={placeIcon(presetIcon)} size={15}
                          color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
                        <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
                          color={active ? scheme.onPrimaryContainer : scheme.onSurface}>{label}</Text>
                      </Pressable>
                    );
                  })}
                </ScrollViewContent>
              </ScrollView>
            )}

            <Card gap={12} padding={16}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <Pressable label={s.changeIconA11y(s.iconName[icon] ?? s.iconForFallback)} onPress={openIcons}>
                  <PlaceBadge icon={placeIcon(icon)} background={scheme[tone.bg]} color={scheme[tone.fg]} size={54} />
                </Pressable>
                <View layout={{ flex: 1, gap: 4 }}>
                  <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.nameLabel}</Text>
                  <TextInput ref={nameInput} defaultValue={name} placeholder={s.nameHint}
                    onTextChanged={({ text }) => setName(text)}
                    layout={{ minHeight: 48, paddingHorizontal: 14 }}
                    style={{ background: scheme.surfaceContainerHigh, cornerRadius: 16 }} />
                </View>
              </View>
              <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>
                  {s.chooseIcon}
                </Text>
                <Pressable label={s.allIcons(PLACE_ICON_CATALOG.length)} onPress={openIcons}
                  layout={{ minHeight: 36, justifyContent: 'center', paddingHorizontal: 10 }}>
                  <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.primary}>
                    {s.allIcons(PLACE_ICON_CATALOG.length)}
                  </Text>
                </Pressable>
              </View>
              <ScrollView showsHorizontalScrollIndicator={false} layout={{ height: 70, flexGrow: 0 }}>
                <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, width: quickIcons.length * 76 - 8 }}>
                  {quickIcons.map((value) => iconTile(value, false))}
                </ScrollViewContent>
              </ScrollView>
            </Card>

            <Card gap={12} padding={16}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <PlaceBadge icon={selected.kind === 'stop' ? 'directions-bus' : 'place'}
                  background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} size={40} />
                <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                  <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.addressLabel}</Text>
                  <Text fontSize={14.5} color={scheme.onSurface} fontWeight="bold" numberOfLines={1}>
                    {formatStopTitle(selected.title)}
                  </Text>
                  {selected.address !== selected.title && (
                    <Text fontSize={12} color={scheme.onSurfaceVariant} numberOfLines={1}>
                      {formatStopTitle(selected.address)}
                    </Text>
                  )}
                </View>
                <Pressable label={s.changeBtn} onPress={() => setView('location')}
                  layout={{ minHeight: 40, paddingHorizontal: 12, justifyContent: 'center' }}
                  style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
                  <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.onSecondaryContainer}>
                    {s.changeBtn}
                  </Text>
                </Pressable>
              </View>
              <Divider />
              {anchor ? (
                <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <PlaceBadge icon="departure-board" background={scheme.tertiaryContainer}
                    color={scheme.onTertiaryContainer} size={40} />
                  <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.anchorOptional}</Text>
                    <Text fontSize={14} color={scheme.onSurface} fontWeight="bold" numberOfLines={1}>
                      {formatStopTitle(anchor.title)}
                    </Text>
                  </View>
                  <Pressable label={s.changeBtn} onPress={() => setView('anchor')}
                    layout={{ minHeight: 40, paddingHorizontal: 10, justifyContent: 'center' }}
                    style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                    <Text fontSize={type.labelSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.changeBtn}</Text>
                  </Pressable>
                  <IconButton grouped icon="close" label={s.clearAnchorA11y} onPress={() => setAnchor(undefined)} />
                </View>
              ) : (
                <Action icon="departure-board" title={s.assignAnchor} detail={s.anchorHint}
                  onPress={() => setView('anchor')} />
              )}
            </Card>
          </>
        )}
      </Page>
      {loaded && view === 'form' && (
        <View layout={{ position: 'absolute', left: 0, right: 0, bottom: 0,
          paddingHorizontal: 16, paddingTop: 10, paddingBottom: Math.max(insets.bottom, keyboard, 12), gap: 8 }}
          style={{ background: scheme.surface }}>
          <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: 0.5 }}
            style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
          {removing ? (
            <Card gap={10} padding={14}>
              <Text color={scheme.error}>{s.removeTitle(name)}</Text>
              <View layout={{ flexDirection: 'row', gap: 8 }}>
                <View layout={{ flex: 1 }}>
                  <Button variant="ghost" title={strings.common.cancel} disabled={saving} onPress={() => setRemoving(false)} />
                </View>
                <View layout={{ flex: 1 }}>
                  <Button variant="error" title={s.removeConfirm} disabled={saving} onPress={() => { void commit(true); }} />
                </View>
              </View>
            </Card>
          ) : (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <Pressable label={params.id ? s.saveChanges : s.savePlace}
                disabled={!name.trim() || !selected || saving} onPress={() => { void commit(); }}
                layout={{ flex: 1, minHeight: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}
                style={{
                  background: scheme.primary,
                  cornerRadius: shape.full,
                  opacity: (!name.trim() || !selected || saving) ? 0.45 : 1,
                }}>
                <Icon name="check" size={20} color={scheme.onPrimary} />
                <Text fontSize={15} fontWeight="bold" color={scheme.onPrimary}>
                  {params.id ? s.saveChanges : s.savePlace}
                </Text>
              </Pressable>
              {params.id && (
                <Pressable label={s.removeConfirm} disabled={saving} onPress={() => setRemoving(true)}
                  layout={{ width: 52, height: 52, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: scheme.errorContainer, cornerRadius: shape.full }}>
                  <Icon name="delete" size={20} color={scheme.onErrorContainer} />
                </Pressable>
              )}
            </View>
          )}
        </View>
      )}
    </View>
  );
}
