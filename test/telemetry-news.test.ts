import '../scripts/stub-expo.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackendTrafficAnomaly } from '../src/services/kilometrApi';
import type { TelemetryNewsSignals } from '../src/services/delayTelemetry';
import { mergeTelemetryIntoNews, type MpkNewsItem } from '../src/services/mpkNews';

const NOW = 1_798_700_000_000;

function makeAnomaly(overrides: Partial<BackendTrafficAnomaly>): BackendTrafficAnomaly {
  return {
    id: 'a-1',
    city: 'wroclaw',
    kind: 'hub_anomaly',
    mode: 'mixed',
    severity: 'major',
    locationName: 'Wielka',
    lat: 51.09,
    lon: 17.02,
    lines: ['4'],
    avgDelaySec: 420,
    maxDelaySec: 600,
    affectedVehicles: 3,
    stalledVehicles: 0,
    detectedAtMs: NOW - 600_000,
    updatedAtMs: NOW - 30_000,
    durationSec: 480,
    ...overrides,
  };
}

function makeOfficial(overrides: Partial<MpkNewsItem> = {}): MpkNewsItem {
  return {
    id: 'mpk:1',
    title: 'Zmiany na linii 4',
    link: 'https://example.com',
    description: 'Objazd przez centrum.',
    imageUrl: null,
    urgent: false,
    pubDate: NOW - 3_600_000,
    dateLabel: 'Dziś',
    source: 'mpk',
    lines: ['4'],
    ...overrides,
  };
}

test('mergeTelemetryIntoNews filtruje drobne anomalie, grupuje po miejscu i ogranicza do 3', () => {
  const anomalies: BackendTrafficAnomaly[] = [
    makeAnomaly({ id: 'minor', severity: 'minor', avgDelaySec: 180, durationSec: 120, locationName: 'Rynek' }),
    makeAnomaly({ id: 'major-dup-low', locationName: 'Wielka', avgDelaySec: 360 }),
    makeAnomaly({ id: 'major-dup-high', locationName: 'Wielka', avgDelaySec: 540, deltaVsNormalSec: 360 }),
    makeAnomaly({ id: 'block-1', severity: 'blocking', locationName: 'Plac Grunwaldzki', avgDelaySec: 600, lines: ['10'] }),
    makeAnomaly({ id: 'major-2', locationName: 'Biskupin', avgDelaySec: 400, lines: ['2'] }),
    makeAnomaly({ id: 'major-3', locationName: 'Krzyki', avgDelaySec: 320, lines: ['7'] }),
  ];

  const out = mergeTelemetryIntoNews([], anomalies);
  assert.equal(out.length, 3);
  assert.equal(out[0].id, 'gps:block-1');
  assert.equal(out[1].id, 'gps:major-dup-high');
  assert.match(out[1].title, /Wielkiej/);
  assert.equal(out[2].id, 'gps:major-2');
});

test('mergeTelemetryIntoNews wzbogaca oficjalny komunikat zamiast go duplikowac', () => {
  const official = makeOfficial({ lines: ['4'], description: 'Awaria sieci.' });
  const anomaly = makeAnomaly({ id: 'dup', lines: ['4'], avgDelaySec: 480, locationName: 'Wielka' });

  const out = mergeTelemetryIntoNews([official], [anomaly]);
  assert.equal(out.length, 1);
  assert.equal(out[0].source, 'mpk');
  assert.match(out[0].description, /\+8 min/);
});

test('mergeTelemetryIntoNews dodaje alert pogodowy (freezing/snow) i pomija deszcz', () => {
  const rainSignals: TelemetryNewsSignals = {
    updatedAtMs: NOW,
    weather: { tempC: 4, condition: 'rain', snowfallCm: 0, updatedAtMs: NOW },
    railCarriers: [],
    railDisruptions: [],
  };
  assert.equal(mergeTelemetryIntoNews([], null, rainSignals).length, 0);

  const iceSignals: TelemetryNewsSignals = {
    updatedAtMs: NOW,
    weather: { tempC: -2, condition: 'freezing', snowfallCm: 0, updatedAtMs: NOW },
    railCarriers: [],
    railDisruptions: [],
  };
  const out = mergeTelemetryIntoNews([], null, iceSignals);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'gps:weather:freezing');
  assert.equal(out[0].urgent, true);
});

test('mergeTelemetryIntoNews dodaje zbiorczy alert kolejowy i utrudnienia major/blocking', () => {
  const signals: TelemetryNewsSignals = {
    updatedAtMs: NOW,
    weather: null,
    railCarriers: [
      { agency: 'IC', activeTrains: 40, avgDelaySec: 780, p90DelaySec: 1500, delayedRatio: 0.45, cancelledCount: 1 },
      { agency: 'PR', activeTrains: 100, avgDelaySec: 180, p90DelaySec: 300, delayedRatio: 0.1, cancelledCount: 0 },
    ],
    railDisruptions: [
      { id: 'd-minor', title: 'Drobne prace', severity: 'minor', carriers: ['PR'], stations: [] },
      { id: 'd-major', title: 'Przerwa w ruchu', severity: 'blocking', carriers: ['IC'], stations: ['Wrocław Główny'] },
    ],
  };

  const out = mergeTelemetryIntoNews([], null, signals);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'gps:rail-disruption:d-major');
  assert.equal(out[1].id, 'gps:rail-carrier:IC');
  assert.match(out[1].title, /IC.*\+13 min/);
});

test('mergeTelemetryIntoNews odrzuca zajezdnie, pojedyncze outliery i chwilowe skoki', () => {
  const anomalies: BackendTrafficAnomaly[] = [
    makeAnomaly({
      id: 'depot-1',
      severity: 'blocking',
      locationName: 'Zaj. Woronicza',
      avgDelaySec: 900,
      maxDelaySec: 1200,
      affectedVehicles: 3,
      stalledVehicles: 2,
    }),
    makeAnomaly({
      id: 'outlier-1',
      severity: 'blocking',
      locationName: 'Nowowiejska',
      avgDelaySec: 1380,
      maxDelaySec: 2630,
      affectedVehicles: 2,
      stalledVehicles: 1,
    }),
    makeAnomaly({
      id: 'blip-1',
      severity: 'blocking',
      locationName: 'Stępińska',
      avgDelaySec: 620,
      maxDelaySec: 680,
      affectedVehicles: 2,
      stalledVehicles: 0,
      durationSec: 60,
    }),
    makeAnomaly({
      id: 'real-jam',
      severity: 'blocking',
      locationName: 'Rondo Reagana',
      avgDelaySec: 540,
      maxDelaySec: 600,
      affectedVehicles: 2,
      stalledVehicles: 2,
      durationSec: 420,
    }),
  ];

  const out = mergeTelemetryIntoNews([], anomalies);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'gps:real-jam');
});
