import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import { secondsToTimeString } from '../src/gtfs/geo';
import type { PlanOptions } from '../src/services/routing/engine';
import type { Connection, Leg } from '../src/services/routing/types';

const main = { stop_id: 'main', stop_name: 'Wrocław Główny', stop_lat: 51.098, stop_lon: 17.037 };
const local = { stop_id: 'local', stop_name: 'Wrocław Popowice', stop_lat: 51.132, stop_lon: 16.989 };
const destination = { stop_id: 'pl:destination', stop_name: 'Oborniki Śląskie', stop_lat: 51.3, stop_lon: 16.9 };

function connection(mode: Leg['mode'], from: string, to: string, dep: number, arr: number): Connection {
  return {
    id: `${from}-${to}-${dep}`, fromTitle: from, toTitle: to,
    departureSec: dep, arrivalSec: arr, departAt: secondsToTimeString(dep),
    arriveAt: secondsToTimeString(arr), departInMin: 0, durationMin: (arr - dep) / 60,
    transfers: 0, delayMin: 0, live: false,
    legs: [{
      id: `${from}-${to}`, mode, fromStop: from, toStop: to, fromStopId: from, toStopId: to,
      departAt: secondsToTimeString(dep), arriveAt: secondsToTimeString(arr),
      scheduledDepartureSec: dep, scheduledArrivalSec: arr, stopsCount: 2, live: false,
    }],
  };
}

for (const [arrivalMode, reverse] of [[false, false], [true, false], [false, true], [true, true]]) {
  test(`dojazd przez pobliską stację zachowany (${arrivalMode ? 'przyjazd' : 'odjazd'}, ${reverse ? 'do miasta' : 'z miasta'})`, async () => {
    const require = createRequire(import.meta.url);
    const loader = Module as unknown as {
      _load: (request: string, parent: { filename?: string }, ...rest: unknown[]) => unknown;
    };
    const previousLoad = loader._load;
    const modulePath = require.resolve('../src/services/routing/intercity');
    delete require.cache[modulePath];
    const national = {
      load: async () => {}, stops: new Map([main, local, destination].map((s) => [s.stop_id, s])),
      findNearestStops: () => [{ stop: destination }],
    };
    const city = { load: async () => {} };
    const queried: string[] = [];
    loader._load = function (request, parent, ...rest) {
      if (parent?.filename?.endsWith('/routing/intercity.ts')) {
        if (request === './store') return { polskaStore: national, gtfsStore: city };
        if (request === '../cityStore') return { getActiveCityIdSync: () => 'wroclaw' };
        if (request === './engine') return {
          SAME_POINT_M: 20,
          planConnections: async (options: PlanOptions, store: unknown) => {
            if (store === national) {
              assert.equal(options.originStopIds?.length, 1);
              if (reverse) assert.equal(options.destinationStopIds?.length, 1);
              const origin = reverse ? options.destinationStopIds![0] : options.originStopIds![0];
              queried.push(origin);
              // Kilka kursów z głównego dworca nie może wyciąć lokalnej stacji.
              return Array.from({ length: origin === main.stop_id ? 6 : 1 }, (_, i) =>
                reverse
                  ? connection('train', destination.stop_id, origin,
                    18 * 3600 - i * 60, 18 * 3600 + (origin === local.stop_id ? 30 : 20) * 60)
                  : connection('train', origin, destination.stop_id,
                    18 * 3600 + (origin === local.stop_id ? 40 : 25) * 60 - i * 60, 19 * 3600 + 2 * 60),
              );
            }
            const isLocal = (reverse ? options.fromTitle : options.toTitle) === local.stop_name;
            if (reverse) return [connection('tram', isLocal ? local.stop_id : main.stop_id, 'end',
              18 * 3600 + (isLocal ? 35 : 25) * 60, 19 * 3600 + (isLocal ? 0 : 2) * 60)];
            return [connection('tram', 'start', isLocal ? local.stop_id : main.stop_id,
              18 * 3600 + (isLocal ? 25 : 0) * 60, 18 * 3600 + (isLocal ? 30 : 20) * 60)];
          },
        };
      }
      return previousLoad.call(this, request, parent, ...rest);
    };
    try {
      const { planIntercity }: typeof import('../src/services/routing/intercity') = require(modulePath);
      const options: PlanOptions = {
        fromTitle: 'Punkt testowy', fromLat: 51.14, fromLon: 16.99,
        toTitle: destination.stop_name, toLat: destination.stop_lat, toLon: destination.stop_lon,
        toId: `stop-${destination.stop_id}`,
        departureTimeSec: arrivalMode ? undefined : 18 * 3600,
        arriveBySec: arrivalMode ? 19 * 3600 + 5 * 60 : undefined,
      };
      if (reverse) {
        [options.fromTitle, options.toTitle] = [options.toTitle, options.fromTitle];
        [options.fromLat, options.toLat] = [options.toLat, options.fromLat];
        [options.fromLon, options.toLon] = [options.toLon, options.fromLon];
        options.fromId = options.toId;
        options.toId = undefined;
      }
      const result = await planIntercity(options);
      assert.deepEqual(new Set(queried), new Set([main.stop_id, local.stop_id]));
      const train = result.connections[0].legs.find((leg) => leg.mode === 'train');
      assert.equal(reverse ? train?.toStopId : train?.fromStopId, local.stop_id);
      assert.equal(result.connections[0].departureSec, 18 * 3600 + (reverse ? 0 : 25 * 60));
      assert.ok(result.connections.every((c) => c.arrivalSec! <= 19 * 3600 + 5 * 60));
    } finally {
      loader._load = previousLoad;
      delete require.cache[modulePath];
    }
  });
}
