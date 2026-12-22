import assert from 'node:assert/strict';
import test from 'node:test';
import { Script } from 'node:vm';
import {
  getCachedOnlineTileTemplate,
  getCachedOnlineVectorSource,
  hydrateOnlineVectorSource,
  invalidateOnlineVectorSource,
} from '../src/map/mapTileSource';
import { buildMapStyle, ROUTE_SOURCE_ID } from '../src/map/mapStyle';
import { buildLiveVehiclesMapDocument } from '../src/map/liveVehiclesMapDocument';
import { MAP_SOURCE_URL } from '../src/config';
import { liveTracker } from '../src/services/liveTracker';

test('mapTileSource używa bezpośrednich tiles po hydratacji i wraca do url po inwalidacji', () => {
  invalidateOnlineVectorSource();
  const initial = getCachedOnlineVectorSource(MAP_SOURCE_URL);
  assert.deepEqual(initial, { type: 'vector', url: MAP_SOURCE_URL });
  assert.equal(getCachedOnlineTileTemplate(MAP_SOURCE_URL), null);

  const template = 'https://tiles.openfreemap.org/planet/20261220_080001_pt/{z}/{x}/{y}.pbf';
  const ok = hydrateOnlineVectorSource(
    JSON.stringify({
      sourceUrl: MAP_SOURCE_URL,
      tiles: [template],
      minzoom: 0,
      maxzoom: 14,
      fetchedAt: Date.now() - 1000,
    }),
    MAP_SOURCE_URL,
  );
  assert.equal(ok, true);
  assert.equal(getCachedOnlineTileTemplate(MAP_SOURCE_URL), template);
  assert.deepEqual(getCachedOnlineVectorSource(MAP_SOURCE_URL), {
    type: 'vector',
    tiles: [template],
    minzoom: 0,
    maxzoom: 14,
  });

  const style = buildMapStyle(null, { poi: false, routes: false });
  assert.equal(ROUTE_SOURCE_ID in style.sources, false);
  assert.deepEqual(style.sources.openmaptiles, {
    type: 'vector',
    tiles: [template],
    minzoom: 0,
    maxzoom: 14,
    attribution: '',
  });
  assert.equal(
    style.layers.some((layer) => layer.id === 'trasa-kurs'),
    false,
  );

  invalidateOnlineVectorSource();
  assert.deepEqual(getCachedOnlineVectorSource(MAP_SOURCE_URL), {
    type: 'vector',
    url: MAP_SOURCE_URL,
  });
});

test('mapTileSource odrzuca przeterminowane i uszkodzone wpisy', () => {
  invalidateOnlineVectorSource();
  const stale = hydrateOnlineVectorSource(
    JSON.stringify({
      sourceUrl: MAP_SOURCE_URL,
      tiles: ['https://tiles.openfreemap.org/planet/old/{z}/{x}/{y}.pbf'],
      minzoom: 0,
      maxzoom: 14,
      fetchedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
    }),
    MAP_SOURCE_URL,
  );
  assert.equal(stale, false);

  const invalidTemplate = hydrateOnlineVectorSource(
    JSON.stringify({
      sourceUrl: MAP_SOURCE_URL,
      tiles: ['https://tiles.openfreemap.org/planet/bad'],
      minzoom: 0,
      maxzoom: 14,
      fetchedAt: Date.now() - 1000,
    }),
    MAP_SOURCE_URL,
  );
  assert.equal(invalidTemplate, false);
});

test('buildLiveVehiclesMapDocument pomija ciężkie elementy przed pierwszym malowaniem i kompiluje się poprawnie', () => {
  const html = buildLiveVehiclesMapDocument({
    center: [17.0385, 51.1079],
    vehicles: [],
    stops: [],
    selectedId: null,
    selectedStopId: null,
    userPos: null,
  });
  assert.ok(html.includes('rel="preconnect"'));
  assert.ok(html.includes('measureBadgeMeta'));
  assert.ok(html.includes('ensurePoiIcon'));
  assert.ok(html.includes('tileCacheExpired'));
  assert.equal(html.includes('addPoiIcons'), false);
  assert.equal(html.includes('tilePaintTimer'), false);
  assert.equal(html.includes('trasa-kurs'), false);

  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
  assert.ok(scripts.length >= 2);
  for (const src of scripts) {
    assert.doesNotThrow(() => new Script(src));
  }
});

test('liveTracker publishUnmatchedPreview natychmiast udostępnia pojazdy bez zanieczyszczania tripDelays', () => {
  liveTracker.reset();
  let notifications = 0;
  const unsub = liveTracker.subscribe(() => {
    notifications += 1;
  });
  try {
    const now = Date.now();
    const internal = liveTracker as unknown as {
      publishUnmatchedPreview: (
        rows: Array<{
          name: string;
          type?: string;
          x: number;
          y: number;
          k: string;
          bearing?: number;
          delaySec?: number;
          timestamp?: number;
        }>,
        rails: null,
        atMs: number,
        markFresh: boolean,
      ) => boolean;
    };
    const published = internal.publishUnmatchedPreview(
      [
        {
          name: '4',
          type: 'tram',
          x: 51.108,
          y: 17.032,
          k: 'veh-1',
          bearing: 92,
          delaySec: 120,
          timestamp: now,
        },
      ],
      null,
      now,
      true,
    );
    assert.equal(published, true);
    assert.equal(notifications, 1);
    const snap = liveTracker.snapshot();
    assert.equal(snap.length, 1);
    assert.equal(snap[0].vehicleId, '4-veh-1');
    assert.equal(snap[0].matchedTripId, undefined);
    assert.equal(snap[0].delaySec, 120);
    assert.equal(liveTracker.getTripDelays().size, 0);
    assert.equal(liveTracker.getLiveState(), 'fresh');
  } finally {
    unsub();
    liveTracker.reset();
  }
});
