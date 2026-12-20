import { resolveSupportedCityId, type CityId } from '../cities';
import { normalizePolish } from '../gtfs/geo';

export function cityStopId(cityId: CityId, stopId: string): string {
  return `city-stop:${cityId}:${stopId}`;
}

export function parseCityStopId(value?: string): { cityId: CityId; stopId: string } | undefined {
  if (!value?.startsWith('city-stop:')) return;
  const separator = value.indexOf(':', 10);
  if (separator < 0 || separator === value.length - 1) return;
  const id = value.slice(10, separator);
  const cityId = resolveSupportedCityId(id);
  if (cityId === id) return { cityId, stopId: value.slice(separator + 1) };
}

export function matchCityStopQuery(query: string): { cityId: CityId; query: string } | undefined {
  const words = query.trim().split(/[\s,:]+/);
  for (let count = Math.min(4, words.length - 1); count > 0; count--) {
    const name = words.slice(0, count).join(' ');
    const cityId = resolveSupportedCityId(name) ?? resolveSupportedCityId(normalizePolish(name));
    if (cityId) return { cityId, query: words.slice(count).join(' ') };
  }
}
