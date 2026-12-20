import type { Strings } from '../../i18n/locale';
import type { TransferProtectionState } from './transferTypes';

export type TransferTone = 'safe' | 'warning' | 'danger' | 'neutral';

export function transferNeedsAttention(state?: TransferProtectionState): boolean {
  return (
    state != null &&
    ['risk', 'rerouting', 'alternative', 'noAlternative', 'conductor'].includes(state.status)
  );
}

export function transferTone(state?: TransferProtectionState): TransferTone {
  if (!state) return 'neutral';
  switch (state.status) {
    case 'safe':
    case 'changed':
    case 'complete':
      return 'safe';
    case 'risk':
    case 'rerouting':
    case 'alternative':
    case 'conductor':
      return 'warning';
    case 'noAlternative':
      return 'danger';
    default:
      return 'neutral';
  }
}

export function transferTitle(state: TransferProtectionState | undefined, s: Strings): string {
  const t = s.transferGuard;
  switch (state?.status) {
    case 'preparing':
      return t.preparing;
    case 'safe':
      return t.safe;
    case 'risk':
    case 'rerouting':
    case 'noAlternative':
      return state.nextLine ? t.riskTitle(state.nextLine) : t.attention;
    case 'conductor':
      return t.conductorTitle;
    case 'alternative':
      return t.alternativeTitle;
    case 'unavailable':
      return t.unavailable;
    case 'complete':
      return t.complete;
    case 'changed':
      return t.active;
    default:
      return t.active;
  }
}

export function formatSlackLabel(
  state: TransferProtectionState | undefined,
  s: Strings,
): string | null {
  if (!state || state.slackSec == null) return null;
  if (state.slackSec < 0) return s.transferGuard.shortBy(Math.max(1, Math.ceil(-state.slackSec / 60)));
  const min = Math.floor(state.slackSec / 60);
  if (min <= 0) return s.transferGuard.tightTransfer;
  return s.transferGuard.spare(min);
}

const STALE_ALERT_MS = 90_000;
const STABLE_STATUSES = new Set([
  'preparing',
  'waiting',
  'safe',
  'changed',
  'conductor',
  'complete',
]);

export function sanitizeFreshness(
  transfer: TransferProtectionState | undefined,
  now: number,
): TransferProtectionState | undefined {
  if (!transfer) return undefined;
  const ageMs = now - transfer.updatedAt;
  if (ageMs > STALE_ALERT_MS && !STABLE_STATUSES.has(transfer.status)) {
    return {
      ...transfer,
      status: 'unavailable',
      alternative: undefined,
      alternatives: undefined,
    };
  }
  const freshAlts = (
    transfer.alternatives && transfer.alternatives.length > 0
      ? transfer.alternatives
      : transfer.alternative
        ? [transfer.alternative]
        : []
  ).filter((alt) => alt.validUntil > now);
  if (transfer.status === 'alternative' && freshAlts.length === 0) {
    return {
      ...transfer,
      alternative: undefined,
      alternatives: undefined,
    };
  }
  if (freshAlts.length > 0) {
    return {
      ...transfer,
      alternative: freshAlts[0],
      alternatives: freshAlts,
    };
  }
  return transfer;
}
