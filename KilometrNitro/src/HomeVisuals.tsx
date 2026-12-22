import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getCity, type CityId } from '../../src/cities';
import type { TrackedTrip, TripProgress } from '../../src/services/notifications/types';
import { placeIconTone } from '../../src/services/placeIcons';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import type { SavedPlace, SmartDestination } from '../../src/types/models';
import { Icon, placeIcon, type IconName } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { KineticRail, Reveal } from './Motion';
import { RouteLineBadge, useNextDeparture } from './ConnectionVisuals';
import type { DeparturePreview } from './departurePreview';
import { formatStopTitle } from './textFormat';

type PlaceDepartureProps = {
  active: boolean;
  previews: (item: Pick<SmartDestination, 'id' | 'title' | 'lat' | 'lon'>) => DeparturePreview[] | undefined;
};

export function HomeTopBar({ city, onCity, onSettings }: {
  city: CityId; onCity: () => void; onSettings: () => void;
}) {
  const s = useStrings();
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
      <Pressable label={`${s.city.name(city)}, ${s.city.changeAction}`} onPress={onCity}
        layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, minHeight: 44, gap: 7, flexShrink: 1 }}>
        <Icon name="location-on" size={18} color={scheme.primary} />
        <Text fontSize={15} fontWeight="bold" numberOfLines={1} layout={{ flexShrink: 1 }}
          color={scheme.onSurface}>{s.city.name(city)}</Text>
        <Icon name="expand-more" size={16} color={scheme.onSurfaceVariant} />
      </Pressable>
      <Pressable label={s.settings.title} onPress={onSettings}
        layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
        <Icon name="tune" size={20} color={scheme.onSurfaceVariant} />
      </Pressable>
    </View>
  );
}

export function HomeShortcuts({ city, onMap, onNews, hasUrgentNews }: {
  city: CityId; onMap: () => void; onNews: () => void; hasUrgentNews: boolean;
}) {
  const s = useStrings();
  const items = [
    { icon: 'map' as const, title: s.liveMap.title, label: s.home.liveMapA11y, onPress: onMap, urgent: false },
    ...(getCity(city).features.news ? [{
      icon: 'notifications' as const, title: s.news.title,
      label: hasUrgentNews ? s.home.newsAlertA11y : s.home.newsA11y, onPress: onNews, urgent: hasUrgentNews,
    }] : []),
  ];
  return (
    <View layout={{ flexDirection: 'row', gap: 6 }}>
      {items.map(({ icon, title, label, onPress, urgent }) => {
        const color = urgent ? scheme.onWarningContainer : scheme.onSurface;
        return (
          <Pressable key={icon} label={label} onPress={onPress}
            layout={{ flex: 1, minWidth: 0, minHeight: 48, flexDirection: 'row', alignItems: 'center',
              paddingHorizontal: 10, paddingVertical: 6, gap: 7 }}
            style={{ background: urgent ? scheme.warningContainer : scheme.surfaceContainer, cornerRadius: shape.large }}>
            <Icon name={urgent ? 'warning' : icon} size={19} color={urgent ? color : scheme.primary} />
            <Text fontSize={13.5} fontWeight="semibold" layout={{ flex: 1, minWidth: 0 }} color={color}>{title}</Text>
            <Icon name="chevron-right" size={16} color={urgent ? color : scheme.onSurfaceVariant} />
          </Pressable>
        );
      })}
    </View>
  );
}

export function HomeTrackedTrip({ trip, progress, onOpen, onProtection }: {
  trip: TrackedTrip;
  progress: TripProgress | null;
  onOpen: () => void;
  onProtection?: () => void;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const title = formatStopTitle(trip.toTitle);
  const next = progress?.phase === 'riding' && progress.nextStop
    ? s.liveMap.nextStop(formatStopTitle(progress.nextStop))
    : undefined;
  const arrival = progress?.arriveAt ?? trip.connection.arriveAt;
  const details = next ?? `${s.routeDetails.arrival} ${arrival}`;
  const leg = progress?.leg?.mode !== 'walk' && progress?.leg?.line ? progress.leg
    : progress?.line && progress.lineMode !== 'walk' ? { mode: progress.lineMode, line: progress.line } : undefined;
  const fraction = progress ? Math.max(0, Math.min(1, progress.progress)) : 0;
  return (
    <View layout={{ position: 'absolute', bottom: 0, left: 0, right: 0, paddingTop: 6,
      paddingLeft: insets.left + 16, paddingRight: insets.right + 16, paddingBottom: Math.max(insets.bottom, 12) }}
      style={{ background: scheme.surface }}>
      <View layout={{ overflow: 'hidden' }} style={{ background: scheme.surfaceContainer, cornerRadius: 20 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', paddingRight: 6 }}>
          <Pressable label={`${s.widgets.trackingTitle}, ${title}, ${details}`} onPress={onOpen}
            layout={{ flex: 1, minWidth: 0, minHeight: 62, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12 }}>
            {leg ? <RouteLineBadge leg={leg} compact /> : <Icon name="near-me" size={20} color={scheme.primary} />}
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={15} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{title}</Text>
              <Text fontSize={12} numberOfLines={1} color={scheme.onSurfaceVariant}>{details}</Text>
            </View>
            <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
          </Pressable>
          {onProtection && (
            <Pressable label={s.transferGuard.title} onPress={onProtection}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
              style={{ background: scheme.secondaryContainer, cornerRadius: shape.full }}>
              <Icon name="shield" size={19} color={scheme.onSecondaryContainer} />
            </Pressable>
          )}
        </View>
        {progress && (
          <View layout={{ marginHorizontal: 12, marginBottom: 6, height: 2.5 }}
            style={{ background: scheme.outlineVariant, cornerRadius: shape.full }}>
            <View layout={{ width: `${fraction * 100}%`, height: '100%' }}
              style={{ background: scheme.primary, cornerRadius: shape.full }} />
          </View>
        )}
      </View>
    </View>
  );
}

export function HomePlanner({ origin, customOrigin, needsOrigin, updating, onSearch, onOrigin, onReset }: {
  origin: string; customOrigin: boolean; needsOrigin: boolean; updating?: string;
  onSearch: () => void; onOrigin: () => void; onReset: () => void;
}) {
  const s = useStrings();
  const title = formatStopTitle(origin);
  const originLabel = needsOrigin ? s.home.pickStart : s.home.startFrom(title);
  return (
    <View layout={{ overflow: 'hidden', borderWidth: 1 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outline,
        cornerRadius: shape.extraLarge, cornerCurve: 'continuous' }}>
      <View layout={{ paddingHorizontal: 6, paddingTop: 4 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center' }}>
          <Pressable label={needsOrigin ? s.home.pickStart : customOrigin
            ? s.home.startCustomA11y(title) : s.home.startGpsA11y(title)} onPress={onOrigin}
            layout={{ flex: 1, minWidth: 0, minHeight: 46, flexDirection: 'row', alignItems: 'center',
              gap: 10, paddingHorizontal: 11, paddingVertical: 6 }}>
            <View layout={{ width: 26, alignItems: 'center' }}>
              <Icon name={customOrigin ? 'location-on' : 'my-location'} size={17} color={scheme.primary} />
            </View>
            <Text fontSize={13.5} numberOfLines={1} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>
              {originLabel}
            </Text>
            <Icon name="chevron-right" size={17} color={scheme.onSurfaceVariant} />
          </Pressable>
          {customOrigin && <Pressable label={s.home.resetStartA11y} onPress={onReset}
            layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="my-location" size={17} color={scheme.primary} />
          </Pressable>}
        </View>
        <Pressable label={s.home.searchA11y} onPress={onSearch}
          layout={{ minHeight: 61, flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 6,
            paddingHorizontal: 11, paddingVertical: 8 }}
          style={{ background: scheme.primaryContainer, cornerRadius: 22 }}>
          <View layout={{ width: 26, alignItems: 'center' }}>
            <Icon name="search" size={22} color={scheme.onPrimaryContainer} />
          </View>
          <Text fontSize={20} fontWeight="bold" layout={{ flex: 1, minWidth: 0 }}
            color={scheme.onPrimaryContainer}>{s.home.searchLabel}</Text>
          <Icon name="arrow-forward" size={20} color={scheme.onPrimaryContainer} />
        </Pressable>
      </View>
      {updating && (
        <>
          <Text fontSize={12} numberOfLines={2} layout={{ paddingHorizontal: 13, paddingBottom: 8 }}
            color={scheme.onSurfaceVariant}>{updating}</Text>
          <KineticRail active height={2.5} />
        </>
      )}
    </View>
  );
}

export const HOME_SAVED_PLACE_LIMIT = 3;

export function SavedPlacesStrip({ places, onOpen, onAdd, onManage, departures }: {
  places: SavedPlace[];
  onOpen: (place: SavedPlace) => void;
  onAdd: () => void;
  onManage: () => void;
  departures: PlaceDepartureProps;
}) {
  const s = useStrings();
  return (
    <View layout={{ gap: 3, marginTop: 3 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 44 }}>
        <Text fontSize={17} fontWeight="bold" layout={{ flex: 1 }} color={scheme.onSurface}>{s.home.savedTitle}</Text>
        {places.length > 0 && (
          <>
            <Pressable label={s.home.editSavedA11y} onPress={onManage}
              layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 9 }}>
              <Text fontSize={13} fontWeight="semibold" color={scheme.primary}>{s.home.editCard}</Text>
            </Pressable>
            <Pressable label={s.places.addNew} onPress={onAdd}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
              <Icon name="add" size={22} color={scheme.primary} />
            </Pressable>
          </>
        )}
      </View>
      <View layout={{ gap: 1, overflow: 'hidden' }}
        style={{ background: scheme.surface, cornerRadius: shape.large }}>
        {places.length === 0 ? (
          <DestinationRow icon="add" title={s.places.addNew} onPress={onAdd} />
        ) : places.slice(0, HOME_SAVED_PLACE_LIMIT).map((place) => {
          const tone = placeIconTone(place.icon);
          return <DestinationRow key={place.id} icon={placeIcon(place.icon)} title={place.name}
            tone={{ background: scheme[tone.bg], foreground: scheme[tone.fg] }}
            subtitle={formatStopTitle(place.address)} onPress={() => onOpen(place)}
            active={departures.active} previews={departures.previews({ ...place, title: place.name })} />;
        })}
      </View>
    </View>
  );
}

function DestinationRow({ icon, tone, title, subtitle, previews, active = false, onPress }: {
  icon: IconName; title: string; subtitle?: string; previews?: DeparturePreview[];
  tone?: { background: string; foreground: string }; active?: boolean; onPress: () => void;
}) {
  const s = useStrings();
  const next = useNextDeparture(previews, active && Boolean(previews));
  const duration = next ? s.common.durMin(next.departure.durationMin) : undefined;
  return (
    <Pressable label={[title, next?.departure.leg.line, next?.label, duration].filter(Boolean).join(', ')} onPress={onPress}
      layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 58, paddingHorizontal: 11, paddingVertical: 7, gap: 9 }}
      style={{ background: scheme.surfaceContainerLow }}>
      <View layout={{ width: 36, height: 36, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: tone?.background ?? scheme.secondaryContainer, cornerRadius: shape.medium }}>
        <Icon name={icon} size={18} color={tone?.foreground ?? scheme.onSecondaryContainer} />
      </View>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text fontSize={15} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{title}</Text>
        {next ? (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
            <RouteLineBadge compact leg={next.departure.leg} />
            <Text fontSize={12} fontWeight="semibold" numberOfLines={1} layout={{ flexShrink: 1 }}
              color={next.minutes <= 5 ? scheme.primary : scheme.onSurfaceVariant}>{next.label}</Text>
          </View>
        ) : subtitle && <Text fontSize={12} numberOfLines={1} color={scheme.onSurfaceVariant}>{subtitle}</Text>}
      </View>
      {duration && <Text fontSize={13} fontWeight="bold" color={scheme.onSurface}>{duration}</Text>}
      <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
    </Pressable>
  );
}

export function HomeTabs({ saved, count, onChange }: { saved: boolean; count: number; onChange: (saved: boolean) => void }) {
  const s = useStrings();
  const tabs = [{ saved: false, title: s.home.tabRecent }, { saved: true, title: s.home.tabSaved }];
  return (
    <View layout={{ flexDirection: 'row', gap: 8, paddingTop: 5 }}>
      {tabs.map((tab) => {
        const selected = tab.saved === saved;
        const title = tab.saved && count ? `${tab.title} (${count})` : tab.title;
        return (
          <Pressable key={tab.title} label={title} selected={selected} haptic="selection" onPress={() => onChange(tab.saved)}
            layout={{ flex: 1, minHeight: 44, paddingHorizontal: 6, paddingBottom: 3, alignItems: 'center', justifyContent: 'center' }}>
            <Text fontSize={13.5} textAlign="center" fontWeight={selected ? 'bold' : 'medium'}
              color={selected ? scheme.primary : scheme.onSurfaceVariant}>{title}</Text>
            <View layout={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2 }}
              style={{ background: selected ? scheme.primary : scheme.outlineVariant, cornerRadius: 1 }} />
          </Pressable>
        );
      })}
    </View>
  );
}

export function RecentPlacesList({ items, onSelect, departures }: {
  items: SmartDestination[];
  onSelect: (item: SmartDestination) => void;
  departures: PlaceDepartureProps;
}) {
  return (
    <Reveal y={7}>
      <View layout={{ gap: 1, overflow: 'hidden' }} style={{ background: scheme.surface, cornerRadius: shape.large }}>
        {items.map((item) => (
          <DestinationRow key={item.id} icon="history" title={formatStopTitle(item.title)}
            subtitle={formatStopTitle(item.address)} active={departures.active} previews={departures.previews(item)}
            onPress={() => onSelect(item)} />
        ))}
      </View>
    </Reveal>
  );
}
