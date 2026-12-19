import { useEffect, useState } from 'react';
import { Image, Text, View } from 'nitro-ui-renderer';
import { ImageLoader } from 'nitro-ui-renderer/hybrids';
import { OfflineFiles } from 'app-offlinefiles';
import { deleteTicketForConnection, getTicketForConnection, importTicketPdf, openTicketPdf, type AttachedRailTicket } from '../../src/services/ticketStorage';
import { openKoleoRoute } from '../../src/services/ticketing';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, IconWell } from './Controls';
import { Icon } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { ScreenHeader } from './ConnectionVisuals';

export function RailTicket() {
  const { params: { connection } } = useKilometrRoute<'RailTicket'>();
  const nav = useKilometrNavigation();
  const strings = useStrings();
  const s = strings.railTickets;
  const [ticket, setTicket] = useState<AttachedRailTicket>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [segment, setSegment] = useState(0);
  const [showBarcode, setShowBarcode] = useState(true);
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
    try { await operation(); } catch { setMessage(s.importError); } finally { setBusy(false); }
  }

  const meta = ticket?.metadata;
  const details = meta ? [
    meta.trainNumber ? s.trainLabel(meta.trainNumber) : '',
    meta.wagon ? s.wagonShort(meta.wagon) : '',
    meta.seat ? s.seatShort(meta.seat) : '',
  ].filter(Boolean).join(' · ') : '';

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.attachedTitle} back={nav.goBack} />
    <Page horizontal={16} gap={14}>
      <Pressable label={s.buyKoleo} onPress={() => {
        void openKoleoRoute(connection).then((opened) => { if (!opened) setMessage(s.koleoOpenFailBody); });
      }}
        layout={{ flexDirection: 'row', alignItems: 'center', gap: 14, padding: 18, minHeight: 76 }}
        style={{ background: scheme.primaryContainer, cornerRadius: shape.extraLarge }}>
        <IconWell icon="train" size={44} iconSize={22} background={scheme.primary} color={scheme.onPrimary} />
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.buyKoleo}</Text>
          <Text fontSize={type.bodySmall.fontSize} numberOfLines={2} color={scheme.onPrimaryContainer}>
            {connection.transfers > 0
              ? s.buyKoleoTransferSub(connection.fromTitle, connection.toTitle, connection.transfers)
              : s.buyKoleoSub(connection.fromTitle, connection.toTitle)}
          </Text>
        </View>
        <Icon name="open-in-new" size={20} color={scheme.onPrimaryContainer} />
      </Pressable>

      {ticket ? (
        <>
          <Card gap={14} padding={18}>
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <IconWell icon="confirmation-number" size={42} iconSize={22} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
              <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>
                  {details || s.attachedTitle}
                </Text>
                <Text fontSize={type.bodySmall.fontSize} numberOfLines={1} color={scheme.onSurfaceVariant}>
                  {s.fileLabel(ticket.fileName)}
                </Text>
              </View>
            </View>
            {barcodeUri && showBarcode && (
              <View layout={{ alignItems: 'center', padding: 18 }} style={{ background: '#FFFFFF', cornerRadius: shape.extraLarge }}>
                <Barcode key={barcodeUri} uri={barcodeUri} />
              </View>
            )}
            {barcodeUris.length > 1 && (
              <Button variant="tonal" icon="layers" title={s.inspectionSegmentLabel(segment + 1, barcodeUris.length)}
                onPress={() => setSegment((segment + 1) % barcodeUris.length)} />
            )}
            <View layout={{ flexDirection: 'row', gap: 8 }}>
              <View layout={{ flex: 1 }}>
                <Button variant="tonal" icon="visibility" title={showBarcode ? s.inspectCode : s.showShort}
                  onPress={() => setShowBarcode(!showBarcode)} />
              </View>
              <View layout={{ flex: 1 }}>
                <Button variant="outlined" icon="open-in-new" title={s.showTicket} onPress={() => {
                  void run(async () => { if (!(await openTicketPdf(ticket))) setMessage(s.importError); });
                }} />
              </View>
            </View>
            {confirm ? (
              <View layout={{ gap: 10, padding: 12 }} style={{ background: scheme.errorContainer, cornerRadius: shape.medium }}>
                <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" color={scheme.onErrorContainer}>{s.removeConfirmTitle}</Text>
                <Text fontSize={type.bodySmall.fontSize} color={scheme.onErrorContainer}>{s.removeConfirmBody}</Text>
                <View layout={{ flexDirection: 'row', gap: 8 }}>
                  <View layout={{ flex: 1 }}>
                    <Button variant="outlined" title={strings.common.cancel} onPress={() => setConfirm(false)} />
                  </View>
                  <View layout={{ flex: 1 }}>
                    <Button variant="error" title={s.deleteTicket} onPress={() => {
                      void run(async () => {
                        await deleteTicketForConnection(ticket.connectionId);
                        setTicket(undefined);
                        setConfirm(false);
                        setSegment(0);
                      });
                    }} />
                  </View>
                </View>
              </View>
            ) : (
              <Button variant="ghost" icon="delete" title={s.removeTicket} onPress={() => setConfirm(true)} />
            )}
          </Card>
        </>
      ) : (
        <Card gap={12} padding={18}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <IconWell icon="upload" size={42} iconSize={22} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.attachPdf}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.attachPdfDesc}</Text>
            </View>
          </View>
          <Button variant="outlined" icon="upload" disabled={busy} title={busy ? s.loading : s.attachPdf} onPress={() => {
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
        </Card>
      )}
      {message && (
        <View layout={{ padding: 12 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{message}</Text>
        </View>
      )}
    </Page>
    </View>
  );
}

function Barcode({ uri }: { uri: string }) {
  const [image] = useState(() => new ImageLoader(() => OfflineFiles.read(uri)));
  return <Image image={image} layout={{ height: 240, width: 240 }} />;
}
