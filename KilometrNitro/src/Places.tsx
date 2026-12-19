import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { FavoritesService } from '../../src/services/api';
import { useActiveCityId } from '../../src/services/cityStore';
import { PLACE_ICON_CATALOG, PLACE_ICON_CATEGORY_KEYS, type PlaceIconCategory } from '../../src/services/placeIcons';
import type { SavedPlace, SavedPlaceIcon, Suggestion } from '../../src/types/models';
import { scheme } from '../../src/theme/scheme';
import { Action, IconButton, Page, Pressable } from './layout';
import { placeIcon } from './icons';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { LocationPicker, SearchField } from './Planner';

export function Places() {
  const s = useStrings();
  const nav = useKilometrNavigation();
  const city = useActiveCityId();
  const [places, setPlaces] = useState<SavedPlace[]>([]);
  useEffect(() => {
    const refresh = () => { void FavoritesService.list().then(setPlaces).catch(() => undefined); };
    refresh();
    return nav.addListener('focus', refresh);
  }, [nav, city]);
  return (
    <Page>
      {!places.length && <Text color={scheme.onSurfaceVariant}>{s.places.emptyTitle}</Text>}
      {places.map((place) => (
        <Action key={place.id} icon={placeIcon(place.icon)} title={place.name} detail={place.address}
          onPress={() => nav.push('Place', { id: place.id })} />
      ))}
      <Action icon="add" title={s.places.addNew} onPress={() => nav.push('Place', {})} />
    </Page>
  );
}

export function EditPlace() {
  const { params } = useKilometrRoute<'Place'>();
  const nav = useKilometrNavigation();
  const s = useStrings();
  const cityId = useActiveCityId();
  const [name, setName] = useState('');
  const [icon, setIcon] = useState<SavedPlaceIcon>('mapPin');
  const [category, setCategory] = useState<PlaceIconCategory>('frequent');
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
        setCategory(PLACE_ICON_CATALOG.find(({ key }) => key === place.icon)?.category ?? 'all');
        setSelected({ ...place, title: place.name, kind: 'place' });
        setLoaded(true);
      } else {
        setError(true);
      }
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

  return (
    <Page>
      {error && <Text color={scheme.error}>{s.home.saveFailBody}</Text>}
      {loaded && (
        <>
          <SearchField label={s.places.nameLabel} value={name} onChange={setName} />
          <LocationPicker label={s.search.defaultPlaceholder(s.city.name(cityId))} cityId={cityId}
            selected={selected} scope="nitro-saved-place" onSelect={setSelected} />
          <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {PLACE_ICON_CATEGORY_KEYS.map((value) => {
              const label = s.places.iconCategories[value];
              return (
                <Pressable key={value} label={label} selected={value === category} onPress={() => setCategory(value)}
                  layout={{ justifyContent: 'center', minHeight: 44, paddingHorizontal: 12 }}
                  style={{ background: value === category ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: 16 }}>
                  <Text color={value === category ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
                </Pressable>
              );
            })}
          </View>
          <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {PLACE_ICON_CATALOG.filter((item) => category === 'all' || item.category === category).map(({ key: value }) => (
              <IconButton key={value} icon={placeIcon(value)}
                label={s.places.iconName[value as keyof typeof s.places.iconName] ?? s.places.nameLabel}
                selected={value === icon} onPress={() => setIcon(value)} />
            ))}
          </View>
          {selected && name.trim() && <Action title={s.places.savePlace} selected onPress={() => { if (!saving) void save(); }} />}
          {params.id && !removing && <Action title={s.places.removeA11y(name)} onPress={() => setRemoving(true)} />}
          {params.id && removing && (
            <>
              <Text color={scheme.onSurface}>{s.places.removeTitle(name)}</Text>
              <Action title={s.places.removeConfirm} onPress={() => {
                if (params.id) void FavoritesService.deletePlace(params.id).then(() => nav.goBack()).catch(() => setError(true));
              }} />
              <Action title={s.common.cancel} onPress={() => setRemoving(false)} />
            </>
          )}
        </>
      )}
    </Page>
  );
}
