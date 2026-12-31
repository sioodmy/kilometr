import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanStationNameForSpeech,
  evaluateLandmarkPoi,
  formatAlongStreet,
  formatAtRoundabout,
  formatNearPark,
  formatOverRiver,
  formatRoundaboutExitOrdinal,
  formatSpokenDistance,
  formatStraightRunLength,
  formatTurnIntoStreet,
  formatTurnIntoStreetNatural,
  formatViaStreet,
  sanitizeSpeechText,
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
import type { BikeCoord, BikeDetailedRoute, BikeNavigationPlan, BikeRouteSegment } from '../src/services/bikeNavigation/types';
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
    const off2 = tracker.update({ lat: 51.1075, lon: 17.0345, speedMps: 1.3, accuracyM: 8, timestampMs: 8000 });
    assert.equal(off2.offRoute, true);
    assert.equal(off2.needsReroute, true);
    // Tryb pieszy przelicza trasę po cichu bez alarmującego „Zszedłeś z trasy”.
    assert.equal(off2.triggeredCues.filter((c) => c.stage === 'alert').length, 0);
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
      serviceDate: '2026-12-26',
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

    const now = new Date(`${conn.serviceDate}T10:02:00+01:00`);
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

function moveCoord(start: BikeCoord, distM: number, bearingDeg: number): BikeCoord {
  const rad = (bearingDeg * Math.PI) / 180;
  const dLat = (distM * Math.cos(rad)) / 111320;
  const dLon = (distM * Math.sin(rad)) / (111320 * Math.cos((start[0] * Math.PI) / 180));
  return [start[0] + dLat, start[1] + dLon];
}

function buildPolyline(
  origin: BikeCoord,
  legs: ReadonlyArray<{ lenM: number; bearingDeg: number; seg?: Partial<BikeRouteSegment> }>,
): { coords: BikeCoord[]; segments: BikeRouteSegment[] } {
  const coords: BikeCoord[] = [origin];
  const segments: BikeRouteSegment[] = [];
  let cur = origin;
  for (const leg of legs) {
    cur = moveCoord(cur, leg.lenM, leg.bearingDeg);
    coords.push(cur);
    segments.push(seg(leg.seg));
  }
  return { coords, segments };
}

function collectPlanCues(plan: BikeNavigationPlan): string[] {
  const out: string[] = [plan.routeSummaryCue];
  for (const st of plan.steps) {
    for (const txt of [st.cues.advance, st.cues.approach, st.cues.now, st.cues.reassurance]) {
      if (txt) out.push(txt);
    }
  }
  return out;
}

const FORBIDDEN_CUE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\u2014|\u2013| - /, 'myślnik zdaniowy'],
  [/(?<![a-ząćęłńóśźż])([a-ząćęłńóśźż]{1,12})\s+\1(?![a-ząćęłńóśźż])/i, 'zduplikowane słowo lub przyimek'],
  [/,,|\.\.|,\s+\.|\s+[,.!?]|,\.|,\s*,|\.,/, 'podwójna lub zła interpunkcja'],
  [/\b(?:Pierwszy manewr|wyznaczoną trasą pieszą|Jesteś na miejscu:)/i, 'przestarzała lub nienaturalna fraza'],
  [/\bprzy zameku\b/i, 'błędna odmiana słowa zamek'],
  [/\bna most na most\b/i, 'zduplikowane na most'],
  [/\b(?:spokojną ulicą|drogą rowerową|alejką|deptakiem)\s+ulicą\b/i, 'kolizja dwóch narzędników'],
  [/\bprzez\s+około\s+(?:dwustu|trzystu|czterystu|sześciuset|ośmiuset|kilometra|\d+\s+kilometrów)\b/i, 'błąd przypadka po przyimku przez'],
  [/\bprzecinek\s+[2-9]\b/i, 'forma słowna przecinek + cyfra psująca normalizację Wilgi'],
  [/\bPonad\s+100\s+procent\b/i, 'niemożliwa wartość procentowa'],
  [/(?:^|\s)(?:kieruj się|wyjdź|zjedź|w|na|przy|za|do|po|i|a)\.\s*$/i, 'urwane zdanie'],
  [/\b(?:dojedź|dojdź)\s+(?:pod\s+Spodkiem|w\s+stronę\s+Dworca)\b/i, 'błędna składnia przyimkowa przy landmarku'],
];

function auditCueText(text: string, label: string, forbidStationDigits = false): void {
  assert.ok(text.trim().length >= 5, `${label}: zbyt krótki komunikat "${text}"`);
  assert.match(text.trim(), /[.!?]$/, `${label}: brak kropki na końcu "${text}"`);
  for (const [re, reason] of FORBIDDEN_CUE_PATTERNS) {
    assert.ok(!re.test(text), `${label}: ${reason} w "${text}"`);
  }
  if (forbidStationDigits) {
    assert.ok(!/#\d+|\b\d{4,6}\b/.test(text), `${label}: wyciek numeru stacji w "${text}"`);
  }
}

function auditPlan(plan: BikeNavigationPlan, label: string, forbidStationDigits = false): void {
  for (const txt of collectPlanCues(plan)) {
    auditCueText(txt, label, forbidStationDigits);
  }
}

describe('audyt jakości wskazówek głosowych (5 miast, rower + pieszo)', () => {
  it('odrzuca śmieciowe i generyczne POI oraz zachowuje priorytet dużych punktów nad drobnymi', () => {
    const rejected: Array<[string, string, string]> = [
      ['Pieczywo', 'shop', 'bakery'],
      ['Piekarnia', 'shop', 'bakery'],
      ['Cukiernia', 'shop', 'confectionery'],
      ['Wędliny', 'shop', 'butcher'],
      ['Sklep spożywczy', 'shop', 'convenience'],
      ['Kebab', 'amenity', 'fast_food'],
      ['Lotto', 'shop', 'lottery'],
      ['Paczkomat WRO123M', 'shop', 'parcel_locker'],
      ['E.ON Drive', 'fuel', 'fuel'],
      ['Sklep', 'shop', 'convenience'],
      ['Sklep', 'shop', 'supermarket'],
      ['Galeria', 'shop', 'mall'],
      ['Centrum', 'shop', 'mall'],
      ['Stacja paliw', 'fuel', 'fuel'],
      ['Kino', 'cinema', 'cinema'],
      ['Teatr', 'theatre', 'theatre'],
      ['Hotel', 'lodging', 'hotel'],
      ['Hala', 'stadium', 'stadium'],
    ];
    for (const [name, cls, subclass] of rejected) {
      assert.equal(
        evaluateLandmarkPoi({ name, class: cls, subclass, rank: 10, lat: 51.1, lon: 17.0 }),
        null,
        `powinien odrzucić "${name}" (${cls}=${subclass})`,
      );
    }

    const orlen = evaluateLandmarkPoi({ name: 'Orlen', class: 'fuel', subclass: 'fuel', rank: 20, lat: 51.1, lon: 17.0 });
    const apteka = evaluateLandmarkPoi({ name: 'Apteka', class: 'pharmacy', subclass: 'pharmacy', rank: 5, lat: 51.1, lon: 17.0 });
    assert.ok(orlen && apteka);
    assert.ok(orlen.salience > apteka.salience);

    const { coords, segments } = buildPolyline([51.1, 17.03], [
      { lenM: 220, bearingDeg: 0, seg: { streetName: 'ul. Świdnicka' } },
      { lenM: 220, bearingDeg: 90, seg: { streetName: 'ul. Oławska' } },
    ]);
    const turnCoord = coords[1];
    const plan = buildBikeNavigationPlan({
      coords,
      segments,
      pois: [
        { name: 'Apteka', class: 'pharmacy', subclass: 'pharmacy', rank: 5, lat: turnCoord[0] - 0.00012, lon: turnCoord[1] + 0.00012 },
        { name: 'Orlen', class: 'fuel', subclass: 'fuel', rank: 20, lat: turnCoord[0] - 0.00018, lon: turnCoord[1] + 0.00018 },
      ],
      waters: [],
      parks: [],
    });
    const right = plan.steps.find((s) => s.kind === 'right');
    assert.equal(right?.landmark?.name, 'Orlen');
    auditPlan(plan, 'priorytet-orlen-apteka');
  });

  it('odmienia kluczowe polskie POI z Wrocławia, Katowic, Krakowa i Warszawy', () => {
    const dworzec = evaluateLandmarkPoi({ name: 'Dworzec Główny', class: 'railway', subclass: 'station', rank: 5, lat: 51.1, lon: 17.03 });
    assert.equal(dworzec?.phraseFor('before', 'right'), 'za Dworcem Głównym');
    assert.equal(dworzec?.phraseFor('at', 'left'), 'przy Dworcu Głównym po lewej');
    assert.equal(dworzec?.phraseFor('ahead', 'ahead'), 'do Dworca Głównego');

    const dworzecPkp = evaluateLandmarkPoi({ name: 'Dworzec Główny PKP', class: 'railway', subclass: 'station', rank: 5, lat: 50.25, lon: 19.01 });
    assert.equal(dworzecPkp?.phraseFor('before', 'right'), 'za Dworcem Głównym PKP');

    const parkSlaski = evaluateLandmarkPoi({ name: 'Park Śląski', class: 'park', subclass: 'park', rank: 5, lat: 50.28, lon: 18.98 });
    assert.equal(parkSlaski?.phraseFor('before', 'right'), 'za Parkiem Śląskim');
    assert.equal(parkSlaski?.phraseFor('at', 'right'), 'przy Parku Śląskim po prawej');
    assert.equal(formatNearPark('Park Śląski'), 'obok Parku Śląskiego');
    assert.equal(formatNearPark('Park Południowy'), 'obok Parku Południowego');
    assert.equal(formatNearPark('Park Kościuszki'), 'obok Parku Kościuszki');

    const galDom = evaluateLandmarkPoi({ name: 'Galeria Dominikańska', class: 'shop', subclass: 'mall', rank: 5, lat: 51.1, lon: 17.04 });
    assert.equal(galDom?.phraseFor('before', 'right'), 'za Galerią Dominikańską');
    assert.equal(galDom?.phraseFor('at', 'right'), 'przy Galerii Dominikańskiej po prawej');

    const galKat = evaluateLandmarkPoi({ name: 'Galeria Katowicka', class: 'shop', subclass: 'mall', rank: 5, lat: 50.25, lon: 19.02 });
    assert.equal(galKat?.phraseFor('before', 'left'), 'za Galerią Katowicką');
    assert.equal(galKat?.phraseFor('ahead', 'ahead'), 'do Galerii Katowickiej');

    const spodek = evaluateLandmarkPoi({ name: 'Spodek', class: 'stadium', subclass: 'stadium', rank: 1, lat: 50.26, lon: 19.02 });
    assert.equal(spodek?.phraseFor('before', 'right'), 'za Spodkiem');
    assert.equal(spodek?.phraseFor('at', 'left'), 'przy Spodku po lewej');
    assert.equal(spodek?.phraseFor('ahead', 'ahead'), 'pod Spodek');

    const zamek = evaluateLandmarkPoi({ name: 'Zamek Królewski', class: 'castle', subclass: 'castle', rank: 5, lat: 52.24, lon: 21.01 });
    assert.equal(zamek?.phraseFor('at', 'right'), 'przy zamku po prawej');
    assert.equal(zamek?.phraseFor('before', 'left'), 'za zamkiem');

    const obi = evaluateLandmarkPoi({ name: 'OBI', class: 'shop', subclass: 'doityourself', rank: 10, lat: 51.1, lon: 17.0 });
    assert.equal(obi?.phraseFor('before', 'right'), 'za sklepem Obi');
  });

  it('odmienia ulice, aleje, ronda, mosty, kładki, bulwary i rzeki z 5 miast', () => {
    assert.equal(formatAtRoundabout('Rondo im. gen. Jerzego Ziętka'), 'na rondzie generała Jerzego Ziętka');
    assert.equal(formatAtRoundabout('Rondo Grunwaldzkie'), 'na rondzie Grunwaldzkim');
    assert.equal(formatTurnIntoStreet('Rondo im. gen. Jerzego Ziętka'), 'na rondo imienia generała Jerzego Ziętka');
    assert.equal(formatTurnIntoStreet('Aleje Jerozolimskie'), 'w Aleje Jerozolimskie');
    assert.equal(formatAlongStreet('Aleje Ujazdowskie'), 'wzdłuż Alei Ujazdowskich');
    assert.equal(formatViaStreet('Aleje Jerozolimskie'), 'Alejami Jerozolimskimi');
    assert.equal(formatTurnIntoStreet('al. Jana Pawła II'), 'w aleję Jana Pawła Drugiego');
    assert.equal(formatViaStreet('al. Jana Pawła II'), 'aleją Jana Pawła Drugiego');
    assert.equal(formatTurnIntoStreet('ul. 3 Maja'), 'w ulicę Trzeciego Maja');
    assert.equal(formatTurnIntoStreet('ul. Królowej Jadwigi'), 'w ulicę Królowej Jadwigi');
    assert.equal(formatAlongStreet('ul. Powstańców Śląskich'), 'wzdłuż ulicy Powstańców Śląskich');
    assert.equal(formatViaStreet('Nowy Świat'), 'Nowym Światem');
    assert.equal(formatAlongStreet('Krakowskie Przedmieście'), 'wzdłuż Krakowskiego Przedmieścia');
    assert.equal(formatTurnIntoStreet('ul. św. Jadwigi'), 'w ulicę świętej Jadwigi');
    assert.equal(formatTurnIntoStreet('ul. św. Mikołaja'), 'w ulicę świętego Mikołaja');
    assert.equal(formatTurnIntoStreet('ul. Podwale'), 'w Podwale');
    assert.equal(formatAlongStreet('Podwale Grodzkie'), 'wzdłuż Podwala Grodzkiego');
    assert.equal(formatViaStreet('Podwale Grodzkie'), 'Podwalem Grodzkim');
    assert.equal(formatTurnIntoStreet('Kładka Ojca Bernatka'), 'na Kładkę Ojca Bernatka');
    assert.equal(formatAlongStreet('Bulwary Wiślane'), 'wzdłuż Bulwarów Wiślanych');
    assert.equal(formatTurnIntoStreetNatural('ul. Świdnicka', true), 'w Świdnicką');
    assert.equal(formatOverRiver('Odra'), 'nad Odrą');
    assert.equal(formatOverRiver('Wisła'), 'nad Wisłą');
    assert.equal(formatOverRiver('Rawa'), 'nad Rawą');
    assert.equal(formatOverRiver('Martwa Wisła'), 'nad Martwą Wisłą');
    assert.equal(formatRoundaboutExitOrdinal(1), 'pierwszym zjazdem');
    assert.equal(formatRoundaboutExitOrdinal(4), 'czwartym zjazdem');
    assert.equal(formatRoundaboutExitOrdinal(6), 'szóstym zjazdem');
    assert.equal(formatSpokenDistance(1200), 'za kilometr dwieście');
    assert.equal(formatSpokenDistance(2300), 'za 2,3 kilometra');
    assert.equal(formatStraightRunLength(220), 'około dwustu metrów');
    assert.equal(formatStraightRunLength(450), 'około pół kilometra');
  });

  it('czyści techniczne kody stacji i zewnętrzny tekst pod TTS bez 4-5-cyfrowych numerów', () => {
    assert.equal(cleanStationNameForSpeech('Metrorower #27458'), 'Metrorower');
    assert.equal(cleanStationNameForSpeech('WRM #65012 - Rynek'), 'Rynek');
    assert.equal(cleanStationNameForSpeech('Veturilo 9412 - Rondo ONZ'), 'Rondo ONZ');
    assert.equal(cleanStationNameForSpeech('Mevo GDA #12345 - Dworzec Główny'), 'Dworzec Główny');
    assert.equal(cleanStationNameForSpeech('12345 - Plac Wolności'), 'Plac Wolności');
    assert.equal(cleanStationNameForSpeech('WRM #65012 - Rynek (12345)'), 'Rynek');
    assert.equal(
      sanitizeSpeechText('Przystanek przy ul. św. Mikołaja - wyjście #2'),
      'Przystanek przy ulicy świętego Mikołaja, wyjście numer 2',
    );
  });

  it('Wrocław (rower): start z bliskim skrętem (< 50 m) i czyszczeniem kodu WRM', () => {
    const { coords, segments } = buildPolyline([51.1095, 17.032], [
      { lenM: 32, bearingDeg: 0, seg: { streetName: 'ul. Świdnicka' } },
      { lenM: 280, bearingDeg: 90, seg: { streetName: 'ul. Oławska' } },
    ]);
    const plan = buildBikeNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      {
        pickupStation: { name: 'WRM #65012 - Rynek' },
        dropoffStation: { name: 'WRM #65099 - Galeria Dominikańska', freeRacks: 3 },
      },
    );
    assert.match(plan.steps[0].cues.approach, /Zaraz po starcie/);
    assert.match(plan.steps[0].cues.approach, /Oławską/);
    auditPlan(plan, 'wroclaw-bliski-skret', true);
  });

  it('Wrocław (rower): start z długim pierwszym odcinkiem bez frazy Pierwszy manewr', () => {
    const { coords, segments } = buildPolyline([51.102, 17.03], [
      { lenM: 310, bearingDeg: 0, seg: { streetName: 'ul. Powstańców Śląskich', roadKind: 'cycleway' } },
      { lenM: 240, bearingDeg: 90, seg: { streetName: 'ul. Hallera', roadKind: 'cycleway' } },
    ]);
    const plan = buildBikeNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [{ name: 'Park Południowy', lat: 51.1022, lon: 17.0303 }] },
      { pickupStation: { name: 'WRM #65012 - Rynek' } },
    );
    assert.match(plan.steps[0].cues.approach, /trzysta metrów skręcisz w prawo/i);
    assert.doesNotMatch(plan.steps[0].cues.approach, /Pierwszy manewr/i);
    auditPlan(plan, 'wroclaw-dlugi-start', true);
  });

  it('Wrocław (rower): rondo Grunwaldzkie ze zjazdami 1..4', () => {
    for (const exits of [1, 2, 3, 4]) {
      const arcLegs = Array.from({ length: Math.max(3, exits) }, (_, k) => ({
        lenM: 25,
        bearingDeg: 20 + k * 25,
        seg: {
          streetName: 'Rondo Grunwaldzkie',
          roundabout: true,
          roadKind: 'cycleway' as const,
          branchCount: k < exits ? 2 : 1,
          branchAngles: k < exits ? [0, 75] : [0],
        },
      }));
      const exitBearing = exits === 1 ? 80 : exits === 2 ? 0 : exits === 3 ? 280 : 190;
      const { coords, segments } = buildPolyline([51.11, 17.058], [
        { lenM: 240, bearingDeg: 0, seg: { streetName: 'ul. Skłodowskiej-Curie', roadKind: 'cycleway' } },
        ...arcLegs,
        { lenM: 220, bearingDeg: exitBearing, seg: { streetName: 'ul. Piastowska', roadKind: 'cycleway' } },
      ]);
      const plan = buildBikeNavigationPlan({ coords, segments, pois: [], waters: [], parks: [] });
      const rb = plan.steps.find((s) => s.kind === 'roundabout');
      assert.ok(rb, `powinien wykryć rondo dla zjazdu ${exits}`);
      assert.equal(rb.roundaboutExit, exits);
      assert.match(rb.cues.now ?? '', /Wjedź na rondo/);
      assert.match(rb.cues.approach, new RegExp(formatRoundaboutExitOrdinal(exits)));
      auditPlan(plan, `wroclaw-rondo-zjazd-${exits}`);
    }
  });

  it('Wrocław (pieszo): rondo Grunwaldzkie bez wjedź na rondo', () => {
    const { coords, segments } = buildPolyline([51.11, 17.058], [
      { lenM: 140, bearingDeg: 0, seg: { streetName: 'ul. Piastowska', roadKind: 'pedestrian' } },
      { lenM: 25, bearingDeg: 20, seg: { streetName: 'Rondo Grunwaldzkie', roundabout: true, roadKind: 'crossing', branchAngles: [0, 80] } },
      { lenM: 25, bearingDeg: 55, seg: { streetName: 'Rondo Grunwaldzkie', roundabout: true, roadKind: 'crossing', branchAngles: [0, 80] } },
      { lenM: 25, bearingDeg: 90, seg: { streetName: 'Rondo Grunwaldzkie', roundabout: true, roadKind: 'crossing', branchAngles: [0] } },
      { lenM: 160, bearingDeg: 90, seg: { streetName: 'ul. Oławska', roadKind: 'path' } },
    ]);
    const plan = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      { walkMeta: { toName: 'Galeria Dominikańska', isTransitStop: true, nextTransitLine: '4' } },
    );
    const all = collectPlanCues(plan).join(' ');
    assert.doesNotMatch(all, /wjedź na rondo/i);
    assert.ok(plan.steps.some((s) => s.kind === 'roundabout'));
    auditPlan(plan, 'wroclaw-rondo-pieszo');
  });

  it('Wrocław (rower): rondo bez nazwy i bez licznika zjazdu nie urywa zdania', () => {
    const { coords, segments } = buildPolyline([51.11, 17.05], [
      { lenM: 220, bearingDeg: 0, seg: { streetName: 'ul. Legnicka', roadKind: 'cycleway' } },
      { lenM: 22, bearingDeg: 35, seg: { roundabout: true, branchCount: 1, branchAngles: [0] } },
      { lenM: 22, bearingDeg: 65, seg: { roundabout: true, branchCount: 1, branchAngles: [0] } },
      { lenM: 22, bearingDeg: 95, seg: { roundabout: true, branchCount: 1, branchAngles: [0] } },
      { lenM: 180, bearingDeg: 0, seg: { roadKind: 'cycleway' } },
    ]);
    const plan = buildBikeNavigationPlan({ coords, segments, pois: [], waters: [], parks: [] });
    const rb = plan.steps.find((s) => s.kind === 'roundabout');
    assert.ok(rb);
    assert.equal(rb.roundaboutExit, undefined);
    auditPlan(plan, 'wroclaw-rondo-bez-zjazdu');
  });

  it('Katowice (rower): skrzyżowanie T z POI Spodek na wprost (pod Spodek)', () => {
    const { coords, segments } = buildPolyline([50.262, 19.024], [
      { lenM: 250, bearingDeg: 0, seg: { streetName: 'al. Wojciecha Korfantego', branchCount: 2, branchAngles: [-90, 90] } },
      { lenM: 220, bearingDeg: 90, seg: { streetName: 'ul. Roździeńskiego', branchCount: 1, branchAngles: [0] } },
    ]);
    const turn = coords[1];
    const plan = buildBikeNavigationPlan(
      {
        coords,
        segments,
        pois: [{ name: 'Spodek', class: 'stadium', subclass: 'stadium', rank: 1, lat: turn[0] + 0.00018, lon: turn[1] }],
        waters: [],
        parks: [],
      },
      { pickupStation: { name: 'Metrorower #27458' } },
    );
    const right = plan.steps.find((s) => s.kind === 'right');
    assert.equal(right?.isTJunction, true);
    assert.equal(right?.landmark?.spokenPhrase, 'pod Spodek');
    assert.match(right?.cues.approach ?? '', /pod Spodek/);
    auditPlan(plan, 'katowice-t-spodek', true);
  });

  it('Katowice (rower): skrzyżowanie T z Dworcem Głównym na wprost (do Dworca Głównego)', () => {
    const { coords, segments } = buildPolyline([50.256, 19.017], [
      { lenM: 240, bearingDeg: 0, seg: { streetName: 'ul. 3 Maja', branchCount: 2, branchAngles: [-90, 90] } },
      { lenM: 210, bearingDeg: -90, seg: { streetName: 'ul. Młyńska', branchCount: 1, branchAngles: [0] } },
    ]);
    const turn = coords[1];
    const plan = buildBikeNavigationPlan({
      coords,
      segments,
      pois: [{ name: 'Dworzec Główny', class: 'railway', subclass: 'station', rank: 5, lat: turn[0] + 0.00018, lon: turn[1] }],
      waters: [],
      parks: [],
    });
    const left = plan.steps.find((s) => s.kind === 'left');
    assert.equal(left?.landmark?.spokenPhrase, 'do Dworca Głównego');
    auditPlan(plan, 'katowice-t-dworzec');
  });

  it('Katowice (rower): Rondo im. gen. Jerzego Ziętka, Galeria Katowicka i most nad Rawą', () => {
    const { coords, segments } = buildPolyline([50.257, 19.02], [
      { lenM: 230, bearingDeg: 0, seg: { streetName: 'ul. 3 Maja', roadKind: 'cycleway', branchCount: 2, branchAngles: [0, 90] } },
      { lenM: 28, bearingDeg: 35, seg: { streetName: 'Rondo im. gen. Jerzego Ziętka', roundabout: true, branchAngles: [0, 75] } },
      { lenM: 28, bearingDeg: 70, seg: { streetName: 'Rondo im. gen. Jerzego Ziętka', roundabout: true, branchAngles: [0, 75] } },
      { lenM: 28, bearingDeg: 105, seg: { streetName: 'Rondo im. gen. Jerzego Ziętka', roundabout: true, branchAngles: [0] } },
      { lenM: 120, bearingDeg: 90, seg: { streetName: 'al. Wojciecha Korfantego', roadKind: 'cycleway' } },
      { lenM: 60, bearingDeg: 90, seg: { streetName: 'al. Wojciecha Korfantego', brunnel: 'bridge', roadKind: 'cycleway' } },
      { lenM: 150, bearingDeg: 90, seg: { streetName: 'al. Wojciecha Korfantego', roadKind: 'cycleway' } },
    ]);
    const bridgeAt = coords[5];
    const plan = buildBikeNavigationPlan(
      {
        coords,
        segments,
        pois: [{ name: 'Galeria Katowicka', class: 'shop', subclass: 'mall', rank: 4, lat: coords[1][0] - 0.00015, lon: coords[1][1] - 0.00015 }],
        waters: [{ name: 'Rawa', lat: bridgeAt[0], lon: bridgeAt[1] }],
        parks: [],
      },
      {
        pickupStation: { name: 'Metrorower #27458' },
        dropoffStation: { name: 'Metrorower #27499', freeRacks: 7 },
      },
    );
    const rb = plan.steps.find((s) => s.kind === 'roundabout');
    assert.match(rb?.cues.approach ?? '', /rondzie generała Jerzego Ziętka/);
    assert.match(rb?.cues.approach ?? '', /Galerią Katowicką|Galerii Katowickiej/);
    const bridge = plan.steps.find((s) => s.kind === 'bridge');
    assert.match(bridge?.cues.advance ?? '', /nad Rawą/);
    auditPlan(plan, 'katowice-rondo-rawa', true);
  });

  it('Warszawa (rower): manewry łączone (chainedNext) i Veturilo 9412 - Rondo ONZ', () => {
    const { coords, segments } = buildPolyline([52.23, 21.0], [
      { lenM: 220, bearingDeg: 0, seg: { streetName: 'Aleje Jerozolimskie', roadKind: 'cycleway' } },
      { lenM: 52, bearingDeg: 90, seg: { streetName: 'Nowy Świat', roadKind: 'cycleway' } },
      { lenM: 240, bearingDeg: 0, seg: { streetName: 'Krakowskie Przedmieście', roadKind: 'cycleway' } },
    ]);
    const plan = buildBikeNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      {
        pickupStation: { name: 'Veturilo 9412 - Rondo ONZ' },
        dropoffStation: { name: 'Veturilo 9455 - Nowy Świat', rackLocks: false, nextTransitLine: 'M2' },
      },
    );
    const firstTurn = plan.steps.find((s) => s.chainedNext);
    assert.ok(firstTurn, 'powinien połączyć dwa bliskie manewry');
    assert.match(firstTurn.cues.approach, /Krakowskie Przedmieście/);
    const arrive = plan.steps[plan.steps.length - 1];
    assert.match(arrive.cues.advance ?? '', /strefie zwrotu/);
    assert.match(arrive.cues.now ?? '', /linii M2/);
    auditPlan(plan, 'warszawa-chained-veturilo', true);
  });

  it('Warszawa (rower): rozwidlenie Y (forkLeft i forkRight) na Alejach Ujazdowskich i al. Jana Pawła II', () => {
    for (const [deg, expected, street] of [
      [-26, 'forkLeft', 'al. Jana Pawła II'],
      [26, 'forkRight', 'Aleje Ujazdowskie'],
    ] as const) {
      const { coords, segments } = buildPolyline([52.22, 21.02], [
        { lenM: 220, bearingDeg: 0, seg: { streetName: 'Nowy Świat', branchCount: 2, branchAngles: [-25, 25] } },
        { lenM: 220, bearingDeg: deg, seg: { streetName: street, branchCount: 1, branchAngles: [0] } },
      ]);
      const plan = buildBikeNavigationPlan({ coords, segments, pois: [], waters: [], parks: [] });
      assert.ok(plan.steps.some((s) => s.kind === expected), `brak ${expected}`);
      auditPlan(plan, `warszawa-${expected}`);
    }
  });

  it('Warszawa (rower): most nad Wisłą oraz brak fałszywego mostu na ul. Mostowej', () => {
    const { coords, segments } = buildPolyline([52.23, 21.025], [
      { lenM: 180, bearingDeg: 90, seg: { streetName: 'Aleje Jerozolimskie' } },
      { lenM: 120, bearingDeg: 90, seg: { streetName: 'Most Poniatowskiego', brunnel: 'bridge' } },
      { lenM: 180, bearingDeg: 90, seg: { streetName: 'al. Poniatowskiego' } },
    ]);
    const plan = buildBikeNavigationPlan({
      coords,
      segments,
      pois: [],
      waters: [{ name: 'Wisła', lat: coords[1][0], lon: coords[1][1] + 0.0005 }],
      parks: [],
    });
    const bridge = plan.steps.find((s) => s.kind === 'bridge');
    assert.match(bridge?.cues.approach ?? '', /na most Poniatowskiego nad Wisłą/);
    auditPlan(plan, 'warszawa-most-wisla');

    const streetMostowa = buildPolyline([52.25, 21.0], [
      { lenM: 160, bearingDeg: 0, seg: { streetName: 'ul. Długa' } },
      { lenM: 80, bearingDeg: 0, seg: { streetName: 'ul. Mostowa', brunnel: 'bridge' } },
      { lenM: 160, bearingDeg: 0, seg: { streetName: 'ul. Boleść' } },
    ]);
    const planMostowa = buildBikeNavigationPlan({
      coords: streetMostowa.coords,
      segments: streetMostowa.segments,
      pois: [],
      waters: [{ name: 'Wisła', lat: streetMostowa.coords[1][0], lon: streetMostowa.coords[1][1] }],
      parks: [],
    });
    const b2 = planMostowa.steps.find((s) => s.kind === 'bridge');
    assert.doesNotMatch(b2?.cues.approach ?? '', /ulicę Mostową/);
    auditPlan(planMostowa, 'warszawa-ulica-mostowa');
  });

  it('Kraków (rower): łuk tej samej ulicy bez fałszywego skrętu', () => {
    const { coords, segments } = buildPolyline([50.06, 19.93], [
      { lenM: 140, bearingDeg: 0, seg: { streetName: 'ul. Karmelicka', branchCount: 1, branchAngles: [0] } },
      { lenM: 140, bearingDeg: 25, seg: { streetName: 'ul. Karmelicka', branchCount: 1, branchAngles: [0] } },
      { lenM: 140, bearingDeg: 50, seg: { streetName: 'ul. Karmelicka', branchCount: 1, branchAngles: [0] } },
    ]);
    const plan = buildBikeNavigationPlan({ coords, segments, pois: [], waters: [], parks: [] });
    assert.deepEqual(plan.steps.map((s) => s.kind), ['depart', 'arrive']);
    auditPlan(plan, 'krakow-luk-bez-skretu');
  });

  it('Kraków (rower): Kładka Ojca Bernatka nad Wisłą i Bulwary Wiślane', () => {
    const { coords, segments } = buildPolyline([50.046, 19.948], [
      { lenM: 420, bearingDeg: 0, seg: { streetName: 'Bulwary Wiślane', roadKind: 'cycleway' } },
      { lenM: 90, bearingDeg: 0, seg: { streetName: 'Kładka Ojca Bernatka', brunnel: 'bridge', roadKind: 'cycleway' } },
      { lenM: 180, bearingDeg: 0, seg: { streetName: 'ul. Królowej Jadwigi', roadKind: 'cycleway' } },
    ]);
    const plan = buildBikeNavigationPlan({
      coords,
      segments,
      pois: [],
      waters: [{ name: 'Wisła', lat: coords[1][0] + 0.0004, lon: coords[1][1] }],
      parks: [],
    });
    const bridge = plan.steps.find((s) => s.kind === 'bridge');
    assert.match(bridge?.cues.advance ?? '', /na Kładkę Ojca Bernatka nad Wisłą/);
    auditPlan(plan, 'krakow-kladka-bulwary');
  });

  it('Kraków (rower vs pieszo): tunel / przejście podziemne', () => {
    const { coords, segments } = buildPolyline([50.065, 19.96], [
      { lenM: 200, bearingDeg: 0, seg: { streetName: 'ul. Mogilska', roadKind: 'cycleway' } },
      { lenM: 80, bearingDeg: 0, seg: { streetName: 'ul. Mogilska', brunnel: 'tunnel', roadKind: 'cycleway' } },
      { lenM: 160, bearingDeg: 0, seg: { streetName: 'ul. Mogilska', roadKind: 'cycleway' } },
    ]);
    const bikePlan = buildBikeNavigationPlan({ coords, segments, pois: [], waters: [], parks: [] });
    const walkPlan = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      { walkMeta: { toName: 'Rondo Mogilskie', isTransitStop: true, nextTransitLine: '52' } },
    );
    assert.match(bikePlan.steps.find((s) => s.kind === 'tunnel')?.cues.approach ?? '', /tunel rowerowy/);
    assert.match(walkPlan.steps.find((s) => s.kind === 'tunnel')?.cues.approach ?? '', /przejścia podziemnego/);
    auditPlan(bikePlan, 'krakow-tunel-rower');
    auditPlan(walkPlan, 'krakow-tunel-pieszo');
  });

  it('Gdańsk (rower vs pieszo): schody, Podwale Grodzkie i Martwa Wisła', () => {
    const { coords, segments } = buildPolyline([54.355, 18.645], [
      { lenM: 180, bearingDeg: 0, seg: { streetName: 'Podwale Grodzkie', roadKind: 'path' } },
      { lenM: 35, bearingDeg: 0, seg: { streetName: 'Podwale Grodzkie', roadKind: 'steps', dismount: true } },
      { lenM: 170, bearingDeg: 0, seg: { streetName: 'Podwale Grodzkie', roadKind: 'path' } },
      { lenM: 120, bearingDeg: 0, seg: { streetName: 'Podwale Grodzkie', brunnel: 'bridge', roadKind: 'path' } },
      { lenM: 120, bearingDeg: 0, seg: { streetName: 'Podwale Grodzkie', roadKind: 'path' } },
    ]);
    const bikePlan = buildBikeNavigationPlan(
      { coords, segments, pois: [], waters: [{ name: 'Martwa Wisła', lat: coords[3][0], lon: coords[3][1] }], parks: [] },
      { pickupStation: { name: 'Mevo GDA #12345 - Dworzec Główny' } },
    );
    const walkPlan = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [{ name: 'Martwa Wisła', lat: coords[3][0], lon: coords[3][1] }], parks: [] },
      { walkMeta: { toName: 'Dworzec Główny' } },
    );
    assert.match(bikePlan.steps.find((s) => s.kind === 'steps')?.cues.approach ?? '', /Zejdź i przeprowadź rower/);
    assert.match(walkPlan.steps.find((s) => s.kind === 'steps')?.cues.approach ?? '', /Przejdź nimi prosto/);
    assert.match(bikePlan.steps.find((s) => s.kind === 'bridge')?.cues.advance ?? '', /nad Martwą Wisłą/);
    auditPlan(bikePlan, 'gdansk-schody-rower', true);
    auditPlan(walkPlan, 'gdansk-schody-pieszo');
  });

  it('rower: wjazd i zjazd z DDR (enterCycleway / leaveCycleway) oraz gorsza nawierzchnia (surfaceWarn)', () => {
    const { coords, segments } = buildPolyline([51.1, 17.04], [
      { lenM: 160, bearingDeg: 0, seg: { streetName: 'ul. Oławska', roadKind: 'secondary' } },
      { lenM: 160, bearingDeg: 0, seg: { streetName: 'ul. Oławska', roadKind: 'cycleway' } },
      { lenM: 140, bearingDeg: 0, seg: { streetName: 'ul. Krakowska', roadKind: 'secondary' } },
      { lenM: 140, bearingDeg: 0, seg: { streetName: 'ul. Krakowska', roadKind: 'track', unpaved: true } },
    ]);
    const plan = buildBikeNavigationPlan({ coords, segments, pois: [], waters: [], parks: [] });
    assert.ok(plan.steps.some((s) => s.kind === 'enterCycleway'));
    assert.ok(plan.steps.some((s) => s.kind === 'leaveCycleway'));
    assert.ok(plan.steps.some((s) => s.kind === 'surfaceWarn'));
    auditPlan(plan, 'ddr-i-kostka');
  });

  it('pieszo: przejście przez jezdnię (majorCrossing) i długi odcinek 220 m (~200 m, nie 300 m)', () => {
    const { coords, segments } = buildPolyline([52.22, 21.01], [
      { lenM: 220, bearingDeg: 0, seg: { streetName: 'ul. Marszałkowska', roadKind: 'pedestrian', majorCrossing: true } },
      { lenM: 220, bearingDeg: 90, seg: { streetName: 'ul. Piękna', roadKind: 'path' } },
    ]);
    const plan = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [{ name: 'Park Kościuszki', lat: 52.2202, lon: 21.0102 }] },
      { walkMeta: { toName: 'Plac Konstytucji' } },
    );
    assert.match(plan.steps[0].cues.approach, /dwieście metrów/i);
    assert.doesNotMatch(plan.steps[0].cues.approach, /trzysta metrów/i);
    const turn = plan.steps.find((s) => s.kind === 'right');
    assert.match(turn?.cues.approach ?? '', /na pasach/);
    auditPlan(plan, 'warszawa-pieszo-220m-pasy');
  });

  it('rower: długie proste 450 m i 900 m z parkiem, bez kolizji dwóch narzędników i przez + dopełniacz', () => {
    for (const [lenM, street, roadKind, parkName] of [
      [450, 'ul. Szewska', 'living_street', 'Park Południowy'],
      [900, 'al. Wojciecha Korfantego', 'cycleway', 'Park Śląski'],
    ] as const) {
      const { coords, segments } = buildPolyline([50.26, 19.01], [
        { lenM: 180, bearingDeg: 0, seg: { streetName: 'ul. 3 Maja', roadKind: 'residential' } },
        { lenM, bearingDeg: 90, seg: { streetName: street, roadKind } },
        { lenM: 160, bearingDeg: 0, seg: { streetName: 'ul. Francuska', roadKind: 'residential' } },
      ]);
      const plan = buildBikeNavigationPlan({
        coords,
        segments,
        pois: [],
        waters: [],
        parks: [{ name: parkName, lat: coords[1][0], lon: coords[1][1] + 0.0004 }],
      });
      const right = plan.steps.find((s) => s.kind === 'right');
      assert.ok(right?.cues.reassurance, `brak reassurance dla ${lenM} m`);
      auditPlan(plan, `dluga-prosta-${lenM}`);
    }
  });

  it('rower: meta z 1, 3, 7 i 22 stojakami oraz tory tramwajowe na skręcie', () => {
    const cases: Array<[number, RegExp]> = [
      [1, /jeden wolny stojak/],
      [3, /3 wolne stojaki/],
      [7, /7 wolnych stojaków/],
      [22, /22 wolne stojaki/],
    ];
    for (const [racks, pattern] of cases) {
      const { coords, segments } = buildPolyline([51.1, 17.03], [
        { lenM: 220, bearingDeg: 0, seg: { streetName: 'ul. Świdnicka', tramCrossing: true } },
        { lenM: 200, bearingDeg: 90, seg: { streetName: 'ul. Oławska' } },
      ]);
      const plan = buildBikeNavigationPlan(
        { coords, segments, pois: [], waters: [], parks: [] },
        { dropoffStation: { name: 'WRM #65012 - Rynek', freeRacks: racks } },
      );
      const arrive = plan.steps[plan.steps.length - 1];
      assert.match(arrive.cues.advance ?? '', pattern);
      auditPlan(plan, `stojaki-${racks}`, true);
    }
  });

  it('pieszo: zwykły cel bez dwukropka i przystanek ze stopHint z ul. św. Mikołaja', () => {
    const { coords, segments } = buildPolyline([51.109, 17.028], [
      { lenM: 240, bearingDeg: 90, seg: { streetName: 'ul. św. Mikołaja', roadKind: 'pedestrian' } },
    ]);
    const plainGoal = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      { walkMeta: { toName: 'Rynek 14' } },
    );
    const arrivePlain = plainGoal.steps[plainGoal.steps.length - 1];
    assert.match(arrivePlain.cues.now ?? '', /Jesteś na miejscu, to już Rynek 14\./);
    assert.ok(!(arrivePlain.cues.now ?? '').includes(':'));
    auditPlan(plainGoal, 'pieszo-zwykly-cel');

    const stopGoal = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      {
        walkMeta: {
          toName: 'Rynek - pl. Solny',
          isTransitStop: true,
          nextTransitLine: '145',
          nextTransitDirection: 'Sępolno',
          stopHint: 'Słupek przy ul. św. Mikołaja - naprzeciwko bramy #2',
        },
      },
    );
    const arriveStop = stopGoal.steps[stopGoal.steps.length - 1];
    assert.match(arriveStop.cues.now ?? '', /ulicy świętego Mikołaja/);
    assert.match(arriveStop.cues.now ?? '', /numer 2/);
    auditPlan(stopGoal, 'pieszo-przystanek-stophint');
  });

  it('start bezpośrednio przed mostem, rondem i schodami nie skleja podwójnych fraz', () => {
    const bridgeStart = buildPolyline([51.109, 17.053], [
      { lenM: 30, bearingDeg: 90, seg: { streetName: 'ul. Oławska' } },
      { lenM: 120, bearingDeg: 90, seg: { streetName: 'Most Grunwaldzki', brunnel: 'bridge' } },
      { lenM: 140, bearingDeg: 90, seg: { streetName: 'pl. Grunwaldzki' } },
    ]);
    auditPlan(buildBikeNavigationPlan({ ...bridgeStart, pois: [], waters: [{ name: 'Odra', lat: bridgeStart.coords[1][0], lon: bridgeStart.coords[1][1] }], parks: [] }), 'start-most');

    const rbStart = buildPolyline([51.11, 17.058], [
      { lenM: 30, bearingDeg: 0, seg: { streetName: 'ul. Piastowska' } },
      { lenM: 25, bearingDeg: 35, seg: { streetName: 'Rondo Grunwaldzkie', roundabout: true, branchAngles: [0, 80] } },
      { lenM: 25, bearingDeg: 70, seg: { streetName: 'Rondo Grunwaldzkie', roundabout: true, branchAngles: [0, 80] } },
      { lenM: 25, bearingDeg: 105, seg: { streetName: 'Rondo Grunwaldzkie', roundabout: true, branchAngles: [0] } },
      { lenM: 180, bearingDeg: 90, seg: { streetName: 'ul. Oławska' } },
    ]);
    const rbPlan = buildBikeNavigationPlan({ ...rbStart, pois: [], waters: [], parks: [] });
    assert.match(rbPlan.steps[0].cues.approach, /wjedź na rondo/);
    auditPlan(rbPlan, 'start-rondo');

    const stepsStart = buildPolyline([54.355, 18.645], [
      { lenM: 30, bearingDeg: 0, seg: { streetName: 'Podwale Grodzkie' } },
      { lenM: 40, bearingDeg: 0, seg: { streetName: 'ul. Wałowa', dismount: true, roadKind: 'steps' } },
      { lenM: 140, bearingDeg: 0, seg: { streetName: 'ul. Wałowa' } },
    ]);
    const stepsPlan = buildBikeNavigationPlan({ ...stepsStart, pois: [], waters: [], parks: [] });
    assert.doesNotMatch(stepsPlan.steps[0].cues.approach, /zejdź z roweru w /);
    auditPlan(stepsPlan, 'start-schody');
  });

  it('podsumowanie trasy poprawnie formatuje 1 km, 1,2 km i 100% DDR', () => {
    const p1 = buildBikeNavigationPlan({
      ...buildPolyline([51.1, 17.03], [{ lenM: 1000, bearingDeg: 0, seg: { roadKind: 'cycleway' } }]),
      pois: [],
      waters: [],
      parks: [],
    });
    assert.match(p1.routeSummaryCue, /jeden kilometr/);
    assert.match(p1.routeSummaryCue, /Prawie cała trasa po drogach rowerowych/);
    auditPlan(p1, 'summary-1km-100ddr');

    const p2 = buildBikeNavigationPlan({
      ...buildPolyline([51.1, 17.03], [{ lenM: 1200, bearingDeg: 0, seg: { roadKind: 'residential' } }]),
      pois: [],
      waters: [],
      parks: [],
    });
    assert.match(p2.routeSummaryCue, /1,2 kilometra/);
    auditPlan(p2, 'summary-1-2km');
  });

  it('audytuje wszystkie frazy z STATIC_BIKE_PHRASE_BANK', () => {
    for (const item of STATIC_BIKE_PHRASE_BANK) {
      auditCueText(item.text, `phrase-bank:${item.key}`);
    }
  });
});

describe('filtr widoczności, infrastruktura i stan shortcut (pieszo)', () => {
  it('odrzuca POI adresowane do innej ulicy oraz respektuje odwróconą skalę rank z bazy SQLite', () => {
    const { coords, segments } = buildPolyline([51.1, 17.03], [
      { lenM: 120, bearingDeg: 0, seg: { streetName: 'ul. Świdnicka', roadKind: 'pedestrian' } },
      { lenM: 120, bearingDeg: 90, seg: { streetName: 'ul. Oławska', roadKind: 'pedestrian' } },
    ]);
    const turnCoord = coords[1];
    const wrongStreet = buildWalkNavigationPlan(
      {
        coords,
        segments,
        pois: [
          {
            name: 'Orlen',
            class: 'fuel',
            subclass: 'Stacja paliw',
            rank: 650,
            lat: turnCoord[0] - 0.0001,
            lon: turnCoord[1] + 0.0001,
            source: 'db',
            street: 'ul. Powstańców Śląskich 12',
          },
        ],
        waters: [],
        parks: [],
      },
      { walkMeta: { toName: 'Rynek' } },
    );
    const rightWrong = wrongStreet.steps.find((s) => s.kind === 'right');
    assert.equal(rightWrong?.landmark, undefined);

    const dbHighRank = evaluateLandmarkPoi({
      name: 'Wzorcowy Market',
      class: 'shop',
      subclass: 'Supermarket',
      rank: 520,
      lat: 51.1,
      lon: 17.03,
      source: 'db',
    });
    assert.ok(dbHighRank);
    const dbRejected = evaluateLandmarkPoi({
      name: 'Ukryty Lokal',
      class: 'shop',
      subclass: 'Galeria handlowa',
      rank: 900,
      lat: 51.1,
      lon: 17.03,
      source: 'db',
      navVoice: false,
    });
    assert.equal(dbRejected, null);
  });

  it('łączy skręt ze schodami, rozpoznaje kierunek pionowy, peron i wejście metra', () => {
    const { coords, segments } = buildPolyline([52.23, 21.01], [
      { lenM: 90, bearingDeg: 0, seg: { streetName: 'ul. Marszałkowska', roadKind: 'pedestrian', layer: 0 } },
      { lenM: 25, bearingDeg: 90, seg: { streetName: 'przejście', roadKind: 'steps', layer: -1 } },
      { lenM: 50, bearingDeg: 90, seg: { streetName: 'przejście', roadKind: 'pedestrian', brunnel: 'tunnel', layer: -1 } },
      { lenM: 35, bearingDeg: 90, seg: { streetName: 'peron', roadKind: 'platform', layer: -1 } },
    ]);
    const plan = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      {
        walkMeta: {
          toName: 'Metro Centrum',
          isTransitStop: true,
          entranceNum: '4',
          entranceWheelchair: true,
          nextTransitLine: 'M1',
        },
      },
    );
    const turnWithStairs = plan.steps.find((s) => s.kind === 'right');
    assert.equal(turnWithStairs?.infraAfter, 'steps');
    assert.equal(turnWithStairs?.stairsDirection, 'down');
    assert.match(turnWithStairs?.cues.approach ?? '', /zejdź schodami/);
    assert.ok(plan.steps.some((s) => s.kind === 'platform'));
    const arrive = plan.steps[plan.steps.length - 1];
    assert.match(arrive.cues.now ?? '', /wejściem numer 4/);
    assert.match(arrive.cues.now ?? '', /winda/);
    auditPlan(plan, 'walk-stairs-down-platform-metro');
  });

  it('przy przechodzeniu przez plac na skos przechodzi w stan shortcut bez alarmu off-route', () => {
    const { coords, segments } = buildPolyline([51.1095, 17.0315], [
      { lenM: 180, bearingDeg: 0, seg: { streetName: 'Rynek', roadKind: 'pedestrian' } },
      { lenM: 180, bearingDeg: 90, seg: { streetName: 'ul. Oławska', roadKind: 'pedestrian' } },
    ]);
    const plan = buildWalkNavigationPlan(
      { coords, segments, pois: [], waters: [], parks: [] },
      { walkMeta: { toName: 'Galeria Dominikańska' } },
    );
    const tracker = new BikeNavigationTracker(plan);
    const start = tracker.update({ lat: coords[0][0], lon: coords[0][1], speedMps: 1.4, headingDeg: 0, accuracyM: 8, timestampMs: 1000 });
    assert.equal(start.offRoute, false);

    // Krok po przekątnej przez środek dużego placu (>60 m od obwodu, ale w stronę narożnika).
    const corner = coords[1];
    const diag1 = tracker.update({
      lat: coords[0][0] + (corner[0] - coords[0][0]) * 0.5,
      lon: coords[0][1] + (coords[2][1] - coords[0][1]) * 0.5,
      speedMps: 1.4,
      headingDeg: 45,
      accuracyM: 8,
      timestampMs: 5000,
    });
    assert.ok(diag1.offsetM > 52, `oczekiwano offsetM > 52, było ${diag1.offsetM}`);
    assert.equal(diag1.offRoute, false);
    assert.equal(diag1.shortcut, true);
    assert.equal(diag1.needsReroute, false);
    assert.equal(diag1.triggeredCues.filter((c) => c.stage === 'alert').length, 0);

    // Potwierdzenie kolejnego fixa poza pasem (> 60 m od obwodu) nadal bez komunikatu off-route.
    const diag2 = tracker.update({
      lat: coords[0][0] + (corner[0] - coords[0][0]) * 0.58,
      lon: coords[0][1] + (coords[2][1] - coords[0][1]) * 0.58,
      speedMps: 1.4,
      headingDeg: 45,
      accuracyM: 8,
      timestampMs: 15000,
    });
    assert.ok(diag2.offsetM > 52, `oczekiwano offsetM > 52, było ${diag2.offsetM}`);
    assert.equal(diag2.offRoute, false);
    assert.equal(diag2.shortcut, true);
    assert.equal(diag2.needsReroute, false);

    // Powrót na odcinek docelowy po przekątnej nie uruchamia alarmu i przeskakuje narożnik.
    const rejoin = tracker.update({
      lat: coords[2][0],
      lon: coords[0][1] + (coords[2][1] - coords[0][1]) * 0.85,
      speedMps: 1.4,
      headingDeg: 90,
      accuracyM: 8,
      timestampMs: 30000,
    });
    assert.equal(rejoin.offRoute, false);
    assert.equal(rejoin.shortcut, false);
    assert.equal(rejoin.nextStep.kind, 'arrive');
  });
});
