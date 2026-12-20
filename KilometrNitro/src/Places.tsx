import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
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
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { SearchField } from './Planner';
import { ScreenHeader } from './ConnectionVisuals';

export function Places() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const city = useActiveCityId();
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

  return (
    <View ref={sheet} layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.places.manageTitle} subtitle={s.places.manageSub}>
        <IconButton icon="close" label={s.common.close} onPress={nav.goBack} />
      </ScreenHeader>
    <Page horizontal={16} gap={12}>
      <Button variant="filled" icon="add" title={s.places.addNew} onPress={() => nav.push('Place', {})} />
      {deleteFailed && <Text color={scheme.error}>{s.places.saveFail}</Text>}
      {!places.length && (
        <Card gap={10} padding={20}>
          <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" textAlign="center" color={scheme.onSurface}>{s.places.emptyTitle}</Text>
          <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} textAlign="center" color={scheme.onSurfaceVariant}>{s.places.emptyBody}</Text>
        </Card>
      )}
      {places.map((place) => {
        const tone = placeIconTone(place.icon);
        const confirming = deleting === place.id;
        return (
          <View key={place.id} ref={(view) => {
            if (view) cards.current.set(place.id, view);
            else cards.current.delete(place.id);
          }} layout={{ padding: 16, gap: 12 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.extraLarge }}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Pressable label={s.home.searchToA11y(place.name)} onPress={() => nav.popTo('Planner', {
                selection: { field: 'to', place: { ...place, id: place.placeId, title: place.name, kind: 'place' } },
              })} layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 64 }}>
                <PlaceBadge icon={placeIcon(place.icon)} background={scheme[tone.bg]} color={scheme[tone.fg]} size={46} />
                <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>
                  <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" numberOfLines={2} color={scheme.onSurface}>{place.name}</Text>
                  <Text fontSize={type.bodyMedium.fontSize} numberOfLines={2} color={scheme.onSurfaceVariant}>{place.address}</Text>
                </View>
              </Pressable>
              {places.length > 1 && <PlaceDragHandle label={s.places.reorderA11y(place.name)}
                disabled={reordering || deletePending} getSheet={() => sheet.current} getCard={() => cards.current.get(place.id)}
                onMove={(delta) => reorder(place.id, delta)} />}
            </View>
            {confirming ? (
              <View layout={{ gap: 12 }}>
                <Text fontSize={type.bodyLarge.fontSize} color={scheme.onSurface}>{s.places.removeTitle(place.name)}</Text>
                <View layout={{ flexDirection: 'row', gap: 10 }}>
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
            ) : (
              <>
                <Divider />
                <View layout={{ flexDirection: 'row', gap: 10 }}>
                  <Pressable label={s.places.editA11y(place.name)} onPress={() => nav.push('Place', { id: place.id })}
                    layout={{ flex: 1, minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 10 }}
                    style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
                    <Icon name="edit" size={18} color={scheme.onSurfaceVariant} />
                    <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.places.editAction}</Text>
                  </Pressable>
                  <Pressable label={s.places.removeA11y(place.name)} disabled={deletePending} onPress={() => setDeleting(place.id)}
                    layout={{ flex: 1, minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 10 }}
                    style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
                    <Icon name="delete" size={18} color={scheme.error} />
                    <Text fontSize={type.labelLarge.fontSize} color={scheme.error}>{s.places.removeConfirm}</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        );
      })}
    </Page>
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
        card.setTranslation(0, 0, 0);
        if (recognizer.state === GestureRecognizerState.Ended) onMove(delta);
      }
    };
    return gesture;
  }, []);

  return (
    <Pressable gestureRecognizers={[pan]} label={label} disabled={disabled} onPress={() => onMove()}
      layout={{ width: 44, height: 44, justifyContent: 'center', alignItems: 'center' }}>
      <Icon name="drag-indicator" />
    </Pressable>
  );
}

function PlaceBadge({ icon, background, color, size = 46 }: {
  icon: IconName; background: string; color: string; size?: number;
}) {
  return (
    <View layout={{ width: size, height: size, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
      style={{ background, cornerRadius: Math.round(size * 0.43), maskedCorners: ['topRight', 'bottomLeft'] }}>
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
  return (
    <>
      <SearchField label={anchor ? s.places.searchStop : s.places.queryHint} value={query} onChange={setQuery} autoFocus />
      {!trimmed && items.length > 0 &&
        <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{anchor ? s.places.nearStops : s.places.nearbyStopsTitle}</Text>}
      {!items.length && !loading && (!trimmed || trimmed.length >= 2) && (
        <Card>
          <Text color={scheme.onSurfaceVariant}>{trimmed ? s.search.noResultsFor(trimmed)
            : anchor ? s.places.typeStopAbove : s.places.searchPromptHint}</Text>
        </Card>
      )}
      {items.slice(0, 20).map((item) => (
        <Action key={item.id} icon={item.kind === 'stop' ? 'directions-bus' : 'place'} title={item.title}
          detail={anchor && item.distanceM != null ? s.places.metersAway(Math.round(item.distanceM)) : item.address}
          onPress={() => onSelect(item)} />
      ))}
    </>
  );
}

export function EditPlace() {
  const { params } = useKilometrRoute<'Place'>();
  const nav = useKilometrNavigation();
  const strings = useStrings();
  const s = strings.places;
  const [view, setView] = useState<PlaceView>(params.id ? 'form' : 'location');
  const [name, setName] = useState('');
  const nameInput = useRef<ComponentRef<typeof TextInput>>(null);
  const [manualIcon, setManualIcon] = useState<SavedPlaceIcon>();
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
  const quickNames = selected && !name.trim()
    ? [...new Set([...(selected.kind !== 'address' ? [selected.title.trim()] : []), s.iconName.home, s.iconName.work,
      ...(selected.kind === 'address' ? [s.iconName.university, s.iconName.gym] : [])])].filter(Boolean)
    : [];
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
      }} layout={{ width: 72, minHeight: 76, alignItems: 'center', justifyContent: 'center', gap: 5, padding: 4 }}
        style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.large }}>
        <Icon name={placeIcon(value)} size={22} color={scheme[colors.fg]} />
        <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurface} textAlign="center" numberOfLines={1}>{label}</Text>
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
        <IconButton icon="close" label={strings.common.close} onPress={nav.goBack} />
      </ScreenHeader>
      <Page horizontal={20} gap={14}>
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
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {PLACE_ICON_CATEGORY_KEYS.map((value) => (
                <Pressable key={value} label={s.iconCategories[value]} selected={category === value} onPress={() => setCategory(value)}
                  layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
                  style={{ background: category === value ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
                  <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurface}>{s.iconCategories[value]}</Text>
                </Pressable>
              ))}
            </View>
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {filteredIcons.map(({ key }) => iconTile(key, true))}
            </View>
            {!filteredIcons.length && <Text color={scheme.onSurfaceVariant}>{strings.search.noResultsFor(iconQuery.trim())}</Text>}
          </>
        )}
        {loaded && view === 'form' && selected && (
          <>
            <Card gap={10} padding={16}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                <Pressable label={s.changeIconA11y(s.iconName[icon] ?? s.iconForFallback)} onPress={openIcons}>
                  <PlaceBadge icon={placeIcon(icon)} background={scheme[tone.bg]} color={scheme[tone.fg]} size={64} />
                </Pressable>
                <View layout={{ flex: 1, gap: 6 }}>
                  <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.nameLabel}</Text>
                  <TextInput ref={nameInput} defaultValue={name} placeholder={s.nameHint}
                    onTextChanged={({ text }) => setName(text)}
                    layout={{ minHeight: 48, paddingHorizontal: 14 }}
                    style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }} />
                </View>
              </View>
              {quickNames.length > 0 && <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {quickNames.map((value) => (
                  <Pressable key={value} label={s.quickNameA11y(value)} onPress={() => {
                    nameInput.current?.setText(value);
                    setName(value);
                  }} layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
                    style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
                    <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurface}>{value}</Text>
                  </Pressable>
                ))}
              </View>}
            </Card>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.chooseIcon}</Text>
                {!manualIcon && suggested && <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant}>{s.autoPickedIcon}</Text>}
              </View>
              <Button variant="tonal" title={s.allIcons(PLACE_ICON_CATALOG.length)} onPress={openIcons} />
            </View>
            <ScrollView showsHorizontalScrollIndicator={false} layout={{ height: 76, flexGrow: 0 }}>
              <ScrollViewContent layout={{ flexDirection: 'row', gap: 8, width: quickIcons.length * 80 - 8 }}>
                {quickIcons.map((value) => iconTile(value, false))}
              </ScrollViewContent>
            </ScrollView>
            <Card gap={8}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <PlaceBadge icon={selected.kind === 'stop' ? 'directions-bus' : 'place'}
                  background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
                <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.addressLabel}</Text>
                  <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurface} fontWeight="bold">{selected.title}</Text>
                  {selected.address !== selected.title && <Text fontSize={type.bodySmall.fontSize}
                    color={scheme.onSurfaceVariant}>{selected.address}</Text>}
                </View>
                <Button variant="tonal" title={s.changeBtn} onPress={() => setView('location')} />
              </View>
              <Divider />
              {anchor ? (
                <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <PlaceBadge icon="departure-board" background={scheme.tertiaryContainer} color={scheme.onTertiaryContainer} />
                  <View layout={{ flex: 1, minWidth: 110, gap: 2 }}>
                    <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.anchorOptional}</Text>
                    <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurface} fontWeight="bold">{anchor.title}</Text>
                    <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.anchorHint}</Text>
                  </View>
                  <Button variant="tonal" title={s.changeBtn} onPress={() => setView('anchor')} />
                  <IconButton icon="close" label={s.clearAnchorA11y} onPress={() => setAnchor(undefined)} />
                </View>
              ) : (
                <View layout={{ gap: 2 }}>
                  <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.anchorOptional}</Text>
                  <Action icon="departure-board" title={s.assignAnchor} detail={s.anchorHint}
                    onPress={() => setView('anchor')} />
                </View>
              )}
            </Card>
          </>
        )}
      </Page>
      {loaded && view === 'form' && (
        <View layout={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: Math.max(insets.bottom, keyboard, 12), gap: 8 }}>
          {removing ? (
            <Card gap={8}>
              <Text color={scheme.error}>{s.removeTitle(name)}</Text>
              <View layout={{ flexDirection: 'row', gap: 8 }}>
                <Button variant="ghost" title={strings.common.cancel} disabled={saving} onPress={() => setRemoving(false)} />
                <Button variant="error" title={s.removeConfirm} disabled={saving} onPress={() => { void commit(true); }} />
              </View>
            </Card>
          ) : (
            <>
              <Button variant="filled" icon="check" title={params.id ? s.saveChanges : s.savePlace}
                disabled={!name.trim() || !selected || saving} onPress={() => { void commit(); }} />
              {params.id && <Button variant="ghost" icon="delete" title={s.removeConfirm} disabled={saving}
                onPress={() => setRemoving(true)} />}
            </>
          )}
        </View>
      )}
    </View>
  );
}
