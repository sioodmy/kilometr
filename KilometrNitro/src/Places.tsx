import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { FavoritesService } from '../../src/services/api';
import { useActiveCityId } from '../../src/services/cityStore';
import { PLACE_ICON_CATALOG, PLACE_ICON_CATEGORY_KEYS, placeIconTone, type PlaceIconCategory } from '../../src/services/placeIcons';
import type { SavedPlace, SavedPlaceIcon, Suggestion } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, Divider } from './Controls';
import { Icon, placeIcon, type IconName } from './icons';
import { IconButton, Page, Pressable } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { LocationPicker, SearchField } from './Planner';
import { ScreenHeader } from './ConnectionVisuals';

export function Places() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const city = useActiveCityId();
  const [places, setPlaces] = useState<SavedPlace[]>([]);
  const [deleting, setDeleting] = useState<string>();

  useEffect(() => {
    const refresh = () => { void FavoritesService.list().then(setPlaces).catch(() => undefined); };
    refresh();
    return nav.addListener('focus', refresh);
  }, [nav, city]);

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.places.manageTitle} back={nav.goBack} />
    <Page horizontal={16} gap={12}>
      <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{s.places.manageSub}</Text>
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
          <View key={place.id} layout={{ padding: 16, gap: 12 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.extraLarge }}>
            <Pressable label={s.home.searchToA11y(place.name)} onPress={() => nav.push('Place', { id: place.id })}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 64 }}>
              <PlaceBadge icon={placeIcon(place.icon)} background={scheme[tone.bg]} color={scheme[tone.fg]} size={46} />
              <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>
                <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" color={scheme.onSurface}>{place.name}</Text>
                <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{place.address}</Text>
              </View>
            </Pressable>
            {confirming ? (
              <View layout={{ gap: 12 }}>
                <Text fontSize={type.bodyLarge.fontSize} color={scheme.onSurface}>{s.places.removeTitle(place.name)}</Text>
                <View layout={{ flexDirection: 'row', gap: 10 }}>
                  <View layout={{ flex: 1 }}>
                    <Button variant="ghost" title={s.common.cancel} onPress={() => setDeleting(undefined)} />
                  </View>
                  <View layout={{ flex: 1 }}>
                    <Button variant="error" title={s.places.removeConfirm} onPress={() => {
                      setDeleting(undefined);
                      void FavoritesService.deletePlace(place.id).then(() => setPlaces((items) => items.filter((item) => item.id !== place.id))).catch(() => undefined);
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
                  <Pressable label={s.places.removeA11y(place.name)} onPress={() => setDeleting(place.id)}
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
      <Button variant="filled" icon="add" title={s.places.addNew} onPress={() => nav.push('Place', {})} />
    </Page>
    </View>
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

export function EditPlace() {
  const { params } = useKilometrRoute<'Place'>();
  const nav = useKilometrNavigation();
  const strings = useStrings();
  const s = strings.places;
  const cityId = useActiveCityId();
  const [name, setName] = useState('');
  const [icon, setIcon] = useState<SavedPlaceIcon>('mapPin');
  const [category, setCategory] = useState<PlaceIconCategory>('all');
  const [selected, setSelected] = useState<Suggestion>();
  const [loaded, setLoaded] = useState(!params.id);
  const [error, setError] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!params.id) return;
    let active = true;
    void FavoritesService.list().then((items) => {
      if (!active) return;
      const place = items.find((item) => item.id === params.id);
      if (place) {
        setName(place.name);
        setIcon(place.icon);
        setSelected({ ...place, title: place.name, kind: 'place' });
        setLoaded(true);
      } else setError(true);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [params.id]);

  async function save() {
    if (!selected || !name.trim()) return;
    setSaving(true);
    setError(false);
    try {
      const fields = { name: name.trim(), icon, address: selected.address, lat: selected.lat, lon: selected.lon };
      if (params.id) await FavoritesService.updatePlace(params.id, fields);
      else await FavoritesService.addPlace(fields);
      nav.goBack();
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  const tone = placeIconTone(icon);
  const title = params.id ? s.editPlace : s.newPlace;
  const subtitle = params.id ? s.editHint : s.newHint;

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={title} back={nav.goBack} />
      <Page horizontal={16} gap={16}>
        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{subtitle}</Text>
        {error && <Text color={scheme.error}>{strings.home.saveFailBody}</Text>}
        {loaded && (
          <>
            <View layout={{ padding: 16, gap: 14, borderWidth: 0.5 }}
              style={{ background: scheme.surfaceContainerHigh, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                <PlaceBadge icon={placeIcon(icon)} background={scheme[tone.bg]} color={scheme[tone.fg]} size={64} />
                <View layout={{ flex: 1, minWidth: 0, gap: 6 }}>
                  <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.nameLabel}</Text>
                  <SearchField label={s.nameHint} value={name} onChange={setName} />
                </View>
              </View>
              <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{s.addressLabel}</Text>
              <LocationPicker label={s.queryHint} cityId={cityId} selected={selected} scope="nitro-saved-place" onSelect={setSelected} />
            </View>

            <View layout={{ gap: 10 }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurface}>{s.chooseIcon}</Text>
              <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {PLACE_ICON_CATEGORY_KEYS.map((value) => {
                  const label = s.iconCategories[value];
                  const active = value === category;
                  return (
                    <Pressable key={value} label={label} selected={active} onPress={() => setCategory(value)}
                      layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
                      style={{ background: active ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
                      <Text fontSize={type.labelMedium.fontSize} fontWeight={active ? 'bold' : 'medium'}
                        color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
                    </Pressable>
                  );
                })}
              </View>
              <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {PLACE_ICON_CATALOG.filter((item) => category === 'all' || item.category === category).map(({ key: value }) => {
                  const active = value === icon;
                  const iconTone = placeIconTone(value);
                  return (
                    <IconButton key={value} icon={placeIcon(value)}
                      label={s.iconName[value as keyof typeof s.iconName] ?? s.nameLabel}
                      selected={active} onPress={() => setIcon(value)} />
                  );
                })}
              </View>
            </View>

            {selected && name.trim() && (
              <Button variant="filled" icon="check" title={params.id ? s.saveChanges : s.savePlace}
                disabled={saving} onPress={() => { void save(); }} />
            )}
            {params.id && !removing && (
              <Button variant="error" icon="delete" title={s.removeConfirm} onPress={() => setRemoving(true)} />
            )}
            {params.id && removing && (
              <Card gap={10}>
                <Text fontSize={type.bodyLarge.fontSize} color={scheme.onSurface}>{s.removeTitle(name)}</Text>
                <View layout={{ flexDirection: 'row', gap: 8 }}>
                  <View layout={{ flex: 1 }}>
                    <Button variant="outlined" title={strings.common.cancel} onPress={() => setRemoving(false)} />
                  </View>
                  <View layout={{ flex: 1 }}>
                    <Button variant="error" title={s.removeConfirm} onPress={() => {
                      if (params.id) void FavoritesService.deletePlace(params.id).then(() => nav.goBack()).catch(() => setError(true));
                    }} />
                  </View>
                </View>
              </Card>
            )}
          </>
        )}
      </Page>
    </View>
  );
}
