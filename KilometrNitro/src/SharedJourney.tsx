import { useCallback, useState } from 'react';
import { ShareSheet } from './ShareSheet';
import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import { isLegNearUserForNav } from '../../src/services/bikeNavigation/eligibility';
import { useCurrentLocation } from '../../src/services/currentLocation';
import { setActiveCityId } from '../../src/services/cityStore';
import { ensureActiveCityTimetable } from '../../src/services/dataManager';
import { sharedJourneySeconds } from '../../src/sharing/progress';
import { useSharedJourney } from '../../src/sharing/useSharedJourney';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { buildLegNavParams, useKilometrNavigation, useKilometrRoute, type TripMapOptions } from './navigation';
import { Action, IconButton, Page, Pressable } from './layout';
import { Button, Card } from './Controls';
import { useStrings } from './locale';
import { JourneyStripPreview, LegCard, ScreenHeader } from './ConnectionVisuals';
import { RouteMapHero } from './Maps';
import { TripTracking } from './TripTracking';
import { Icon } from './icons';
import { KineticRail } from './Motion';
import { useFocusEffect } from './platform/focus';
import { formatStopTitle } from './textFormat';

export function SharedJourney() {
  const { params } = useKilometrRoute<'Shared'>();
  const nav = useKilometrNavigation();
  const s = useStrings();
  const insets = useSafeAreaInsets();
  const { base, journey, connection, match, sameCity, now, loading, failed, retry } = useSharedJourney(params.token);
  const [focused, setFocused] = useState(false);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => setFocused(false);
  }, []));
  const hasActiveLeg = connection?.legs.some((leg) => leg.mode === 'bike' || leg.mode === 'walk');
  const { location, state: gpsState } = useCurrentLocation(focused && Boolean(hasActiveLeg));
  const [sharing, setSharing] = useState(false);
  const [switching, setSwitching] = useState(false);
  const openMap = useCallback((options: TripMapOptions) => {
    if (connection) nav.push('TripMap', { connection, ...options });
  }, [connection, nav]);

  if (!journey || !connection) {
    return (
      <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
        <ScreenHeader plain title={s.share.pageTitle} back={nav.goBack} />
        <Page horizontal={16} gap={14}>
          <Card gap={14} padding={22} elevated>
            <View layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}
              style={{ background: scheme.primaryContainer, cornerRadius: 16, cornerCurve: 'continuous' }}>
              <Icon name="link-off" size={24} color={scheme.onPrimaryContainer} />
            </View>
            <View layout={{ gap: 4 }}>
              <Text fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>
                {s.share.invalidTitle}
              </Text>
              <Text fontSize={14} lineHeight={20} color={scheme.onSurfaceVariant}>{s.share.invalidBody}</Text>
            </View>
            <Button variant="filled" icon="arrow-back" title={s.map.backA11y} onPress={nav.goBack} />
          </Card>
        </Page>
      </View>
    );
  }

  const nowSec = sharedJourneySeconds(journey.date, now);
  const startSec = connection.departureSec || journey.departure * 60;
  const endSec = connection.arrivalSec ?? journey.arrival * 60;
  const totalSec = Math.max(60, endSec - startSec);
  const ended = nowSec >= endSec;
  const inProgress = nowSec >= startSec && !ended;
  const progress = ended ? 1 : inProgress ? Math.max(0.04, Math.min(1, (nowSec - startSec) / totalSec)) : 0;
  const statusLabel = ended ? s.share.finished : inProgress ? s.share.inProgress : s.share.upcoming;
  const statusColor = ended ? scheme.onSurfaceVariant : inProgress ? scheme.primary : scheme.onSurfaceVariant;
  const etaMin = Math.max(0, Math.ceil((endSec - nowSec) / 60));
  const depMin = Math.max(0, Math.ceil((startSec - nowSec) / 60));
  const timingNote = ended ? '' : inProgress ? s.share.etaInMin(etaMin) : s.share.departsInMin(depMin);

  let formattedDate = '';
  try {
    formattedDate = new Intl.DateTimeFormat(getLocaleSync(), {
      weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
    }).format(new Date(`${journey.date}T12:00:00Z`));
  } catch {
    formattedDate = journey.date;
  }

  const contextChip = `${s.city.name(journey.city)} · ${formattedDate}`;
  const shareAction = (
    <IconButton grouped icon="share" label={s.share.share} onPress={() => setSharing(true)} />
  );

  const progressCard = (
    <View layout={{ padding: 16, gap: 11 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: 24, cornerCurve: 'continuous' }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <Text fontSize={13} fontWeight="bold" color={statusColor}>{statusLabel}</Text>
        {timingNote ? (
          <Text fontSize={13} fontWeight="semibold" color={inProgress ? scheme.primary : scheme.onSurfaceVariant}>
            {timingNote}
          </Text>
        ) : null}
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text fontSize={28} lineHeight={32} fontWeight="bold" color={scheme.onSurface}>
            {connection.departAt}
          </Text>
          <Icon name="arrow-forward" size={20} color={scheme.primary} />
          <Text fontSize={28} lineHeight={32} fontWeight="bold" color={scheme.onSurface}>
            {connection.arriveAt}
          </Text>
        </View>
        <View layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
          style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
          <Text fontSize={13} fontWeight="bold" color={scheme.onSurface}>
            {s.common.durMin(connection.durationMin)}
          </Text>
        </View>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Text fontSize={13} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurfaceVariant}>
          {formatStopTitle(connection.fromTitle)}
        </Text>
        <Icon name="arrow-forward" size={14} color={scheme.onSurfaceVariant} />
        <Text fontSize={13} numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} color={scheme.onSurfaceVariant}>
          {formatStopTitle(connection.toTitle)}
        </Text>
      </View>
      <View layout={{ height: 6, overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainerHighest, cornerRadius: 3 }}>
        <View layout={{ height: 6, width: `${Math.round(progress * 100)}%` }}
          style={{ background: ended ? scheme.outline : scheme.primary, cornerRadius: 3 }} />
      </View>
      <JourneyStripPreview connection={connection} />
      <Text fontSize={12} color={match ? scheme.success : scheme.onSurfaceVariant}>
        {match ? s.share.vehicleLive : s.share.noVehicle}
      </Text>
    </View>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      {sameCity ? (
        <Page horizontal={0} gap={0} top={0} bottom={88 + insets.bottom}>
          <RouteMapHero connection={base ?? connection} onBack={nav.goBack} onOpenMap={openMap}
            centerChip={contextChip} />
          <View layout={{ paddingHorizontal: 14, paddingTop: 12, gap: 12 }}>
            {progressCard}
            {loading && <KineticRail active height={2.5} />}
            {failed && (
              <Action icon="refresh" title={s.share.retry} detail={s.share.stopsUnavailable} onPress={retry} />
            )}
            <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}
              layout={{ paddingHorizontal: 4 }}>{s.share.itinerary}</Text>
            <View>
              {connection.legs.map((leg, index) => {
                const navParams = gpsState === 'ok' && isLegNearUserForNav(leg, location)
                  ? buildLegNavParams(connection, index) : null;
                return (
                  <LegCard
                    key={leg.id}
                    leg={leg}
                    legs={connection.legs}
                    index={index}
                    onStartBikeNav={navParams?.mode === 'bike' ? () => nav.push('BikeNav', navParams) : undefined}
                    onStartWalkNav={navParams?.mode === 'walk' ? () => nav.push('BikeNav', navParams) : undefined}
                  />
                );
              })}
            </View>
          </View>
        </Page>
      ) : (
        <>
          <ScreenHeader plain title={s.share.pageTitle} subtitle={contextChip} back={nav.goBack}>
            {shareAction}
          </ScreenHeader>
          <Page horizontal={14} gap={12} bottom={28 + insets.bottom}>
            <Card gap={10} padding={16} elevated>
              <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>
                {s.share.switchCity(s.city.name(journey.city))}
              </Text>
              <Text fontSize={13} lineHeight={18} color={scheme.onSurfaceVariant}>{s.share.switchCityHint}</Text>
              <Button variant="filled" icon="explore" disabled={switching}
                title={s.share.switchCity(s.city.name(journey.city))}
                onPress={() => {
                  setSwitching(true);
                  void setActiveCityId(journey.city).then(() => ensureActiveCityTimetable({ checkUpdates: false }))
                    .catch(() => undefined).finally(() => setSwitching(false));
                }} />
            </Card>
            {progressCard}
            <View>
              {connection.legs.map((leg, index) => {
                const navParams = gpsState === 'ok' && isLegNearUserForNav(leg, location)
                  ? buildLegNavParams(connection, index) : null;
                return (
                  <LegCard
                    key={leg.id}
                    leg={leg}
                    legs={connection.legs}
                    index={index}
                    onStartBikeNav={navParams?.mode === 'bike' ? () => nav.push('BikeNav', navParams) : undefined}
                    onStartWalkNav={navParams?.mode === 'walk' ? () => nav.push('BikeNav', navParams) : undefined}
                  />
                );
              })}
            </View>
          </Page>
        </>
      )}

      {sameCity && (() => {
        const shareButton = (
          <Pressable label={s.share.share} onPress={() => setSharing(true)}
            layout={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.full }}>
            <Icon name="share" size={20} color={scheme.onSurface} />
          </Pressable>
        );
        const detailsButton = (
          <Pressable label={s.routeDetails.title} onPress={() => nav.push('Connection', { connection })}
            layout={{ minHeight: 48, paddingHorizontal: 14, flex: ended ? 1 : undefined,
              flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 }}
            style={{
              background: ended ? scheme.primary : scheme.surfaceContainerHigh,
              cornerRadius: shape.full,
            }}>
            <Icon name="alt-route" size={19} color={ended ? scheme.onPrimary : scheme.onSurface} />
            <Text fontSize={14.5} fontWeight="bold" color={ended ? scheme.onPrimary : scheme.onSurface}>
              {s.routeDetails.title}
            </Text>
          </Pressable>
        );
        const trailing = (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            {detailsButton}
            {shareButton}
          </View>
        );
        return (
          <View layout={{ position: 'absolute', left: 0, right: 0, bottom: 0,
            paddingTop: 10, paddingBottom: Math.max(insets.bottom, 12),
            paddingLeft: insets.left + 14, paddingRight: insets.right + 14 }}
            style={{ background: scheme.surface }}>
            <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, height: 0.5 }}
              style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
            {!ended ? <TripTracking connection={connection} shared bar trailing={trailing} /> : (
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                {detailsButton}
                {shareButton}
              </View>
            )}
          </View>
        );
      })()}
      {sharing && <ShareSheet journey={journey} onClose={() => setSharing(false)} />}
    </View>
  );
}
