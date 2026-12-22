import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { useRailAmenities } from '../../src/components/RailAmenities';
import { RoutingService } from '../../src/services/api';
import { formatPlatformLabel, parseRailPlatformTrack } from '../../src/services/platformLabel';
import { RailPlatformSign } from './RailPlatformSign';
import {
  downloadNationalTimetable, getNationalTimetableState, nationalTimetableReady, nationalTimetableSizeMb,
  subscribeNationalTimetable,
} from '../../src/services/nationalTimetable';
import { getCachedStationAmenities, loadStationAmenities } from '../../src/services/stationAmenities';
import { loadTrainDoorSide, type DoorSide } from '../../src/services/trainDoorSide';
import { ensureTrainTrack } from '../../src/services/trainTrack';
import { selectRailAmenitiesForStrip, type VehicleSpecs } from '../../src/services/vehicleInfo';
import { findUserSegment, normalizeName } from '../../src/services/vehiclePosition';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import type { Leg, LegStop, RailAmenity, StationAmenity } from '../../src/types/models';
import { Button, Card, IconWell } from './Controls';
import { Icon, type IconName } from './icons';
import { useStrings } from './locale';
import { DisclosureIcon } from './Motion';
import { Pressable } from './layout';

const railIcons: Record<RailAmenity, IconName> = {
  klimatyzacja: 'ac-unit', gniazdka_230V: 'power', gniazdka_usb: 'usb', wifi: 'wifi',
  wagon_restauracyjny: 'restaurant', bar: 'local-cafe', przewoz_rowerow: 'directions-bike',
  dostepny_wozkarze: 'accessible', miejsca_lezace: 'airline-seat-flat', miejsca_sypialne: 'hotel',
  strefa_ciszy: 'volume-off',
};

const stationIcons: Record<StationAmenity, IconName> = {
  toilets: 'wc', gastronomy: 'restaurant', shop: 'shopping-bag', cafe: 'local-cafe',
  bakery: 'bakery-dining', pharmacy: 'local-pharmacy', atm: 'local-atm', luggage: 'luggage',
};

function Amenities({ title, label, items, more }: {
  title: string; label: string; items: { icon: IconName; text: string }[]; more: (count: number) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!items.length) return null;
  return (
    <Pressable label={label} selected={expanded} onPress={() => setExpanded(!expanded)}
      layout={{ minHeight: 44, gap: 8, justifyContent: 'center', paddingHorizontal: 10, paddingVertical: 9 }}
      style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.medium }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Text layout={{ flex: 1 }} fontSize={13} fontWeight="bold" color={scheme.onSurface}>{title}</Text>
        <DisclosureIcon expanded={expanded} size={16} />
      </View>
      <View layout={{ flexDirection: expanded ? 'column' : 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 6 }}>
        {(expanded ? items : items.slice(0, 2)).map(({ text, icon }) => (
          <View key={icon} layout={{ flexDirection: 'row', gap: 6, minHeight: 24, alignItems: 'center', maxWidth: '100%' }}>
            <Icon name={icon} size={16} color={scheme.primary} />
            <Text layout={{ flexShrink: 1 }} fontSize={12} color={scheme.onSurfaceVariant}>{text}</Text>
          </View>
        ))}
        {!expanded && items.length > 2 && (
          <Text fontSize={12} lineHeight={24} fontWeight="bold" color={scheme.primary}>{more(items.length - 2)}</Text>
        )}
      </View>
    </Pressable>
  );
}

function railTimetableVersion() {
  const status = getNationalTimetableState();
  return status.phase === 'ready' ? status.version ?? '' : undefined;
}

export function TrainAmenities({ leg, agency, specs, compact = false }: {
  leg: Leg; agency?: string; specs?: VehicleSpecs | null; compact?: boolean;
}) {
  const s = useStrings().railAmenities;
  const [deferLoad, setDeferLoad] = useState(compact);
  useEffect(() => {
    if (!compact) return;
    const timer = setTimeout(() => setDeferLoad(false), 420);
    return () => clearTimeout(timer);
  }, [compact]);
  const timetableVersion = useSyncExternalStore(subscribeNationalTimetable, railTimetableVersion);
  const { amenities } = useRailAmenities({
    tripId: leg.tripId, agency, trainNumber: leg.trainNumber, line: leg.line, trainName: leg.trainName,
    timetableVersion, deferLoad,
  });
  const keys = selectRailAmenitiesForStrip(amenities?.keys ?? leg.amenities ?? [], specs);
  const counts = amenities?.counts ?? leg.amenityCounts;
  const items = keys.map(key => ({ icon: railIcons[key], text: s[key](counts?.[key]) }));
  if (!items.length) return null;
  if (compact) {
    return (
      <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, paddingTop: 1 }}>
        {leg.line && <Text fontSize={11.5} fontWeight="bold" color={scheme.onSurfaceVariant}>{leg.line}</Text>}
        {items.slice(0, 2).map(({ icon, text }) => (
          <View key={icon} layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Icon name={icon} size={15} color={scheme.primary} />
            <Text fontSize={11.5} color={scheme.onSurfaceVariant}>{text}</Text>
          </View>
        ))}
        {items.length > 2 && <Text fontSize={11.5} color={scheme.onSurfaceVariant}>{s.more(items.length - 2)}</Text>}
      </View>
    );
  }
  return <Amenities title={s.title} label={s.a11y(items.map(item => item.text).join(', '))} items={items} more={s.more} />;
}

export function TrainArrival({ leg, stops }: { leg: Leg; stops: LegStop[] }) {
  const s = useStrings();
  const timetableVersion = useSyncExternalStore(subscribeNationalTimetable, railTimetableVersion);
  const [arrival, setArrival] = useState<LegStop>();
  const [side, setSide] = useState<DoorSide | null>(null);
  const legRef = useRef(leg);
  legRef.current = leg;
  const { tripId, mode, line, fromStop, toStop, fromStopId, toStopId, toLat, toLon } = leg;

  useEffect(() => {
    let active = true;
    setArrival(undefined);
    setSide(null);
    void (async () => {
      const currentLeg = legRef.current;
      let currentStops = stops;
      let segment = findUserSegment(stops, currentLeg);
      let last = stops.at(segment.end);
      if (tripId && (stops.length < 2 || (tripId.startsWith('pl:') && !last?.platform && !last?.track))) {
        const tripStops = await RoutingService.getTripStops(tripId);
        if (stops.length < 2 && tripStops.length >= 2) {
          currentStops = tripStops;
          segment = findUserSegment(tripStops, currentLeg);
          last = tripStops.at(segment.end);
        } else if (last) {
          const { stopId, seq } = last;
          last = tripStops.find((stop) => stop.stopId === stopId && stop.seq === seq) ?? last;
        }
      }
      if (!active || !last || segment.start >= segment.end ||
        (last.stopId !== toStopId && normalizeName(last.name) !== normalizeName(toStop))) return;
      setArrival(last);
      const track = await ensureTrainTrack(currentLeg, currentStops, segment);
      if (!active) return;
      const result = await loadTrainDoorSide({
        stopId: last.stopId, lat: last.lat ?? toLat, lon: last.lon ?? toLon,
        platform: last.platform, track: last.track, trainTrack: track, stops: currentStops, segment,
      });
      if (active) setSide(result);
    })().catch(() => undefined);
    return () => { active = false; };
  }, [stops, tripId, mode, line, fromStop, toStop, fromStopId, toStopId, toLat, toLon, timetableVersion]);

  const railArrivalSign = arrival
    ? parseRailPlatformTrack(arrival.platform, arrival.track)
    : null;
  const platform = !railArrivalSign && (arrival?.platform || arrival?.track)
    ? formatPlatformLabel(s, arrival.platform, mode, toStop, arrival.track)
    : null;
  if (!railArrivalSign && !platform && !side) return null;
  return (
    <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
      {railArrivalSign ? (
        <RailPlatformSign
          platform={railArrivalSign.platform}
          track={railArrivalSign.track}
        />
      ) : platform ? (
        <View layout={{ paddingHorizontal: 8, paddingVertical: 3 }}
          style={{ background: scheme.secondaryContainer, cornerRadius: 8 }}>
          <Text fontSize={11.5} fontWeight="bold" color={scheme.onSecondaryContainer}>{platform}</Text>
        </View>
      ) : null}
      {side && <Text fontSize={12} color={scheme.onSurfaceVariant}>{side === 'left' ? s.doorSide.left : s.doorSide.right}</Text>}
    </View>
  );
}

export function StationAmenities({ leg, boarding = false }: { leg: Leg; boarding?: boolean }) {
  const s = useStrings().stationAmenities;
  const id = boarding ? leg.fromStopId : leg.toStopId;
  const lat = boarding ? leg.fromLat : leg.toLat;
  const lon = boarding ? leg.fromLon : leg.toLon;
  const [keys, setKeys] = useState(() => getCachedStationAmenities(id, lat, lon));
  useEffect(() => {
    let active = true;
    const cached = getCachedStationAmenities(id, lat, lon);
    setKeys(cached);
    if (cached === undefined) {
      void loadStationAmenities(id, lat, lon).then((value) => { if (active) setKeys(value); }).catch(() => undefined);
    }
    return () => { active = false; };
  }, [id, lat, lon]);
  if (!keys?.length) return null;
  const items = keys.map(key => ({ icon: stationIcons[key], text: s[key] }));
  return <Amenities title={s.summary(keys.length)} label={s.a11y(items.map(item => item.text).join(', '))}
    items={items} more={s.more} />;
}

export function RailDownload({ onReady }: { onReady?: () => void }) {
  const strings = useStrings();
  const s = strings.intercity;
  const status = useSyncExternalStore(subscribeNationalTimetable, getNationalTimetableState);
  const [installed, setInstalled] = useState(false);
  const [size, setSize] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void nationalTimetableReady().then((ready) => {
      if (!active) return;
      setInstalled(ready);
      if (!ready) void nationalTimetableSizeMb().then((mb) => { if (active) setSize(mb); });
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const ready = installed || status.phase === 'ready';
  useEffect(() => { if (ready) onReady?.(); }, [ready, onReady]);
  const busy = status.phase === 'checking' || status.phase === 'downloading';
  const progress = status.phase === 'downloading' ? Math.min(100, Math.round(status.progress * 100)) : 0;
  return (
    <Card>
      <View layout={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
        <IconWell icon="train" />
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontWeight="bold" fontSize={17} color={scheme.onSurface}>{s.downloadTitle}</Text>
          {!ready && size && <Text fontSize={13} color={scheme.onSurfaceVariant}>{s.downloadSize(size)}</Text>}
        </View>
      </View>
      <Text fontSize={14} color={status.phase === 'error' ? scheme.error : scheme.onSurfaceVariant}>
        {status.phase === 'error' ? s.downloadFailed : ready ? status.phase === 'ready' && status.endDate
          ? s.ready(status.endDate) : strings.settings.railHint : s.downloadBody}
      </Text>
      {busy ? <>
        <View layout={{ height: 5 }} style={{ background: scheme.surfaceContainerHighest, cornerRadius: 3 }}>
          <View layout={{ height: 5, width: (progress + '%') as `${number}%` }} style={{ background: scheme.primary, cornerRadius: 3 }} />
        </View>
        <Text fontSize={14} color={scheme.primary}>{s.downloading} {String(progress) + '%'}</Text>
      </> : <Button icon="download" variant="filled" title={ready ? strings.settings.downloadReady : s.downloadCta}
        onPress={() => { void downloadNationalTimetable(); }} />}
    </Card>
  );
}
