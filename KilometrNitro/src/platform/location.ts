import { LocationAccess, type HeadingSample, type LocationFix } from 'app-locationaccess';

export const Accuracy = { Balanced: 3, High: 4 } as const;

type LocationOptions = { accuracy?: number; timeInterval?: number; distanceInterval?: number };
type LocationObject = { coords: Omit<LocationFix, 'timestamp'>; timestamp: number };

function position(fix: LocationFix): LocationObject {
  const { timestamp, ...coords } = fix;
  return { coords, timestamp };
}

function permission(status: string) {
  return { status, granted: status === 'granted', canAskAgain: status !== 'granted', expires: 'never' as const };
}

export async function getForegroundPermissionsAsync() {
  return permission(LocationAccess.getPermission());
}

export async function requestForegroundPermissionsAsync() {
  return permission(await LocationAccess.requestPermission());
}

export const hasServicesEnabledAsync = () => LocationAccess.isEnabled();

export async function getLastKnownPositionAsync(options?: { maxAge?: number; requiredAccuracy?: number }) {
  const fix = LocationAccess.lastKnown();
  if (!fix) return null;
  if (options?.maxAge !== undefined && Date.now() - fix.timestamp > options.maxAge) return null;
  if (options?.requiredAccuracy !== undefined && (fix.accuracy < 0 || fix.accuracy > options.requiredAccuracy)) {
    return null;
  }
  return position(fix);
}

export async function watchPositionAsync(options: LocationOptions, listener: (fix: LocationObject) => void) {
  const remove = LocationAccess.watch(
    (options.accuracy ?? Accuracy.Balanced) >= Accuracy.High,
    options.timeInterval ?? 1000,
    options.distanceInterval ?? 0,
    (fix) => listener(position(fix)),
  );
  return { remove };
}

export async function watchHeadingAsync(
  listener: (heading: {
    trueHeading: number;
    magHeading: number;
    accuracy: number;
    accuracyDeg: number;
    trueNorth: boolean;
  }) => void,
) {
  const remove = LocationAccess.watchHeading((sample: HeadingSample) => {
    const accuracy =
      sample.accuracyDeg < 0 ? 0 : sample.accuracyDeg <= 18 ? 3 : sample.accuracyDeg <= 35 ? 2 : 1;
    listener({
      trueHeading: sample.trueNorth ? sample.heading : -1,
      magHeading: sample.heading,
      accuracy,
      accuracyDeg: sample.accuracyDeg,
      trueNorth: sample.trueNorth,
    });
  });
  return { remove };
}

export async function getCurrentPositionAsync(options: LocationOptions = {}): Promise<LocationObject> {
  const cached = await getLastKnownPositionAsync({ maxAge: 90_000, requiredAccuracy: 180 });
  if (cached) return cached;
  return new Promise((resolve, reject) => {
    let remove: (() => void) | undefined;
    let finished = false;
    const timeout = setTimeout(() => {
      finished = true;
      remove?.();
      reject(new Error('Location request timed out'));
    }, 8_000);
    void watchPositionAsync(options, (fix) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      remove?.();
      resolve(fix);
    }).then((watch) => {
      remove = watch.remove;
      if (finished) remove();
    }, (error: unknown) => {
      finished = true;
      clearTimeout(timeout);
      reject(error);
    });
  });
}
