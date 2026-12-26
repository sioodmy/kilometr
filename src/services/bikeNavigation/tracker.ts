/**
 * Reaktywna maszyna stanów nawigacji rowerowej w czasie rzeczywistym.
 *
 * Odpowiada za:
 * 1. Map-matching pozycji GPS na geometrię trasy (ciągłość wzdłuż trasy i odporność na szum),
 * 2. Wyzwalanie wskazówek głosowych w progach zależnych od prędkości rowerzysty,
 * 3. Histerezę zjazdu z trasy (off-route),
 * 4. Kolejkę pre-generowania komunikatów TTS z wyprzedzeniem (rolling lookahead).
 */

import { matchOnPath } from '../turnManeuver';
import type { BikeCoord, BikeNavStep, BikeNavigationPlan, BikeVoiceQueueItem } from './types';

export const STATIC_BIKE_PHRASE_BANK: readonly { key: string; text: string }[] = [
  { key: 'now:right', text: 'Teraz w prawo.' },
  { key: 'now:left', text: 'Teraz w lewo.' },
  { key: 'now:right_ddr', text: 'Teraz w prawo na drogę rowerową.' },
  { key: 'now:left_ddr', text: 'Teraz w lewo na drogę rowerową.' },
  { key: 'now:keep_right', text: 'Trzymaj się prawej.' },
  { key: 'now:keep_left', text: 'Trzymaj się lewej.' },
  { key: 'now:sharp_right', text: 'Teraz ostro w prawo.' },
  { key: 'now:sharp_left', text: 'Teraz ostro w lewo.' },
  { key: 'now:uturn', text: 'Teraz zawróć.' },
  { key: 'now:straight', text: 'Jedź prosto.' },
  { key: 'now:walk_straight', text: 'Idź prosto.' },
  { key: 'now:steps', text: 'Tutaj zejdź z roweru.' },
  { key: 'now:walk_steps', text: 'Tutaj przejdź schodami.' },
  { key: 'now:tunnel', text: 'Zjedź teraz do tunelu.' },
  { key: 'now:walk_tunnel', text: 'Zejdź teraz do przejścia podziemnego.' },
  { key: 'now:cycleway', text: 'Wjedź na ścieżkę rowerową.' },
  { key: 'alert:off_route', text: 'Zjechałeś z trasy. Przeliczam nową drogę.' },
  { key: 'alert:walk_off_route', text: 'Zszedłeś z trasy. Przeliczam nową drogę.' },
  { key: 'alert:rerouted', text: 'Mam nową trasę.' },
  { key: 'alert:back_on_route', text: 'Wróciłeś na trasę.' },
];

export interface BikeGpsFix {
  lat: number;
  lon: number;
  speedMps?: number | null;
  headingDeg?: number | null;
  accuracyM?: number | null;
  timestampMs: number;
}

export interface BikeNavSnapshot {
  alongM: number;
  remainingM: number;
  remainingSec: number;
  progress: number;
  snappedPoint: BikeCoord;
  segmentBearingDeg: number;
  offsetM: number;
  offRoute: boolean;
  needsReroute: boolean;
  arrived: boolean;
  currentStepIndex: number;
  nextStep: BikeNavStep;
  afterNextStep?: BikeNavStep;
  distanceToNextStepM: number;
  /** Komunikaty do natychmiastowego wypowiedzenia w tym kroku. */
  triggeredCues: BikeVoiceQueueItem[];
  /** Najbliższe komunikaty do pre-generowania w tle przez Wilgę. */
  prefetchQueue: BikeVoiceQueueItem[];
}

export function cueCacheKey(stepId: string, stage: string, text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `cue:${stage}:${stepId}:${(hash >>> 0).toString(36)}`;
}

/**
 * Zbiera listę kolejnych komunikatów do pre-generowania z wyprzedzeniem,
 * zaczynając od bieżącego kroku i sięgając `lookaheadSteps` manewrów w przód.
 */
function buildLookaheadPrefetchQueue(
  plan: BikeNavigationPlan,
  fromStepIndex: number,
  spokenKeys: ReadonlySet<string>,
  lookaheadSteps = 4,
): BikeVoiceQueueItem[] {
  const out: BikeVoiceQueueItem[] = [];
  const end = Math.min(plan.steps.length, Math.max(0, fromStepIndex) + lookaheadSteps);
  let prio = 0;

  for (let i = Math.max(0, fromStepIndex); i < end; i++) {
    const step = plan.steps[i];
    const entries: Array<[BikeVoiceQueueItem['stage'], string | undefined]> = [
      ['advance', step.cues.advance],
      ['approach', step.cues.approach],
      ['now', step.cues.now],
      ['reassurance', step.cues.reassurance],
    ];
    for (const [stage, text] of entries) {
      if (!text) continue;
      const key = cueCacheKey(step.id, stage, text);
      if (spokenKeys.has(key)) continue;
      out.push({ key, text, stage, stepIndex: i, priority: prio++ });
    }
  }
  return out;
}

export class BikeNavigationTracker {
  private plan: BikeNavigationPlan;
  private prevAlongM: number | null = null;
  private offRouteStreak = 0;
  private offRouteSinceMs: number | null = null;
  private wasOffRoute = false;
  private spokenKeys = new Set<string>();
  private lastRerouteAtMs = 0;

  constructor(plan: BikeNavigationPlan) {
    this.plan = plan;
  }

  getPlan(): BikeNavigationPlan {
    return this.plan;
  }

  replacePlan(nextPlan: BikeNavigationPlan, resetSpoken = true): void {
    this.plan = nextPlan;
    this.prevAlongM = 0;
    this.offRouteStreak = 0;
    this.offRouteSinceMs = null;
    this.wasOffRoute = false;
    if (resetSpoken) this.spokenKeys.clear();
  }

  markCueSpoken(key: string): void {
    this.spokenKeys.add(key);
  }

  /** Początkowy pakiet komunikatów do pre-generowania natychmiast po starcie trasy. */
  getInitialPrefetchQueue(): BikeVoiceQueueItem[] {
    const summaryKey = cueCacheKey('route', 'summary', this.plan.routeSummaryCue);
    const first: BikeVoiceQueueItem[] = [
      {
        key: summaryKey,
        text: this.plan.routeSummaryCue,
        stage: 'summary',
        stepIndex: 0,
        priority: 0,
      },
    ];
    return [...first, ...buildLookaheadPrefetchQueue(this.plan, 0, this.spokenKeys, 5)];
  }

  update(fix: BikeGpsFix): BikeNavSnapshot {
    const coords = this.plan.coords;
    const steps = this.plan.steps;
    const lastStep = steps[steps.length - 1];
    const proj = matchOnPath(
      coords,
      [fix.lat, fix.lon],
      this.prevAlongM,
      fix.accuracyM,
      fix.headingDeg,
    );

    const alongM = proj?.alongM ?? 0;
    const offsetM = proj?.offsetM ?? 0;
    const snappedPoint: BikeCoord = proj?.snappedPoint ?? coords[0];
    const segmentBearingDeg = proj?.segmentBearingDeg ?? 0;
    const totalM = Math.max(1, this.plan.totalDistanceM);
    const remainingM = Math.max(0, totalM - alongM);

    const isWalk = this.plan.mode === 'walk';

    // Szacowanie prędkości do adaptacyjnych progów głosowych i ETA.
    const speedMps = isWalk
      ? fix.speedMps != null && Number.isFinite(fix.speedMps) && fix.speedMps >= 0.45
        ? Math.min(2.4, Math.max(0.75, fix.speedMps))
        : 1.35
      : fix.speedMps != null && Number.isFinite(fix.speedMps) && fix.speedMps >= 1.2
        ? Math.min(8.5, Math.max(2.4, fix.speedMps))
        : 4.1;
    const remainingSec = Math.round(remainingM / speedMps);

    // Histereza zejścia/zjazdu z trasy.
    const offThresholdM = isWalk
      ? Math.max(28, Math.min(46, (fix.accuracyM ?? 10) * 1.7))
      : Math.max(38, Math.min(58, (fix.accuracyM ?? 10) * 1.8));
    let needsReroute = false;
    const triggeredCues: BikeVoiceQueueItem[] = [];

    if (offsetM > offThresholdM) {
      this.offRouteStreak += 1;
      if (this.offRouteSinceMs == null) this.offRouteSinceMs = fix.timestampMs;
      const offDuration = fix.timestampMs - this.offRouteSinceMs;
      if (this.offRouteStreak >= 2 && offDuration >= 2500) {
        if (!this.wasOffRoute) {
          this.wasOffRoute = true;
          triggeredCues.push({
            key: isWalk ? 'alert:walk_off_route' : 'alert:off_route',
            text: isWalk
              ? 'Zszedłeś z trasy. Przeliczam nową drogę.'
              : 'Zjechałeś z trasy. Przeliczam nową drogę.',
            stage: 'alert',
            stepIndex: -1,
            priority: -10,
          });
        }
        if (fix.timestampMs - this.lastRerouteAtMs >= 9000) {
          this.lastRerouteAtMs = fix.timestampMs;
          needsReroute = true;
        }
      }
    } else {
      if (this.wasOffRoute && offsetM < (isWalk ? 18 : 22)) {
        this.wasOffRoute = false;
        triggeredCues.push({
          key: 'alert:back_on_route',
          text: 'Wróciłeś na trasę.',
          stage: 'alert',
          stepIndex: -1,
          priority: -9,
        });
      }
      this.offRouteStreak = 0;
      this.offRouteSinceMs = null;
      this.prevAlongM = alongM;
    }

    // Wyznaczamy bieżący nadchodzący krok (pomijając już minięte wierzchołki).
    const passBufferM = isWalk ? 7 : 10;
    let nextIdx = steps.length - 1;
    for (let i = 0; i < steps.length; i++) {
      if (steps[i].kind === 'depart') continue;
      if (steps[i].alongM + passBufferM >= alongM) {
        nextIdx = i;
        break;
      }
    }

    const nextStep = steps[nextIdx] ?? lastStep;
    const afterNextStep = steps[nextIdx + 1];
    const distToNext = Math.max(0, nextStep.alongM - alongM);
    const arrived =
      remainingM <= (isWalk ? 16 : 18) && offsetM <= (isWalk ? 20 : 22) && !this.wasOffRoute;

    // Adaptacyjne progi wyzwalania komunikatów (osobne dla tempa pieszego i rowerowego).
    const advanceThresholdM = isWalk
      ? Math.max(75, Math.min(115, Math.round(speedMps * 62)))
      : Math.max(150, Math.min(240, Math.round(speedMps * 36)));
    const approachThresholdM = isWalk
      ? Math.max(25, Math.min(44, Math.round(speedMps * 22)))
      : Math.max(45, Math.min(82, Math.round(speedMps * 12)));
    const nowThresholdM = isWalk
      ? Math.max(9, Math.min(15, Math.round(speedMps * 7.5)))
      : Math.max(14, Math.min(28, Math.round(speedMps * 3.6)));

    const tryTrigger = (
      step: BikeNavStep,
      stage: BikeVoiceQueueItem['stage'],
      text: string | undefined,
    ) => {
      if (!text) return;
      const key = cueCacheKey(step.id, stage, text);
      if (this.spokenKeys.has(key)) return;
      this.spokenKeys.add(key);
      triggeredCues.push({ key, text, stage, stepIndex: step.index, priority: 0 });
    };

    if (!this.wasOffRoute) {
      // Krok startowy na samym początku trasy.
      if (steps[0]?.kind === 'depart' && alongM <= (isWalk ? 18 : 25)) {
        tryTrigger(steps[0], 'approach', steps[0].cues.approach);
      }

      // Potwierdzenie na długim prostym odcinku po minięciu poprzedniego skrętu.
      const prevStep = steps[nextIdx - 1];
      const reassureMinAfter = isWalk ? 16 : 25;
      const reassureMaxAfter = isWalk ? 60 : 95;
      const reassureBufferBeforeNext = isWalk ? 35 : 60;
      if (
        prevStep &&
        prevStep.cues.reassurance &&
        alongM - prevStep.alongM >= reassureMinAfter &&
        alongM - prevStep.alongM <= reassureMaxAfter &&
        distToNext > approachThresholdM + reassureBufferBeforeNext
      ) {
        tryTrigger(prevStep, 'reassurance', prevStep.cues.reassurance);
      }

      if (nextStep.kind !== 'depart') {
        if ((nextStep.kind === 'arrive' ? arrived : distToNext <= nowThresholdM) && nextStep.cues.now) {
          tryTrigger(nextStep, 'now', nextStep.cues.now);
        } else if (distToNext <= approachThresholdM) {
          tryTrigger(nextStep, 'approach', nextStep.cues.approach);
        } else if (
          distToNext <= advanceThresholdM &&
          nextStep.cues.advance &&
          distToNext > approachThresholdM + (isWalk ? 18 : 30)
        ) {
          tryTrigger(nextStep, 'advance', nextStep.cues.advance);
        }
      }
    }

    const prefetchQueue = buildLookaheadPrefetchQueue(this.plan, nextIdx, this.spokenKeys, 4);

    return {
      alongM,
      remainingM,
      remainingSec,
      progress: Math.max(0, Math.min(1, alongM / totalM)),
      snappedPoint,
      segmentBearingDeg,
      offsetM,
      offRoute: this.wasOffRoute,
      needsReroute,
      arrived,
      currentStepIndex: nextIdx,
      nextStep,
      afterNextStep,
      distanceToNextStepM: Math.round(distToNext),
      triggeredCues,
      prefetchQueue,
    };
  }
}
