import assert from 'node:assert/strict';
import { deflateSync, strToU8 } from 'fflate';
import {
  buildShareUrl,
  createSharedConnection,
  decodeSharedConnection,
  encodeSharedConnection,
  formatShareTime,
  shareMessage,
  transferCount,
} from '../src/sharing/connection';
import { journeyCardModel } from '../src/sharing/journeyCardModel';
import { selectLegStops, tripShard, type TimetableShard } from '../src/sharing/timetable';
import {
  scheduledVehiclePosition,
  sharedJourneySeconds,
  sharedLegStops,
  sharedTimeMs,
} from '../src/sharing/progress';
import { sharedTripPath } from '../src/sharing/links';
import { sharedToConnection, sharedLiveConnection, sharedVehicle } from '../src/sharing/native';
import { computeTripProgress } from '../src/services/notifications/tripProgress';
import { buildLivePlan, tripNotificationData } from '../src/services/notifications/content';
import { pl as strings } from '../src/i18n/pl';
import { appLinkFiles } from '../landing/appLinks';
import { clipPath, decodePath, encodePath } from '../src/sharing/geometry';
import { pl } from '../src/i18n/share/pl';
import { en } from '../src/i18n/share/en';
import { de } from '../src/i18n/share/de';
import { uk } from '../src/i18n/share/uk';
import type { Connection } from '../src/types/models';

const connection: Connection = {
  id: 'test',
  fromTitle: 'Żółkiewskiego',
  toTitle: 'Dworzec Główny',
  departureSec: 86100,
  departInMin: 0,
  departAt: '23:55',
  arriveAt: '00:20',
  durationMin: 25,
  transfers: 0,
  delayMin: 0,
  live: false,
  legs: [
    {
      id: 'test-leg',
      mode: 'tram',
      line: '4',
      direction: 'Biskupin',
      fromStop: 'Żółkiewskiego',
      toStop: 'Dworzec Główny',
      fromStopId: 'a',
      toStopId: 'c',
      tripId: 'tram-4',
      departAt: '23:55',
      arriveAt: '00:20',
      stopsCount: 3,
      live: false,
    },
  ],
};
const journey = createSharedConnection(connection, 'wroclaw', new Date('2026-10-19T21:00:00Z'));
assert.equal(journey.date, '2026-10-19');
assert.equal(journey.arrival, 1460);
assert.equal(formatShareTime(journey.arrival), '00:20');
assert.equal(formatShareTime(-1), '23:59');
assert.deepEqual(
  decodeSharedConnection(encodeSharedConnection(journey)),
  JSON.parse(JSON.stringify(journey)),
);
assert.equal(transferCount(journey), 0);
const midnightCard = journeyCardModel(journey, pl);
assert.equal(midnightCard.totalMin, 25);
assert.equal(midnightCard.arrivalDay, 1);
assert.equal(midnightCard.transfersLabel, pl.transfers(0));
assert.equal(midnightCard.steps[0].durationMin, 25);
assert.equal(midnightCard.steps[0].transferAfter, undefined);
// Dojście lub korekta RT zaczynająca się 1 min przed departAt nie może dodać +1440 min.
const walkBeforeDepart = createSharedConnection(
  {
    ...connection,
    departAt: '16:22',
    arriveAt: '16:35',
    departureSec: 16 * 3600 + 22 * 60,
    arrivalSec: 16 * 3600 + 35 * 60,
    legs: [
      {
        id: 'walk-0',
        mode: 'walk',
        fromStop: 'Twoja lokalizacja',
        toStop: 'Galeria Dominikańska',
        departAt: '16:21',
        arriveAt: '16:22',
        stopsCount: 0,
        walkM: 86,
        live: false,
      },
      {
        ...connection.legs[0],
        departAt: '16:23',
        arriveAt: '16:33',
      },
    ],
  },
  'wroclaw',
  new Date('2026-10-19T14:00:00Z'),
);
assert.equal(formatShareTime(walkBeforeDepart.departure), '16:21');
assert.equal(formatShareTime(walkBeforeDepart.arrival), '16:35');
assert.equal(walkBeforeDepart.arrival - walkBeforeDepart.departure, 14);
assert.equal(journeyCardModel(walkBeforeDepart, pl).leadingWalk?.walk, 86);
assert.equal(
  createSharedConnection(
    { ...connection, departureSec: 86400 + 86100 },
    'wroclaw',
    new Date('2026-10-19T21:00:00Z'),
  ).date,
  '2026-10-20',
);
assert.equal(
  createSharedConnection(connection, 'wroclaw', new Date('2026-10-19T22:30:00Z')).date,
  '2026-10-20',
);
const url = new URL(buildShareUrl(journey, 'uk'));
assert.equal(url.origin, 'https://kilometr.app');
assert.equal(url.search, '');
assert.equal(url.pathname, '/t');
assert.ok(url.hash.startsWith('#'));
assert.equal(decodeSharedConnection(url.hash.slice(1))?.from, journey.from);
assert.ok(url.href.length < 1000);
for (const s of [pl, en, de, uk]) {
  assert.ok(shareMessage(journey, s).includes('4'));
  assert.ok(shareMessage(journey, s).includes('00:20'));
}
for (const bad of ['', 'not+a+link', '%ZZ', 'a'.repeat(9000), 'abc', 'e30']) {
  assert.equal(decodeSharedConnection(bad), null);
}
const pack = (value: unknown) =>
  Buffer.from(deflateSync(strToU8(JSON.stringify(value)))).toString('base64url');
for (const bad of [
  { ...journey, v: 2 },
  { ...journey, city: '../other' },
  { ...journey, legs: [] },
  { ...journey, date: '2026-02-30' },
  { ...journey, departure: -1 },
  { ...journey, legs: [{ ...journey.legs[0], mode: 'boat' }] },
  { ...journey, legs: [{ ...journey.legs[0], arrival: 1300 }] },
  { ...journey, from: 'x'.repeat(40000) },
])
  assert.equal(decodeSharedConnection(pack(bad)), null);
const stops = [
  { id: 'a', name: 'A', arrival: 86100, departure: 86100 },
  { id: 'b', name: 'B', arrival: 86400, departure: 86400 },
  { id: 'c', name: 'C', arrival: 87600, departure: 87600 },
];
assert.equal(selectLegStops(journey.legs[0], stops).length, 3);
const delayed = createSharedConnection(
  {
    ...connection,
    departAt: '23:58',
    arriveAt: '00:25',
    legs: [
      {
        ...connection.legs[0],
        departAt: '23:58',
        arriveAt: '00:25',
        live: true,
        intermediateStops: [
          { stopId: 'a', name: 'A', seq: 1, departSec: 86100 },
          { stopId: 'c', name: 'C', seq: 3, arriveSec: 87600 },
        ],
      },
    ],
  },
  'wroclaw',
  new Date('2026-10-19T21:00:00Z'),
);
assert.equal(delayed.legs[0].departure, 1438);
assert.equal(delayed.legs[0].scheduledDeparture, 1435);
assert.equal(selectLegStops(delayed.legs[0], stops).length, 3);
assert.equal(decodeSharedConnection(encodeSharedConnection(delayed))?.legs[0].scheduledArrival, 20);
assert.equal(selectLegStops({ ...journey.legs[0], departure: 1200 }, stops).length, 0);
assert.equal(selectLegStops({ ...journey.legs[0], alight: 'a' }, stops).length, 0);
assert.match(tripShard('tram-4'), /^[a-f0-9]{2}$/);
const shardContract: TimetableShard = { v: 1, trips: { 'tram-4': stops } };
assert.equal(shardContract.v, 1);
const midnightStops = sharedLegStops(journey.legs[0], stops);
assert.equal(sharedJourneySeconds('2026-10-19', new Date('2026-10-19T22:05:30Z')), 86730);
assert.equal(sharedJourneySeconds('2026-10-19', new Date('2026-10-18T21:55:00Z')), -300);
assert.equal(sharedJourneySeconds('2026-01-19', new Date('2026-01-19T23:05:00Z')), 86700);
assert.equal(scheduledVehiclePosition(midnightStops, 86099), null);
assert.deepEqual(scheduledVehiclePosition(midnightStops, 86250), { index: 0, fraction: 0.5 });
assert.deepEqual(scheduledVehiclePosition(midnightStops, 86400), { index: 1, fraction: 0 });
assert.deepEqual(scheduledVehiclePosition(midnightStops, 87000), { index: 1, fraction: 0.5 });
assert.deepEqual(scheduledVehiclePosition(midnightStops, 87600), { index: 2, fraction: 0 });
assert.equal(scheduledVehiclePosition(midnightStops, 87601), null);
assert.equal(
  scheduledVehiclePosition(
    midnightStops,
    sharedJourneySeconds('2026-10-18', new Date('2026-10-19T21:57:00Z')),
  ),
  null,
);
const dwellStops = midnightStops.map((stop, index) =>
  index === 1 ? { ...stop, departure: stop.arrival + 60 } : stop,
);
assert.deepEqual(scheduledVehiclePosition(dwellStops, 86430), { index: 1, fraction: 0 });
assert.deepEqual(scheduledVehiclePosition(dwellStops, 87030), { index: 1, fraction: 0.5 });
assert.deepEqual(sharedLegStops(delayed.legs[0], stops), midnightStops);
assert.deepEqual(
  sharedLegStops(delayed.legs[0]).map((stop) => stop.departure),
  [86100, 87600],
);
assert.deepEqual(
  sharedLegStops({ ...journey.legs[0], departure: 5, arrival: 20 }, [
    { id: 'a', name: 'A', arrival: 86700, departure: 86700 },
    { id: 'b', name: 'B', arrival: 87600, departure: 87600 },
  ]).map((stop) => stop.departure),
  [300, 1200],
);
assert.deepEqual(
  sharedLegStops(journey.legs[0]).map((stop) => stop.departure),
  [86100, 87600],
);
assert.equal(scheduledVehiclePosition([], 0), null);
assert.deepEqual(
  scheduledVehiclePosition(
    [
      { id: 'a', name: 'A', arrival: 0, departure: 0 },
      { id: 'b', name: 'B', arrival: 0, departure: 0 },
      { id: 'c', name: 'C', arrival: 60, departure: 60 },
    ],
    30,
  ),
  { index: 1, fraction: 0.5 },
);
console.log('Udostępnianie: URL, daty, północ, słowniki, przystanki i pozycja według rozkładu OK.');

const encoded = encodeSharedConnection(journey);
const urlToken = url.hash.slice(1);
assert.equal(sharedTripPath(url.href), `/shared?trip=${urlToken}`);
for (const link of [
  `https://kilometr.app/t#${encoded}`,
  `https://kilometr.app/#t=${encoded}`,
  `https://web.kilometr.app/shared?trip=${encoded}`,
  `kilometr://shared?trip=${encoded}`,
  `kilometr://t#${encoded}`,
  `/shared?trip=${encoded}`,
])
  assert.equal(sharedTripPath(link), `/shared?trip=${encoded}`);
assert.equal(sharedTripPath('https://kilometr.app/t#broken'), '/shared');
assert.equal(sharedTripPath('https://kilometr.app/'), null);
assert.equal(sharedTripPath(`https://evil.example/t#${encoded}`), null);
assert.equal(sharedTripPath(`https://kilometr.app.evil.example/t#${encoded}`), null);
assert.equal(sharedTripPath('kilometr://routes?open=other'), null);
for (const coords of [{ fromLat: 91, fromLon: 17 }, { fromLat: 51 }, { toLat: 51, toLon: 181 }])
  assert.equal(
    decodeSharedConnection(pack({ ...journey, legs: [{ ...journey.legs[0], ...coords }] })),
    null,
  );
const midnight = new Date('2026-10-19T22:05:00Z');
const nativeConnection = sharedToConnection(journey, encoded);
const nativeProgress = computeTripProgress(nativeConnection, { now: midnight });
assert.equal(nativeProgress.phase, 'riding');
assert.equal(nativeProgress.etaMin, 15);
assert.equal(
  computeTripProgress(nativeConnection, { now: new Date('2026-10-20T22:05:00Z') }).phase,
  'arrived',
);
assert.equal(sharedTimeMs('2026-10-19', 87600), Date.parse('2026-10-19T22:20:00Z'));
assert.equal(sharedTimeMs('2026-10-25', 4 * 3600), Date.parse('2026-10-25T03:00:00Z'));
const live = sharedLiveConnection(nativeConnection, journey, new Map([['tram-4', 300]]), midnight);
assert.equal(live.arriveAt, '00:25');
assert.equal(live.delayMin, 5);
assert.equal(
  sharedLiveConnection(live, journey, new Map([['tram-4', 300]]), midnight).arriveAt,
  '00:25',
);
assert.equal(sharedLiveConnection(live, journey, new Map(), midnight).arriveAt, '00:20');
assert.equal(
  sharedLiveConnection(
    nativeConnection,
    journey,
    new Map([['tram-4', 300]]),
    new Date('2026-10-20T22:05:00Z'),
  ).live,
  false,
);
const gps = {
  vehicleId: '4-1',
  matchedTripId: 'tram-4',
  line: '4',
  lat: 51.1,
  lon: 17.03,
  delaySec: 0,
  updatedAt: midnight.getTime(),
};
assert.equal(sharedVehicle(live, [{ ...gps, matchedTripId: 'other' }], midnight), null);
assert.equal(
  sharedVehicle(live, [{ ...gps, updatedAt: midnight.getTime() - 90_001 }], midnight),
  null,
);
assert.equal(sharedVehicle(live, [gps], midnight)?.vehicle.vehicleId, '4-1');
assert.equal(sharedVehicle(live, [gps], new Date('2026-10-20T22:05:00Z')), null);
const observed = {
  id: nativeConnection.id,
  connection: nativeConnection,
  sharedJourney: encoded,
  fromTitle: journey.from,
  fromLat: 51.1,
  fromLon: 17.03,
  toId: journey.to,
  toTitle: journey.to,
  toLat: 51.2,
  toLon: 17.05,
  startedAt: midnight.getTime(),
};
const plan = buildLivePlan(nativeProgress, nativeConnection, observed, strings);
assert.equal(plan.deepLink, `kilometr://shared?trip=${encoded}`);
assert.equal(plan.alightAlertsEnabled, false);
assert.equal(plan.transferAlertsEnabled, false);
assert.equal(plan.transferProtectionEnabled, false);
assert.equal(plan.copy.arrived.title, strings.share.notificationArrived);
assert.match(plan.copy.riding.title, /^Udostępnione/);
assert.equal(tripNotificationData(observed).sharedTrip, encoded);
const { sharedJourney: _ignored, ...ownBase } = observed;
const own = {
  ...ownBase,
  connection: { ...nativeConnection, serviceDate: '2026-10-19' },
};
const ownPlan = buildLivePlan(nativeProgress, own.connection, own, strings);
assert.equal(ownPlan.deepLink, `kilometr://routes/${encodeURIComponent(own.connection.id)}`);
assert.equal(ownPlan.copy.arrived.title, strings.notification.arrivedTitle);
assert.ok(!ownPlan.actions.some((a) => a.id === 'ticket'));
const withTicket = buildLivePlan(nativeProgress, own.connection, own, strings, { hasTicket: true });
assert.ok(withTicket.actions.some((a) => a.id === 'ticket'));
assert.deepEqual(appLinkFiles('', ''), []);
assert.throws(() => appLinkFiles('invalid', ''));
assert.throws(() => appLinkFiles('', 'invalid'));
const associations = appLinkFiles('', 'ABCDE12345');
assert.equal(
  JSON.parse(associations[0].source).applinks.details[0].appIDs[0],
  'ABCDE12345.app.kilometr',
);
console.log(
  'Udostępnianie natywne: linki, walidacja, daty, GPS, opóźnienia i plan Live Update OK.',
);

const shape: [number, number][] = [
  [51.1, 17.01],
  [51.1, 17.02],
  [51.11, 17.02],
  [51.11, 17.03],
];
assert.deepEqual(decodePath(encodePath(shape)), shape);
assert.deepEqual(clipPath(shape, shape[1], shape[3]), shape.slice(1));
assert.equal(clipPath(shape, [52, 18], shape[3]), null);
assert.equal(clipPath(shape, shape[3], shape[0]), null);
assert.equal(decodePath('_'.repeat(30)), null);
const withGeometry = { ...journey, legs: [{ ...journey.legs[0], path: encodePath(shape) }] };
assert.deepEqual(
  sharedToConnection(withGeometry, encodeSharedConnection(withGeometry)).legs[0].geometry,
  shape,
);
assert.equal(
  decodeSharedConnection(
    pack({ ...journey, legs: [{ ...journey.legs[0], path: 'invalid-path' }] }),
  ),
  null,
);
console.log(
  'Geometria: kodowanie, wycinanie kierunkowe, walidacja i odtworzenie z linku offline OK.',
);

// Realistyczna trasa z 7-cyfrowymi współrzędnymi GTFS, numerycznymi ID i przesiadką:
// sprawdzamy kompaktowość v2 oraz wierność dekodowania.
const multiLegConn: Connection = {
  id: 'multi',
  fromTitle: 'Pl. Grunwaldzki',
  toTitle: 'Dworzec Główny',
  departureSec: 14 * 3600 + 12 * 60,
  arrivalSec: 14 * 3600 + 38 * 60,
  departInMin: 0,
  departAt: '14:12',
  arriveAt: '14:38',
  durationMin: 26,
  transfers: 1,
  delayMin: 0,
  live: false,
  legs: [
    {
      id: 'leg-0',
      mode: 'tram',
      line: '4',
      direction: 'Oporów',
      fromStop: 'Pl. Grunwaldzki',
      toStop: 'Galeria Dominikańska',
      fromStopId: '10542',
      toStopId: '10588',
      tripId: '3_17843922',
      departAt: '14:12',
      arriveAt: '14:21',
      scheduledDepartureSec: 14 * 3600 + 12 * 60,
      scheduledArrivalSec: 14 * 3600 + 21 * 60,
      stopsCount: 4,
      fromLat: 51.1112345,
      fromLon: 17.0604567,
      toLat: 51.1084321,
      toLon: 17.0397654,
      live: false,
    },
    {
      id: 'leg-1',
      mode: 'train',
      line: 'KD D4',
      direction: 'Dworzec Główny',
      fromStop: 'Galeria Dominikańska',
      toStop: 'Dworzec Główny',
      fromStopId: 'pl:5100069',
      toStopId: 'pl:5100028',
      tripId: 'pl:69214',
      platformCode: '3',
      trackCode: '2',
      departAt: '14:26',
      arriveAt: '14:38',
      scheduledDepartureSec: 14 * 3600 + 24 * 60,
      scheduledArrivalSec: 14 * 3600 + 36 * 60,
      stopsCount: 2,
      fromLat: 51.1084321,
      fromLon: 17.0397654,
      toLat: 51.0987654,
      toLon: 17.0365432,
      live: true,
    },
  ],
};
const multiJourney = createSharedConnection(
  multiLegConn,
  'wroclaw',
  new Date('2026-10-19T10:00:00Z'),
);
assert.equal(multiJourney.legs[0].scheduledDeparture, undefined);
assert.equal(multiJourney.legs[1].scheduledDeparture, 14 * 60 + 24);
for (const s of [pl, en, de, uk]) {
  const card = journeyCardModel(multiJourney, s);
  assert.equal(card.steps.length, 2);
  assert.equal(card.transfersLabel, s.transfers(1));
  assert.equal(card.steps[0].transferAfter?.waitMin, 5);
  assert.equal(card.steps[0].transferAfter?.nextPlatformText, s.platformLabel('3', '2'));
  assert.equal(card.steps[1].platformText, s.platformLabel('3', '2'));
}
const shortUrl = buildShareUrl(multiJourney, 'pl');
const decodedMulti = decodeSharedConnection(new URL(shortUrl).hash.slice(1));
assert.ok(decodedMulti);
assert.equal(decodedMulti.legs[0].board, '10542');
assert.equal(decodedMulti.legs[0].trip, '3_17843922');
assert.equal(decodedMulti.legs[1].board, 'pl:5100069');
assert.equal(decodedMulti.legs[1].trip, 'pl:69214');
assert.equal(decodedMulti.legs[1].direction, 'Dworzec Główny');
assert.equal(decodedMulti.legs[1].platform, '3');
assert.equal(decodedMulti.legs[1].track, '2');
assert.equal(decodedMulti.legs[1].scheduledDeparture, 14 * 60 + 24);
assert.ok(Math.abs((decodedMulti.legs[0].fromLat ?? 0) - 51.1112345) < 0.00002);
assert.ok(Math.abs((decodedMulti.legs[1].fromLat ?? 0) - 51.1084321) < 0.00002);
assert.ok(shortUrl.length < 240, `URL v2 za długi: ${shortUrl.length} znaków (${shortUrl})`);
console.log(`Format v2: długość linku 2-odcinkowego = ${shortUrl.length} znaków OK.`);
