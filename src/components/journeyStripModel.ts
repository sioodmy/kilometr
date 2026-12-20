import type { Leg } from '../types/models';
import type { ConnectionInsights, TransferRiskInfo } from './connectionInsights';

/** Nazwy przystanków przesiadkowych z pola interchange silnika. */
export function interchangeStops(raw?: string): string[] {
  if (!raw) return [];
  const colon = raw.indexOf(':');
  const body = colon >= 0 ? raw.slice(colon + 1) : raw;
  return body
    .split('•')
    .map((s) => s.trim())
    .filter(Boolean);
}

type StripStep =
  | { key: string; kind: 'leg'; leg: Leg }
  | { key: string; kind: 'walk'; walkMin: number }
  | { key: string; kind: 'risk'; risk: TransferRiskInfo; walkMin: number };

type BarSegment =
  | { key: string; kind: 'leg'; min: number; color: string }
  | { key: string; kind: 'walk'; min: number }
  | { key: string; kind: 'longWalk'; min: number }
  | { key: string; kind: 'riskTight' | 'riskCritical'; min: number };

export function journeyStripModel(insights: ConnectionInsights, dimmed: boolean, colorFor: (leg: Leg) => string) {
  const nextSteps: StripStep[] = [];
  const nextSegments: BarSegment[] = [];
  if (insights.transitLegs.length === 0) {
    return { steps: nextSteps, segments: nextSegments, pinFinalWalk: false };
  }

  if (insights.initialWalkMin > 0) {
    nextSteps.push({ key: 'initial-walk', kind: 'walk', walkMin: insights.initialWalkMin });
    nextSegments.push({ key: 'seg-initial-walk', kind: 'walk', min: insights.initialWalkMin });
  }

  for (let i = 0; i < insights.transitLegs.length; i++) {
    const item = insights.transitLegs[i];
    nextSteps.push({ key: item.key, kind: 'leg', leg: item.leg });

    nextSegments.push({
      key: `seg-${item.key}`,
      kind: 'leg',
      min: item.durationMin,
      color: colorFor(item.leg),
    });

    const hasNext = i < insights.transitLegs.length - 1;
    if (hasNext && item.transferRiskAfter) {
      nextSteps.push({
        key: `${item.key}-risk`,
        kind: 'risk',
        risk: item.transferRiskAfter,
        walkMin: item.transferWalkMinAfter,
      });
      nextSegments.push({
        key: `seg-${item.key}-risk`,
        kind: item.transferRiskAfter.level === 'critical' ? 'riskCritical' : 'riskTight',
        min: Math.max(1, item.transferWalkMinAfter || 1),
      });
    } else if (item.transferWalkMinAfter > 0) {
      nextSteps.push({
        key: `${item.key}-walk`,
        kind: 'walk',
        walkMin: item.transferWalkMinAfter,
      });
      nextSegments.push({
        key: `seg-${item.key}-walk`,
        kind: 'walk',
        min: item.transferWalkMinAfter,
      });
    }
  }

  const pin = insights.hasLongDestinationWalk && insights.finalWalkMin > 0 && !dimmed;

  if (insights.finalWalkMin > 0) {
    if (!pin) {
      nextSteps.push({
        key: 'final-walk',
        kind: 'walk',
        walkMin: insights.finalWalkMin,
      });
    }
    nextSegments.push({
      key: 'seg-final-walk',
      kind: pin ? 'longWalk' : 'walk',
      min: insights.finalWalkMin,
    });
  }

  return { steps: nextSteps, segments: nextSegments, pinFinalWalk: pin };
}
