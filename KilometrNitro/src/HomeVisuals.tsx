import { useLayoutEffect, useRef } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { AnimationCurve, Text, View, useSafeAreaInsets, type SharedViewProps, type ViewRef } from 'nitro-ui-renderer';
import { SharedElement } from 'nitro-ui-navigation';
import { describeRequestStop } from '../../src/gtfs/requestStop';
import { getCity, type CityId } from '../../src/cities';
import { normalizePolish } from '../../src/gtfs/geo';
import type { TrackedTrip, TripProgress } from '../../src/services/notifications/types';
import { placeIconTone, suggestPlaceIcon } from '../../src/services/placeIcons';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import type { LegMode, SavedPlace, SmartDestination, Suggestion } from '../../src/types/models';
import { Icon, modeIcons, placeIcon, suggestionIconMeta, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { AnimatedSegment, Reveal } from './Motion';
import { DepartureCountdownPill, RouteLineBadge, useNextDeparture } from './ConnectionVisuals';
import type { DeparturePreview } from './departurePreview';
import { formatStopTitle } from './textFormat';
import {
  PLANNER_CARD_PADDING, PLANNER_DESTINATION_HEIGHT, PLANNER_FIELD_GAP, PLANNER_ORIGIN_HEIGHT,
  PLANNER_TOOLBAR_HEIGHT, plannerCardLayout, plannerCardShape,
} from './plannerLayout';

type Corners = NonNullable<NonNullable<SharedViewProps['style']>['maskedCorners']>;
const TOP_CORNERS: Corners = ['topLeft', 'topRight'];
const BOTTOM_CORNERS: Corners = ['bottomLeft', 'bottomRight'];
const ALL_CORNERS: Corners = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'];

function segmentStyle(first: boolean, last: boolean): SharedViewProps['style'] {
  return {
    background: scheme.surfaceContainer,
    cornerRadius: first || last ? 24 : 6,
    cornerCurve: 'continuous',
    maskedCorners: first && last ? undefined
      : first ? TOP_CORNERS
        : last ? BOTTOM_CORNERS
          : ALL_CORNERS,
  };
}

type PlaceDepartureProps = {
  active: boolean;
  previews: (item: Pick<SmartDestination, 'id' | 'title' | 'lat' | 'lon'>) => DeparturePreview[] | undefined;
};

type RowIconBadge = {
  icon: IconName;
  background: string;
  foreground: string;
};

export function HomeTopBar({ city, onCity, onSettings, onMap, onNews, hasUrgentNews }: {
  city: CityId; onCity: () => void; onSettings: () => void;
  onMap: (sharedId: string) => void; onNews: (sharedId: string) => void; hasUrgentNews: boolean;
}) {
  const s = useStrings();
  return (
    <View layout={{ height: PLANNER_TOOLBAR_HEIGHT, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
      <Pressable label={`${s.city.name(city)}, ${s.city.changeAction}`} onPress={onCity}
        layout={{ flexDirection: 'row', alignItems: 'center', paddingLeft: 7, paddingRight: 13,
          minHeight: 44, gap: 8, flexShrink: 1 }}
        style={{ background: scheme.surfaceContainer, cornerRadius: shape.full, cornerCurve: 'continuous' }}>
        <View layout={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
          <Icon name="location-on" size={16} color={scheme.onPrimaryContainer} />
        </View>
        <Text fontSize={15.5} fontWeight="bold" numberOfLines={1} layout={{ flexShrink: 1 }}
          color={scheme.onSurface}>{s.city.name(city)}</Text>
        <Icon name="expand-more" size={17} color={scheme.onSurfaceVariant} />
      </Pressable>
      <View layout={{ flexDirection: 'row', gap: 6, flexShrink: 0 }}>
        <SharedElement id="planner-map">
          <IconButton grouped icon="map" label={s.home.liveMapA11y} onPress={() => onMap('planner-map')} />
        </SharedElement>
        {getCity(city).features.news && (
          <SharedElement id="planner-notifications">
            <Pressable label={hasUrgentNews ? s.home.newsAlertA11y : s.home.newsA11y}
              onPress={() => onNews('planner-notifications')}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
              style={{ background: hasUrgentNews ? scheme.warningContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
              <Icon name={hasUrgentNews ? 'warning' : 'notifications'}
                color={hasUrgentNews ? scheme.onWarningContainer : scheme.onSurfaceVariant} />
            </Pressable>
          </SharedElement>
        )}
        <IconButton grouped icon="tune" label={s.settings.title} onPress={onSettings} />
      </View>
    </View>
  );
}

export function HomeDownloadStatus({ icon, title, detail, progress }: {
  icon: IconName; title: string; detail?: string; progress: number;
}) {
  const s = useStrings();
  const ratio = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  const percent = Math.round(ratio * 100);
  const track = useRef<ViewRef>(null);
  const fill = useRef<ViewRef>(null);
  const previousRatio = useRef(ratio);
  useLayoutEffect(() => {
    const previous = previousRatio.current;
    previousRatio.current = ratio;
    const view = fill.current;
    if (!view || previous >= ratio || !SystemPreferences.motionEnabled()) return;
    const width = track.current?.getFrame().width;
    if (!width) return;
    view.setTranslation(width * (previous - ratio), 0, 0);
    const animation = view.animate(0.22, AnimationCurve.EaseOut, () => view.setTranslation(0, 0, 0));
    animation.startAnimation();
    return () => {
      animation.stopAnimation(true);
      view.setTranslation(0, 0, 0);
    };
  }, [ratio]);

  return (
    <View layout={{ paddingHorizontal: 12, paddingVertical: 10, gap: 8 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: 16, cornerCurve: 'continuous' }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: scheme.primaryContainer, cornerRadius: 10, cornerCurve: 'continuous' }}>
          <Icon name={icon} size={17} color={scheme.onPrimaryContainer} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={13.5} fontWeight="bold" color={scheme.onSurface}>{title}</Text>
          {detail && <Text fontSize={12} color={scheme.onSurfaceVariant}>{detail}</Text>}
        </View>
        <Text fontSize={13} fontWeight="bold" color={scheme.primary}>{s.home.downloadProgress(percent)}</Text>
      </View>
      <View ref={track} layout={{ height: 6, overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
        <View ref={fill} layout={{ height: 6, width: `${ratio * 100}%` }}
          style={{ background: scheme.primary, cornerRadius: shape.full }} />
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
      <View layout={{ overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', paddingRight: 8 }}>
          <Pressable label={`${s.widgets.trackingTitle}, ${title}, ${details}`} onPress={onOpen}
            layout={{ flex: 1, minWidth: 0, minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 14 }}>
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
          <View layout={{ marginHorizontal: 14, marginBottom: 8, height: 3 }}
            style={{ background: scheme.outlineVariant, cornerRadius: shape.full }}>
            <View layout={{ width: `${fraction * 100}%`, height: '100%' }}
              style={{ background: scheme.primary, cornerRadius: shape.full }} />
          </View>
        )}
      </View>
    </View>
  );
}

export function HomePlanner({ compact = false, origin, originRequestStop, customOrigin, needsOrigin, onSearch, onOrigin, onReset, sharedHeaderId }: {
  compact?: boolean; origin: string; originRequestStop?: boolean; customOrigin: boolean; needsOrigin: boolean;
  onSearch: () => void; onOrigin: () => void; onReset: () => void;
  sharedHeaderId: string;
}) {
  const s = useStrings();
  const stop = describeRequestStop(origin, originRequestStop);
  const title = formatStopTitle(stop.name);
  const originLabel = needsOrigin ? s.home.pickStart : s.home.startFrom(title);
  const layout = compact ? { height: PLANNER_DESTINATION_HEIGHT, flexShrink: 0 } : plannerCardLayout;
  return (
    <View>
      <SharedElement id={sharedHeaderId} layout={layout}>
        <View layout={{ ...layout, padding: compact ? 0 : PLANNER_CARD_PADDING, gap: PLANNER_FIELD_GAP }}
          style={{ ...plannerCardShape, background: scheme.surfaceContainer }}>
          {!compact && <View layout={{ flexDirection: 'row', alignItems: 'center' }}>
            <Pressable label={[needsOrigin ? s.home.pickStart : customOrigin
              ? s.home.startCustomA11y(title) : s.home.startGpsA11y(title), stop.onRequest && s.suggestion.requestStop].filter(Boolean).join(' ')} onPress={onOrigin}
              layout={{ flex: 1, minWidth: 0, height: PLANNER_ORIGIN_HEIGHT, flexDirection: 'row', alignItems: 'center',
                gap: 10, paddingHorizontal: 8, paddingVertical: 6 }}>
              <View layout={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                style={{ background: customOrigin ? scheme.tertiaryContainer : scheme.surfaceContainerHigh,
                  cornerRadius: shape.full }}>
                <Icon name={stop.onRequest ? 'front-hand' : customOrigin ? 'location-on' : 'my-location'} size={16}
                  color={customOrigin ? scheme.onTertiaryContainer : scheme.primary} />
              </View>
              <Text fontSize={14} fontWeight="medium" numberOfLines={1} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>
                {originLabel}
              </Text>
              <Icon name="chevron-right" size={17} color={scheme.onSurfaceVariant} />
            </Pressable>
            {customOrigin && (
              <Pressable label={s.home.resetStartA11y} onPress={onReset}
                layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
                <View layout={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }}
                  style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
                  <Icon name="my-location" size={16} color={scheme.primary} />
                </View>
              </Pressable>
            )}
          </View>}
          <Pressable label={s.home.searchA11y} onPress={onSearch} haptic="light"
            layout={{ height: PLANNER_DESTINATION_HEIGHT, flexDirection: 'row', alignItems: 'center', gap: 12,
              paddingLeft: 15, paddingRight: 12, paddingVertical: 10 }}
            style={{ background: scheme.primary, cornerRadius: 21, cornerCurve: 'continuous' }}>
            <Icon name="search" size={22} color={scheme.onPrimary} />
            <Text fontSize={20} fontWeight="bold" numberOfLines={1} layout={{ flex: 1, minWidth: 0 }}
              color={scheme.onPrimary}>{s.home.searchLabel}</Text>
            <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
              style={{ background: scheme.onPrimary, cornerRadius: shape.full }}>
              <Icon name="arrow-forward" size={20} color={scheme.primary} />
            </View>
          </Pressable>
        </View>
      </SharedElement>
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
  const visible = places.slice(0, HOME_SAVED_PLACE_LIMIT);
  return (
    <View layout={{ gap: 6, marginTop: 4 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 4 }}>
        <Text fontSize={18} fontWeight="bold" layout={{ flex: 1, paddingLeft: 2 }} color={scheme.onSurface}>
          {s.home.savedTitle}
        </Text>
        {places.length > 0 && (
          <>
            <Pressable label={s.home.editSavedA11y} onPress={onManage}
              layout={{ minHeight: 44, justifyContent: 'center' }}>
              <View layout={{ minHeight: 34, paddingHorizontal: 14, justifyContent: 'center' }}
                style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
                <Text fontSize={13} fontWeight="semibold" color={scheme.primary}>{s.home.editCard}</Text>
              </View>
            </Pressable>
            <Pressable label={s.places.addNew} onPress={onAdd}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
              <View layout={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
                <Icon name="add" size={20} color={scheme.onPrimaryContainer} />
              </View>
            </Pressable>
          </>
        )}
      </View>
      <View layout={{ gap: 3 }}>
        {visible.length === 0 ? (
          <DestinationRow
            badge={{ icon: 'add', background: scheme.primaryContainer, foreground: scheme.onPrimaryContainer }}
            title={s.places.addNew}
            first
            last
            onPress={onAdd}
          />
        ) : visible.map((place, index) => {
          const tone = placeIconTone(place.icon);
          return (
            <DestinationRow
              key={place.id}
              badge={{ icon: placeIcon(place.icon), background: scheme[tone.bg], foreground: scheme[tone.fg] }}
              title={place.name}
              subtitle={formatStopTitle(place.address)}
              first={index === 0}
              last={index === visible.length - 1}
              active={departures.active}
              previews={departures.previews({ ...place, title: place.name })}
              onPress={() => onOpen(place)}
            />
          );
        })}
      </View>
    </View>
  );
}

function resolveRecentBadge(
  item: SmartDestination,
  historyMatch: Suggestion | undefined,
  nextMode: LegMode | undefined,
): RowIconBadge {
  if (historyMatch && (historyMatch.savedIcon || historyMatch.category)) {
    const meta = suggestionIconMeta(historyMatch);
    return { icon: meta.icon, background: meta.bg, foreground: meta.fg };
  }
  const byTitle = suggestPlaceIcon({ name: item.title });
  if (byTitle) {
    const tone = placeIconTone(byTitle.icon);
    return { icon: placeIcon(byTitle.icon), background: scheme[tone.bg], foreground: scheme[tone.fg] };
  }
  const norm = normalizePolish(item.title);
  if (/(^|[\s(])(pl\.|plac|rynek)(?=$|[\s),])/.test(norm)) {
    return { icon: 'location-city', background: scheme.tertiaryContainer, foreground: scheme.onTertiaryContainer };
  }
  if (/(^|[\s(])rondo(?=$|[\s),])/.test(norm)) {
    return { icon: 'roundabout-right', background: scheme.secondaryContainer, foreground: scheme.onSecondaryContainer };
  }
  if (/(^|[\s(])(arkady|pasaz)(?=$|[\s),])/.test(norm)) {
    return { icon: 'shopping-bag', background: scheme.primaryContainer, foreground: scheme.onPrimaryContainer };
  }
  if (historyMatch?.kind === 'address' || item.id.startsWith('osm-')) {
    return { icon: 'place', background: scheme.tertiaryContainer, foreground: scheme.onTertiaryContainer };
  }
  if (nextMode && nextMode !== 'walk') {
    if (nextMode === 'tram' || nextMode === 'cable') {
      return { icon: 'tram', background: scheme.primaryContainer, foreground: scheme.onPrimaryContainer };
    }
    if (nextMode === 'train' || nextMode === 'subway') {
      return { icon: modeIcons[nextMode], background: scheme.tertiaryContainer, foreground: scheme.onTertiaryContainer };
    }
    return { icon: 'directions-bus', background: scheme.secondaryContainer, foreground: scheme.onSecondaryContainer };
  }
  if (historyMatch?.kind === 'stop' || item.id.startsWith('stop-')) {
    return { icon: 'departure-board', background: scheme.secondaryContainer, foreground: scheme.onSecondaryContainer };
  }
  return { icon: 'place', background: scheme.tertiaryContainer, foreground: scheme.onTertiaryContainer };
}

function DestinationRow({
  badge,
  resolveBadge,
  iconShape = 'squircle',
  title,
  subtitle,
  previews,
  active = false,
  first,
  last,
  onPress,
}: {
  badge?: RowIconBadge;
  resolveBadge?: (nextMode: LegMode | undefined) => RowIconBadge;
  iconShape?: 'squircle' | 'circle';
  title: string;
  subtitle?: string;
  previews?: DeparturePreview[];
  active?: boolean;
  first: boolean;
  last: boolean;
  onPress: () => void;
}) {
  const s = useStrings();
  const next = useNextDeparture(previews, active && Boolean(previews));
  const duration = next ? s.common.durMin(next.departure.durationMin) : undefined;
  const resolved = badge ?? resolveBadge?.(next?.departure.leg.mode) ?? {
    icon: 'place',
    background: scheme.secondaryContainer,
    foreground: scheme.onSecondaryContainer,
  };
  return (
    <Pressable label={[title, next?.departure.leg.line, next?.label, duration].filter(Boolean).join(', ')} onPress={onPress}
      layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 70, paddingHorizontal: 14, paddingVertical: 12, gap: 12 }}
      style={segmentStyle(first, last)}>
      <View layout={{ width: 42, height: 42, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}
        style={{
          background: resolved.background,
          cornerRadius: iconShape === 'circle' ? shape.full : 15,
          cornerCurve: 'continuous',
        }}>
        <Icon name={resolved.icon} size={20} color={resolved.foreground} />
      </View>
      <View layout={{ flex: 1, minWidth: 0, gap: next ? 6 : 3 }}>
        <Text fontSize={15.5} lineHeight={20} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>{title}</Text>
        {next ? (
          <DepartureCountdownPill
            leg={next.departure.leg}
            label={next.label}
            urgent={next.minutes <= 5}
            compact
          />
        ) : subtitle && (
          <Text fontSize={12.5} lineHeight={17} numberOfLines={1} color={scheme.onSurfaceVariant}>{subtitle}</Text>
        )}
      </View>
      {duration && (
        <Text fontSize={13.5} fontWeight="bold" color={scheme.onSurface}>{duration}</Text>
      )}
      <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
    </Pressable>
  );
}

export function HomeTabs({ saved, count, onChange }: { saved: boolean; count: number; onChange: (saved: boolean) => void }) {
  const s = useStrings();
  return (
    <View layout={{ paddingTop: 6 }}>
      <AnimatedSegment<'recent' | 'saved'>
        value={saved ? 'saved' : 'recent'}
        onChange={(next) => onChange(next === 'saved')}
        compact
        options={[
          { value: 'recent', label: s.home.tabRecent, icon: 'history' },
          { value: 'saved', label: s.home.tabSaved, icon: 'bookmark', badge: count },
        ]}
      />
    </View>
  );
}

export function RecentPlacesList({ items, history = [], onSelect, departures }: {
  items: SmartDestination[];
  history?: readonly Suggestion[];
  onSelect: (item: SmartDestination) => void;
  departures: PlaceDepartureProps;
}) {
  const historyById = new Map(history.map((entry) => [entry.id, entry]));
  const historyByTitle = new Map(history.map((entry) => [normalizePolish(entry.title), entry]));
  return (
    <Reveal y={7}>
      <View layout={{ gap: 3 }}>
        {items.map((item, index) => {
          const match = historyById.get(item.id) ?? historyByTitle.get(normalizePolish(item.title));
          return (
            <DestinationRow
              key={item.id}
              iconShape="circle"
              resolveBadge={(nextMode) => resolveRecentBadge(item, match, nextMode)}
              title={formatStopTitle(item.title)}
              subtitle={formatStopTitle(item.address)}
              first={index === 0}
              last={index === items.length - 1}
              active={departures.active}
              previews={departures.previews(item)}
              onPress={() => onSelect(item)}
            />
          );
        })}
      </View>
    </Reveal>
  );
}
