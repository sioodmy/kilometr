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
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
  assert.ok(scripts.length >= 2);
  for (const src of scripts) {
    assert.doesNotThrow(() => new Script(src));
  }
});

test('panel domowy dopasowuje kadr mapy live i wstrzymuje animację po zasłonięciu', () => {
  const html = buildLiveVehiclesMapDocument({
    center: null, vehicles: [], stops: [], selectedId: null, selectedStopId: null, userPos: null,
  });
  const camera: { duration: number; padding: { bottom: number } }[] = [];
  let send: ((event: { data: unknown }) => void) | undefined;
  let nextFrame = 0;
  const canceled: number[] = [];
  const container = { clientHeight: 640, querySelector: () => null };
  class MapStub {
    keyboard = { disable() {} };
    addControl() {}
    getBearing() { return 0; }
    getContainer() { return container; }
    on() {}
    easeTo(options: (typeof camera)[number]) { camera.push(options); }
  }
  const sandbox = {
    document: {
      body: { appendChild() {} },
      createElement: () => ({ setAttribute() {}, firstChild: { style: {} }, getContext: () => ({}) }),
    },
    maplibregl: { Map: MapStub, AttributionControl: class {} },
    window: {
      addEventListener(type: string, handler: typeof send) { if (type === 'message') send = handler; },
    },
    requestAnimationFrame: () => ++nextFrame,
    cancelAnimationFrame: (frame: number) => canceled.push(frame),
  };
  for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new Script(script).runInNewContext(sandbox);
  }
  assert.ok(send);
  send({ data: { t: 'pad', bottom: 320 } });
  assert.equal(camera.length, 0);
  send({ data: { t: 'pad', bottom: 700, adjustCamera: true, animate: false } });
  assert.equal(camera[0].padding.bottom, 639);
  assert.equal(camera[0].duration, 0);
  send({ data: { t: 'active', active: true } });
  send({ data: { t: 'active', active: false } });
  assert.deepEqual(canceled, [1]);
  send({ data: { t: 'active', active: true } });
  assert.equal(nextFrame, 2);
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
