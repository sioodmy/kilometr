import { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Text, View } from 'nitro-ui-renderer';
import { ImageLoader } from 'nitro-ui-renderer/hybrids';
import { OfflineFiles } from 'app-offlinefiles';
import { deleteTicketForConnection, getTicketForConnection, importTicketPdf, openTicketPdf, type AttachedRailTicket } from '../../src/services/ticketStorage';
import { getTrainLegSummary, openKoleoRoute, stripAgencyPrefix } from '../../src/services/ticketing';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, IconWell } from './Controls';
import { Icon } from './icons';
import { IconButton, Page, Pressable, SheetHandle } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import type { Connection } from '../../src/types/models';
import { useFocusEffect } from './platform/focus';


export function TicketTile({ connection }: { connection: Connection }) {
  const s = useStrings().railTickets;
  const nav = useKilometrNavigation();
  const current = useRef(connection);
  current.current = connection;
  const [ticket, setTicket] = useState<AttachedRailTicket | null>(null);
  const id = connection.id;
  useFocusEffect(useCallback(() => {
    let active = true;
    setTicket(null);
    void getTicketForConnection(id, current.current).then((value) => {
      if (active) setTicket(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [id]));
  const summary = getTrainLegSummary(connection);
  const meta = ticket?.metadata;
  const raw = meta?.trainNumber || summary?.trainNumber;
  const number = raw ? stripAgencyPrefix(raw, summary?.agency) : undefined;
  const title = !ticket ? s.attachedTitle : !number ? s.ticketFallback
    : summary?.agency ? s.agencyTrain(summary.agency, number) : number;
  const subtitle = ticket ? s.attachedDetails(meta?.wagon, meta?.seat, meta?.seatType) || s.showShort : s.buyOrAdd;
  return (
    <Pressable label={title + '. ' + subtitle} onPress={() => nav.push('RailTicket', { connection, inspect: !!ticket })}
      layout={{ flexDirection: 'row', alignItems: 'center', padding: 14, gap: 10, flex: 1, minHeight: 70 }}
      style={{ background: ticket ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: 24 }}>
      <IconWell icon={ticket ? 'qr-code' : 'confirmation-number'} size={40} iconSize={21} radius={14} />
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontWeight="bold" fontSize={15} color={ticket ? scheme.onPrimaryContainer : scheme.onSurface}>{title}</Text>
        <Text fontSize={12} color={ticket ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{subtitle}</Text>
      </View>
      <Icon name="chevron-right" size={18} />
    </Pressable>
  );
}

export function RailTicket() {
  const { params: { connection, inspect } } = useKilometrRoute<'RailTicket'>();
  const nav = useKilometrNavigation();
  const strings = useStrings();
  const s = strings.railTickets;
  const summary = getTrainLegSummary(connection);
  const [ticket, setTicket] = useState<AttachedRailTicket | null>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [segment, setSegment] = useState(0);
  const barcodeUris = ticket?.barcodeUris?.length
    ? ticket.barcodeUris : ticket?.barcodeUri ? [ticket.barcodeUri] : [];
  const barcodeUri = barcodeUris[segment];

  useEffect(() => {
    let active = true;
    void getTicketForConnection(connection.id, connection).then((value) => {
      if (active) setTicket(value);
    }).catch(() => { if (active) { setTicket(null); setMessage(s.importError); } });
    return () => { active = false; };
  }, [connection, s.importError]);

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { await operation(); } catch { setMessage(s.importError); } finally { setBusy(false); }
  }

  async function attach() {
    const result = await importTicketPdf(connection.id, connection);
    if (result.status === 'cancelled') return;
    if (result.status === 'attached') {
      setTicket(result.ticket);
      setSegment(0);
      if (!inspect) nav.replace('RailTicket', { connection, inspect: true });
      return;
    }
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

  return (
    <Page top={0} gap={14} horizontal={20}>
      <SheetHandle />
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontWeight="bold" fontSize={21} color={scheme.onSurface}>{details || s.deckSheetTitle}</Text>
          {summary && <Text numberOfLines={2} fontSize={14} color={scheme.onSurfaceVariant}>
            {summary.fromStation} → {summary.toStation}
          </Text>}
        </View>
        <IconButton icon="close" label={strings.common.close} onPress={nav.goBack} />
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
            void run(async () => { await deleteTicketForConnection(ticket.connectionId); nav.goBack(); });
          }} />
        </Card> : <Button variant="ghost" icon="delete" title={s.removeTicket} onPress={() => setConfirm(true)} />}
      </> : <>
        <Pressable label={s.buyKoleo} disabled={busy} onPress={() => {
          void run(async () => { if (!await openKoleoRoute(connection)) setMessage(s.koleoOpenFailBody); });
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
      {message && <Text fontSize={15} color={scheme.error}>{message}</Text>}
    </Page>
  );
}

function Barcode({ uri }: { uri: string }) {
  const [image] = useState(() => new ImageLoader(() => OfflineFiles.read(uri)));
  return <Image image={image} resizeMode="contain" layout={{ width: '100%', aspectRatio: 1 }} />;
}
