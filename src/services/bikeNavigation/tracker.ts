/**
 * Reaktywna maszyna stanów nawigacji rowerowej w czasie rzeczywistym.
 *
 * Odpowiada za:
 * 1. Map-matching pozycji GPS na geometrię trasy (ciągłość wzdłuż trasy i odporność na szum),
 * 2. Wyzwalanie wskazówek głosowych w progach zależnych od prędkości rowerzysty,
 * 3. Histerezę zjazdu z trasy (off-route),
 * 4. Kolejkę pre-generowania komunikatów TTS z wyprzedzeniem (rolling lookahead).
 */

import { shortDistanceMeters } from '../../gtfs/geo';
import { matchOnPath } from '../turnManeuver';
import type { BikeCoord, BikeNavStep, BikeNavigationPlan, BikeVoiceQueueItem } from './types';

function bearingDeg(a: BikeCoord, b: BikeCoord): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const p1 = toRad(a[0]);
  const p2 = toRad(b[0]);
  const dl = toRad(b[1] - a[1]);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function headingDiffDeg(a: number, b: number): number {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return Math.abs(d);
}

const OPEN_AREA_NAME_RE = /^(?:plac|pl\.|rynek|skwer|bulwar|park)\b/i;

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
  shortcut: boolean;
  shortcutTarget?: BikeCoord;
  shortcutBearingDeg?: number;
  shortcutDistanceM?: number;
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
  private wasShortcut = false;
  private shortcutPrevDistM: number | null = null;
  private spokenKeys = new Set<string>();
  private lastRerouteAtMs = -Infinity;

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
    this.wasShortcut = false;
    this.shortcutPrevDistM = null;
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
      this.wasShortcut,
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

    // Wykrycie otwartego placu/parku dla pieszego daje szerszy pas i spokojniejszy czas potwierdzenia.
    const nearestSeg = proj ? this.plan.segments[Math.min(proj.index, Math.max(0, this.plan.segments.length - 1))] : undefined;
    const isOpenArea =
      isWalk &&
      nearestSeg != null &&
      (nearestSeg.roadKind === 'pedestrian' ||
        nearestSeg.roadKind === 'path' ||
        Boolean(nearestSeg.streetName && OPEN_AREA_NAME_RE.test(nearestSeg.streetName.trim())));

    const offThresholdM = isWalk
      ? isOpenArea
        ? Math.max(52, Math.min(68, (fix.accuracyM ?? 10) * 2.1))
        : Math.max(28, Math.min(46, (fix.accuracyM ?? 10) * 1.7))
      : Math.max(38, Math.min(58, (fix.accuracyM ?? 10) * 1.8));
    const offConfirmMs = isWalk ? (isOpenArea ? 6500 : 3500) : 2500;

    // Krok docelowy do oceny, czy pieszy idzie skrótem w dobrą stronę (np. po przekątnej przez plac).
    const passBufferM = isWalk ? 7 : 10;
    const refAlongM = this.prevAlongM ?? alongM;
    let aheadStepIdx = steps.length - 1;
    for (let i = 0; i < steps.length; i++) {
      if (steps[i].kind === 'depart') continue;
      if (steps[i].alongM + passBufferM >= refAlongM) {
        aheadStepIdx = i;
        break;
      }
    }
    let targetStep = steps[aheadStepIdx] ?? lastStep;
    let shortcutTarget: BikeCoord = targetStep?.at ?? coords[coords.length - 1];
    let shortcutDistM = shortDistanceMeters(fix.lat, fix.lon, shortcutTarget[0], shortcutTarget[1]);
    let shortcutBearing = bearingDeg([fix.lat, fix.lon], shortcutTarget);
    let headingAligned =
      fix.headingDeg != null &&
      Number.isFinite(fix.headingDeg) &&
      headingDiffDeg(fix.headingDeg, shortcutBearing) <= 60;

    // Przy ścinaniu narożnika placu użytkownik celuje w dalszy krok albo metę, nie w omijany róg.
    if (isWalk && offsetM > offThresholdM && fix.headingDeg != null && Number.isFinite(fix.headingDeg) && !headingAligned) {
      for (let i = aheadStepIdx + 1; i < steps.length; i++) {
        const cand = steps[i];
        const candBearing = bearingDeg([fix.lat, fix.lon], cand.at);
        if (headingDiffDeg(fix.headingDeg, candBearing) <= 60) {
          targetStep = cand;
          shortcutTarget = cand.at;
          shortcutDistM = shortDistanceMeters(fix.lat, fix.lon, cand.at[0], cand.at[1]);
          shortcutBearing = candBearing;
          headingAligned = true;
          break;
        }
      }
    }

    let needsReroute = false;
    let isShortcutNow = false;
    const triggeredCues: BikeVoiceQueueItem[] = [];

    if (offsetM > offThresholdM) {
      if (isWalk) {
        const distDecreasing =
          this.shortcutPrevDistM != null && shortcutDistM <= this.shortcutPrevDistM + 3;
        const strictClosing =
          this.shortcutPrevDistM != null && shortcutDistM <= this.shortcutPrevDistM - 2;
        if (headingAligned || strictClosing || (this.wasShortcut && distDecreasing)) {
          isShortcutNow = true;
          this.wasShortcut = true;
          this.shortcutPrevDistM = shortcutDistM;
          this.offRouteStreak = 0;
          this.offRouteSinceMs = null;
          this.wasOffRoute = false;
        } else {
          this.wasShortcut = false;
          this.shortcutPrevDistM = shortcutDistM;
        }
      }

      if (!isShortcutNow) {
        this.offRouteStreak += 1;
        if (this.offRouteSinceMs == null) this.offRouteSinceMs = fix.timestampMs;
        const offDuration = fix.timestampMs - this.offRouteSinceMs;
        if (this.offRouteStreak >= 2 && offDuration >= offConfirmMs) {
          if (!this.wasOffRoute) {
            this.wasOffRoute = true;
            // Rower dostaje komunikat głosowy; pieszy przelicza trasę po cichu bez alarmu.
            if (!isWalk) {
              triggeredCues.push({
                key: 'alert:off_route',
                text: 'Zjechałeś z trasy. Przeliczam nową drogę.',
                stage: 'alert',
                stepIndex: -1,
                priority: -10,
              });
            }
          }
          if (fix.timestampMs - this.lastRerouteAtMs >= 9000) {
            this.lastRerouteAtMs = fix.timestampMs;
            needsReroute = true;
          }
        }
      }
    } else {
      if (this.wasOffRoute && offsetM < (isWalk ? 18 : 22)) {
        this.wasOffRoute = false;
        if (!isWalk) {
          triggeredCues.push({
            key: 'alert:back_on_route',
            text: 'Wróciłeś na trasę.',
            stage: 'alert',
            stepIndex: -1,
            priority: -9,
          });
        }
      }
      this.wasShortcut = false;
      this.shortcutPrevDistM = null;
      this.offRouteStreak = 0;
      this.offRouteSinceMs = null;
      this.prevAlongM = alongM;
    }

    // Wyznaczamy bieżący nadchodzący krok (pomijając już minięte wierzchołki).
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

    if (!this.wasOffRoute && !isShortcutNow) {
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
      shortcut: isShortcutNow,
      shortcutTarget: isShortcutNow ? shortcutTarget : undefined,
      shortcutBearingDeg: isShortcutNow ? Math.round(shortcutBearing) : undefined,
      shortcutDistanceM: isShortcutNow ? Math.round(shortcutDistM) : undefined,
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
