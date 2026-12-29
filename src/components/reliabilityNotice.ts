import type { Strings } from '../i18n';
import type { Leg } from '../types/models';

export function reliabilityNoticeDetail(
  legs: Leg[],
  t: Strings,
): { text: string; tone: 'error' | 'warning' | 'muted' } | undefined {
  if (legs.some((leg) => leg.cancelled)) {
    return { text: t.routeDetails.cancelledTrain, tone: 'error' };
  }
  const estimated = legs.filter((leg) => leg.delayConfidence === 'estimated');
  if (estimated.length) {
    const delay = Math.max(...estimated.map((leg) => Math.round((leg.delaySec ?? 0) / 60)));
    if (delay >= 2) {
      return { text: t.routeDetails.estimatedDelay(delay), tone: 'warning' };
    }
  }
  const historical = legs.filter((leg) => leg.delayConfidence === 'historical');
  if (historical.length) {
    const typicalDelayMin = Math.max(
      ...historical.map((leg) => Math.round((leg.typicalDelaySec ?? 0) / 60)),
    );
    if (typicalDelayMin >= 2) {
      return {
        text: t.routeDetails.typicalDelay(typicalDelayMin),
        tone: typicalDelayMin >= 4 ? 'warning' : 'muted',
      };
    }
  }
  if (legs.some((leg) => leg.delayConfidence === 'untracked')) {
    return { text: t.routeDetails.untrackedVehicle, tone: 'muted' };
  }
  return undefined;
}

export function reliabilityNotice(legs: Leg[], t: Strings): string | undefined {
  return reliabilityNoticeDetail(legs, t)?.text;
}
