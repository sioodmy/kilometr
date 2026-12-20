import { useLayoutEffect, useRef } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { getCity, type CityId } from '../../src/cities';
import { placeIconTone } from '../../src/services/placeIcons';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { SavedPlace, SmartDestination } from '../../src/types/models';
import { Icon, placeIcon, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { Reveal } from './Motion';
import { DeparturePill } from './ConnectionVisuals';
import type { DeparturePreview } from './departurePreview';

type PlaceDepartureProps = {
  active: boolean;
  previews: (item: Pick<SmartDestination, 'id' | 'title' | 'lat' | 'lon'>) => DeparturePreview[] | undefined;
};

export function HomeTopBar({ city, onCity, onNews, onMap, onSettings }: {
  city: CityId;
  onCity: () => void;
  onNews: () => void;
  onMap: () => void;
  onSettings: () => void;
}) {
  const s = useStrings();
  const hasNews = getCity(city).features.news;
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10,
      minHeight: 54, marginBottom: 2 }}>
      <Pressable label={`${s.city.name(city)}, ${s.city.changeAction}`} onPress={onCity}
        layout={{ flexDirection: 'row', alignItems: 'center', paddingLeft: 7, paddingRight: 13,
          minHeight: 44, borderWidth: 0.5, gap: 8, flexShrink: 1 }}
        style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
        <IconWell icon="place" size={30} iconSize={15} />
        <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" numberOfLines={1}
          layout={{ flexShrink: 1 }} color={scheme.onSurface}>{s.city.name(city)}</Text>
        <Icon name="expand-more" size={16} />
      </Pressable>
      <View layout={{ flexDirection: 'row', gap: 3 }}>
        {hasNews && <IconButton icon="notifications" label={s.home.newsA11y} onPress={onNews}
          corners={['topLeft', 'bottomLeft']} />}
        <IconButton icon="map" label={s.home.liveMapA11y} onPress={onMap}
          corners={hasNews ? [] : ['topLeft', 'bottomLeft']} />
        <IconButton icon="tune" label={s.settings.title} onPress={onSettings}
          corners={['topRight', 'bottomRight']} />
      </View>
    </View>
  );
}

export function HomeDock({ origin, customOrigin, needsOrigin, updating, onSearch, onOrigin, onReset }: {
  origin: string;
  customOrigin: boolean;
  needsOrigin: boolean;
  updating?: string;
  onSearch: () => void;
  onOrigin: () => void;
  onReset: () => void;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  return (
    <View layout={{ paddingTop: 14, paddingBottom: Math.max(insets.bottom, 14),
      paddingLeft: insets.left + 16, paddingRight: insets.right + 16, gap: 10, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant,
        cornerRadius: shape.extraLarge, maskedCorners: ['topLeft', 'topRight'] }}>
      <Pressable label={updating || s.home.searchA11y} disabled={Boolean(updating)} onPress={onSearch}
        layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56,
          paddingLeft: 9, paddingRight: 16, paddingVertical: 8, borderWidth: 1.5 }}
        style={{ background: scheme.surfaceContainerHigh, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
        <IconWell icon={updating ? 'download' : 'search'} size={38} iconSize={23} />
        <Text fontSize={type.bodyLarge.fontSize} fontWeight="bold" numberOfLines={1}
          layout={{ flex: 1, minWidth: 0 }} color={scheme.onSurface}>{updating || s.home.searchLabel}</Text>
      </Pressable>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Pressable label={customOrigin ? s.home.startCustomA11y(origin) : s.home.startGpsA11y(origin)} onPress={onOrigin}
          layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 46,
            paddingLeft: 8, paddingRight: 14, paddingVertical: 6, borderWidth: 1.5 }}
          style={{ background: needsOrigin ? scheme.warningContainer : scheme.surfaceContainerLow, cornerRadius: shape.full,
            borderColor: needsOrigin ? scheme.warning : scheme.outlineVariant }}>
          <IconWell icon={customOrigin ? 'location-on' : needsOrigin ? 'location-off' : 'my-location'}
            size={28} iconSize={15} neutral={!customOrigin} />
          <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" numberOfLines={1}
            layout={{ flex: 1 }} color={needsOrigin ? scheme.onWarningContainer : scheme.onSurfaceVariant}>
            {needsOrigin ? s.home.pickStart : s.home.startFrom(origin)}
          </Text>
          <Icon name="chevron-right" size={16} color={needsOrigin ? scheme.onWarningContainer : scheme.onSurfaceVariant} />
        </Pressable>
        {customOrigin && <IconButton icon="close" label={s.home.resetStartA11y} onPress={onReset} />}
      </View>
    </View>
  );
}

export function SavedPlacesStrip({ places, onOpen, onAdd, onManage, departures }: {
  places: SavedPlace[];
  onOpen: (place: SavedPlace) => void;
  onAdd: () => void;
  onManage: () => void;
  departures: PlaceDepartureProps;
}) {
  const s = useStrings();
  const tiles = places.map((place) => (
    <PlaceTile key={place.id} place={place} onPress={() => onOpen(place)} fixed={places.length > 2}
      active={departures.active} previews={departures.previews({ ...place, title: place.name })} />
  ));
  return (
    <View layout={{ gap: 8, marginTop: 12, marginBottom: 10 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44 }}>
        <Text fontSize={18} fontWeight="bold" color={scheme.onSurface}>{s.home.savedTitle}</Text>
        {places.length > 0 && <Pressable label={s.home.editSavedA11y} onPress={onManage}
          layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}>
          <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={scheme.primary}>{s.home.editCard}</Text>
        </Pressable>}
      </View>
      {places.length === 0 ? (
        <Pressable label={s.places.addNew} onPress={onAdd}
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge, borderColor: scheme.outlineVariant }}>
          <PlaceTileIcon icon="add" background={scheme.primaryContainer} color={scheme.onPrimaryContainer} />
          <View layout={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.places.addNew}</Text>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.places.emptyBody}</Text>
          </View>
          <View layout={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Icon name="chevron-right" size={18} />
          </View>
        </Pressable>
      ) : places.length <= 2 ? (
        <View layout={{ flexDirection: 'row', gap: 10 }}>
          {tiles}
          {places.length === 1 && <PlaceTile onPress={onAdd} />}
        </View>
      ) : (
        <ScrollView layout={{ height: 138, flex: 0 }} showsHorizontalScrollIndicator={false}>
          <ScrollViewContent layout={{ flexDirection: 'row', gap: 10, width: (places.length + 1) * 182 - 10 }}>
            {tiles}
            <PlaceTile onPress={onAdd} fixed />
          </ScrollViewContent>
        </ScrollView>
      )}
    </View>
  );
}

function PlaceTileIcon({ icon, background, color }: { icon: IconName; background: string; color: string }) {
  return (
    <View layout={{ width: 46, height: 46, alignItems: 'center', justifyContent: 'center' }}
      style={{ background, cornerRadius: 16 }}>
      <Icon name={icon} size={22} color={color} />
    </View>
  );
}

function PlaceTile({ place, fixed, onPress, previews, active = false }: {
  place?: SavedPlace; fixed?: boolean; onPress: () => void; previews?: DeparturePreview[]; active?: boolean;
}) {
  const s = useStrings();
  const title = place?.name ?? s.places.addNew;
  const tone = place ? placeIconTone(place.icon) : { bg: 'secondaryContainer', fg: 'onSecondaryContainer' } as const;
  return (
    <Pressable label={title} onPress={onPress}
      layout={{ ...(fixed ? { width: 172 } : { flex: 1, minWidth: 0 }), height: 138, justifyContent: 'space-between',
        padding: 15, borderWidth: place ? 0.5 : 1.5 }}
      style={{ background: place ? scheme.surfaceContainer : scheme.surfaceContainerLow,
        borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <PlaceTileIcon icon={place ? placeIcon(place.icon) : 'add'} background={scheme[tone.bg]} color={scheme[tone.fg]} />
      <View layout={{ gap: 7 }}>
        <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" numberOfLines={1}
          color={place ? scheme.onSurface : scheme.onSurfaceVariant}>{title}</Text>
        <View layout={{ height: 30, justifyContent: 'center' }}>
          {place && (previews ? <DeparturePill previews={previews} active={active} fallback={
            <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{place.address}</Text>
          } /> : <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{place.address}</Text>)}
        </View>
      </View>
    </Pressable>
  );
}

export function HomeTabs({ saved, count, onChange }: { saved: boolean; count: number; onChange: (saved: boolean) => void }) {
  const s = useStrings();
  const indicator = useRef<ViewRef>(null);
  const previous = useRef(saved);
  useLayoutEffect(() => {
    const changed = previous.current !== saved;
    previous.current = saved;
    const view = indicator.current;
    if (!changed || !view || !SystemPreferences.motionEnabled()) return;
    const distance = view.getFrame().width + 4;
    view.setTranslation(saved ? -distance : distance, 0, 0);
    const animator = view.animateSpring(0.32, 0.85, () => view.setTranslation(0, 0, 0));
    animator.startAnimation();
    return () => animator.stopAnimation(true);
  }, [saved]);
  return (
    <View layout={{ flexDirection: 'row', padding: 5, gap: 4, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
      <View layout={{ position: 'absolute', top: 5, bottom: 5, left: 5, right: 5, gap: 4,
        flexDirection: saved ? 'row-reverse' : 'row' }}>
        <View ref={indicator} layout={{ flex: 1 }} style={{ background: scheme.primaryContainer, cornerRadius: shape.full }} />
        <View layout={{ flex: 1 }} />
      </View>
      {[false, true].map((value) => {
        const selected = value === saved;
        const title = value ? s.home.tabSaved : s.home.tabRecent;
        const color = selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
        return (
          <Pressable key={title} label={title} selected={selected} onPress={() => onChange(value)}
            layout={{ flex: 1, minHeight: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 8 }}
            style={{ cornerRadius: shape.full }}>
            <Icon name={value ? 'map' : 'history'} size={17} color={color} />
            <Text fontSize={type.labelLarge.fontSize} fontWeight={selected ? 'bold' : 'semibold'} numberOfLines={1} layout={{ flexShrink: 1 }}
              color={color}>{title}</Text>
            {value && count > 0 &&
              <View layout={{ minWidth: 22, height: 22, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 }}
                style={{ background: selected ? scheme.surfaceContainerLow : scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                <Text fontSize={type.labelSmall.fontSize} color={selected ? scheme.onSurface : scheme.onSurfaceVariant}>{String(count)}</Text>
              </View>}
          </Pressable>
        );
      })}
    </View>
  );
}

export function RecentPlacesList({ items, places, onSelect, departures }: {
  items: SmartDestination[];
  places: SavedPlace[];
  onSelect: (item: SmartDestination) => void;
  departures: PlaceDepartureProps;
}) {
  return (
    <View layout={{ gap: 3 }}>
      {items.map((item, index) => {
        const saved = places.find((place) => place.placeId === item.id);
        const first = index === 0;
        const last = index === items.length - 1;
        const icon = saved ? placeIcon(saved.icon) : 'history';
        const tone = saved ? placeIconTone(saved.icon) : { bg: 'secondaryContainer', fg: 'onSecondaryContainer' } as const;
        const previews = departures.previews(item);
        return (
          <Reveal key={item.id} index={index} y={12}>
            <Pressable label={item.title} onPress={() => onSelect(item)}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 13, minHeight: 76, paddingHorizontal: 14, paddingVertical: 14,
                borderWidth: 0.5 }}
              style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant,
                cornerRadius: first || last ? shape.extraLarge : 8,
                maskedCorners: first && last ? undefined
                  : first ? ['topLeft', 'topRight']
                    : last ? ['bottomLeft', 'bottomRight']
                      : ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] }}>
              <View layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: scheme[tone.bg], cornerRadius: shape.full }}>
                <Icon name={icon} size={20} color={scheme[tone.fg]} />
              </View>
              <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{item.title}</Text>
                <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>{item.address}</Text>
              </View>
              {previews ? <DeparturePill previews={previews} active={departures.active} /> : (
                <View layout={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.full }}>
                  <Icon name="chevron-right" size={17} color={scheme.onSurfaceVariant} />
                </View>
              )}
            </Pressable>
          </Reveal>
        );
      })}
    </View>
  );
}

function IconWell({ icon, size, iconSize, neutral = false }: { icon: IconName; size: number; iconSize: number; neutral?: boolean }) {
  return (
    <View layout={{ width: size, height: size, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}
      style={{ background: neutral ? scheme.surfaceContainerHigh : scheme.primaryContainer, cornerRadius: shape.full }}>
      <Icon name={icon} size={iconSize} color={neutral ? scheme.primary : scheme.onPrimaryContainer} />
    </View>
  );
}
