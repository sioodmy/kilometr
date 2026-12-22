import type { ReactNode } from 'react';
import { ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getCity, type CityId } from '../../src/cities';
import type { TrackedTrip, TripProgress } from '../../src/services/notifications/types';
import { placeIconTone } from '../../src/services/placeIcons';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { SavedPlace, SmartDestination } from '../../src/types/models';
import { Icon, placeIcon, type IconName } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { AnimatedSegment, KineticRail, Reveal } from './Motion';
import { DeparturePill, RouteLineBadge, useNextDeparture } from './ConnectionVisuals';
import type { DeparturePreview } from './departurePreview';
import { formatStopTitle } from './textFormat';

type PlaceDepartureProps = {
  active: boolean;
  previews: (item: Pick<SmartDestination, 'id' | 'title' | 'lat' | 'lon'>) => DeparturePreview[] | undefined;
};

export function HomeTopBar({ city, onCity, onNews, onMap, onSettings, hasUrgentNews = false }: {
  city: CityId;
  onCity: () => void;
  onNews: () => void;
  onMap: () => void;
  onSettings: () => void;
  hasUrgentNews?: boolean;
}) {
  const s = useStrings();
  const hasNews = getCity(city).features.news;
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10,
      minHeight: 52, marginBottom: 4 }}>
      <Pressable label={`${s.city.name(city)}, ${s.city.changeAction}`} onPress={onCity}
        layout={{ flexDirection: 'row', alignItems: 'center', paddingLeft: 8, paddingRight: 12,
          minHeight: 44, gap: 7, flexShrink: 1 }}
        style={{ background: scheme.surfaceContainer, cornerRadius: shape.full, cornerCurve: 'continuous' }}>
        <View layout={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
          <Icon name="location-on" size={16} color={scheme.onPrimaryContainer} />
        </View>
        <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" numberOfLines={1}
          layout={{ flexShrink: 1 }} color={scheme.onSurface}>{s.city.name(city)}</Text>
        <Icon name="expand-more" size={16} color={scheme.onSurfaceVariant} />
      </Pressable>
      <View layout={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 2 }}
        style={{ background: scheme.surfaceContainer, cornerRadius: shape.full, cornerCurve: 'continuous' }}>
        {hasNews && (
          <Pressable label={hasUrgentNews ? s.home.newsAlertA11y : s.home.newsA11y} onPress={onNews}
            layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
            style={{ cornerRadius: shape.full }}>
            <Icon name="notifications" size={20} color={hasUrgentNews ? scheme.warning : scheme.onSurfaceVariant} />
            {hasUrgentNews && (
              <View layout={{ position: 'absolute', top: 10, right: 10, width: 7, height: 7 }}
                style={{ background: scheme.error, cornerRadius: 3.5 }} />
            )}
          </Pressable>
        )}
        <Pressable label={s.home.liveMapA11y} onPress={onMap}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          style={{ cornerRadius: shape.full }}>
          <Icon name="map" size={20} color={scheme.onSurfaceVariant} />
        </Pressable>
        <Pressable label={s.settings.title} onPress={onSettings}
          layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          style={{ cornerRadius: shape.full }}>
          <Icon name="tune" size={20} color={scheme.onSurfaceVariant} />
        </Pressable>
      </View>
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
  );
}

export function HomeDock({ origin, customOrigin, needsOrigin, updating, onSearch, onOrigin, onReset, trackedTrip }: {
  origin: string;
  customOrigin: boolean;
  needsOrigin: boolean;
  updating?: string;
  onSearch: () => void;
  onOrigin: () => void;
  onReset: () => void;
  trackedTrip?: ReactNode;
}) {
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const originLabel = formatStopTitle(origin);
  return (
    <View layout={{ position: 'absolute', left: 0, right: 0, bottom: 0,
      paddingTop: 22, paddingBottom: Math.max(insets.bottom, 12),
      paddingLeft: insets.left + 16, paddingRight: insets.right + 16, gap: 6 }}
      style={{
        background: {
          type: 'linear-gradient',
          colors: ['#00000000', scheme.surface],
          locations: [0, 0.55],
          start: { x: 0.5, y: 0 },
          end: { x: 0.5, y: 1 },
        },
      }}>
      {trackedTrip}
      <View layout={{ overflow: 'hidden', borderWidth: 1 }}
        style={{
          background: scheme.surfaceContainerHigh,
          borderColor: scheme.outline,
          cornerRadius: 28,
          cornerCurve: 'continuous',
          boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 24, color: '#00000066' }],
        }}>
        <Pressable label={updating || s.home.searchA11y} disabled={Boolean(updating)} onPress={onSearch}
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56,
            paddingLeft: 10, paddingRight: 16, paddingVertical: 8 }}>
          <View layout={{ width: 38, height: 38, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
            <Icon name={updating ? 'download' : 'search'} size={21} color={scheme.onPrimaryContainer} />
          </View>
          <Text fontSize={16.5} fontWeight="bold" numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }} color={scheme.onSurface}>{updating || s.home.searchLabel}</Text>
        </Pressable>
        <View layout={{ height: 0.5, marginHorizontal: 14 }}
          style={{ background: scheme.outlineVariant, opacity: 0.38 }} />
        <View layout={{ flexDirection: 'row', alignItems: 'center', paddingRight: customOrigin ? 4 : 12 }}>
          <Pressable label={customOrigin ? s.home.startCustomA11y(originLabel) : s.home.startGpsA11y(originLabel)}
            onPress={onOrigin}
            layout={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 9, minHeight: 44,
              paddingLeft: 16, paddingRight: 8, paddingVertical: 6 }}>
            <Icon name={customOrigin ? 'location-on' : needsOrigin ? 'location-off' : 'my-location'}
              size={16} color={needsOrigin ? scheme.warning : scheme.primary} />
            <Text fontSize={13} fontWeight="medium" numberOfLines={1}
              layout={{ flex: 1 }} color={needsOrigin ? scheme.warning : scheme.onSurfaceVariant}>
              {needsOrigin ? s.home.pickStart : s.home.startFrom(originLabel)}
            </Text>
            {!customOrigin && (
              <Icon name="chevron-right" size={16} color={needsOrigin ? scheme.warning : scheme.onSurfaceVariant} />
            )}
          </Pressable>
          {customOrigin && (
            <Pressable label={s.home.resetStartA11y} onPress={onReset}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
              style={{ cornerRadius: shape.full }}>
              <Icon name="close" size={16} color={scheme.onSurfaceVariant} />
            </Pressable>
          )}
        </View>
        {Boolean(updating) && <KineticRail active height={2.5} />}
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
    <View layout={{ gap: 8, marginTop: 10, marginBottom: 8 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 40 }}>
        <Text fontSize={16} fontWeight="bold" color={scheme.onSurface}>{s.home.savedTitle}</Text>
        <Pressable label={places.length > 0 ? s.home.editSavedA11y : s.places.addNew}
          onPress={places.length > 0 ? onManage : onAdd}
          layout={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 }}>
          <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.primary}>
            {places.length > 0 ? s.home.editCard : s.places.addShort}
          </Text>
        </Pressable>
      </View>
      {places.length === 0 ? (
        <Pressable label={s.places.addNew} onPress={onAdd}
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
          <PlaceTileIcon icon="add" background={scheme.primaryContainer} color={scheme.onPrimaryContainer} />
          <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.places.addNew}</Text>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={17} color={scheme.onSurfaceVariant}>{s.places.emptyBody}</Text>
          </View>
          <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
        </Pressable>
      ) : places.length <= 2 ? (
        <View layout={{ flexDirection: 'row', gap: 10 }}>
          {tiles}
          {places.length === 1 && <PlaceTile onPress={onAdd} />}
        </View>
      ) : (
        <ScrollView layout={{ height: 102, flex: 0 }} showsHorizontalScrollIndicator={false}>
          <ScrollViewContent layout={{ flexDirection: 'row', gap: 10, width: (places.length + 1) * 172 - 10 }}>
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
    <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
      style={{ background, cornerRadius: 13, cornerCurve: 'continuous' }}>
      <Icon name={icon} size={20} color={color} />
    </View>
  );
}

function PlaceTile({ place, fixed, onPress, previews, active = false }: {
  place?: SavedPlace; fixed?: boolean; onPress: () => void; previews?: DeparturePreview[]; active?: boolean;
}) {
  const s = useStrings();
  const title = place?.name ?? s.places.addNew;
  const tone = place ? placeIconTone(place.icon) : { bg: 'secondaryContainer', fg: 'onSecondaryContainer' } as const;
  const subtitle = place ? formatStopTitle(place.address) : '';
  const next = useNextDeparture(previews, active && Boolean(previews));
  return (
    <Pressable label={title} onPress={onPress}
      layout={{ ...(fixed ? { width: 162 } : { flex: 1, minWidth: 0 }), minHeight: 98, justifyContent: 'space-between',
        padding: 13, gap: 10 }}
      style={{ background: place ? scheme.surfaceContainer : scheme.surfaceContainerLow,
        cornerRadius: 24, cornerCurve: 'continuous' }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
        <PlaceTileIcon icon={place ? placeIcon(place.icon) : 'add'} background={scheme[tone.bg]} color={scheme[tone.fg]} />
        {next && <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{s.common.durMin(next.durationMin)}</Text>}
      </View>
      <View layout={{ gap: 2 }}>
        <Text fontSize={15.5} fontWeight="bold" numberOfLines={1}
          color={place ? scheme.onSurface : scheme.onSurfaceVariant}>{title}</Text>
        {place && (previews ? <DeparturePill previews={previews} active={active} compact fallback={
          <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>{subtitle}</Text>
        } /> : <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>{subtitle}</Text>)}
      </View>
    </Pressable>
  );
}

export function HomeTabs({ saved, count, onChange }: { saved: boolean; count: number; onChange: (saved: boolean) => void }) {
  const s = useStrings();
  return (
    <AnimatedSegment<'recent' | 'saved'>
      value={saved ? 'saved' : 'recent'}
      onChange={(next) => onChange(next === 'saved')}
      compact
      options={[
        { value: 'recent', label: s.home.tabRecent, icon: 'history' },
        { value: 'saved', label: s.home.tabSaved, icon: 'map', badge: count },
      ]}
    />
  );
}

export function RecentPlacesList({ items, places, onSelect, departures }: {
  items: SmartDestination[];
  places: SavedPlace[];
  onSelect: (item: SmartDestination) => void;
  departures: PlaceDepartureProps;
}) {
  return (
    <View layout={{ gap: 2 }}>
      {items.map((item, index) => {
        const saved = places.find((place) => place.placeId === item.id);
        const first = index === 0;
        const last = index === items.length - 1;
        const icon = saved ? placeIcon(saved.icon) : 'history';
        const tone = saved ? placeIconTone(saved.icon) : { bg: 'surfaceContainerHigh', fg: 'onSurfaceVariant' } as const;
        const previews = departures.previews(item);
        const title = formatStopTitle(item.title);
        const address = formatStopTitle(item.address);
        return (
          <Reveal key={item.id} index={index} y={10}>
            <Pressable label={title} onPress={() => onSelect(item)}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 62, paddingHorizontal: 14, paddingVertical: 11 }}
              style={{
                background: scheme.surfaceContainerLow,
                cornerRadius: first || last ? 24 : 6,
                cornerCurve: 'continuous',
                maskedCorners: first && last ? undefined
                  : first ? ['topLeft', 'topRight']
                    : last ? ['bottomLeft', 'bottomRight']
                      : ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'],
              }}>
              <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                style={{ background: scheme[tone.bg], cornerRadius: 13, cornerCurve: 'continuous' }}>
                <Icon name={icon} size={18} color={scheme[tone.fg]} />
              </View>
              <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
                <Text fontSize={15} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>{title}</Text>
                {address ? <Text fontSize={12.5} numberOfLines={1} color={scheme.onSurfaceVariant}>{address}</Text> : null}
              </View>
              {previews ? <DeparturePill previews={previews} active={departures.active} compact /> : (
                <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
              )}
            </Pressable>
          </Reveal>
        );
      })}
    </View>
  );
}
