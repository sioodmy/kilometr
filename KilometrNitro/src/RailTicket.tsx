import { useEffect, useState } from 'react';
import { Image, Text } from 'nitro-ui-renderer';
import { ImageLoader } from 'nitro-ui-renderer/hybrids';
import { deleteTicketForConnection, getTicketForConnection, importTicketPdf, openTicketPdf, type AttachedRailTicket } from '../../src/services/ticketStorage';
import { openKoleoRoute } from '../../src/services/ticketing';
import { scheme } from '../../src/theme/scheme';
import { Action, Page } from './layout';
import { useStrings } from './locale';
import { useKilometrRoute } from './navigation';
import { OfflineFiles } from 'app-offlinefiles';

export function RailTicket() {
  const { params: { connection } } = useKilometrRoute<'RailTicket'>();
  const strings = useStrings();
  const s = strings.railTickets;
  const [ticket, setTicket] = useState<AttachedRailTicket>();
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
      if (active) setTicket(value ?? undefined);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [connection]);

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await operation();
    } catch {
      setMessage(s.importError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Page>
      <Action title={s.buyOrAdd} detail={s.koleoDesc} onPress={() => {
        void openKoleoRoute(connection).then((opened) => { if (!opened) setMessage(s.koleoOpenFailBody); });
      }} />
      {ticket ? (
        <>
          <Text color={scheme.onSurface}>{s.fileLabel(ticket.fileName)}</Text>
          {barcodeUri && <Barcode key={barcodeUri} uri={barcodeUri} />}
          {barcodeUris.length > 1 && <Action title={s.inspectionSegmentLabel(segment + 1, barcodeUris.length)}
            onPress={() => setSegment((segment + 1) % barcodeUris.length)} />}
          <Action title={s.showTicket} onPress={() => {
            void run(async () => { if (!(await openTicketPdf(ticket))) setMessage(s.importError); });
          }} />
          {confirm ? (
            <>
              <Text color={scheme.onSurface}>{s.removeConfirmBody}</Text>
              <Action title={s.deleteTicket} onPress={() => {
                void run(async () => {
                  await deleteTicketForConnection(ticket.connectionId);
                  setTicket(undefined);
                  setConfirm(false);
                  setSegment(0);
                });
              }} />
              <Action title={strings.common.cancel} onPress={() => setConfirm(false)} />
            </>
          ) : <Action title={s.removeTicket} onPress={() => setConfirm(true)} />}
        </>
      ) : (
        <Action title={s.attachPdf} detail={s.attachPdfDesc} onPress={() => {
          void run(async () => {
            const result = await importTicketPdf(connection.id, connection);
            if (result.status === 'attached') {
              setTicket(result.ticket);
              setMessage(s.importSuccess);
            } else if (result.status === 'rejected') {
              const errors = {
                tooLarge: s.rejectTooLargeBody, notTicket: s.rejectNotTicketBody,
                wrongDate: s.rejectWrongDateTitle, wrongTrain: s.rejectWrongTrainTitle,
              };
              setMessage(errors[result.reason]);
            }
          });
        }} />
      )}
      {message && <Text color={scheme.onSurfaceVariant}>{message}</Text>}
    </Page>
  );
}

function Barcode({ uri }: { uri: string }) {
  const [image] = useState(() => new ImageLoader(() => OfflineFiles.read(uri)));
  return <Image image={image} layout={{ height: 240, width: '100%' }} />;
}
