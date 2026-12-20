export async function stopTrackedTripForCityChange(): Promise<void> {
  const { stopTracking } = await import('./notifications/tripMonitor');
  await stopTracking();
}
