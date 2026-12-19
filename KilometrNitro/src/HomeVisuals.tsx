import { ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getCity, type CityId } from '../../src/cities';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { SavedPlace } from '../../src/types/models';
import { Icon, placeIcon, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';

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
      minHeight: 54, marginBottom: 8 }}>
      <Pressable label={`${s.city.name(city)}, ${s.city.changeAction}`} onPress={onCity}
        layout={{ flexDirection: 'row', alignItems: 'center', paddingLeft: 7, paddingRight: 13,
          minHeight: 44, borderWidth: 0.5, gap: 8, flexShrink: 1 }}
        style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
        <IconWell icon="location-on" size={30} iconSize={15} />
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
        <Icon name="arrow-forward" size={20} />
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

export function SavedPlacesStrip({ places, onOpen, onAdd, onManage }: {
  places: SavedPlace[];
  onOpen: (place: SavedPlace) => void;
  onAdd: () => void;
  onManage: () => void;
}) {
  const s = useStrings();
  return (
    <View layout={{ gap: 8, marginTop: 8 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.home.savedTitle}</Text>
        <IconButton icon="edit" label={s.places.manageTitle} onPress={onManage} />
      </View>
      <ScrollView layout={{ height: 82, flex: 0 }} showsHorizontalScrollIndicator={false}>
        <ScrollViewContent layout={{ flexDirection: 'row', gap: 9, width: (places.length + 1) * 89 - 9 }}>
          {places.map((place) => <PlaceTile key={place.id} title={place.name} icon={placeIcon(place.icon)} onPress={() => onOpen(place)} />)}
          <PlaceTile title={s.places.addNew} icon="add" onPress={onAdd} />
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

function PlaceTile({ title, icon, onPress }: { title: string; icon: IconName; onPress: () => void }) {
  return (
    <Pressable label={title} onPress={onPress}
      layout={{ width: 80, height: 80, alignItems: 'center', justifyContent: 'center', gap: 5, padding: 5, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
      <IconWell icon={icon} size={38} iconSize={20} />
      <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" numberOfLines={1}
        textAlign="center" color={scheme.onSurface}>{title}</Text>
    </Pressable>
  );
}

export function HomeTabs({ saved, count, onChange }: { saved: boolean; count: number; onChange: (saved: boolean) => void }) {
  const s = useStrings();
  return (
    <View layout={{ flexDirection: 'row', padding: 4, gap: 4, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
      {[false, true].map((value) => {
        const selected = value === saved;
        const title = value ? s.home.tabSaved : s.home.tabRecent;
        const color = selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant;
        return (
          <Pressable key={title} label={title} selected={selected} onPress={() => onChange(value)}
            layout={{ flex: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 4 }}
            style={{ background: selected ? scheme.primaryContainer : undefined, cornerRadius: shape.full }}>
            <Icon name={value ? 'map' : 'history'} size={17} color={color} />
            <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" numberOfLines={1} layout={{ flexShrink: 1 }}
              color={color}>{title}</Text>
            {value && count > 0 && <Text fontSize={type.labelSmall.fontSize} color={color}>{String(count)}</Text>}
          </Pressable>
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
