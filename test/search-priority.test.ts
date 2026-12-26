import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import { setActiveCityId } from '../src/services/cityStore';
import { toSuggestion } from '../src/services/nominatimDirect';
import { rankWithFrecency } from '../src/services/searchFrecency';
import { dedupeAndSort } from '../src/services/searchRank';
import type { Suggestion } from '../src/types/models';

const stopRenoma: Suggestion = {
  id: 'stop-renoma',
  title: 'RENOMA',
  address: '',
  kind: 'stop',
  lat: 51.1038,
  lon: 17.0315,
  weight: 200,
  distanceM: 1200,
};

const poiRenoma: Suggestion = {
  id: 'poi-renoma',
  title: 'Renoma',
  address: 'Galeria handlowa • Stare Miasto, Świdnicka 40',
  kind: 'place',
  category: 'shop',
  lat: 51.1039,
  lon: 17.0316,
  weight: 408,
  distanceM: 50,
};

const stationKrakow: Suggestion = {
  id: 'stop-pl:krakow-glowny',
  title: 'Kraków Główny',
  address: 'Stacja kolejowa',
  kind: 'stop',
  category: 'train',
  lat: 50.0684,
  lon: 19.9475,
  weight: 1800,
  distanceM: 270_000,
};

const poiStationGrunwald: Suggestion = {
  id: 'poi-db-station-grunwald',
  title: 'Grunwaldzka PKP',
  address: 'Stacja kolejowa • Śródmieście',
  aliases: ['Stacja kolejowa', 'pkp'],
  kind: 'place',
  category: 'train',
  lat: 51.115,
  lon: 17.055,
  weight: 340,
  distanceM: 5000,
};

const poiAirport: Suggestion = {
  id: 'poi-db-airport',
  title: 'Wrocław Airport',
  address: 'Lotnisko • Strachowice',
  aliases: ['Lotnisko'],
  kind: 'place',
  category: 'train',
  lat: 51.1027,
  lon: 16.8858,
  weight: 432,
  distanceM: 1000,
};

const addrGrunwaldzka: Suggestion = {
  id: 'osm-address-grunwaldzka',
  title: 'Grunwaldzka',
  address: 'Wrocław',
  aliases: ['Grunwaldzka Wrocław'],
  kind: 'address',
  lat: 51.111,
  lon: 17.052,
  distanceM: 1500,
};

const poiGrunwaldzka: Suggestion = {
  id: 'poi-grunwaldzka',
  title: 'Grunwaldzka Bistro',
  address: 'Restauracja • Grunwaldzka 10',
  kind: 'place',
  category: 'restaurant',
  lat: 51.1115,
  lon: 17.0525,
  weight: 300,
  distanceM: 80,
};

test('dedupeAndSort: przystanki i stacje przed adresami, potem POI (także przy dużym dystansie)', () => {
  const stopGrunwaldzka: Suggestion = {
    id: 'stop-grunwaldzka',
    title: 'GRUNWALDZKA',
    address: '',
    kind: 'stop',
    lat: 51.112,
    lon: 17.053,
    weight: 120,
    distanceM: 250_000,
  };

  const ordered = dedupeAndSort(
    [poiGrunwaldzka, addrGrunwaldzka, poiStationGrunwald, stopGrunwaldzka],
    [],
    true,
    'grunwald',
  );
  assert.deepEqual(
    ordered.map((item) => item.id),
    ['stop-grunwaldzka', 'poi-db-station-grunwald', 'osm-address-grunwaldzka', 'poi-grunwaldzka'],
  );
});

test('rankWithFrecency: przystanek wygrywa z POI o tej samej nazwie mimo frecency POI', () => {
  const now = Date.now();
  const frequentPoi: Suggestion = {
    ...poiRenoma,
    searchUsage: { score: 12, lastUsedAt: now },
  };
  const ranked = rankWithFrecency([poiRenoma, stopRenoma], [frequentPoi], 'renoma', now);
  assert.deepEqual(
    ranked.map((item) => item.id),
    ['stop-renoma', 'poi-renoma'],
  );
});

test('rankWithFrecency: stacje kolejowe (GTFS i POI) wygrywają z adresami i POI', () => {
  const addrKrakowska: Suggestion = {
    id: 'osm-address-krakowska',
    title: 'Krakowska',
    address: 'Wrocław',
    aliases: ['Krakowska Wrocław'],
    kind: 'address',
    lat: 51.09,
    lon: 17.05,
    distanceM: 300,
  };
  const poiKrakow: Suggestion = {
    id: 'poi-krakow',
    title: 'Krakowska Galeria',
    address: 'Sklep • Krakowska 50',
    kind: 'place',
    category: 'shop',
    lat: 51.091,
    lon: 17.051,
    weight: 420,
    distanceM: 100,
  };
  const ranked = rankWithFrecency(
    [poiKrakow, addrKrakowska, stationKrakow],
    [],
    'krakow',
  );
  assert.deepEqual(
    ranked.map((item) => item.id),
    ['stop-pl:krakow-glowny', 'osm-address-krakowska', 'poi-krakow'],
  );
});

test('rankWithFrecency: adresy bez numeru domu wygrywają z POI, a lotnisko zostaje jako POI', () => {
  const addrWroclawska: Suggestion = {
    id: 'osm-address-wroclawska',
    title: 'Wrocławska',
    address: 'Katowice',
    aliases: ['Wrocławska Katowice'],
    kind: 'address',
    lat: 50.26,
    lon: 19.02,
    distanceM: 2000,
  };
  const ranked = rankWithFrecency(
    [poiAirport, poiGrunwaldzka, addrWroclawska],
    [],
    'wroclaw',
  );
  assert.equal(ranked[0]?.id, 'osm-address-wroclawska');
  assert.equal(ranked[1]?.id, 'poi-db-airport');
});

test('rankWithFrecency: adres dopasowany tylko po miejscowości nie wyprzedza dokładnego POI', () => {
  const addrHotelowa: Suggestion = {
    id: 'osm-address-hotelowa',
    title: 'Hotelowa',
    address: 'Katowice',
    aliases: ['Hotelowa Katowice'],
    kind: 'address',
    lat: 50.26,
    lon: 19.02,
  };
  const poiHotelKatowice: Suggestion = {
    id: 'poi-hotel-katowice',
    title: 'Hotel Katowice',
    address: 'Hotel • Katowice',
    kind: 'place',
    category: 'hotel',
    lat: 50.261,
    lon: 19.021,
  };
  const ranked = rankWithFrecency([addrHotelowa, poiHotelKatowice], [], 'hotel katowice');
  assert.equal(ranked[0]?.id, 'poi-hotel-katowice');
});

test('nominatimDirect.toSuggestion: poprawnie odróżnia przystanki, adresy i POI', async () => {
  await setActiveCityId('wroclaw');
  const house = toSuggestion({
    place_id: 101,
    display_name: '12, Grunwaldzka, Wrocław, Polska',
    lat: '51.112',
    lon: '17.055',
    class: 'place',
    type: 'house',
    address: { road: 'Grunwaldzka', house_number: '12', city: 'Wrocław' },
  });
  assert.equal(house?.kind, 'address');

  const street = toSuggestion({
    place_id: 102,
    display_name: 'Legnicka, Szczepin, Wrocław, Polska',
    lat: '51.116',
    lon: '17.001',
    class: 'highway',
    type: 'primary',
    name: 'Legnicka',
    address: { road: 'Legnicka', suburb: 'Szczepin', city: 'Wrocław' },
  });
  assert.equal(street?.kind, 'address');

  const station = toSuggestion({
    place_id: 103,
    display_name: 'Wrocław Mikołajów, Wrocław, Polska',
    lat: '51.115',
    lon: '17.007',
    class: 'railway',
    type: 'station',
    name: 'Wrocław Mikołajów',
    address: { suburb: 'Szczepin', city: 'Wrocław' },
  });
  assert.equal(station?.kind, 'stop');
  assert.equal(station?.category, 'train');

  const restaurant = toSuggestion({
    place_id: 104,
    display_name: 'Bar Długa, 5, Długa, Wrocław, Polska',
    lat: '51.11',
    lon: '17.03',
    class: 'amenity',
    type: 'restaurant',
    name: 'Bar Długa',
    address: { road: 'Długa', house_number: '5', city: 'Wrocław' },
  });
  assert.equal(restaurant?.kind, 'place');
});

test('SearchService.search: zwraca kolejność przystanki i stacje, potem adresy, potem POI i usuwa duplikat stacji POI', async () => {
  await setActiveCityId('wroclaw');
  const require = createRequire(import.meta.url);
  const loader = Module as unknown as {
    _load: (request: string, parent: { filename?: string }, ...rest: unknown[]) => unknown;
  };
  const previousLoad = loader._load;
  const servicePath = require.resolve('../src/services/searchService');
  delete require.cache[servicePath];

  loader._load = function (request, parent, ...rest) {
    if (parent?.filename?.endsWith('/services/searchService.ts')) {
      if (request === './gtfsDatabase') {
        return {
          searchStops: async () => [
            { stop_id: 's1', code: '1', name: 'Legnicka', lat: 51.116, lon: 17.001, weight: 800, score: 100 },
          ],
          hasNationalDb: async () => true,
          searchNationalStations: async () => [
            { stop_id: 'pl:s2', name: 'Legnica', lat: 51.21, lon: 16.16, weight: 900 },
          ],
        };
      }
      if (request === './addressIndex') {
        return {
          hasOfflineAddressIndex: () => true,
          withAddressWarmupYield: <T>(task: Promise<T>) => task,
          searchAddresses: async () => [
            {
              id: 'osm-legnicka',
              title: 'Legnicka',
              address: 'Wrocław',
              aliases: ['Legnicka Wrocław'],
              kind: 'address',
              lat: 51.117,
              lon: 16.999,
            },
          ],
        };
      }
      if (request === './poiIndex') {
        return {
          ensurePoiIndex: () => {},
          searchPois: async () => [
            {
              id: 'poi-db-legnica-dup',
              title: 'Legnica',
              address: 'Stacja kolejowa • Legnica',
              aliases: ['Stacja kolejowa'],
              kind: 'place',
              category: 'train',
              lat: 51.2101,
              lon: 16.1601,
              weight: 410,
            },
            {
              id: 'poi-db-legnicka-mall',
              title: 'Legnicka',
              address: 'Galeria handlowa • Szczepin',
              kind: 'place',
              category: 'shop',
              lat: 51.1172,
              lon: 16.998,
              weight: 450,
            },
          ],
        };
      }
      if (request === './poiDatabase') return { hasPoiDbSync: () => true };
      if (request === './offlineCache') {
        return {
          loadRecent: async () => [],
          loadSuggestions: async () => [],
          saveSuggestions: async () => {},
          addRecentSuggestion: async () => [],
        };
      }
      if (request === './polinkaSearch') return { searchPolinkaStops: () => [] };
      if (request === './pwrBuildings') return { searchPwrBuildings: () => [] };
      if (request === './poiSync') return { subscribePoiDbChanged: () => () => {} };
    }
    return previousLoad.call(this, request, parent, ...rest);
  };

  try {
    const { SearchService }: typeof import('../src/services/searchService') = require(servicePath);
    const results = await SearchService.search('legnic', { lat: 51.117, lon: 16.998 }, 'priority-test');
    assert.deepEqual(
      results.map((item) => item.id),
      ['stop-s1', 'stop-pl:s2', 'osm-legnicka', 'poi-db-legnicka-mall'],
    );
  } finally {
    loader._load = previousLoad;
    delete require.cache[servicePath];
  }
});
