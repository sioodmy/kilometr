let stopActiveTrip: (() => Promise<void>) | undefined;

export function registerTrackedTripCleanup(cleanup: () => Promise<void>) {
  stopActiveTrip = cleanup;
}

export async function stopTrackedTripForCityChange(): Promise<void> {
  await stopActiveTrip?.();
}
