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
import { buildBikeNavigationPlan, buildWalkNavigationPlan } from '../src/services/bikeNavigation/maneuverBuilder';
import {
  findActiveWalkLegForProgress,
  isBikeNavEligible,
  isWalkNavEligible,
} from '../src/services/bikeNavigation/eligibility';
import { BikeNavigationTracker, STATIC_BIKE_PHRASE_BANK, cueCacheKey } from '../src/services/bikeNavigation/tracker';
import {
  ensureWilgaReady,
  getWilgaState,
  installNativeWilgaTts,
} from '../src/services/bikeNavigation/wilgaVoiceEngine';
import { buildLivePlan } from '../src/services/notifications/content';
import { buildIOSLiveActivity } from '../src/services/notifications/iosLiveActivity';
import { buildLiveNavGuidance } from '../src/services/notifications/liveNavGuidance';
import { computeTripProgress } from '../src/services/notifications/tripProgress';
import { pl } from '../src/i18n/pl';
import type { BikeDetailedRoute, BikeRouteSegment } from '../src/services/bikeNavigation/types';
import type { Connection, Leg } from '../src/types/models';
import type { TrackedTrip } from '../src/services/notifications/types';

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

describe('nawigacja piesza: kwalifikacja, wskazówki i powiadomienia live', () => {
  function makeWalkLeg(overrides: Partial<Leg> = {}): Leg {
    return {
      id: 'walk-1',
      mode: 'walk',
      fromStop: 'Dom',
      toStop: 'Galeria Dominikańska',
      fromLat: 51.107,
      fromLon: 17.032,
      toLat: 51.1095,
      toLon: 17.038,
      departAt: '10:00',
      arriveAt: '10:07',
      stopsCount: 0,
      live: false,
      walkM: 520,
      ...overrides,
    };
  }

  it('odrzuca krótkie 50 m przejścia między słupkami, a dopuszcza sensowne trasy piesze', () => {
    const shortTransfer = makeWalkLeg({
      fromStop: 'Rynek 01',
      toStop: 'Rynek 02',
      fromLat: 51.1095,
      fromLon: 17.032,
      toLat: 51.1099,
      toLon: 17.0322,
      walkM: 50,
    });
    assert.equal(isWalkNavEligible(shortTransfer), false);

    const sameHubMid = makeWalkLeg({
      fromStop: 'Plac Grunwaldzki 01',
      toStop: 'Plac Grunwaldzki 04',
      fromLat: 51.111,
      fromLon: 17.06,
      toLat: 51.1122,
      toLon: 17.0605,
      walkM: 185,
    });
    assert.equal(isWalkNavEligible(sameHubMid), false);

    const realApproach = makeWalkLeg({ walkM: 420 });
    assert.equal(isWalkNavEligible(realApproach), true);

    const bikeLeg: Leg = {
      ...realApproach,
      id: 'bike-1',
      mode: 'bike',
      line: 'WRM',
    };
    assert.equal(isBikeNavEligible(bikeLeg), true);
  });

  it('generuje piesze wskazówki kontekstowe (schody, przejście podziemne, przystanek i stopHint)', () => {
    const route: BikeDetailedRoute = {
      coords: [
        [51.107, 17.032],
        [51.1082, 17.032],
        [51.1086, 17.032],
        [51.1086, 17.0355],
      ],
      segments: [
        seg({ roadKind: 'pedestrian', streetName: 'ul. Świdnicka', branchCount: 1, branchAngles: [0] }),
        seg({ roadKind: 'steps', brunnel: 'tunnel', streetName: 'ul. Świdnicka', branchCount: 2, branchAngles: [0, 90] }),
        seg({ roadKind: 'path', streetName: 'ul. Oławska', tramCrossing: true, branchCount: 1, branchAngles: [0] }),
      ],
      pois: [
        { name: 'Rossmann', class: 'shop', subclass: 'chemist', rank: 10, lat: 51.10845, lon: 17.0322 },
      ],
      waters: [],
      parks: [],
    };

    const plan = buildWalkNavigationPlan(route, {
      walkMeta: {
        fromName: 'Start',
        toName: 'Galeria Dominikańska',
        isTransitStop: true,
        nextTransitLine: '4',
        nextTransitDirection: 'Biskupin',
        stopHint: 'Słupek tramwajowy przy wyjściu z przejścia podziemnego.',
      },
    });

    assert.equal(plan.mode, 'walk');
    assert.match(plan.steps[0].cues.approach, /Rusz|Idź/);
    assert.doesNotMatch(plan.steps.map((st) => st.cues.approach).join(' '), /zejdź z roweru|drogę rowerową/i);
    const arriveStep = plan.steps[plan.steps.length - 1];
    assert.match(arriveStep.cues.now ?? '', /Galeria Dominikańska/);
    assert.match(arriveStep.cues.now ?? '', /linia 4/);
    assert.match(arriveStep.cues.now ?? '', /wyjściu z przejścia podziemnego/);

    const tracker = new BikeNavigationTracker(plan);
    const off1 = tracker.update({ lat: 51.1075, lon: 17.0345, speedMps: 1.3, accuracyM: 8, timestampMs: 1000 });
    assert.equal(off1.offRoute, false);
    const off2 = tracker.update({ lat: 51.1075, lon: 17.0345, speedMps: 1.3, accuracyM: 8, timestampMs: 4200 });
    assert.equal(off2.offRoute, true);
    assert.ok(off2.triggeredCues.some((c) => c.text.includes('Zszedłeś z trasy')));
  });

  it('wbudowuje wskazówki piesze w Android Live Update i iOS Dynamic Island podczas śledzenia podróży', () => {
    const walkLeg = makeWalkLeg({ departAt: '10:00', arriveAt: '10:07', walkM: 520 });
    const tramLeg: Leg = {
      id: 'tram-1',
      mode: 'tram',
      line: '4',
      fromStop: 'Galeria Dominikańska',
      toStop: 'Plac Grunwaldzki',
      fromLat: 51.1095,
      fromLon: 17.038,
      toLat: 51.1112,
      toLon: 17.0603,
      departAt: '10:08',
      arriveAt: '10:15',
      stopsCount: 4,
      live: false,
      direction: 'Biskupin',
    };
    const conn: Connection = {
      id: 'conn-walk-tram',
      departAt: '10:00',
      arriveAt: '10:15',
      departInMin: 0,
      durationMin: 15,
      transfers: 0,
      departureSec: 10 * 3600,
      fromTitle: 'Dom',
      toTitle: 'Plac Grunwaldzki',
      live: false,
      delayMin: 0,
      legs: [walkLeg, tramLeg],
    };

    const now = new Date();
    now.setHours(10, 2, 0, 0);
    const progress = computeTripProgress(conn, { now });
    const activeWalk = findActiveWalkLegForProgress(conn, progress);
    assert.ok(activeWalk);
    assert.equal(activeWalk.leg.id, 'walk-1');
    assert.equal(activeWalk.nextTransitLeg?.line, '4');

    const route: BikeDetailedRoute = {
      coords: [
        [51.107, 17.032],
        [51.1088, 17.032],
        [51.1088, 17.0365],
      ],
      segments: [
        seg({ roadKind: 'pedestrian', streetName: 'ul. Świdnicka' }),
        seg({ roadKind: 'path', streetName: 'ul. Oławska' }),
      ],
      pois: [{ name: 'Orlen', class: 'fuel', subclass: 'fuel', rank: 5, lat: 51.1087, lon: 17.0322 }],
      waters: [],
      parks: [],
    };
    const plan = buildWalkNavigationPlan(route, {
      walkMeta: { toName: 'Galeria Dominikańska', isTransitStop: true, nextTransitLine: '4' },
    });
    const tracker = new BikeNavigationTracker(plan);
    const snap = tracker.update({ lat: 51.1076, lon: 17.032, speedMps: 1.35, accuracyM: 6, timestampMs: 1000 });
    const guidance = buildLiveNavGuidance({
      plan,
      snap,
      strings: pl,
      destinationLabel: 'Galeria Dominikańska',
      contextTail: 'Linia 4 · odjazd 10:08',
      activePhases: ['walking', 'transfer'],
    });

    const trip: TrackedTrip = {
      id: conn.id,
      fromTitle: conn.fromTitle,
      fromLat: 51.107,
      fromLon: 17.032,
      toId: 'stop-2',
      toTitle: conn.toTitle,
      toLat: 51.1112,
      toLon: 17.0603,
      connection: conn,
      startedAt: now.getTime() - 120_000,
    };

    const androidPlan = buildLivePlan(progress, conn, trip, pl, {
      navGuidance: guidance,
      gpsWalkNavEnabled: true,
    });
    assert.equal(androidPlan.gpsWalkNavEnabled, true);
    assert.ok(androidPlan.nav);
    assert.equal(androidPlan.nav.mode, 'walk');
    assert.equal(androidPlan.nav.maneuver, 'right');
    assert.ok(androidPlan.nav.shortChip.length > 0 && androidPlan.nav.shortChip.length <= 7);
    assert.match(androidPlan.nav.title, /Oławska/);

    const iosPayload = JSON.parse(buildIOSLiveActivity(progress, trip, pl, false, guidance));
    assert.equal(iosPayload.navMode, 'walk');
    assert.equal(iosPayload.navManeuver, 'right');
    assert.match(iosPayload.navInstruction, /Oławska/);
    assert.ok(typeof iosPayload.navProgress === 'number');
  });
});
