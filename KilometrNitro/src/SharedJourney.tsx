import { useState } from 'react';
import { ShareSheet } from './ShareSheet';
import { Text, View } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import { setActiveCityId } from '../../src/services/cityStore';
import { ensureActiveCityTimetable } from '../../src/services/dataManager';
import { sharedJourneySeconds } from '../../src/sharing/progress';
import { useSharedJourney } from '../../src/sharing/useSharedJourney';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { Action, IconButton, Page } from './layout';
import { useStrings } from './locale';
import { ConnectionSummary, LegCard, ScreenHeader } from './ConnectionVisuals';
import { RouteMapSurface } from './Maps';
import { TripTracking } from './TripTracking';
import { Icon } from './icons';

export function SharedJourney() {
  const { params } = useKilometrRoute<'Shared'>();
  const nav = useKilometrNavigation();
  const s = useStrings();
  const { base, journey, connection, sameCity, now, loading, failed, retry } = useSharedJourney(params.token);
  const [sharing, setSharing] = useState(false);
  const [switching, setSwitching] = useState(false);
  if (!journey || !connection) {
    return (
      <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
        <ScreenHeader title={s.share.pageTitle} back={nav.goBack} />
        <Page>
          <View layout={{ padding: 18, gap: 12 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}>
            <Icon name="link-off" size={26} color={scheme.primary} />
            <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.share.invalidTitle}</Text>
            <Text color={scheme.onSurfaceVariant}>{s.share.invalidBody}</Text>
            <Action icon="arrow-back" title={s.map.backA11y} onPress={nav.goBack} />
          </View>
        </Page>
      </View>
    );
  }

  const ended = sharedJourneySeconds(journey.date, now) >= (connection.arrivalSec ?? journey.arrival * 60);
  let formattedDate = '';
  try {
    formattedDate = new Intl.DateTimeFormat(getLocaleSync(), {
      weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
    }).format(new Date(`${journey.date}T12:00:00Z`));
  } catch {
    formattedDate = journey.date;
  }
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={s.share.pageTitle} subtitle={`${s.city.name(journey.city)} · ${formattedDate}`} back={nav.goBack}>
        <IconButton icon="share" label={s.share.share} onPress={() => setSharing(true)} />
      </ScreenHeader>
      <Page horizontal={14}>
        <ConnectionSummary connection={connection} />
        {!sameCity ? (
          <Action icon="explore" title={s.share.switchCity(s.city.name(journey.city))}
            detail={s.share.switchCityHint} selected disabled={switching} onPress={() => {
              setSwitching(true);
              void setActiveCityId(journey.city).then(() => ensureActiveCityTimetable({ checkUpdates: false }))
                .catch(() => undefined).finally(() => setSwitching(false));
            }} />
        ) : (
          <>
            {ended ? <Text color={scheme.onSurfaceVariant}>{s.share.finished}</Text> : <TripTracking connection={connection} shared />}
            <View layout={{ overflow: 'hidden', gap: 5 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}>
              <RouteMapSurface connection={base ?? connection} preview />
              <Action icon="open-in-full" title={s.share.fullscreenMap} onPress={() => nav.push('TripMap', { connection })} />
            </View>
            <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.share.itinerary}</Text>
            {loading && <Text color={scheme.onSurfaceVariant}>{s.share.loading}</Text>}
            {failed && <Action icon="refresh" title={s.share.retry} detail={s.share.stopsUnavailable} onPress={retry} />}
          </>
        )}
        {connection.legs.map((leg, index) => <LegCard key={leg.id} leg={leg} legs={connection.legs} index={index} />)}
        <Action icon="alt-route" title={s.routeDetails.title} onPress={() => nav.push('Connection', { connection })} />
      </Page>
      {sharing && <ShareSheet journey={journey} onClose={() => setSharing(false)} />}
    </View>
  );
}
