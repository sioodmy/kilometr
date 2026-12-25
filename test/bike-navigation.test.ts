import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateLandmarkPoi,
  formatAlongStreet,
  formatOverRiver,
  formatRoundaboutExitOrdinal,
  formatSpokenDistance,
  formatTurnIntoStreet,
} from '../src/services/bikeNavigation/polishGrammar';
import { buildBikeNavigationPlan } from '../src/services/bikeNavigation/maneuverBuilder';
import { BikeNavigationTracker, STATIC_BIKE_PHRASE_BANK, cueCacheKey } from '../src/services/bikeNavigation/tracker';
import {
  ensureWilgaReady,
  getWilgaState,
  installNativeWilgaTts,
} from '../src/services/bikeNavigation/wilgaVoiceEngine';
import type { BikeDetailedRoute, BikeRouteSegment } from '../src/services/bikeNavigation/types';

function seg(partial: Partial<BikeRouteSegment> = {}): BikeRouteSegment {
  return {
    roadKind: 'cycleway',
    brunnel: 'surface',
    unpaved: false,
    oneway: 0,
    dismount: false,
    tramCrossing: false,
    majorCrossing: false,
    streetName: null,
    branchCount: 2,
    branchAngles: [0, 90],
    roundabout: false,
    ...partial,
  };
}

describe('Polska gramatyka nawigacji rowerowej (Wilga Marta)', () => {
  it('odmienia ulice, aleje, place, mosty i rozwija skróty pod TTS', () => {
    assert.equal(formatTurnIntoStreet('ul. Świdnicka'), 'w ulicę Świdnicką');
    assert.equal(formatTurnIntoStreet('Oboźna'), 'w ulicę Oboźną');
    assert.equal(formatTurnIntoStreet('al. Wojciecha Korfantego'), 'w aleję Wojciecha Korfantego');
    assert.equal(formatTurnIntoStreet('Aleje Jerozolimskie'), 'w Aleje Jerozolimskie');
    assert.equal(formatTurnIntoStreet('pl. Grunwaldzki'), 'na plac Grunwaldzki');
    assert.equal(formatTurnIntoStreet('most Grunwaldzki'), 'na most Grunwaldzki');
    assert.equal(formatTurnIntoStreet('Nowy Świat'), 'w Nowy Świat');
    assert.equal(formatTurnIntoStreet('al. Jana Pawła II'), 'w aleję Jana Pawła Drugiego');

    assert.equal(formatAlongStreet('ul. Marszałkowska'), 'wzdłuż ulicy Marszałkowskiej');
    assert.equal(formatAlongStreet('Aleje Ujazdowskie'), 'wzdłuż Alei Ujazdowskich');
    assert.equal(formatAlongStreet('Nowy Świat'), 'wzdłuż Nowego Światu');
    assert.equal(formatOverRiver('Odra'), 'nad Odrą');
    assert.equal(formatOverRiver('Wisła'), 'nad Wisłą');
    assert.equal(formatRoundaboutExitOrdinal(2), 'drugim zjazdem');
    assert.equal(formatSpokenDistance(200), 'za dwieście metrów');
    assert.equal(formatSpokenDistance(500), 'za pół kilometra');
  });

  it('odrzuca śmieciowe POI (paczkomaty, ładowarki EV, słupki przystankowe) i odmienia marki', () => {
    assert.equal(
      evaluateLandmarkPoi({ name: 'Paczkomat WRO123M', class: 'shop', subclass: 'parcel_locker', rank: 50, lat: 51.1, lon: 17.0 }),
      null,
    );
    assert.equal(
      evaluateLandmarkPoi({ name: 'E.ON Drive', class: 'fuel', subclass: 'fuel', rank: 10, lat: 52.2, lon: 21.0 }),
      null,
    );
    assert.equal(
      evaluateLandmarkPoi({ name: 'Galeria Dominikańska 04', class: 'bus', subclass: 'tram_stop', rank: 10, lat: 51.1, lon: 17.0 }),
      null,
    );

    const orlen = evaluateLandmarkPoi({ name: 'Orlen', class: 'fuel', subclass: 'fuel', rank: 20, lat: 51.1, lon: 17.0 });
    assert.ok(orlen);
    assert.equal(orlen.phraseFor('before', 'right'), 'za stacją Orlen');
    assert.equal(orlen.phraseFor('at', 'left'), 'przy stacji Orlen po lewej');

    const biedronka = evaluateLandmarkPoi({ name: 'Biedronka', class: 'grocery', subclass: 'supermarket', rank: 30, lat: 51.1, lon: 17.0 });
    assert.ok(biedronka);
    assert.equal(biedronka.phraseFor('before', 'right'), 'za Biedronką');
  });
});

describe('Generator wskazówek kontekstowych i tracker GPS', () => {
  const sampleRoute: BikeDetailedRoute = {
    coords: [
      [51.1000, 17.0300],
      [51.1020, 17.0300], // ~222 m na północ
      [51.1020, 17.0360], // ~420 m na wschód (skręt w prawo 90° przy Orlenie + tory!)
      [51.1045, 17.0360], // ~278 m na północ (skręt w lewo 90°)
    ],
    segments: [
      seg({ streetName: 'ul. Świdnicka', roadKind: 'cycleway', tramCrossing: true, branchCount: 3, branchAngles: [-90, 0, 90] }),
      seg({ streetName: 'ul. Oławska', roadKind: 'cycleway', branchCount: 2, branchAngles: [-90, 90] }),
      seg({ streetName: 'ul. Szewska', roadKind: 'living_street', branchCount: 1, branchAngles: [0] }),
    ],
    pois: [
      // Orlen stoi ~20 m przed skrętem po prawej stronie.
      { name: 'Orlen', class: 'fuel', subclass: 'fuel', rank: 15, lat: 51.10182, lon: 17.0302 },
    ],
    waters: [],
    parks: [],
  };

  it('łączy skręt z pobliskim Orlenem, torami tramwajowymi, potwierdzeniem na długiej prostej i stacją zwrotu', () => {
    const plan = buildBikeNavigationPlan(sampleRoute, {
      pickupStation: { name: 'WRM Rynek', availableBikes: 5 },
      dropoffStation: { name: 'WRM Pl. Dominikański', freeRacks: 4 },
    });

    assert.ok(plan.totalDistanceM > 850);
    assert.ok(plan.steps.length >= 4);

    const turnRight = plan.steps.find((s) => s.kind === 'right');
    assert.ok(turnRight, 'powinien wykryć skręt w prawo');
    assert.equal(turnRight.landmark?.name, 'Orlen');
    assert.match(turnRight.cues.approach, /Orlen/);
    assert.match(turnRight.cues.approach, /Oławską/);
    assert.match(turnRight.cues.approach, /tory tramwajowe/i);
    assert.ok(turnRight.cues.reassurance, 'po skręcie na 420 m prostą powinno być potwierdzenie');

    const arrive = plan.steps[plan.steps.length - 1];
    assert.equal(arrive.kind, 'arrive');
    assert.match(arrive.cues.advance ?? '', /4 wolne stojaki/);

    // Żadna wskazówka nie może zawierać zakazanych myślników zdaniowych.
    for (const st of plan.steps) {
      for (const txt of [st.cues.advance, st.cues.approach, st.cues.now, st.cues.reassurance]) {
        if (!txt) continue;
        assert.ok(!txt.includes('\u2014') && !txt.includes('\u2013') && !txt.includes(' - '), `myślnik w: ${txt}`);
      }
    }
  });

  it('rozróżnia dwa manewry z tym samym nagraniem', () => {
    const phrase = STATIC_BIKE_PHRASE_BANK.find(({ key }) => key === 'now:sharp_right');
    assert.ok(phrase);
    assert.notEqual(cueCacheKey('pierwszy', 'now', phrase.text), cueCacheKey('drugi', 'now', phrase.text));
  });

  it('wyzwala komunikaty w odpowiedniej kolejności, buduje kolejkę lookahead i wykrywa off-route z histerezą', () => {
    const plan = buildBikeNavigationPlan(sampleRoute);
    const tracker = new BikeNavigationTracker(plan);
    assert.ok(STATIC_BIKE_PHRASE_BANK.length >= 12);
    assert.ok(tracker.getInitialPrefetchQueue().length >= 4);

    // Start na trasie -> komunikat depart + kolejka pre-generowania.
    const s0 = tracker.update({ lat: 51.10005, lon: 17.0300, speedMps: 4.2, timestampMs: 1000 });
    assert.equal(s0.offRoute, false);
    assert.ok(s0.triggeredCues.some((c) => c.stepIndex === 0));
    assert.ok(s0.prefetchQueue.length > 0);

    // ~50 m przed skrętem w prawo -> komunikat approach z Orlenem.
    const s1 = tracker.update({ lat: 51.10158, lon: 17.0300, speedMps: 4.5, timestampMs: 20_000 });
    assert.ok(s1.triggeredCues.some((c) => c.stage === 'approach' && /Orlen/.test(c.text)));

    // ~15 m przed skrętem -> komunikat now z Phrase Bank.
    const s2 = tracker.update({ lat: 51.10188, lon: 17.0300, speedMps: 4.5, timestampMs: 27_000 });
    assert.ok(s2.triggeredCues.some((c) => c.stage === 'now'));

    // Zjazd z trasy (> 80 m w bok) przez 2 próbki i > 3 s -> alert off-route + needsReroute.
    const off1 = tracker.update({ lat: 51.1018, lon: 17.0282, speedMps: 4.0, timestampMs: 32_000 });
    assert.equal(off1.offRoute, false);
    const off2 = tracker.update({ lat: 51.1018, lon: 17.0280, speedMps: 4.0, timestampMs: 36_000 });
    assert.equal(off2.offRoute, true);
    assert.equal(off2.needsReroute, true);
    assert.ok(off2.triggeredCues.some((c) => c.key === 'alert:off_route'));
  });
});


it('weryfikuje głos z R2 przed instalacją i współdzieli pobieranie przy ponowieniu', async (t) => {
  const files = new Map<string, number>();
  const downloads: string[] = [];
  let corrupted = true;
  let initialized = 0;
  const fsLegacy = require('expo-file-system/legacy');
  const frontend = 'wilga_pl.wasm';
  const base = 'https://data.kilometr.app/voices/wilga-pl/0.3.0/';

  t.mock.method(fsLegacy, 'getInfoAsync', async (path: string) => ({
    exists: files.has(path), isDirectory: false, size: files.get(path),
  }));
  t.mock.method(fsLegacy, 'createDownloadResumable', (url: string, destination: string) => ({
    downloadAsync: async () => {
      downloads.push(url);
      files.set(destination, url.endsWith(frontend) ? 4_290_410 : 24_195_735);
      return { status: 200 };
    },
  }));
  t.mock.method(fsLegacy, 'deleteAsync', async (path: string) => { files.delete(path); });
  t.mock.method(fsLegacy, 'moveAsync', async ({ from, to }: { from: string; to: string }) => {
    files.set(to, files.get(from)!);
    files.delete(from);
  });

  const synth = { cached: true, synthMs: 0, audioMs: 100, provider: 'cpu' };
  installNativeWilgaTts({
    getStatus: () => ({ ready: initialized > 0, provider: 'cpu', cachedItems: 0, avgSynthMs: 0 }),
    sha256: async (path) => {
      if (corrupted) return 'zly-skrot';
      return path.includes(frontend)
        ? '101fb9ab5bb42ac4dbfce16becba28d214108bce22a2f3eb81fa657abf30dfd7'
        : '8302b4e8cef3c98b63e65d339495c73caf459a03b5291ba168db78106773f601';
    },
    initialize: async (model, wasm) => {
      assert.ok(files.has(model));
      assert.ok(files.has(wasm));
      initialized++;
      return { ready: true, provider: 'cpu', warmupMs: 50 };
    },
    prewarm: async () => synth,
    speak: async () => synth,
    isCached: () => true,
    stop: () => undefined,
    clearCache: () => undefined,
  });

  assert.equal(await ensureWilgaReady(), false);
  assert.match(getWilgaState().error ?? '', /SHA-256/);
  assert.equal(files.size, 0);
  assert.equal(initialized, 0);

  corrupted = false;
  assert.deepEqual(await Promise.all([ensureWilgaReady(), ensureWilgaReady()]), [true, true]);
  assert.equal(initialized, 1);
  assert.equal(files.size, 2);
  assert.deepEqual(downloads, [base + frontend, base + frontend, base + 'model.onnx']);
});
