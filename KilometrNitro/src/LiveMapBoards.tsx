import { useState, type ReactNode } from 'react';
import { ScrollView, ScrollViewContent, Text, View } from 'nitro-ui-renderer';
import { secondsToTimeString } from '../../src/gtfs/geo';
import type { LiveMapStopItem } from '../../src/map/liveVehiclesMapDocument';
import type { StopDepartureItem, VehicleStopEta } from '../../src/services/liveMapBoard';
import type { TrackedVehicle } from '../../src/services/liveTracker';
import { shape, type } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { RouteLineBadge } from './ConnectionVisuals';
import { Button } from './Controls';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { useEntrance } from './Motion';

function useDelayStatus() {
  const { liveMap: s } = useStrings();
  return (delay: number | null, scheduled = false) => {
    if (scheduled) return { text: s.scheduledOnly, color: scheme.onSurfaceVariant };
    if (delay === null) return { text: s.delayUnknown, color: scheme.onSurfaceVariant };
    if (delay > 0) return { text: s.delayLate(delay), color: scheme.warning };
    if (delay < 0) return { text: s.delayEarly(-delay), color: scheme.primary };
    return { text: s.delayOnTime, color: scheme.success };
  };
}

function Board({ title, badge, subtitle, color, rows, empty, onClose, actions, section }: {
  title: string;
  badge: ReactNode;
  subtitle: string;
  color?: string;
  rows: ReactNode[];
  empty: string;
  onClose: () => void;
  actions?: ReactNode;
  section?: string;
}) {
  const { liveMap: s } = useStrings();
  const [expanded, setExpanded] = useState(false);
  const entrance = useEntrance(0, 14);
  return (
    <View ref={entrance} layout={{ padding: 12, gap: 8, borderWidth: 0.5 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        {badge}
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={type.titleSmall.fontSize} color={scheme.onSurface} fontWeight="bold" numberOfLines={2}>{title}</Text>
          <Text fontSize={type.bodySmall.fontSize} color={color ?? scheme.onSurfaceVariant}>{subtitle}</Text>
        </View>
        {rows.length > 3 && <IconButton icon={expanded ? 'expand-more' : 'expand-less'}
          label={s.toggleSheetA11y} selected={expanded} onPress={() => setExpanded(!expanded)} />}
        <IconButton icon="close" label={s.closeSheetA11y} onPress={onClose} />
      </View>
      {rows.length ? (
        <>
          {section && <Text fontSize={type.labelMedium.fontSize} color={scheme.onSurfaceVariant}>{section}</Text>}
          <ScrollView layout={{ height: Math.min(rows.length, expanded ? 6 : 3) * 52, flexGrow: 0 }}>
            <ScrollViewContent>{rows}</ScrollViewContent>
          </ScrollView>
        </>
      ) : <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{empty}</Text>}
      {actions}
    </View>
  );
}

export function LiveStopBoard({ stop, departures, scheduleAvailable, now, onVehicle, onClose }: {
  stop: LiveMapStopItem;
  departures: StopDepartureItem[];
  scheduleAvailable: boolean;
  now: number;
  onVehicle: (id: string) => void;
  onClose: () => void;
}) {
  const { liveMap: s } = useStrings();
  const status = useDelayStatus();
  const rows = departures.map((item, index) => {
    const delay = status(item.delayMin, !item.live);
    const time = secondsToTimeString(item.expectedSec);
    const countdown = s.departInMin(Math.round((item.expectedSec - now) / 60));
    const info = (
      <>
        <RouteLineBadge leg={item} />
        <View layout={{ flex: 1, minWidth: 0 }}>
          <Text color={scheme.onSurface} fontWeight="semibold" numberOfLines={1}>{item.headsign}</Text>
          <Text fontSize={type.bodySmall.fontSize} color={delay.color}>{delay.text} · {time}</Text>
        </View>
        <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={delay.color}>{countdown}</Text>
      </>
    );
    const layout = { height: 52, flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8, borderTopWidth: index ? 0.5 : 0 };
    const style = { borderColor: scheme.outlineVariant };
    const vehicleId = item.vehicleId;
    return vehicleId
      ? <Pressable key={item.tripId} layout={layout} style={style} label={[item.line, item.headsign, time, countdown].join('. ')}
          onPress={() => onVehicle(vehicleId)}>{info}</Pressable>
      : <View key={item.tripId} layout={layout} style={style}>{info}</View>;
  });
  return <Board title={stop.name} badge={<RouteLineBadge leg={{ mode: stop.mode }} />}
    subtitle={stop.code ? `${s.stopBoardTitle} · ${s.stopCodeLabel(stop.code)}` : s.stopBoardTitle}
    rows={rows} empty={scheduleAvailable ? s.stopNoDepartures : s.stopBoardUnavailable} onClose={onClose} />;
}

export function LiveVehicleBoard({ vehicle, direction, nextStops, now, onStop, onClose, onBoard, onTimetable }: {
  vehicle: TrackedVehicle;
  direction?: string;
  nextStops: VehicleStopEta[];
  now: number;
  onStop: (id: string) => void;
  onClose: () => void;
  onBoard?: () => void;
  onTimetable: () => void;
}) {
  const { liveMap: s } = useStrings();
  const status = useDelayStatus();
  const delay = status(vehicle.delaySec == null ? null : Math.round(vehicle.delaySec / 60));
  const rows = nextStops.map((stop, index) => {
    const countdown = s.departInMin(Math.round((stop.expectedSec - now) / 60));
    const time = secondsToTimeString(stop.expectedSec);
    const color = stop.isNext ? scheme.primary : scheme.onSurfaceVariant;
    return (
      <Pressable key={`${stop.stopId}:${index}`} label={[stop.stopName, time, countdown].join('. ')}
        onPress={() => onStop(stop.stopId)} layout={{ height: 52, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ width: 14, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center' }}>
          {index > 0 && <View layout={{ position: 'absolute', top: 0, height: 26, width: 2 }} style={{ background: scheme.outlineVariant }} />}
          {index < nextStops.length - 1 && <View layout={{ position: 'absolute', bottom: 0, height: 26, width: 2 }} style={{ background: scheme.outlineVariant }} />}
          <View layout={{ width: 10, height: 10 }} style={{ background: color, cornerRadius: shape.full }} />
        </View>
        <Text layout={{ flex: 1, minWidth: 0 }} color={stop.isNext ? scheme.primary : scheme.onSurface}
          fontWeight={stop.isNext ? 'bold' : 'medium'} numberOfLines={1}>{stop.stopName}</Text>
        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{time}</Text>
        <Text fontSize={type.labelMedium.fontSize} fontWeight="bold" color={color}>{countdown}</Text>
      </Pressable>
    );
  });
  return <Board title={direction ? s.vehicleTowards(direction) : vehicle.line}
    badge={<RouteLineBadge leg={{ mode: vehicle.type, line: vehicle.line }} large />}
    subtitle={delay.text} color={delay.color} rows={rows} section={s.vehicleBoardTitle}
    empty={vehicle.nextStopName ? s.nextStop(vehicle.nextStopName) : s.vehicleNoStops} onClose={onClose}
    actions={
      <>
        {!onBoard && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.unmatchedBody}</Text>}
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {onBoard && <Button variant="filled" icon="directions" title={s.boardCta} onPress={onBoard} />}
          <Button variant="tonal" icon="schedule" title={s.openTimetableCta} onPress={onTimetable} />
        </View>
      </>
    } />;
}
