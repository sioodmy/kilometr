import { useLayoutEffect, useRef, type Ref } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { AnimationCurve, ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets, type SharedViewProps, type ViewRef } from 'nitro-ui-renderer';
import { SharedElement } from 'nitro-ui-navigation';
import { describeRequestStop } from '../../src/gtfs/requestStop';
import { getCity, type CityId } from '../../src/cities';
import { normalizePolish, secondsToTimeString } from '../../src/gtfs/geo';
import type { StopDepartureItem } from '../../src/services/liveMapBoard';
import type { TrackedTrip, TripProgress } from '../../src/services/notifications/types';
import { placeIconTone, suggestPlaceIcon } from '../../src/services/placeIcons';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import type { LegMode, SavedPlace, SmartDestination, Suggestion } from '../../src/types/models';
import { CityIcon } from './CityIcon';
import { Icon, modeIcons, placeIcon, suggestionIconMeta, type IconName } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { AnimatedSegment, Reveal } from './Motion';
import { DepartureCountdownPill, RouteLineBadge, useNextDeparture } from './ConnectionVisuals';
import type { DeparturePreview } from './departurePreview';
import { formatStopTitle } from './textFormat';
import { PLANNER_TOOLBAR_HEIGHT } from './plannerLayout';

const FLOATING_CHROME_SHADOW = { offsetX: 0, offsetY: 6, blurRadius: 18, color: '#00000055' } as const;

export type HomeTab = 'recent' | 'saved' | 'departures';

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

export function HomeTopBar({ city, onCity, onSettings, onNews, hasUrgentNews }: {
  city: CityId; onCity: () => void; onSettings: () => void;
  onNews: (sharedId: string) => void; hasUrgentNews: boolean;
}) {
  const s = useStrings();
  return (
    <View layout={{ height: PLANNER_TOOLBAR_HEIGHT, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
      <View style={{ background: scheme.surfaceContainer, cornerRadius: shape.full, cornerCurve: 'continuous', boxShadow: [FLOATING_CHROME_SHADOW] }}>
        <Pressable label={`${s.city.name(city)}, ${s.city.changeAction}`} onPress={onCity}
          layout={{ flexDirection: 'row', alignItems: 'center', paddingLeft: 7, paddingRight: 12,
            minHeight: 44, gap: 8, flexShrink: 1 }}
          style={{ cornerRadius: shape.full }}>
          <View layout={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
            <CityIcon cityId={city} color={scheme.onPrimaryContainer} size={19} />
          </View>
          <Text fontSize={15} fontWeight="bold" numberOfLines={1} layout={{ flexShrink: 1 }}
            color={scheme.onSurface}>{s.city.name(city)}</Text>
          <Icon name="expand-more" size={17} color={scheme.onSurfaceVariant} />
        </Pressable>
      </View>
      <View layout={{ flexDirection: 'row', gap: 6, flexShrink: 0 }}>
        {getCity(city).features.news && (
          <SharedElement id="planner-notifications">
            <View style={{ background: scheme.surfaceContainer, cornerRadius: shape.full, boxShadow: [FLOATING_CHROME_SHADOW] }}>
              <Pressable label={hasUrgentNews ? s.home.newsAlertA11y : s.home.newsA11y}
                onPress={() => onNews('planner-notifications')}
                layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                style={{ cornerRadius: shape.full }}>
                <Icon name="notifications" color={scheme.onSurface} />
                {hasUrgentNews && (
                  <View layout={{ position: 'absolute', top: 10, right: 10, width: 8, height: 8, borderWidth: 1.5 }}
                    style={{ background: scheme.warning, borderColor: scheme.surfaceContainer, cornerRadius: 4 }} />
                )}
              </Pressable>
            </View>
          </SharedElement>
        )}
        <View style={{ background: scheme.surfaceContainer, cornerRadius: shape.full, boxShadow: [FLOATING_CHROME_SHADOW] }}>
          <IconButton grouped icon="tune" label={s.settings.title} onPress={onSettings} />
        </View>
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

export function HomePlanner({
  origin,
  originRequestStop,
  customOrigin,
  needsOrigin,
  timeLabel,
  customTime,
  onSearch,
  onOrigin,
  onReset,
  onTime,
  sharedHeaderId,
  ctaRef,
}: {
  origin: string;
  originRequestStop?: boolean;
  customOrigin: boolean;
  needsOrigin: boolean;
  timeLabel: string;
  customTime: boolean;
  onSearch: () => void;
  onOrigin: () => void;
  onReset: () => void;
  onTime: () => void;
  sharedHeaderId: string;
  ctaRef?: Ref<ViewRef>;
}) {
  const s = useStrings();
  const stop = describeRequestStop(origin, originRequestStop);
  const title = formatStopTitle(stop.name);
  const originText = needsOrigin ? s.home.pickStart : title;
  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 34 }}>
        <Pressable
          label={[
            needsOrigin
              ? s.home.pickStart
              : customOrigin
                ? s.home.startCustomA11y(title)
                : s.home.startGpsA11y(title),
            stop.onRequest && s.suggestion.requestStop,
          ].filter(Boolean).join(' ')}
          onPress={onOrigin}
          layout={{ flex: 1, minWidth: 0, minHeight: 38, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 4 }}
        >
          {/* Pusty okrąg odpowiada znacznikowi startu w SearchSheet. */}
          <View
            layout={{ width: 10, height: 10, borderWidth: 2, flexShrink: 0 }}
            style={{ borderColor: customOrigin ? scheme.tertiary : scheme.primary, cornerRadius: 5 }}
          />
          <Text fontSize={13.5} fontWeight="semibold" numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }}
            color={scheme.onSurface}>
            {originText}
          </Text>
          <Icon name="chevron-right" size={16} color={scheme.onSurfaceVariant} />
        </Pressable>
        {customOrigin && (
          <Pressable label={s.home.resetStartA11y} onPress={onReset}
            layout={{ width: 44, height: 40, alignItems: 'center', justifyContent: 'center' }}>
            <View layout={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}
              style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
              <Icon name="close" size={16} color={scheme.onSurfaceVariant} />
            </View>
          </Pressable>
        )}
      </View>
      <View ref={ctaRef}>
        <SharedElement id={sharedHeaderId} layout={{ height: 56, flexShrink: 0 }}>
          <View
            layout={{ height: 56, flexDirection: 'row', alignItems: 'center', paddingLeft: 14, paddingRight: 8, gap: 6 }}
            style={{ background: scheme.primaryContainer, cornerRadius: 19, cornerCurve: 'continuous' }}
          >
            <Pressable label={s.home.searchA11y} onPress={onSearch} haptic="light"
              layout={{ flex: 1, minWidth: 0, height: 56, flexDirection: 'row', alignItems: 'center', gap: 11 }}>
              <Icon name="search" size={21} color={scheme.onPrimaryContainer} />
              <Text fontSize={17.5} fontWeight="bold" numberOfLines={1} layout={{ flex: 1, minWidth: 0 }}
                color={scheme.onPrimaryContainer}>
                {s.home.searchLabel}
              </Text>
            </Pressable>
            <Pressable label={s.timeSheet.title} haptic="selection" onPress={onTime}
              layout={{ height: 40, paddingLeft: 11, paddingRight: 8, flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}
              style={{
                background: customTime ? scheme.primary : scheme.onPrimary,
                cornerRadius: 13,
                cornerCurve: 'continuous',
              }}>
              <Text fontSize={12.5} fontWeight="bold"
                color={customTime ? scheme.onPrimary : scheme.onPrimaryContainer}>
                {timeLabel}
              </Text>
              <Icon name="expand-more" size={15} color={customTime ? scheme.onPrimary : scheme.onPrimaryContainer} />
            </Pressable>
          </View>
        </SharedElement>
      </View>
    </View>
  );
}

const HOME_SAVED_PLACE_LIMIT = 3;

export function SavedPlacesStrip({ places, onOpen, onAdd, onManage }: {
  places: SavedPlace[];
  onOpen: (place: SavedPlace) => void;
  onAdd: () => void;
  onManage: () => void;
}) {
  const s = useStrings();
  if (places.length === 0) {
    return (
      <Pressable label={s.places.addNew} onPress={onAdd} haptic="light"
        layout={{
          height: 44,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 7,
          paddingHorizontal: 14,
          borderWidth: 0.75,
        }}
        style={{
          background: scheme.surfaceContainerLow,
          borderColor: scheme.outlineVariant,
          cornerRadius: 15,
          cornerCurve: 'continuous',
        }}>
        <Icon name="add" size={18} color={scheme.onSurfaceVariant} />
        <Text fontSize={13.5} fontWeight="semibold" color={scheme.onSurfaceVariant}>
          {s.places.addNew}
        </Text>
      </Pressable>
    );
  }
  if (places.length <= 2) {
    return (
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
        {places.map((place) => {
          const tone = placeIconTone(place.icon);
          return (
            <Pressable key={place.id} label={s.home.searchToA11y(place.name)} onPress={() => onOpen(place)}
              layout={{
                flex: 1,
                minWidth: 0,
                height: 44,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                paddingHorizontal: 10,
              }}
              style={{ background: scheme.surfaceContainer, cornerRadius: 15, cornerCurve: 'continuous' }}>
              <Icon name={placeIcon(place.icon)} size={16} color={scheme[tone.fg]} />
              <Text fontSize={13} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>
                {place.name}
              </Text>
            </Pressable>
          );
        })}
        <Pressable label={s.places.addNew} onPress={onAdd}
          layout={{
            flex: 1,
            minWidth: 0,
            height: 44,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 5,
            paddingHorizontal: 10,
            borderWidth: 0.75,
          }}
          style={{
            background: scheme.surfaceContainerLow,
            borderColor: scheme.outlineVariant,
            cornerRadius: 15,
            cornerCurve: 'continuous',
          }}>
          <Icon name="add" size={16} color={scheme.onSurfaceVariant} />
          <Text fontSize={13} fontWeight="semibold" numberOfLines={1} color={scheme.onSurfaceVariant}>
            {s.home.addPlaceShort}
          </Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
      <ScrollView layout={{ flex: 1, minWidth: 0, height: 44, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
        <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
          {places.slice(0, HOME_SAVED_PLACE_LIMIT + 3).map((place) => {
            const tone = placeIconTone(place.icon);
            return (
              <Pressable key={place.id} label={s.home.searchToA11y(place.name)} onPress={() => onOpen(place)}
                layout={{
                  height: 44,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  paddingHorizontal: 12,
                }}
                style={{ background: scheme.surfaceContainer, cornerRadius: 15, cornerCurve: 'continuous' }}>
                <Icon name={placeIcon(place.icon)} size={16} color={scheme[tone.fg]} />
                <Text fontSize={13} fontWeight="semibold" numberOfLines={1} color={scheme.onSurface}>
                  {place.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      <Pressable label={s.home.editSavedA11y} onPress={onManage}
        layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        style={{ background: scheme.surfaceContainerLow, cornerRadius: 15, cornerCurve: 'continuous' }}>
        <Icon name="tune" size={18} color={scheme.onSurfaceVariant} />
      </Pressable>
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

export function HomeTabs({ tab, count, onChange }: { tab: HomeTab; count: number; onChange: (tab: HomeTab) => void }) {
  const s = useStrings();
  return (
    <View layout={{ paddingTop: 2 }}>
      <AnimatedSegment<HomeTab>
        value={tab}
        onChange={onChange}
        tone="surface"
        compact
        options={[
          { value: 'recent', label: s.home.tabRecentShort },
          { value: 'saved', label: s.home.tabSavedShort, badge: count },
          { value: 'departures', label: s.home.tabDeparturesShort },
        ]}
      />
    </View>
  );
}

export function HomeDeparturesList({ items, stopName, nowSec, onSelect }: {
  items: StopDepartureItem[];
  stopName: string;
  nowSec: number;
  onSelect: (item: StopDepartureItem) => void;
}) {
  const s = useStrings();
  const visible = items.slice(0, 6);
  const labelStop = formatStopTitle(stopName);
  return (
    <Reveal y={7}>
      <View layout={{ gap: 3 }}>
        {visible.map((item, index) => {
          const minutes = Math.max(0, Math.round((item.expectedSec - nowSec) / 60));
          const urgent = minutes <= 5;
          const timeStr = minutes <= 0 ? s.common.departNow : s.common.departIn(minutes);
          const clock = secondsToTimeString(item.expectedSec);
          const delayMin = item.delayMin != null && item.delayMin > 0 ? Math.round(item.delayMin) : null;
          const meta = [labelStop, clock, delayMin != null ? `+${delayMin}'` : undefined].filter(Boolean).join(' · ');
          const status = item.live
            ? delayMin != null
              ? s.liveMap.delayLate(delayMin)
              : item.delayMin != null && item.delayMin < 0
                ? s.liveMap.delayEarly(-Math.round(item.delayMin))
                : s.liveMap.delayOnTime
            : s.liveMap.scheduledOnly;
          const statusColor = !item.live
            ? scheme.onSurfaceVariant
            : delayMin != null
              ? scheme.warning
              : item.delayMin != null && item.delayMin < 0
                ? scheme.primary
                : scheme.success;
          return (
            <Pressable
              key={`${item.tripId}-${item.expectedSec}`}
              label={`${item.line} ${formatStopTitle(item.headsign)}, ${timeStr}, ${meta}`}
              onPress={() => onSelect(item)}
              layout={{ flexDirection: 'row', alignItems: 'center', minHeight: 62, paddingHorizontal: 13, paddingVertical: 10, gap: 11 }}
              style={segmentStyle(index === 0, index === visible.length - 1)}
            >
              <RouteLineBadge leg={{ mode: item.mode, line: item.line }} compact />
              <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text fontSize={14.5} lineHeight={19} fontWeight="bold" numberOfLines={1} color={scheme.onSurface}>
                  {formatStopTitle(item.headsign)}
                </Text>
                <Text fontSize={12} lineHeight={16} numberOfLines={1}
                  color={delayMin != null ? scheme.warning : scheme.onSurfaceVariant}>
                  {meta}
                </Text>
              </View>
              <View layout={{ alignItems: 'flex-end', gap: 2, flexShrink: 0 }}>
                <Text fontSize={14} fontWeight="bold" color={urgent ? scheme.primary : scheme.onSurface}>
                  {timeStr}
                </Text>
                <Text fontSize={11.5} color={statusColor}>
                  {status}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </Reveal>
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
