import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { HUB3D_INDEX } from '../src/data/hub3dIndex';
import {
  findHub3DForStop,
  isPointInHub3DBounds,
  normalizeHub3DCity,
  projectLatLonToHubLocal,
  resolveStopDepartureDir,
  resolveTargetStopInHub,
  type Hub3DEntry,
} from '../src/services/hub3d';
import {
  classifyCompassAccuracy,
  createHeadingFilter,
  headingFromRotationMatrix,
  shortestAngleDelta,
  stepHeadingFilter,
} from '../src/services/hub3dHeading';
import { buildHub3DDocument } from '../src/map/hub3dDocument';

function makeRotationMatrix(yawNorthDeg: number, pitchDeg: number): number[] {
  // Obrót wokół Z (azymut: 0=N, 90=E -> w ENU obrót o -yaw wokół osi Up), potem wokół osi X (pochylenie telefonu do pionu).
  const a = (-yawNorthDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cp = Math.cos(p), sp = Math.sin(p);
  // R = Rz(a) * Rx(p) (row-major 3x3)
  return [
    ca, -sa * cp, sa * sp,
    sa, ca * cp, -ca * sp,
    0, sp, cp,
  ];
}

test('hub3d: dopasowuje przystanki offline we wszystkich 7 regionach i pomija kolej', () => {
  assert.equal(normalizeHub3DCity('Gdańsk'), 'trojmiasto');
  assert.equal(normalizeHub3DCity('Gdynia'), 'trojmiasto');
  assert.equal(normalizeHub3DCity('Wrocław'), 'wroclaw');
  assert.equal(normalizeHub3DCity('Katowice'), 'gzm');

  assert.equal(
    findHub3DForStop('wroclaw', { stopCode: '20820', stopName: 'PL. GRUNWALDZKI', mode: 'tram' })?.k,
    'wroclaw_grunwaldzki',
  );
  assert.equal(
    findHub3DForStop('wroclaw', { stopCode: '20918', stopName: 'PL. GRUNWALDZKI', mode: 'bus' })?.k,
    'wroclaw_grunwaldzki',
  );
  assert.equal(
    findHub3DForStop('wroclaw', { stopName: 'Galeria Dominikańska 01', mode: 'tram' })?.k,
    'wroclaw_galeria_dominikanska',
  );
  assert.equal(
    findHub3DForStop('wroclaw', { stopName: 'pl. Jana Pawła II 05', mode: 'tram' })?.k,
    'wroclaw_pl_jana_pawla_ii',
  );
  assert.equal(
    findHub3DForStop('warszawa', { stopId: '700201', stopName: 'Dw. Centralny', mode: 'bus' })?.k,
    'warszawa_centralna',
  );
  assert.equal(
    findHub3DForStop('krakow', { stopId: 'KRK:T:131-01', stopName: 'Dworzec Główny Zachód', mode: 'tram' })?.k,
    'krakow_glowny',
  );
  assert.equal(
    findHub3DForStop('poznan', { stopId: 'poznan-glowny73-wqjhw', stopName: 'Poznań Główny 73', mode: 'tram' })?.k,
    'poznan_glowny',
  );
  assert.equal(
    findHub3DForStop('trojmiasto', { stopName: 'Dworzec Główny', lat: 54.3563, lon: 18.6456, mode: 'tram' })?.k,
    'gdansk_glowny',
  );
  assert.equal(
    findHub3DForStop('lodz', { stopName: 'Dw. Łódź Fabryczna', lat: 51.7695, lon: 19.4702, mode: 'tram' })?.k,
    'lodz_fabryczna',
  );

  assert.equal(
    findHub3DForStop('wroclaw', { stopCode: '10023', stopName: 'Hala Targowa', mode: 'tram' })?.k,
    'wroclaw_hala_targowa',
  );
  assert.equal(
    findHub3DForStop('wroclaw', { stopCode: '20925', stopName: 'PL. GRUNWALDZKI', mode: 'bus' })?.k,
    'wroclaw_grunwaldzki',
  );
  assert.equal(
    findHub3DForStop('warszawa', { stopId: '621201', stopName: 'Dw. Gdański', mode: 'bus' })?.k,
    'warszawa_dw_gdanski',
  );
  assert.equal(
    findHub3DForStop('warszawa', { stopName: 'Metro Plac Wilsona 01', lat: 52.26937, lon: 20.98412, mode: 'tram' })?.k,
    'warszawa_metro_plac_wilsona',
  );
  assert.equal(
    findHub3DForStop('gzm', { stopCode: '2469011-01203', stopName: 'Katowice Sądowa', mode: 'bus' })?.k,
    'katowice_dworzec',
  );
  assert.equal(
    findHub3DForStop('gzm', { stopCode: '2469011-01131', stopName: 'Katowice Plac Wolności', mode: 'bus' })?.k,
    'katowice_dworzec',
  );
  assert.equal(
    findHub3DForStop('trojmiasto', { stopId: 'GDA:202', stopName: 'Oliwa 03', mode: 'tram' })?.k,
    'gdansk_oliwa',
  );
  assert.equal(
    findHub3DForStop('lodz', { stopId: 'piotrkowska-centrum2094-gb3hl', stopName: 'Piotrkowska Centrum 2094', mode: 'tram' })?.k,
    'lodz_piotrkowska_centrum',
  );
  assert.equal(
    findHub3DForStop('warszawa', { stopId: '213101', stopName: 'Rondo Waszyngtona', mode: 'bus' })?.k,
    'warszawa_rondo_waszyngtona',
  );
  assert.equal(
    findHub3DForStop('krakow', { stopId: 'KRK:T:558-01', stopName: 'Rondo Matecznego', mode: 'tram' })?.k,
    'krakow_rondo_matecznego',
  );
  assert.equal(
    findHub3DForStop('gzm', { stopCode: '2477011-04801', stopName: 'Tychy Dworzec PKP', mode: 'bus' })?.k,
    'gzm_tychy_dworzec_pkp',
  );
  // Pociągi i przystanki kolejowe pl: nie dostają miejskiego modelu 3D.
  assert.equal(
    findHub3DForStop('wroclaw', { stopId: 'stop-pl:5100069', stopName: 'Wrocław Główny', mode: 'train' }),
    null,
  );
  assert.equal(
    findHub3DForStop('warszawa', { stopId: '700201', stopName: 'Dw. Centralny', mode: 'subway' }),
    null,
  );
});

test('hub3d: projekcja lokalna, sprawdzanie granic GPS i wybór słupka docelowego', () => {
  const [x, z] = projectLatLonToHubLocal(51.1120, 17.0622, 51.1119, 17.0612);
  assert.ok(x > 60 && x < 80, `oczekiwano x ok. 70 m, jest ${x}`);
  assert.ok(z < -8 && z > -14, `oczekiwano z ok. -11 m, jest ${z}`);

  const bbox: [number, number, number, number] = [51.109, 17.057, 51.114, 17.065];
  assert.equal(isPointInHub3DBounds(51.1119, 17.0612, bbox, 25), true);
  assert.equal(isPointInHub3DBounds(51.1500, 17.0612, bbox, 25), false);

  const sampleHub: Hub3DEntry = {
    key: 'wroclaw_grunwaldzki',
    title: 'Wrocław Pl. Grunwaldzki',
    center: [51.1119, 17.0612],
    bbox,
    camera: { target: [0, 4, 0], yaw: -0.44, pitch: 0.88, dist: 270 },
    glbBytes: 1000,
    glbGzipBytes: 300,
    landmarks: [],
    stops: [
      {
        key: 'Peron 1',
        pole: 'Peron 1',
        name: 'PL. GRUNWALDZKI',
        lat: 51.11185,
        lon: 17.06024,
        x: -67,
        z: 5,
        aliases: ['20820', '20918'],
        modes: ['bus', 'tram'],
        lines: ['2', '10', '115'],
        hint: 'Peron 1 na rondzie.',
      },
      {
        key: '20855',
        pole: '20855',
        name: 'PL. GRUNWALDZKI',
        lat: 51.11155,
        lon: 17.06285,
        x: 115,
        z: 38,
        aliases: ['20855'],
        modes: ['tram'],
        lines: ['1', '4'],
        hint: 'Na wschodnim wylocie.',
      },
    ],
  };

  assert.equal(
    resolveTargetStopInHub(sampleHub, { stopCode: '20918', stopName: 'PL. GRUNWALDZKI', mode: 'bus' })?.key,
    'Peron 1',
  );
  assert.equal(
    resolveTargetStopInHub(sampleHub, { lat: 51.11156, lon: 17.06286, mode: 'tram' })?.key,
    '20855',
  );
});

test('hub3dHeading: azymut 3D nie przeskakuje przy pochylaniu telefonu (0..110 stopni)', () => {
  for (const yaw of [0, 45, 90, 180, 270, 315]) {
    for (const pitch of [-25, 0, 35, 60, 90, 110]) {
      const h = headingFromRotationMatrix(makeRotationMatrix(yaw, pitch));
      assert.ok(h != null, `brak azymutu dla yaw=${yaw}, pitch=${pitch}`);
      const err = Math.abs(shortestAngleDelta(yaw, h));
      assert.ok(err < 1.5, `błąd ${err.toFixed(2)}° dla yaw=${yaw}, pitch=${pitch} (otrzymałem ${h})`);
    }
  }
});

test('hub3dHeading: filtr kompasu ukrywa nieskalibrowany odczyt i korzysta z GPS podczas marszu', () => {
  assert.equal(classifyCompassAccuracy(12), 'reliable');
  assert.equal(classifyCompassAccuracy(35), 'coarse');
  assert.equal(classifyCompassAccuracy(60), 'uncalibrated');
  assert.equal(classifyCompassAccuracy(-1), 'uncalibrated');

  const now = 100_000;
  const f = createHeadingFilter();

  // Stoi przy zakłóceniach magnetycznych -> null zamiast fałszywego stożka.
  const bad = stepHeadingFilter(
    f,
    { heading: 120, accuracyDeg: -1, trueNorth: false, timestamp: now },
    { heading: null, speed: 0, accuracy: 10, timestamp: now },
    now,
  );
  assert.equal(bad, null);

  // Idzie przy zakłóconym kompasie -> przełącza się na kurs marszu GPS.
  const walkFallback = stepHeadingFilter(
    f,
    { heading: 120, accuracyDeg: 60, trueNorth: false, timestamp: now },
    { heading: 270, speed: 1.4, accuracy: 8, timestamp: now },
    now,
  );
  assert.ok(walkFallback);
  assert.equal(walkFallback.source, 'gps');
  assert.equal(walkFallback.quality, 'reliable');
  assert.ok(Math.abs(shortestAngleDelta(270, walkFallback.heading)) < 1);

  // Przejście przez 355 -> 5 stopni idzie krótką drogą przez północ.
  const fWrap = createHeadingFilter();
  stepHeadingFilter(fWrap, { heading: 355, accuracyDeg: 10, trueNorth: true, timestamp: now }, null, now);
  const next = stepHeadingFilter(
    fWrap,
    { heading: 5, accuracyDeg: 10, trueNorth: true, timestamp: now + 100 },
    null,
    now + 100,
  );
  assert.ok(next);
  assert.ok(next.heading > 355 || next.heading < 6, `przeskok w złą stronę: ${next.heading}`);
});

test('hub3dDocument: buduje samowystarczalny HTML bez zewnętrznych CDN i bez pauz em dash', () => {
  const html = buildHub3DDocument({
    dark: true,
    surface: '#0f1419',
    surfaceContainer: '#181f27',
    onSurface: '#e6edf3',
    onSurfaceVariant: '#9fb0c2',
    primary: '#38bdf8',
    onPrimary: '#082f49',
    outlineVariant: '#334155',
  });
  assert.ok(html.includes('__hub3dLoad'));
  assert.ok(html.includes('__hub3dUser'));
  assert.ok(html.includes('__hub3dHeading'));
  assert.ok(html.includes('__hub3dControl'));
  assert.ok(html.includes('__hub3dSetDir'));
  assert.ok(html.includes('alignStopDir'));
  assert.equal(html.includes('\u2014'), false);
  assert.equal(/https?:\/\/cdn|unpkg\.com|jsdelivr/i.test(html), false);
});

test('hub3d: resolveStopDepartureDir wyznacza kierunek wzdłuż toru zamiast po prostej do kolejnego przystanku', () => {
  // Przystanek jak Rynek 10003: tramwaj jedzie na północny wschód, a po 50 m skręca ostro na zachód.
  const coords: [number, number][] = [
    [51.1107, 17.02685],
    [51.11105, 17.02696],
    [51.11148, 17.02712],
    [51.11148, 17.0252],
  ];
  const dir = resolveStopDepartureDir(coords, 51.111048, 17.026964);
  assert.ok(dir);
  // Musi wskazywać wzdłuż toru na północ (-Z), a nie w bok na zachód (-X).
  assert.ok(dir[1] < -0.9, `oczekiwano kierunku na północ, dostano ${JSON.stringify(dir)}`);
  assert.ok(Math.abs(dir[0]) < 0.4, `oczekiwano małej składowej X, dostano ${JSON.stringify(dir)}`);

  assert.equal(resolveStopDepartureDir(coords, 51.12, 17.03), null);
  assert.equal(resolveStopDepartureDir([[51.11, 17.02]], 51.11, 17.02), null);
});

test('hub3dIndex: pokrywa 100% słupków stop-hints we wszystkich 7 regionach i 38 stacji metra w Warszawie', () => {
  for (const city of ['warszawa', 'wroclaw', 'krakow', 'poznan', 'gzm', 'trojmiasto', 'lodz'] as const) {
    const raw = JSON.parse(fs.readFileSync(`cloudflare/data/stop-hints-${city}.json`, 'utf8')) as {
      stops: Record<string, unknown>;
      metroEntrances?: Array<{ stationId: string; lat: number; lon: number }>;
    };
    const hubs = HUB3D_INDEX[city] || [];
    const coveredKeys = new Set<string>();
    for (const h of hubs) {
      for (const s of h.s) coveredKeys.add(s);
    }
    const missingStops = Object.keys(raw.stops).filter((k) => !coveredKeys.has(k));
    assert.deepEqual(missingStops, [], `Brakujące słupki w ${city}: ${missingStops.join(', ')}`);

    if (raw.metroEntrances?.length) {
      const byStation = new Map<string, Array<{ lat: number; lon: number }>>();
      for (const e of raw.metroEntrances) {
        const list = byStation.get(e.stationId) || [];
        list.push(e);
        byStation.set(e.stationId, list);
      }
      for (const [sid, list] of byStation.entries()) {
        const lat = list.reduce((a, b) => a + b.lat, 0) / list.length;
        const lon = list.reduce((a, b) => a + b.lon, 0) / list.length;
        const hit = hubs.find((h) => lat >= h.b[0] && lat <= h.b[2] && lon >= h.b[1] && lon <= h.b[3]);
        assert.ok(hit, `Stacja metra ${sid} nie ma modelu 3D w ${city}`);
      }
    }
  }
});
