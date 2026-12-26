export type CompassQuality = 'reliable' | 'coarse' | 'uncalibrated';

export interface RawCompassSample {
  /** Azymut 0..360 stopni (0 = północ, 90 = wschód, 180 = południe, 270 = zachód). */
  heading: number;
  /** Szacowana niepewność w stopniach; wartość < 0 oznacza brak kalibracji lub zakłócenia. */
  accuracyDeg: number;
  trueNorth: boolean;
  timestamp: number;
}

export interface GpsCourseSample {
  heading: number | null;
  speed: number | null;
  accuracy: number | null;
  timestamp: number;
}

export interface FusedHeading {
  heading: number;
  coneDeg: number;
  quality: CompassQuality;
  source: 'compass' | 'gps';
}

export interface HeadingFilterState {
  smoothedHeading: number | null;
  lastQuality: CompassQuality;
}

const COMPASS_STALE_MS = 4500;
const GPS_COURSE_STALE_MS = 5000;
const GPS_MIN_SPEED_MPS = 0.9;
const GPS_MAX_ACCURACY_M = 25;

function normalizeAngle(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

export function shortestAngleDelta(fromDeg: number, toDeg: number): number {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

export function classifyCompassAccuracy(accuracyDeg: number): CompassQuality {
  if (!Number.isFinite(accuracyDeg) || accuracyDeg < 0 || accuracyDeg > 50) {
    return 'uncalibrated';
  }
  if (accuracyDeg <= 25) return 'reliable';
  return 'coarse';
}

/**
 * Rzutuje kierunek patrzenia telefonu z macierzy rotacji 3x3 (układ urządzenia -> ENU)
 * na płaszczyznę poziomą. Płynnie łączy oś +Y (telefon płasko) i -Z (telefon pionowo),
 * dzięki czemu azymut nie przeskakuje przy podnoszeniu telefonu do poziomu oczu.
 */
export function headingFromRotationMatrix(r: readonly number[]): number | null {
  if (r.length < 9) return null;
  const wy = Math.max(0, r[8]);
  const wNegZ = Math.max(0, r[7]);
  let east = wy * r[1] - wNegZ * r[2];
  let north = wy * r[4] - wNegZ * r[5];
  if (east * east + north * north < 1e-4) {
    east = r[1];
    north = r[4];
  }
  if (east * east + north * north < 1e-6) return null;
  return normalizeAngle((Math.atan2(east, north) * 180) / Math.PI);
}

export function createHeadingFilter(): HeadingFilterState {
  return {
    smoothedHeading: null,
    lastQuality: 'uncalibrated',
  };
}

function usableGpsCourse(gps: GpsCourseSample | null | undefined, nowMs: number): number | null {
  if (!gps || gps.heading == null || !Number.isFinite(gps.heading)) return null;
  if (nowMs - gps.timestamp > GPS_COURSE_STALE_MS) return null;
  if (gps.speed == null || !Number.isFinite(gps.speed) || gps.speed < GPS_MIN_SPEED_MPS) return null;
  if (gps.accuracy != null && gps.accuracy > GPS_MAX_ACCURACY_M) return null;
  return normalizeAngle(gps.heading);
}

/**
 * Łączy odczyt magnetometru z kursem marszu GPS i wygładza kąt.
 * Gdy kompas jest nieskalibrowany (np. przy stalowych wiatach lub trakcji) i pasażer stoi,
 * zwraca null zamiast pokazywać mylący stożek kierunku.
 */
export function stepHeadingFilter(
  state: HeadingFilterState,
  compass: RawCompassSample | null | undefined,
  gps: GpsCourseSample | null | undefined,
  nowMs: number,
): FusedHeading | null {
  const gpsHeading = usableGpsCourse(gps, nowMs);
  const freshCompass =
    compass && Number.isFinite(compass.heading) && nowMs - compass.timestamp <= COMPASS_STALE_MS
      ? compass
      : null;
  const quality = freshCompass ? classifyCompassAccuracy(freshCompass.accuracyDeg) : 'uncalibrated';
  state.lastQuality = quality;

  let targetHeading: number | null = null;
  let source: 'compass' | 'gps' = 'compass';
  let coneDeg = 46;
  let effectiveQuality: CompassQuality = quality;
  let alpha = 0.24;

  if (freshCompass && quality === 'reliable') {
    targetHeading = normalizeAngle(freshCompass.heading);
    source = 'compass';
    coneDeg = Math.round(Math.max(36, Math.min(62, freshCompass.accuracyDeg * 2.1)));
    alpha = 0.26;
  } else if (gpsHeading != null) {
    // Podczas marszu kurs GPS jest odporny na zakłócenia ferromagnetyczne dworców i tramwajów.
    targetHeading = gpsHeading;
    source = 'gps';
    effectiveQuality = 'reliable';
    coneDeg = 48;
    alpha = 0.28;
  } else if (freshCompass && quality === 'coarse') {
    targetHeading = normalizeAngle(freshCompass.heading);
    source = 'compass';
    effectiveQuality = 'coarse';
    coneDeg = 82;
    alpha = 0.14;
  } else {
    state.smoothedHeading = null;
    return null;
  }

  if (state.smoothedHeading == null) {
    state.smoothedHeading = targetHeading;
  } else {
    const delta = shortestAngleDelta(state.smoothedHeading, targetHeading);
    if (Math.abs(delta) >= 0.9) {
      state.smoothedHeading = normalizeAngle(state.smoothedHeading + delta * alpha);
    }
  }

  return {
    heading: state.smoothedHeading,
    coneDeg,
    quality: effectiveQuality,
    source,
  };
}
