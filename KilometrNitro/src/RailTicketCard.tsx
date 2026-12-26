import { Text, View } from 'nitro-ui-renderer';
import { calendarDayShiftFromToday, isTicketDeparted } from '../../src/services/stationAccess';
import type { AttachedRailTicket } from '../../src/services/ticketStorage';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Icon } from './icons';
import { Pressable } from './layout';
import { useStrings } from './locale';
import { formatStopTitle } from './textFormat';

export function formatTicketDateBadge(
  isoDate: string | undefined,
  s: ReturnType<typeof useStrings>,
): string | undefined {
  if (!isoDate) return undefined;
  const shift = calendarDayShiftFromToday(isoDate);
  if (shift === 0) return s.railTickets.cardToday;
  if (shift === 1) return s.railTickets.cardTomorrow;
  const parts = isoDate.split('-');
  if (parts.length === 3) {
    return `${parts[2]}.${parts[1]}`;
  }
  return isoDate;
}

/**
 * Przycisk dodawania dowolnego biletu kolejowego PDF (PKP Intercity, KOLEO, regionalni)
 * w sekcji zapisanych tras na ekranie głównym i na ekranie zapisanych tras.
 */
export function AddRailTicketButton({
  busy,
  error,
  prominent = false,
  onPress,
}: {
  busy: boolean;
  error?: string;
  prominent?: boolean;
  onPress: () => void;
}) {
  const s = useStrings();
  const rt = s.railTickets;
  return (
    <View layout={{ gap: 6 }}>
      <Pressable
        label={`${rt.addFromHomeTitle}, ${rt.addFromHomeDesc}`}
        disabled={busy}
        onPress={onPress}
        haptic="light"
        layout={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 14,
          paddingVertical: 13,
          minHeight: 68,
          borderWidth: prominent ? 0 : 0.5,
        }}
        style={{
          background: prominent ? scheme.primaryContainer : scheme.surfaceContainer,
          borderColor: scheme.outlineVariant,
          cornerRadius: 22,
          cornerCurve: 'continuous',
          opacity: busy ? 0.72 : 1,
        }}
      >
        <View
          layout={{ width: 42, height: 42, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{
            background: prominent ? scheme.primary : scheme.primaryContainer,
            cornerRadius: 15,
            cornerCurve: 'continuous',
          }}
        >
          <Icon
            name="confirmation-number"
            size={21}
            color={prominent ? scheme.onPrimary : scheme.onPrimaryContainer}
          />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            fontSize={15.5}
            fontWeight="bold"
            numberOfLines={1}
            color={prominent ? scheme.onPrimaryContainer : scheme.onSurface}
          >
            {busy ? rt.importing : rt.addFromHomeTitle}
          </Text>
          <Text
            fontSize={12.5}
            numberOfLines={2}
            color={prominent ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
          >
            {rt.addFromHomeDesc}
          </Text>
        </View>
        <View
          layout={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{
            background: prominent ? scheme.primary : scheme.surfaceContainerHigh,
            cornerRadius: shape.full,
          }}
        >
          <Icon
            name="upload-file"
            size={18}
            color={prominent ? scheme.onPrimary : scheme.primary}
          />
        </View>
      </Pressable>
      {error ? (
        <Text fontSize={type.bodySmall.fontSize} color={scheme.error} layout={{ paddingHorizontal: 4 }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Wyróżniająca się wizualnie karta biletu kolejowego na ekranie głównym (styl karty przejazdu).
 */
export function RailTicketCard({
  ticket,
  onPress,
}: {
  ticket: AttachedRailTicket;
  onPress: () => void;
}) {
  const s = useStrings();
  const rt = s.railTickets;
  const meta = ticket.metadata;
  const departed = isTicketDeparted(ticket);
  const fromTitle = meta.fromStation ? formatStopTitle(meta.fromStation) : undefined;
  const toTitle = meta.toStation ? formatStopTitle(meta.toStation) : undefined;
  const dateBadge = formatTicketDateBadge(ticket.tripDate ?? meta.departDate, s);
  const trainBadge = [meta.trainNumber, meta.trainName].filter(Boolean).join(' ')
    || meta.carrier
    || rt.attachedTitle;
  const seatSummary = rt.attachedDetails(meta.wagon, meta.seat, meta.seatType);
  const hasBarcode = Boolean(ticket.barcodeUri || (ticket.barcodeUris?.length ?? 0) > 0);

  const a11y = [
    rt.attachedTitle,
    trainBadge,
    fromTitle && toTitle ? `${fromTitle} ${toTitle}` : fromTitle ?? toTitle,
    meta.departTime,
    meta.arriveTime,
    dateBadge,
    seatSummary,
  ].filter(Boolean).join(', ');

  return (
    <Pressable
      label={a11y}
      onPress={onPress}
      haptic="light"
      layout={{
        borderWidth: departed ? 0.5 : 1,
        overflow: 'hidden',
      }}
      style={{
        background: departed ? scheme.surfaceContainer : scheme.surfaceContainerHigh,
        borderColor: departed ? scheme.outlineVariant : scheme.primary,
        cornerRadius: 24,
        cornerCurve: 'continuous',
        opacity: departed ? 0.78 : 1,
      }}
    >
      {/* Górny pasek karty biletu z numerem pociągu i datą podróży */}
      <View
        layout={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingHorizontal: 14,
          paddingVertical: 10,
        }}
        style={{
          background: departed ? scheme.surfaceContainerHighest : scheme.primaryContainer,
        }}
      >
        <Icon
          name="train"
          size={17}
          color={departed ? scheme.onSurfaceVariant : scheme.onPrimaryContainer}
        />
        <Text
          fontSize={13.5}
          fontWeight="bold"
          numberOfLines={1}
          layout={{ flex: 1, minWidth: 0 }}
          color={departed ? scheme.onSurfaceVariant : scheme.onPrimaryContainer}
        >
          {trainBadge}
        </Text>
        {(departed ? rt.cardDeparted : dateBadge) && (
          <View
            layout={{ paddingHorizontal: 9, paddingVertical: 3 }}
            style={{
              background: departed ? scheme.surfaceContainer : scheme.primary,
              cornerRadius: shape.full,
            }}
          >
            <Text
              fontSize={11.5}
              fontWeight="bold"
              color={departed ? scheme.onSurfaceVariant : scheme.onPrimary}
            >
              {departed ? rt.cardDeparted : dateBadge}
            </Text>
          </View>
        )}
      </View>

      {/* Główna strefa: godziny odjazdu/przyjazdu oraz relacja stacji */}
      <View layout={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 11, gap: 6 }}>
        {(meta.departTime || meta.arriveTime) && (
          <View layout={{ flexDirection: 'row', alignItems: 'baseline', gap: 7 }}>
            {meta.departTime && (
              <Text fontSize={23} fontWeight="bold" color={scheme.onSurface}>
                {meta.departTime}
              </Text>
            )}
            {meta.departTime && meta.arriveTime && (
              <Icon name="arrow-forward" size={16} color={scheme.onSurfaceVariant} />
            )}
            {meta.arriveTime && (
              <Text fontSize={19} fontWeight="semibold" color={scheme.onSurfaceVariant}>
                {meta.arriveTime}
              </Text>
            )}
          </View>
        )}

        {(fromTitle || toTitle) && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text
              fontSize={16}
              fontWeight="bold"
              numberOfLines={1}
              layout={{ flexShrink: 1, minWidth: 0 }}
              color={scheme.onSurface}
            >
              {fromTitle ?? rt.ticketFallback}
            </Text>
            {toTitle && (
              <>
                <Icon name="arrow-forward" size={15} color={scheme.primary} />
                <Text
                  fontSize={16}
                  fontWeight="bold"
                  numberOfLines={1}
                  layout={{ flexShrink: 1, minWidth: 0 }}
                  color={scheme.onSurface}
                >
                  {toTitle}
                </Text>
              </>
            )}
          </View>
        )}
      </View>

      {/* Subtelna przegroda biletu */}
      <View
        layout={{ height: 1, marginHorizontal: 14 }}
        style={{ background: scheme.outlineVariant, opacity: 0.6 }}
      />

      {/* Dolny pasek: wagon/miejsce lub kod QR + akcja dojazdu na dworzec */}
      <View
        layout={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 10,
        }}
      >
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
          <Icon
            name={hasBarcode ? 'qr-code' : 'confirmation-number'}
            size={15}
            color={scheme.onSurfaceVariant}
          />
          <Text
            fontSize={12.5}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
            color={scheme.onSurfaceVariant}
          >
            {seatSummary || (hasBarcode ? rt.inspectCode : ticket.fileName)}
          </Text>
        </View>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {!departed && (
            <Text fontSize={12.5} fontWeight="bold" color={scheme.primary}>
              {rt.cardAccessHint}
            </Text>
          )}
          <Icon name="chevron-right" size={17} color={departed ? scheme.onSurfaceVariant : scheme.primary} />
        </View>
      </View>
    </Pressable>
  );
}
