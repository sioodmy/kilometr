import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { getForegroundPermissionsAsync } from './platform/location';
import { FavoritesService, LocationService, SearchService } from '../../src/services/api';
import { useActiveCityId } from '../../src/services/cityStore';
import { useRoutingSettings } from '../../src/services/settings';
import {
  buildSyntheticTicketConnection,
  isTicketDeparted,
  planStationAccess,
  prependStationAccessToConnection,
  resolveRailStationByName,
  resolveTicketBaseConnection,
  resolveTrainDepartSec,
  type AccessOrigin,
  type ResolvedRailStation,
  type StationAccessOption,
  type StationAccessResult,
} from '../../src/services/stationAccess';
import {
  deleteTicketById,
  getTicketById,
  openTicketPdf,
  type AttachedRailTicket,
} from '../../src/services/ticketStorage';
import { isTrainLeg } from '../../src/services/railIdentity';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import type { Connection, SavedPlace, Suggestion } from '../../src/types/models';
import { LegCard, ScreenHeader } from './ConnectionVisuals';
import { Button, Card, SectionLabel } from './Controls';
import { Icon } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { haptic, Reveal } from './Motion';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { RailDownload } from './RailInfo';
import { RailPlatformSign } from './RailPlatformSign';
import { RailTicketPanel } from './RailTicket';
import { formatTicketDateBadge } from './RailTicketCard';
import { SearchSheet } from './SearchSheet';
import { formatShortDistance, StationAccessVariantList } from './StationAccessSection';
import { formatStopTitle } from './textFormat';

const EMPTY_SUGGESTIONS: Suggestion[] = [];

export function RailTicketJourney() {
  const { params } = useKilometrRoute<'TicketJourney'>();
  const nav = useKilometrNavigation();
  const s = useStrings();
  const rt = s.railTickets;
  const insets = useSafeAreaInsets();
  const city = useActiveCityId();
  const { settings } = useRoutingSettings();

  const [ticket, setTicket] = useState<AttachedRailTicket>(params.ticket);
  const [showCodeSheet, setShowCodeSheet] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pdfError, setPdfError] = useState('');
  const [busyDelete, setBusyDelete] = useState(false);

  const [fromStation, setFromStation] = useState<ResolvedRailStation | null>(null);
  const [toStation, setToStation] = useState<ResolvedRailStation | null>(null);
  const [missingRailDb, setMissingRailDb] = useState(false);
  const [stationResolved, setStationResolved] = useState(false);
  const [baseConnection, setBaseConnection] = useState<Connection>(() =>
    buildSyntheticTicketConnection(params.ticket, null, null),
  );

  const [origin, setOrigin] = useState<AccessOrigin | null>(null);
  const [customOrigin, setCustomOrigin] = useState(false);
  const [locating, setLocating] = useState(true);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessResult, setAccessResult] = useState<StationAccessResult | null>(null);
  const [selectedOptionId, setSelectedOptionId] = useState<string>();
  const [railReloadTick, setRailReloadTick] = useState(0);

  // Arkusz wyboru innego punktu startowego (np. "jak dojadę z pracy lub hotelu")
  const [originSheetOpen, setOriginSheetOpen] = useState(false);
  const [originQuery, setOriginQuery] = useState('');
  const [originResults, setOriginResults] = useState<Suggestion[]>(EMPTY_SUGGESTIONS);
  const [originResultsQuery, setOriginResultsQuery] = useState('');
  const [originSearchLoading, setOriginSearchLoading] = useState(false);
  const [recentHistory, setRecentHistory] = useState<Suggestion[]>([]);
  const [savedPlaces, setSavedPlaces] = useState<SavedPlace[]>([]);
  const originRequestId = useRef(0);

  const meta = ticket.metadata;
  const departed = isTicketDeparted(ticket);
  const serviceDate = ticket.tripDate ?? meta.departDate;

  // Odśwież bilet po ID, żeby mieć zaktualizowane ścieżki kodów kreskowych.
  useEffect(() => {
    let active = true;
    void getTicketById(params.ticket.id).then((fresh) => {
      if (active && fresh) setTicket(fresh);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [params.ticket.id]);

  // Rozwiąż stacje z biletu i dopasuj ewentualny realny kurs w bazie kolejowej `polska`.
  useEffect(() => {
    let active = true;
    setStationResolved(false);
    void (async () => {
      const [fromRes, toRes] = await Promise.all([
        resolveRailStationByName(meta.fromStation),
        resolveRailStationByName(meta.toStation),
      ]);
      if (!active) return;
      setFromStation(fromRes.station);
      setToStation(toRes.station);
      setMissingRailDb(fromRes.missingRailDb);
      setStationResolved(true);

      const resolvedConn = await resolveTicketBaseConnection(ticket, fromRes.station, toRes.station);
      if (active) setBaseConnection(resolvedConn);
    })();
    return () => { active = false; };
  }, [meta.fromStation, meta.toStation, railReloadTick, ticket]);

  // Pobierz aktualną pozycję GPS jako domyślny punkt startowy dojazdu na dworzec.
  useEffect(() => {
    if (customOrigin) return;
    let active = true;
    setLocating(true);
    void getForegroundPermissionsAsync()
      .then(async ({ granted }) => {
        if (!active || customOrigin) return;
        if (!granted) {
          setOrigin(null);
          setLocating(false);
          return;
        }
        const loc = await LocationService.getCurrentLocation();
        if (!active || customOrigin) return;
        if (Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
          setOrigin({
            title: loc.title || s.home.gpsTitle,
            lat: loc.lat,
            lon: loc.lon,
            stopId: loc.stopId ?? undefined,
          });
        }
        setLocating(false);
      })
      .catch(() => {
        if (active) setLocating(false);
      });
    return () => { active = false; };
  }, [customOrigin, s.home.gpsTitle]);

  // Wyznacz warianty dojazdu na dworzec odjazdu z biletu.
  useEffect(() => {
    if (!stationResolved) return;
    if (departed) {
      setAccessResult({ status: 'departed', station: fromStation ?? undefined });
      return;
    }
    if (!fromStation) {
      setAccessResult(missingRailDb ? { status: 'missingRailDb' } : { status: 'stationNotFound' });
      return;
    }
    if (!origin) {
      setAccessResult(null);
      return;
    }
    const trainDepartSec = resolveTrainDepartSec(meta.departTime, serviceDate);
    if (trainDepartSec == null) {
      setAccessResult(null);
      return;
    }

    let active = true;
    setAccessLoading(true);
    void planStationAccess({
      origin,
      station: fromStation,
      trainDepartSec,
      serviceDate,
      settings,
    })
      .then((res) => {
        if (!active) return;
        setAccessResult(res);
        if (res.status === 'ready') {
          const recommended = res.options.find((o) => o.recommended) ?? res.options[0];
          setSelectedOptionId(recommended?.id);
        } else {
          setSelectedOptionId(undefined);
        }
      })
      .catch(() => {
        if (active) {
          setAccessResult({
            status: 'noRoutes',
            station: fromStation,
            distanceM: 0,
          });
        }
      })
      .finally(() => {
        if (active) setAccessLoading(false);
      });
    return () => { active = false; };
  }, [departed, fromStation, meta.departTime, missingRailDb, origin, serviceDate, settings, stationResolved]);

  // Obsługa wyszukiwania punktu startowego w SearchSheet.
  useEffect(() => {
    if (!originSheetOpen) return;
    void SearchService.recent().then(setRecentHistory).catch(() => undefined);
    void FavoritesService.list().then(setSavedPlaces).catch(() => undefined);
  }, [originSheetOpen, city]);

  useEffect(() => {
    if (!originSheetOpen) return;
    const text = originQuery.trim();
    if (!text) {
      setOriginResults(EMPTY_SUGGESTIONS);
      setOriginResultsQuery('');
      setOriginSearchLoading(false);
      return;
    }
    const req = ++originRequestId.current;
    setOriginSearchLoading(true);
    const coords = fromStation ? { lat: fromStation.lat, lon: fromStation.lon } : undefined;
    void SearchService.search(text, coords, 'ticket-origin-sheet', (partial) => {
      if (originRequestId.current === req && partial.length > 0) {
        setOriginResults(partial);
        setOriginResultsQuery(text);
      }
    })
      .then((matches) => {
        if (originRequestId.current === req) {
          setOriginResults(matches);
          setOriginResultsQuery(text);
          setOriginSearchLoading(false);
        }
      })
      .catch(() => {
        if (originRequestId.current === req) {
          setOriginSearchLoading(false);
        }
      });
    return () => { SearchService.cancel('ticket-origin-sheet'); };
  }, [fromStation, originQuery, originSheetOpen]);

  const selectedOption: StationAccessOption | undefined = useMemo(() => {
    if (accessResult?.status !== 'ready') return undefined;
    return (
      accessResult.options.find((o) => o.id === selectedOptionId) ??
      accessResult.options.find((o) => o.recommended) ??
      accessResult.options[0]
    );
  }, [accessResult, selectedOptionId]);

  const fullConnection = useMemo(() => {
    if (!selectedOption) return baseConnection;
    return prependStationAccessToConnection(baseConnection, selectedOption.connection);
  }, [baseConnection, selectedOption]);

  const trainLeg = useMemo(() => baseConnection.legs.find(isTrainLeg), [baseConnection]);
  const fromTitle = formatStopTitle(fromStation?.name ?? meta.fromStation ?? '');
  const toTitle = formatStopTitle(toStation?.name ?? meta.toStation ?? '');
  const dateBadge = formatTicketDateBadge(serviceDate, s);
  const seatDetails = rt.attachedDetails(meta.wagon, meta.seat, meta.seatType);
  const trainLabel = [meta.trainNumber, meta.trainName].filter(Boolean).join(' ')
    || meta.carrier
    || rt.attachedTitle;
  const savedQuick = useMemo<Suggestion[]>(
    () =>
      savedPlaces.map((p) => ({
        id: p.placeId,
        title: p.name,
        address: p.address,
        kind: 'place',
        lat: p.lat,
        lon: p.lon,
        savedIcon: p.icon,
      })),
    [savedPlaces],
  );

  const openFullRoute = useCallback(() => {
    haptic('medium');
    nav.push('Connection', { connection: fullConnection });
  }, [fullConnection, nav]);

  const handleDelete = useCallback(async () => {
    if (busyDelete) return;
    setBusyDelete(true);
    try {
      await deleteTicketById(ticket.id);
      haptic('light');
      nav.goBack();
    } finally {
      setBusyDelete(false);
    }
  }, [busyDelete, nav, ticket.id]);

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={rt.journeyTitle} back={nav.goBack} />

      <Page horizontal={14} gap={14} top={6} bottom={insets.bottom + 24}>
        {/* Karta biletu (boarding pass) */}
        <Reveal y={8}>
          <View
            layout={{ borderWidth: 1, overflow: 'hidden' }}
            style={{
              background: scheme.surfaceContainerHigh,
              borderColor: departed ? scheme.outlineVariant : scheme.primary,
              cornerRadius: 26,
              cornerCurve: 'continuous',
            }}
          >
            <View
              layout={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
                paddingHorizontal: 16,
                paddingVertical: 12,
              }}
              style={{ background: departed ? scheme.surfaceContainerHighest : scheme.primaryContainer }}
            >
              <Icon
                name="train"
                size={19}
                color={departed ? scheme.onSurfaceVariant : scheme.onPrimaryContainer}
              />
              <View layout={{ flex: 1, minWidth: 0 }}>
                <Text
                  fontSize={15}
                  fontWeight="bold"
                  numberOfLines={1}
                  color={departed ? scheme.onSurfaceVariant : scheme.onPrimaryContainer}
                >
                  {trainLabel}
                </Text>
                {meta.carrier && meta.trainNumber && (
                  <Text
                    fontSize={12}
                    numberOfLines={1}
                    color={departed ? scheme.onSurfaceVariant : scheme.onPrimaryContainer}
                  >
                    {meta.carrier}
                  </Text>
                )}
              </View>
              {(departed ? rt.cardDeparted : dateBadge) && (
                <View
                  layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
                  style={{
                    background: departed ? scheme.surfaceContainer : scheme.primary,
                    cornerRadius: shape.full,
                  }}
                >
                  <Text
                    fontSize={12}
                    fontWeight="bold"
                    color={departed ? scheme.onSurfaceVariant : scheme.onPrimary}
                  >
                    {departed ? rt.cardDeparted : dateBadge}
                  </Text>
                </View>
              )}
            </View>

            <View layout={{ padding: 16, gap: 12 }}>
              {(meta.departTime || meta.arriveTime) && (
                <View layout={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
                  {meta.departTime && (
                    <Text fontSize={28} fontWeight="bold" color={scheme.onSurface}>
                      {meta.departTime}
                    </Text>
                  )}
                  {meta.departTime && meta.arriveTime && (
                    <Icon name="arrow-forward" size={18} color={scheme.onSurfaceVariant} />
                  )}
                  {meta.arriveTime && (
                    <Text fontSize={22} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                      {meta.arriveTime}
                    </Text>
                  )}
                </View>
              )}

              {(fromTitle || toTitle) && (
                <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  <Text fontSize={17} fontWeight="bold" color={scheme.onSurface}>
                    {fromTitle || rt.ticketFallback}
                  </Text>
                  {toTitle ? (
                    <>
                      <Icon name="arrow-forward" size={16} color={scheme.primary} />
                      <Text fontSize={17} fontWeight="bold" color={scheme.onSurface}>
                        {toTitle}
                      </Text>
                    </>
                  ) : null}
                </View>
              )}

              {(trainLeg?.platformCode || trainLeg?.trackCode) && (
                <RailPlatformSign platform={trainLeg.platformCode} track={trainLeg.trackCode} />
              )}

              {(seatDetails || meta.ticketClass || meta.tariff) && (
                <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {seatDetails ? (
                    <View
                      layout={{ paddingHorizontal: 10, paddingVertical: 5 }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}
                    >
                      <Text fontSize={12.5} fontWeight="semibold" color={scheme.onSurface}>
                        {seatDetails}
                      </Text>
                    </View>
                  ) : null}
                  {meta.ticketClass ? (
                    <View
                      layout={{ paddingHorizontal: 10, paddingVertical: 5 }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}
                    >
                      <Text fontSize={12.5} fontWeight="medium" color={scheme.onSurfaceVariant}>
                        {rt.classLabel(meta.ticketClass)}
                      </Text>
                    </View>
                  ) : null}
                  {meta.tariff ? (
                    <View
                      layout={{ paddingHorizontal: 10, paddingVertical: 5 }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}
                    >
                      <Text fontSize={12.5} fontWeight="medium" color={scheme.onSurfaceVariant}>
                        {meta.tariff}
                      </Text>
                    </View>
                  ) : null}
                </View>
              )}

              {/* Dwa główne przyciski obsługi biletu: kod do kontroli i PDF */}
              <View layout={{ flexDirection: 'row', gap: 8, marginTop: 2 }}>
                <View layout={{ flex: 1, minWidth: 0 }}>
                  <Button
                    variant="filled"
                    icon="qr-code"
                    title={rt.showCode}
                    onPress={() => setShowCodeSheet(true)}
                  />
                </View>
                <View layout={{ flex: 1, minWidth: 0 }}>
                  <Button
                    variant="tonal"
                    icon="picture-as-pdf"
                    title={rt.openPdf}
                    onPress={() => {
                      setPdfError('');
                      void openTicketPdf(ticket).then((ok) => {
                        if (!ok) setPdfError(rt.importError);
                      });
                    }}
                  />
                </View>
              </View>
              {pdfError ? (
                <Text fontSize={13} color={scheme.error}>{pdfError}</Text>
              ) : null}
            </View>
          </View>
        </Reveal>

        {/* Sekcja: Dojazd na dworzec */}
        <Reveal index={1} y={10}>
          <View layout={{ gap: 10 }}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text fontSize={18} fontWeight="bold" layout={{ flex: 1, minWidth: 0 }} color={scheme.onSurface}>
                {fromTitle ? rt.accessToStation(fromTitle) : rt.accessHeading}
              </Text>
              {!departed && fromStation && (
                <Pressable
                  label={rt.accessChangeOrigin}
                  onPress={() => {
                    setOriginQuery('');
                    setOriginSheetOpen(true);
                  }}
                  layout={{ minHeight: 44, justifyContent: 'center' }}
                >
                  <View
                    layout={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 12, paddingVertical: 7 }}
                    style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}
                  >
                    <Icon name={customOrigin ? 'location-on' : 'my-location'} size={15} color={scheme.primary} />
                    <Text fontSize={12.5} fontWeight="semibold" color={scheme.primary}>
                      {rt.accessChangeOrigin}
                    </Text>
                  </View>
                </Pressable>
              )}
            </View>

            {origin && !departed && fromStation && (
              <Text fontSize={13} color={scheme.onSurfaceVariant} layout={{ paddingHorizontal: 2 }}>
                {rt.accessFromLabel(formatStopTitle(origin.title))}
              </Text>
            )}

            {departed ? (
              <Card gap={6} padding={16} elevated>
                <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{rt.accessDepartedTitle}</Text>
                <Text fontSize={13.5} color={scheme.onSurfaceVariant}>{rt.accessDepartedBody}</Text>
              </Card>
            ) : missingRailDb && !fromStation ? (
              <RailDownload onReady={() => setRailReloadTick((n) => n + 1)} />
            ) : !stationResolved || locating || accessLoading ? (
              <Card gap={6} padding={16} elevated>
                <Text fontSize={14} color={scheme.onSurfaceVariant}>{rt.accessLoading}</Text>
              </Card>
            ) : !fromStation ? (
              <Card gap={6} padding={16} elevated>
                <Text fontSize={13.5} color={scheme.onSurfaceVariant}>{rt.accessStationUnknownBody}</Text>
              </Card>
            ) : !origin ? (
              <Card gap={10} padding={16} elevated>
                <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{rt.accessNoLocationTitle}</Text>
                <Text fontSize={13.5} color={scheme.onSurfaceVariant}>{rt.accessNoLocationBody}</Text>
                <Button
                  variant="tonal"
                  icon="location-on"
                  title={rt.accessChangeOrigin}
                  onPress={() => {
                    setOriginQuery('');
                    setOriginSheetOpen(true);
                  }}
                />
              </Card>
            ) : accessResult?.status === 'ready' ? (
              <View layout={{ gap: 12 }}>
                <StationAccessVariantList
                  options={accessResult.options}
                  selectedId={selectedOption?.id}
                  onSelect={(opt) => setSelectedOptionId(opt.id)}
                />

                {selectedOption && (
                  <View layout={{ gap: 8 }}>
                    {selectedOption.connection.legs.map((leg, index) => (
                      <LegCard
                        key={`${selectedOption.id}-${leg.id}`}
                        leg={leg}
                        legs={selectedOption.connection.legs}
                        index={index}
                      />
                    ))}
                    <Button
                      variant="filled"
                      icon="route"
                      title={rt.accessOpenFullRoute}
                      onPress={openFullRoute}
                    />
                  </View>
                )}
              </View>
            ) : accessResult?.status === 'atStation' ? (
              <Card gap={10} padding={16} elevated>
                <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{rt.accessAtStationTitle}</Text>
                <Text fontSize={13.5} color={scheme.onSurfaceVariant}>
                  {rt.accessAtStationBody(fromTitle, formatShortDistance(accessResult.distanceM))}
                </Text>
                <Button variant="tonal" icon="train" title={rt.accessOpenTrainOnly} onPress={openFullRoute} />
              </Card>
            ) : accessResult?.status === 'tooFar' ? (
              <Card gap={10} padding={16} elevated>
                <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>
                  {rt.accessTooFarTitle(fromTitle)}
                </Text>
                <Text fontSize={13.5} color={scheme.onSurfaceVariant}>
                  {rt.accessTooFarBody(formatShortDistance(accessResult.distanceM))}
                </Text>
                <Button
                  variant="tonal"
                  icon="location-on"
                  title={rt.accessChangeOrigin}
                  onPress={() => {
                    setOriginQuery('');
                    setOriginSheetOpen(true);
                  }}
                />
              </Card>
            ) : accessResult?.status === 'missingCityDb' ? (
              <Card gap={10} padding={16} elevated>
                <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>
                  {rt.accessMissingCityTitle(s.city.name(accessResult.cityId))}
                </Text>
                <Text fontSize={13.5} color={scheme.onSurfaceVariant}>{rt.accessMissingCityBody}</Text>
                <Button
                  variant="tonal"
                  icon="download"
                  title={s.onboarding.cityTitle}
                  onPress={() => nav.push('City', { onboarding: false })}
                />
              </Card>
            ) : (
              <Card gap={10} padding={16} elevated>
                <Text fontSize={15} fontWeight="bold" color={scheme.onSurface}>{rt.accessNoRoutesTitle}</Text>
                <Text fontSize={13.5} color={scheme.onSurfaceVariant}>{rt.accessNoRoutesBody}</Text>
                <Button variant="tonal" icon="train" title={rt.accessOpenTrainOnly} onPress={openFullRoute} />
              </Card>
            )}
          </View>
        </Reveal>

        {/* Plik i usuwanie biletu */}
        <Reveal index={2} y={10}>
          <View layout={{ gap: 8, marginTop: 4 }}>
            <SectionLabel>{rt.fileLabel(ticket.fileName)}</SectionLabel>
            {confirmDelete ? (
              <Card gap={10} padding={16} elevated>
                <Text fontWeight="bold" color={scheme.onSurface}>{rt.deleteTicketTitle}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>
                  {rt.deleteTicketBody}
                </Text>
                <View layout={{ flexDirection: 'row', gap: 8 }}>
                  <View layout={{ flex: 1 }}>
                    <Button title={s.common.cancel} disabled={busyDelete} onPress={() => setConfirmDelete(false)} />
                  </View>
                  <View layout={{ flex: 1 }}>
                    <Button
                      variant="error"
                      title={rt.deleteTicket}
                      disabled={busyDelete}
                      onPress={() => { void handleDelete(); }}
                    />
                  </View>
                </View>
              </Card>
            ) : (
              <Button variant="ghost" icon="delete" title={rt.deleteTicket} onPress={() => setConfirmDelete(true)} />
            )}
          </View>
        </Reveal>
      </Page>

      {showCodeSheet && (
        <RailTicketPanel
          connection={baseConnection}
          ticket={ticket}
          setTicket={(next) => {
            if (!next) {
              setShowCodeSheet(false);
              nav.goBack();
            } else {
              setTicket(next);
            }
          }}
          onClose={() => setShowCodeSheet(false)}
          sheet
        />
      )}

      {originSheetOpen && (
        <SearchSheet
          query={originQuery}
          loading={originSearchLoading}
          results={originResults}
          resultsQuery={originResultsQuery}
          recent={[
            {
              id: '__gps',
              title: s.home.gpsTitle,
              address: s.home.gpsAddressHome,
              kind: 'history',
              lat: 0,
              lon: 0,
            },
            ...recentHistory,
          ]}
          savedQuick={savedQuick}
          placeholder={s.home.searchPlaceholderFrom}
          field="from"
          otherTitle={fromTitle || undefined}
          onQuery={setOriginQuery}
          onClose={() => setOriginSheetOpen(false)}
          onSelect={(place) => {
            setOriginSheetOpen(false);
            if (place.id === '__gps') {
              setCustomOrigin(false);
              return;
            }
            setCustomOrigin(true);
            setOrigin({
              title: place.title,
              lat: place.lat,
              lon: place.lon,
            });
          }}
        />
      )}
    </View>
  );
}
