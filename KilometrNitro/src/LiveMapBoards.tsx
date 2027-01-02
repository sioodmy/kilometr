import type { ReactNode } from 'react';
import { ScrollView, ScrollViewContent, Text, View } from 'nitro-ui-renderer';
import { secondsToTimeString } from '../../src/gtfs/geo';
import type { LiveMapStopItem } from '../../src/map/liveVehiclesMapDocument';
import type { MatchedStopDisruption } from '../../src/services/disruptionMatching';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import type { StopDepartureItem, VehicleStopEta } from '../../src/services/liveMapBoard';
import type { LiveVehicleStanding } from '../../src/services/liveVehicleStatus';
import type { TrackedVehicle } from '../../src/services/liveTracker';
import type { MpkNewsItem } from '../../src/services/mpkNews';
import { resolveRailStrokeColor } from '../../src/theme/colorContrast';
import { shape, type } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { RouteLineBadge } from './ConnectionVisuals';
import { Button } from './Controls';
import { Icon, modeIcons } from './icons';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { useEntrance } from './Motion';
import { formatStopTitle } from './textFormat';

export function useVehicleStatusLabel() {
  const { liveMap: s } = useStrings();
  return (delay: number | null, standing?: LiveVehicleStanding) => {
    if (standing?.kind === 'depot') {
      if (standing.phase === 'pull_in') {
        return { text: s.vehicleStandingDepotPullIn, color: scheme.onSurfaceVariant };
      }
      if (standing.phase === 'waiting' && standing.minutesToDeparture != null) {
        return {
          text: s.vehicleStandingDepotWait(standing.minutesToDeparture),
          color: scheme.onSurfaceVariant,
        };
      }
      return { text: s.vehicleStandingDepot, color: scheme.onSurfaceVariant };
    }
    if (standing?.kind === 'terminus_waiting') {
      if (delay !== null && delay >= 2 && (standing.minutesToDeparture ?? 0) <= 0) {
        return { text: s.vehicleStandingTerminusLate(delay), color: scheme.warning };
      }
      return {
        text: s.vehicleStandingTerminusWait(standing.minutesToDeparture ?? 0),
        color: scheme.onSurfaceVariant,
      };
    }
    if (standing?.kind === 'terminus_arrived') {
      if (delay !== null && delay >= 2) {
        return { text: s.vehicleStandingTerminusLate(delay), color: scheme.warning };
      }
      return { text: s.vehicleStandingTerminus, color: scheme.onSurfaceVariant };
    }
    if (delay === null) return { text: s.delayUnknown, color: scheme.onSurfaceVariant };
    if (delay > 0) return { text: s.delayLate(delay), color: scheme.warning };
    if (delay < 0) return { text: s.delayEarly(-delay), color: scheme.primary };
    return { text: s.delayOnTime, color: scheme.success };
  };
}

function useDelayStatus() {
  const { liveMap: s, routeDetails } = useStrings();
  const vehicleStatus = useVehicleStatusLabel();
  return (
    delay: number | null,
    scheduled = false,
    typicalDelayMin?: number,
    standing?: LiveVehicleStanding,
    estimated = false,
  ) => {
    if (scheduled) {
      if (estimated && delay !== null && delay !== 0) {
        return {
          text: delay > 0 ? routeDetails.estimatedLate(delay) : routeDetails.estimatedEarly(-delay),
          color: scheme.warning,
        };
      }
      if (typicalDelayMin != null && typicalDelayMin >= 3) {
        return {
          text: s.scheduledTypicalDelay(typicalDelayMin),
          color: typicalDelayMin >= 5 ? scheme.warning : scheme.onSurfaceVariant,
        };
      }
      return { text: s.scheduledOnly, color: scheme.onSurfaceVariant };
    }
    return vehicleStatus(delay, standing);
  };
}

const stopRowHeight = 58;
const vehicleRowHeight = 46;

/**
 * Zwraca wysokość listy jako pełną wielokrotność wysokości wiersza,
 * dzięki czemu ostatni widoczny przystanek nigdy nie jest ucięty w połowie.
 */
export function liveBoardListHeight(count: number, vehicle: boolean, expanded: boolean, windowHeight: number) {
  if (count <= 0) return 0;
  const rowH = vehicle ? vehicleRowHeight : stopRowHeight;
  const maxExpanded = Math.round(Math.min(windowHeight * 0.44, 380));
  const maxVisibleRows = expanded
    ? Math.max(4, Math.floor(maxExpanded / rowH))
    : 4;
  return Math.min(count, maxVisibleRows) * rowH;
}

export function liveStopTitle(stop: LiveMapStopItem) {
  return stop.code && !stop.name.includes(stop.code) ? `${stop.name} ${stop.code}` : stop.name;
}

function RowDivider() {
  return <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: 0.5 }}
    style={{ background: scheme.outlineVariant, opacity: 0.45 }} />;
}

function SheetIconAction({ icon, label, onPress }: {
  icon: 'expand-more' | 'expand-less' | 'close';
  label: string;
  onPress: () => void;
}) {
  return (
    <View style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
      <IconButton grouped icon={icon} label={label} onPress={onPress} />
    </View>
  );
}

type BoardSize = {
  expanded: boolean;
  onToggle: () => void;
  windowHeight: number;
  bottomInset: number;
};

function stopActionText(action: string, news: ReturnType<typeof useStrings>['news']): string {
  switch (action) {
    case 'omitted': return news.stopActionOmitted;
    case 'relocated': return news.stopActionRelocated;
    case 'temporary': return news.stopActionTemporary;
    case 'board_opposite': return news.stopActionOpposite;
    case 'restored': return news.detail.stopRestored;
    case 'transfer': return news.detail.transferAtLabel;
    default: return news.stopActionOmitted;
  }
}

function Board({ title, badge, subtitle, color, distance, notice, rows, empty, onClose, actions, section, size }: {
  title: string;
  badge: ReactNode;
  subtitle: string;
  color?: string;
  distance?: number;
  notice?: ReactNode;
  rows: ReactNode[];
  empty: string;
  onClose: () => void;
  actions?: ReactNode;
  section?: string;
  size: BoardSize;
}) {
  const { liveMap: s } = useStrings();
  const entrance = useEntrance(0, 14);
  const height = liveBoardListHeight(rows.length, !!section, size.expanded, size.windowHeight);
  const canExpand = rows.length > 4;
  return (
    <View ref={entrance} layout={{ paddingHorizontal: 16, paddingBottom: Math.max(size.bottomInset, 14) + 4, gap: 10 }}
      style={{
        background: scheme.surfaceContainerLow,
        cornerRadius: 28,
        cornerCurve: 'continuous',
        maskedCorners: ['topLeft', 'topRight'],
        boxShadow: [{ offsetX: 0, offsetY: -6, blurRadius: 22, color: '#00000055' }],
      }}>
      <Pressable label={s.toggleSheetA11y} selected={size.expanded} onPress={size.onToggle}
        layout={{ height: 26, marginTop: 4, marginBottom: -4, alignItems: 'center', justifyContent: 'center' }}>
        <View layout={{ width: 36, height: 4 }} style={{ background: scheme.outline, opacity: 0.45, cornerRadius: shape.full }} />
      </Pressable>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        {badge}
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={type.titleMedium.fontSize} color={scheme.onSurface} fontWeight="bold" numberOfLines={1}>{title}</Text>
          <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' }}>
            <Text fontSize={type.bodySmall.fontSize} fontWeight={color ? 'bold' : 'regular'}
              color={color ?? scheme.onSurfaceVariant} numberOfLines={1}>{subtitle}</Text>
            {distance !== undefined && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
              {' · '}{s.distanceAway(distance)}
            </Text>}
          </View>
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {canExpand && <SheetIconAction icon={size.expanded ? 'expand-more' : 'expand-less'}
            label={s.toggleSheetA11y} onPress={size.onToggle} />}
          <SheetIconAction icon="close" label={s.closeSheetA11y} onPress={onClose} />
        </View>
      </View>
      {notice}
      {rows.length ? (
        <View layout={{ gap: 6 }}>
          {section && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 4 }}>
              <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{section}</Text>
              <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                {String(rows.length)}
              </Text>
            </View>
          )}
          <View layout={{ overflow: 'hidden', paddingHorizontal: 12, paddingVertical: 4 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 20, cornerCurve: 'continuous' }}>
            <ScrollView showsVerticalScrollIndicator={false} layout={{ height, flexGrow: 0 }}>
              <ScrollViewContent>{rows}</ScrollViewContent>
            </ScrollView>
          </View>
        </View>
      ) : (
        <View layout={{ paddingHorizontal: 14, paddingVertical: 12 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: 18, cornerCurve: 'continuous' }}>
          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{empty}</Text>
        </View>
      )}
      {actions && <View layout={{ paddingTop: 2 }}>{actions}</View>}
    </View>
  );
}

export function LiveStopBoard({ stop, departures, scheduleAvailable, now, onVehicle, onClose, onPlan, size, cityId, stopDisruptions, onOpenDisruption, vehicleStandings }: {
  stop: LiveMapStopItem;
  departures: StopDepartureItem[];
  scheduleAvailable: boolean;
  now: number;
  onVehicle: (id: string) => void;
  onClose: () => void;
  onPlan: () => void;
  size: BoardSize;
  cityId: string;
  stopDisruptions?: MatchedStopDisruption[];
  onOpenDisruption?: (item: MpkNewsItem) => void;
  vehicleStandings?: Map<string, LiveVehicleStanding>;
}) {
  const { liveMap: s, news } = useStrings();
  const status = useDelayStatus();
  const notice = stopDisruptions && stopDisruptions.length > 0 ? (
    <View layout={{ gap: 6 }}>
      {stopDisruptions.slice(0, 2).map((hit, idx) => {
        const urgent = hit.isEmergency || hit.severity === 'blocking' || hit.severity === 'major';
        const bg = urgent ? scheme.warningContainer : scheme.secondaryContainer;
        const fg = urgent ? scheme.onWarningContainer : scheme.onSecondaryContainer;
        const heading = [
          stopActionText(hit.action, news),
          hit.platformCode ? news.stopPlatformBadge(hit.platformCode) : undefined,
        ].filter(Boolean).join(' · ');
        const detail = hit.details || hit.item.disruption?.headline || hit.item.title;
        const replaced = hit.replacedBy ? news.stopActionReplacedBy(formatStopTitle(hit.replacedBy)) : undefined;
        const row = (
          <>
            <Icon name={urgent ? 'warning' : 'info'} size={18} color={fg} />
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={fg} numberOfLines={1}>{heading}</Text>
              {!!detail && <Text fontSize={type.bodySmall.fontSize} color={fg} numberOfLines={2}>{detail}</Text>}
              {!!replaced && <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={fg} numberOfLines={1}>{replaced}</Text>}
            </View>
            {onOpenDisruption && <Icon name="chevron-right" size={18} color={fg} />}
          </>
        );
        const key = `${hit.item.id}:${hit.platformCode ?? ''}:${idx}`;
        const layout = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 10, minHeight: 44, paddingHorizontal: 12, paddingVertical: 8 };
        return onOpenDisruption ? (
          <Pressable key={key} label={[heading, detail, replaced].filter(Boolean).join('. ')}
            onPress={() => onOpenDisruption(hit.item)} layout={layout}
            style={{ background: bg, cornerRadius: shape.medium }}>
            {row}
          </Pressable>
        ) : (
          <View key={key} layout={layout} style={{ background: bg, cornerRadius: shape.medium }}>
            {row}
          </View>
        );
      })}
    </View>
  ) : undefined;
  const rows = departures.map((item, index) => {
    const standing = item.vehicleId ? vehicleStandings?.get(item.vehicleId) : undefined;
    const isEstimated = Boolean(item.estimated && !item.live && item.delayMin);
    const delay = status(item.delayMin ?? null, !item.live, item.typicalDelayMin, standing, isEstimated);
    const clock = secondsToTimeString(item.expectedSec);
    const time = isEstimated ? `~${clock}` : clock;
    const countdown = s.departInMin(Math.round((item.expectedSec - now) / 60));
    const countdownColor = item.live ? delay.color : isEstimated ? scheme.warning : scheme.onSurface;
    const info = (
      <>
        {index > 0 && <RowDivider />}
        <RouteLineBadge leg={item} cityId={cityId} />
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurface} fontWeight="semibold" numberOfLines={1}>
            {formatStopTitle(item.headsign)}
          </Text>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 }}>
            {isEstimated && <Icon name="schedule" size={12} color={delay.color} />}
            <Text fontSize={type.labelSmall.fontSize} color={delay.color} numberOfLines={1}
              layout={{ flexShrink: 1, minWidth: 0 }}>
              {delay.text} · {time}
            </Text>
          </View>
        </View>
        <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={countdownColor}>{countdown}</Text>
      </>
    );
    const key = `${item.tripId}:${index}`;
    const layout = { height: stopRowHeight, flexDirection: 'row' as const, alignItems: 'center' as const, gap: 12 };
    const vehicleId = item.vehicleId;
    return vehicleId
      ? <Pressable key={key} layout={layout} label={[item.line, item.headsign, delay.text, time, countdown].join('. ')}
          onPress={() => onVehicle(vehicleId)}>{info}</Pressable>
      : <View key={key} layout={layout}>{info}</View>;
  });
  return <Board title={formatStopTitle(liveStopTitle(stop))} badge={
    <View layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
      style={{ background: stop.bg, cornerRadius: 15 }}>
      <Icon name={modeIcons[stop.mode]} color={stop.fg} />
    </View>}
    subtitle={stop.code ? `${s.stopBoardTitle} · ${s.stopCodeLabel(stop.code)}` : s.stopBoardTitle}
    notice={notice}
    rows={rows} empty={scheduleAvailable ? s.stopNoDepartures : s.stopBoardUnavailable} onClose={onClose} size={size}
    actions={<Button variant="filled" icon="route" title={s.poiRouteCta} onPress={onPlan} />} />;
}

export function LiveVehicleBoard({ vehicle, direction, standing, nextStops, now, onStop, onClose, onBoard, onTimetable, size, distance, cityId }: {
  vehicle: TrackedVehicle;
  direction?: string;
  standing?: LiveVehicleStanding;
  nextStops: VehicleStopEta[];
  now: number;
  onStop: (id: string) => void;
  onClose: () => void;
  onBoard?: () => void;
  onTimetable: () => void;
  size: BoardSize;
  distance?: number;
  cityId: string;
}) {
  const { liveMap: s } = useStrings();
  const status = useDelayStatus();
  const delay = status(
    vehicle.delaySec == null ? null : Math.round(vehicle.delaySec / 60),
    false,
    undefined,
    standing,
  );
  const railColor = resolveRailStrokeColor(
    resolveLineBadgeIdentity({ mode: vehicle.type, line: vehicle.line, cityId }).bg,
    scheme.surfaceContainer,
  );
  const rows = nextStops.map((stop, index) => {
    const countdown = s.departInMin(Math.round((stop.expectedSec - now) / 60));
    const time = secondsToTimeString(stop.expectedSec);
    const last = index === nextStops.length - 1;
    const textColor = stop.isNext ? scheme.onSurface : scheme.onSurface;
    const countdownColor = stop.isNext ? railColor : scheme.onSurfaceVariant;
    return (
      <Pressable key={`${stop.stopId}:${index}`} label={[stop.stopName, time, countdown].join('. ')}
        onPress={() => onStop(stop.stopId)} layout={{ height: vehicleRowHeight, flexDirection: 'row', alignItems: 'stretch', gap: 12 }}>
        <View layout={{ width: 18, alignItems: 'center', justifyContent: 'center' }}>
          {index > 0 && <View layout={{ position: 'absolute', top: 0, height: vehicleRowHeight / 2, width: 2.5 }}
            style={{ background: railColor, opacity: 0.45 }} />}
          {!last && <View layout={{ position: 'absolute', bottom: 0, height: vehicleRowHeight / 2, width: 2.5 }}
            style={{ background: railColor, opacity: stop.isNext ? 0.85 : 0.45 }} />}
          <View layout={{ width: stop.isNext ? 14 : 10, height: stop.isNext ? 14 : 10,
            borderWidth: stop.isNext ? 3 : last ? 0 : 2 }}
            style={{
              background: stop.isNext ? railColor : last ? railColor : scheme.surfaceContainer,
              borderColor: stop.isNext ? scheme.surfaceContainerLow : railColor,
              cornerRadius: shape.full,
            }} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Text layout={{ flex: 1, minWidth: 0 }} color={textColor} fontSize={type.bodyMedium.fontSize}
            fontWeight={stop.isNext ? 'bold' : last ? 'semibold' : 'regular'} numberOfLines={1}>
            {formatStopTitle(stop.stopName)}
          </Text>
          <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{time}</Text>
          <Text layout={{ minWidth: 52 }} textAlign="end" fontSize={type.labelMedium.fontSize}
            fontWeight={stop.isNext ? 'bold' : 'semibold'} color={countdownColor}>{countdown}</Text>
        </View>
      </Pressable>
    );
  });
  return <Board title={direction ? s.vehicleTowards(formatStopTitle(direction)) : vehicle.line}
    badge={<RouteLineBadge leg={{ mode: vehicle.type, line: vehicle.line }} cityId={cityId} large />}
    subtitle={delay.text} color={delay.color} distance={distance} rows={rows} section={s.vehicleBoardTitle} size={size}
    empty={vehicle.nextStopName ? s.nextStop(vehicle.nextStopName) : s.vehicleNoStops} onClose={onClose}
    actions={
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ flex: 1, minWidth: 0 }}>
          {onBoard ? <Button variant="filled" title={s.boardCta} onPress={onBoard} /> : (
            <View layout={{ gap: 2, paddingHorizontal: 12, paddingVertical: 8 }}
              style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.medium }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={scheme.onSurface} numberOfLines={1}>{s.unmatchedTitle}</Text>
              <Text fontSize={type.labelSmall.fontSize} color={scheme.onSurfaceVariant} numberOfLines={2}>{s.unmatchedBody}</Text>
            </View>
          )}
        </View>
        <Button variant="tonal" icon="schedule" title={s.openTimetableCta} onPress={onTimetable} />
      </View>
    } />;
}
