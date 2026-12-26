import { suggestCityForCoords, type CityId } from '../cities';

type Detection = { phase: 'idle' | 'locating' | 'missing' | 'denied'; city?: CityId };

export function createCityDetection(
  position: () => Promise<{ coords: { latitude: number; longitude: number } }>,
  download?: (id: CityId) => Promise<unknown>,
) {
  let state: Detection = { phase: 'idle' };
  const listeners = new Set<() => void>();
  function update(next: Detection) {
    state = next;
    for (const listener of listeners) listener();
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    reset() { update({ phase: 'idle' }); },
    async detect(requestAccess?: () => Promise<{ granted: boolean }>) {
      if (state.phase === 'locating' || (!requestAccess && (state.city || state.phase === 'missing'))) return;
      const request: Detection = { phase: 'locating' };
      update(request);
      if (requestAccess) {
        const access = await requestAccess().catch(() => null);
        if (state !== request) return;
        if (!access?.granted) {
          update({ phase: 'denied' });
          return false;
        }
      }
      const fix = await position().catch(() => null);
      // Ręczny wybór lub wyjście z onboardingu unieważnia spóźniony wynik GPS.
      if (state !== request) return;
      const city = fix && suggestCityForCoords(fix.coords.latitude, fix.coords.longitude);
      if (!city) {
        update({ phase: 'missing' });
        return false;
      }
      void download?.(city.id).catch(() => undefined);
      update({ phase: 'idle', city: city.id });
      return true;
    },
  };
}
