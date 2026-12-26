import { getNotifications } from './module';
import { isStopAction, isTicketAction } from './categories';

// Odpowiedź konsumujemy raz. Wiek powiadomienia nie określa czasu tapnięcia.

const LINK_KEYS = [
  'fromTitle',
  'fromLat',
  'fromLon',
  'toId',
  'toTitle',
  'toLat',
  'toLon',
  'open',
  'sharedTrip',
];

interface TripResponse {
  /** Dane do nawigacji - null, gdy to nie powiadomienie podróży. */
  link: Record<string, string> | null;
  /** Użytkownik wcisnął „Zakończ śledzenie”. */
  stop: boolean;
  /** Użytkownik wcisnął „Bilet”: otwórz kontrolę biletu na trasie. */
  ticket: boolean;
  /** Który alert: 'lead' | 'imminent' | 'disruption' | 'arrived' | null. */
  alert: string | null;
}

const EMPTY: TripResponse = { link: null, stop: false, ticket: false, alert: null };

function parseData(data: unknown, actionIdentifier: string | undefined): TripResponse {
  if (!data || typeof data !== 'object') return EMPTY;
  const d = data as Record<string, unknown>;
  if (d.kind !== 'trip') return EMPTY;
  const stop = isStopAction(actionIdentifier);
  const ticket = isTicketAction(actionIdentifier);

  const link: Record<string, string> = {};
  for (const k of LINK_KEYS) {
    const v = d[k];
    if (typeof v === 'string') link[k] = v;
  }
  if (ticket && link.open) link.action = 'ticket';
  return {
    link: link.sharedTrip || link.open || (link.toLat && link.toLon) ? link : null,
    stop,
    ticket,
    alert: typeof d.alert === 'string' ? d.alert : null,
  };
}

/**
 * Ostatnie 32 odpowiedzi. Każde tapnięcie w powiadomienie zostawia klucz na
 * zawsze: bez limitu rośnie przez całą sesję (mały, ale nieustannie).
 */
const HANDLED_LIMIT = 32;

const handledResponses = new Set<string>();

function rememberHandledResponse(key: string): boolean {
  if (handledResponses.has(key)) return false;
  handledResponses.add(key);
  if (handledResponses.size > HANDLED_LIMIT) {
    const oldest = handledResponses.values().next().value;
    if (oldest !== undefined) handledResponses.delete(oldest);
  }
  return true;
}

function consumeResponse(res: import('expo-notifications').NotificationResponse): TripResponse {
  const key = `${res.notification.request.identifier}:${res.notification.date}:${res.actionIdentifier}`;
  if (!rememberHandledResponse(key)) return EMPTY;
  return parseData(res.notification.request.content.data, res.actionIdentifier);
}

/** Ostatnia odpowiedź (cold start po tapsięciu powiadomienia). */
export async function getLastTripResponse(): Promise<TripResponse> {
  const N = getNotifications();
  if (!N) return EMPTY;
  try {
    const res = await N.getLastNotificationResponseAsync();
    if (!res) return EMPTY;
    const parsed = consumeResponse(res);
    await N.clearLastNotificationResponseAsync();
    return parsed;
  } catch {
    return EMPTY;
  }
}

/** Subskrypcja reakcji. Zwraca funkcję odsubskrybującą. */
export function addTripResponseListener(cb: (res: TripResponse) => void): () => void {
  const N = getNotifications();
  if (!N) return () => {};
  try {
    const sub = N.addNotificationResponseReceivedListener((res) => {
      cb(consumeResponse(res));
      void N.clearLastNotificationResponseAsync().catch(() => {});
    });
    return () => sub.remove();
  } catch {
    return () => {};
  }
}
