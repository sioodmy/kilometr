import { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Text, View, useSafeAreaInsets } from 'nitro-ui-renderer';
import { ImageLoader } from 'nitro-ui-renderer/hybrids';
import { OfflineFiles } from 'app-offlinefiles';
import { RoutingService } from '../../src/services/api';
import { checkTicketCompensation } from '../../src/services/notifications/ticketCompensation';
import { deleteTicketForConnection, getTicketForConnection, importTicketPdf, openTicketPdf, type AttachedRailTicket } from '../../src/services/ticketStorage';
import { getTrainLegSummary, openKoleoRoute, stripAgencyPrefix } from '../../src/services/ticketing';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, IconWell, JourneyActionTile } from './Controls';
import { Icon } from './icons';
import { IconButton, Page, Pressable, SheetHandle } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import type { Connection } from '../../src/types/models';
import { useFocusEffect } from './platform/focus';
import { haptic, useEntrance } from './Motion';
import { useSheetPan } from './RouteSheet';

export function useRailTicket(connection?: Connection) {
  const current = useRef(connection);
  current.current = connection;
  const [state, setState] = useState<{ id: string; ticket: AttachedRailTicket | null; failed?: boolean }>();
  const id = connection?.id;
  const setTicket = useCallback((ticket: AttachedRailTicket | null) => {
    if (id) setState({ id, ticket });
  }, [id]);
  useFocusEffect(useCallback(() => {
    if (!id) return;
    let active = true;
    void getTicketForConnection(id, current.current).then((value) => {
      if (active) setTicket(value);
    }).catch(() => {
      if (active) setState({ id, ticket: null, failed: true });
    });
    return () => { active = false; };
  }, [id, setTicket]));
  const loaded = state?.id === id ? state : undefined;
  return { ticket: loaded?.ticket, failed: loaded?.failed, setTicket };
}

export function TicketTile({ connection, ticket, onPress }: {
  connection: Connection;
  ticket?: AttachedRailTicket | null;
  onPress: () => void;
}) {
  const s = useStrings().railTickets;
  const summary = getTrainLegSummary(connection);
  const meta = ticket?.metadata;
  const raw = meta?.trainNumber || summary?.trainNumber;
  const number = raw ? stripAgencyPrefix(raw, summary?.agency) : undefined;
  const title = !ticket ? s.attachedTitle : !number ? s.ticketFallback
    : summary?.agency ? s.agencyTrain(summary.agency, number) : number;
  const subtitle = ticket ? s.attachedDetails(meta?.wagon, meta?.seat, meta?.seatType) || s.showShort : s.buyOrAdd;
  return (
    <JourneyActionTile title={title} detail={subtitle} onPress={onPress} tonal={!!ticket}
      icon={ticket ? 'qr-code' : 'confirmation-number'} iconColor={scheme.primary} />
  );
}

export function RailTicket() {
  const { params: { connection } } = useKilometrRoute<'RailTicket'>();
  const nav = useKilometrNavigation();
  const ticket = useRailTicket(connection);
  return <RailTicketPanel connection={connection} {...ticket} onClose={nav.goBack} />;
}

export function RailTicketPanel({ connection, ticket, failed, setTicket, onClose, sheet = false }: {
  connection: Connection;
  ticket: AttachedRailTicket | null | undefined;
  failed?: boolean;
  setTicket: (ticket: AttachedRailTicket | null) => void;
  onClose: () => void;
  sheet?: boolean;
}) {
  const nav = useKilometrNavigation();
  const strings = useStrings();
  const s = strings.railTickets;
  const summary = getTrainLegSummary(connection);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [segment, setSegment] = useState(0);
  const pending = useRef(false);
  const insets = useSafeAreaInsets();
  const sheetView = useEntrance(0, 340, 1, 0, sheet);
  const close = useCallback(() => {
    if (!pending.current) onClose();
  }, [onClose]);
  const pan = useSheetPan(sheetView, close, busy);
  const barcodeUris = ticket?.barcodeUris?.length
    ? ticket.barcodeUris : ticket?.barcodeUri ? [ticket.barcodeUri] : [];
  const barcodeUri = barcodeUris[segment];

  useEffect(() => {
    nav.setOptions({ onAndroidBackPress: close });
    return () => nav.setOptions({ onAndroidBackPress: undefined });
  }, [close, nav]);

  async function run(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    try { await operation(); } catch { setMessage(s.importError); } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function attach() {
    const result = await importTicketPdf(connection.id, connection);
    if (result.status === 'cancelled') return;
    if (result.status === 'attached') {
      setTicket(result.ticket);
      setSegment(0);
      haptic('success');
      await RoutingService.saveRoute(connection).catch(() => undefined);
      void checkTicketCompensation();
      return;
    }
    haptic('warning');
    const errors = {
      tooLarge: s.rejectTooLargeBody, notTicket: s.rejectNotTicketBody,
      wrongDate: result.ticketDate && result.connectionDate
        ? s.rejectWrongDateBody(result.ticketDate, result.connectionDate) : s.rejectWrongDateTitle,
      wrongTrain: result.ticketTrainNumber && result.connectionTrainNumber
        ? s.rejectWrongTrainBody(result.ticketTrainNumber, result.connectionTrainNumber) : s.rejectWrongTrainTitle,
    };
    setMessage(errors[result.reason]);
  }

  const meta = ticket?.metadata;
  const details = meta ? [
    meta.trainNumber ? s.trainLabel(meta.trainNumber) : '',
    s.attachedDetails(meta.wagon, meta.seat, meta.seatType),
  ].filter(Boolean).join(' · ') : '';

  const content = (
    <Page standalone={!sheet} top={sheet ? 0 : 10} gap={14} horizontal={20}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontWeight="bold" fontSize={21} color={scheme.onSurface}>{details || s.deckSheetTitle}</Text>
          {summary && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Text numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} fontSize={14} color={scheme.onSurfaceVariant}>
                {summary.fromStation}
              </Text>
              <Icon name="arrow-forward" size={14} color={scheme.onSurfaceVariant} />
              <Text numberOfLines={1} layout={{ flexShrink: 1, minWidth: 0 }} fontSize={14} color={scheme.onSurfaceVariant}>
                {summary.toStation}
              </Text>
            </View>
          )}
        </View>
        <IconButton icon="close" label={strings.common.close} onPress={close} disabled={busy} />
      </View>
      {ticket === undefined ? <Text color={scheme.onSurfaceVariant}>{s.loading}</Text> : ticket ? <>
        {barcodeUris.length > 1 && <Button icon="layers" title={s.inspectionSegmentLabel(segment + 1, barcodeUris.length)}
          label={s.inspectionSegmentA11y(segment + 1, barcodeUris.length)}
          onPress={() => setSegment((segment + 1) % barcodeUris.length)} />}
        {barcodeUri ? (
          <View layout={{ width: '100%', maxWidth: 360, alignSelf: 'center', padding: 24, alignItems: 'center' }}
            style={{ background: '#FFFFFF', cornerRadius: 26 }}>
            <Barcode key={barcodeUri} uri={barcodeUri} />
          </View>
        ) : <Text fontSize={15} color={scheme.onSurfaceVariant}>{s.inspectionNoBarcode}</Text>}
        <Text fontSize={13} numberOfLines={2} color={scheme.onSurfaceVariant}>{s.fileLabel(ticket.fileName)}</Text>
        <Button variant="filled" icon="picture-as-pdf" title={s.showTicket} disabled={busy}
          onPress={() => { void run(async () => { if (!await openTicketPdf(ticket)) setMessage(s.importError); }); }} />
        {confirm ? <Card gap={12} padding={16}>
          <Text fontWeight="bold" color={scheme.onSurface}>{s.deleteTicketTitle}</Text>
          <Text color={scheme.onSurfaceVariant}>{s.deleteTicketBody}</Text>
          <Button title={strings.common.cancel} disabled={busy} onPress={() => setConfirm(false)} />
          <Button variant="error" title={s.deleteTicket} disabled={busy} onPress={() => {
            void run(async () => {
              await deleteTicketForConnection(ticket.connectionId);
              setTicket(null);
              onClose();
            });
          }} />
        </Card> : <Button variant="ghost" icon="delete" title={s.removeTicket} onPress={() => setConfirm(true)} />}
      </> : <>
        <Pressable label={s.buyKoleo} disabled={busy} onPress={() => {
          void run(async () => {
            if (await openKoleoRoute(connection)) onClose();
            else setMessage(s.koleoOpenFailBody);
          });
        }} layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 18, minHeight: 84 }}
          style={{ background: scheme.primaryContainer, cornerRadius: shape.extraLarge }}>
          <IconWell icon="train" size={44} iconSize={22} background={scheme.primary} color={scheme.onPrimary} />
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.buyKoleo}</Text>
            <Text fontSize={13} color={scheme.onPrimaryContainer}>{s.koleoDesc}</Text>
          </View>
          <Icon name="open-in-new" size={20} color={scheme.onPrimaryContainer} />
        </Pressable>
        <Pressable label={s.attachPdf} disabled={busy} onPress={() => void run(attach)}
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 18, minHeight: 84 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}>
          <IconWell icon="upload-file" size={44} iconSize={22} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={16} fontWeight="bold" color={scheme.onSurface}>{busy ? s.loading : s.attachPdf}</Text>
            <Text fontSize={13} color={scheme.onSurfaceVariant}>{s.attachPdfDesc}</Text>
          </View>
          <Icon name="chevron-right" />
        </Pressable>
      </>}
      {(message || failed) && <Text fontSize={15} color={scheme.error}>{message || s.importError}</Text>}
    </Page>
  );

  if (!sheet) return <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>{content}</View>;

  return (
    <View layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, justifyContent: 'flex-end' }}>
      <Pressable label={strings.common.close} haptic="none" onPress={close} disabled={busy}
        layout={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 }}
        style={{ background: scheme.scrim, opacity: 0.6 }} />
      <View ref={sheetView} layout={{ height: ticket ? '90%' : '60%', flexShrink: 1,
        marginTop: insets.top + 10, overflow: 'hidden' }}
        style={{ background: scheme.surface, cornerRadius: 28, maskedCorners: ['topLeft', 'topRight'] }}>
        <View gestureRecognizers={[pan]}><SheetHandle /></View>
        {content}
      </View>
    </View>
  );
}

function Barcode({ uri }: { uri: string }) {
  const [image] = useState(() => new ImageLoader(() => OfflineFiles.read(uri)));
  return <Image image={image} resizeMode="contain" layout={{ width: '100%', aspectRatio: 1 }} />;
}
