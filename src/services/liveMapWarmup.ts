// Rozgrzewanie zasobów mapy przed wejściem na ekran mapy pojazdów live.
// Nie włącza GPS ani cyklicznego pollingu, więc nie obciąża baterii w tle.

import { Platform } from 'react-native';
import { MAP_SOURCE_URL } from '../config';
import { loadBundledMapLibreHead } from '../map/bundledMapLibre';
import {
  hydrateOnlineVectorSource,
  MAP_TILE_SOURCE_STORAGE_KEY,
  prefetchOnlineVectorSource,
} from '../map/mapTileSource';
import { liveTracker } from './liveTracker';
import { hasOfflineMap } from './offlineMap';
import { kvGetCachedSync } from './storage';

let engineWarmupStarted = false;

/**
 * Przygotowuje silnik MapLibre, szablon kafli TileJSON oraz stan pakietu offline
 * w tle po starcie aplikacji, aby pierwsze otwarcie mapy nie czekało na te operacje.
 */
export function warmupMapEngine(): void {
  hydrateOnlineVectorSource(kvGetCachedSync(MAP_TILE_SOURCE_STORAGE_KEY), MAP_SOURCE_URL);
  if (engineWarmupStarted) return;
  engineWarmupStarted = true;
  void loadBundledMapLibreHead().catch(() => {});
  void prefetchOnlineVectorSource(MAP_SOURCE_URL).catch(() => {});
  if (Platform.OS !== 'web') {
    void hasOfflineMap().catch(() => {});
  }
}

/**
 * Sygnał intencji otwarcia mapy live (np. najechanie lub dotknięcie przycisku):
 * oprócz silnika mapy uruchamia pojedynczy odświeżający poll pojazdów, zanim
 * router zamontuje ekran `/live-map`.
 */
export function warmupLiveMapIntent(): void {
  warmupMapEngine();
  void liveTracker.ensureFresh().catch(() => {});
}
