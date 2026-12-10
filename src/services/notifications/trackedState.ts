import type { TrackedTrip, TripProgress } from './types';

export type TrackedListener = (trip: TrackedTrip | null, p: TripProgress | null) => void;

let tracked: TrackedTrip | null = null;
let progress: TripProgress | null = null;
let lastNotifiedTracked: TrackedTrip | null = null;
let lastNotifiedProgress: TripProgress | null = null;
let hasNotified = false;
const listeners = new Set<TrackedListener>();

export function subscribeTracked(listener: TrackedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTrackedTripSync(): TrackedTrip | null {
  return tracked ? { ...tracked } : null;
}

export function getTripProgressSync(): TripProgress | null {
  return progress ? { ...progress } : null;
}

function shallowObjEqual(a: object | null, b: object | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (aRec[k] !== bRec[k]) return false;
  }
  return true;
}

export function setTrackedSnapshot(
  nextTracked: TrackedTrip | null,
  nextProgress: TripProgress | null,
  notifyListeners = true,
): void {
  tracked = nextTracked;
  progress = nextProgress;
  if (!notifyListeners) return;
  if (
    hasNotified &&
    shallowObjEqual(lastNotifiedTracked, nextTracked) &&
    shallowObjEqual(lastNotifiedProgress, nextProgress)
  ) {
    return;
  }
  hasNotified = true;
  lastNotifiedTracked = nextTracked;
  lastNotifiedProgress = nextProgress;
  const tSnap = tracked ? { ...tracked } : null;
  const pSnap = progress ? { ...progress } : null;
  for (const l of listeners) {
    l(tSnap, pSnap);
  }
}
