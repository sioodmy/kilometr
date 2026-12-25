/**
 * Kontekstowy generator kroków i wskazówek głosowych dla nawigacji rowerowej.
 *
 * Przekształca szczegółową trasę z lokalnego routera MVT (geometria, nazwy ulic,
 * typ infrastruktury rowerowej, topologia skrzyżowań, tory tramwajowe, mosty, tunele, POI)
 * w serię naturalnych, jednoznacznych instrukcji głosowych dla rowerzysty jadącego ze słuchawką.
 */

import { shortDistanceMeters } from '../../gtfs/geo';
import {
  cleanStreetName,
  evaluateLandmarkPoi,
  formatAlongStreet,
  formatAtRoundabout,
  formatOverRiver,
  formatRoundaboutExitOrdinal,
  formatSpokenDistance,
  formatStraightRunLength,
  formatStreetDisplay,
  formatTurnIntoStreet,
} from './polishGrammar';
import type {
  BikeCoord,
  BikeDetailedRoute,
  BikeLandmarkPoi,
  BikeManeuverKind,
  BikeNavStep,
  BikeNavigationPlan,
  BikeRoadKind,
  BikeRouteSegment,
  BikeStationMeta,
  ChainedManeuverHint,
  LandmarkAnchor,
  LandmarkRelation,
  LandmarkSide,
  StepVoiceCues,
} from './types';

const BIKE_AVG_SPEED_MPS = 4.1; // ~14.8 km/h z uwzględnieniem świateł
const TURN_MERGE_DIST_M = 28;
const CHAINED_MAX_GAP_M = 78;
const LONG_STRAIGHT_REASSURE_M = 360;
const POI_SEARCH_RADIUS_M = 58;

function distM(a: BikeCoord, b: BikeCoord): number {
  return shortDistanceMeters(a[0], a[1], b[0], b[1]);
}

function bearingDeg(a: BikeCoord, b: BikeCoord): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const p1 = toRad(a[0]);
  const p2 = toRad(b[0]);
  const dl = toRad(b[1] - a[1]);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Zwraca kąt skrętu w [-180, 180]. Dodatni = w prawo, ujemny = w lewo. */
function turnDeltaDeg(b1: number, b2: number): number {
  let d = b2 - b1;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/** Deterministyczny wybór wariantu (brak losowości, pełna powtarzalność cache TTS). */
function pickVariant<T>(variants: readonly T[], seed: number): T {
  const idx = Math.abs(seed) % variants.length;
  return variants[idx];
}

function hashSeed(str: string, index: number): number {
  let h = 2166136261 ^ index;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Uzupełnia krótkie przerwy w nazwach ulic (np. segment na skrzyżowaniu bez własnego labela MVT),
 * aby nie generować fałszywych zmian nazwy ulicy.
 */
function smoothStreetNames(segments: BikeRouteSegment[], segLens: number[]): (string | undefined)[] {
  const names = segments.map((s) => cleanStreetName(s.streetName));
  for (let i = 1; i < names.length - 1; i++) {
    if (names[i] != null || segLens[i] > 55) continue;
    const prev = names[i - 1];
    const next = names[i + 1];
    if (prev && next && prev.toLowerCase() === next.toLowerCase()) {
      names[i] = prev;
    }
  }
  return names;
}

function windowBearingBefore(coords: BikeCoord[], cum: number[], idx: number): number {
  const targetAlong = Math.max(0, cum[idx] - 26);
  let k = idx - 1;
  while (k > 0 && cum[k] > targetAlong) k--;
  return bearingDeg(coords[k], coords[idx]);
}

function windowBearingAfter(coords: BikeCoord[], cum: number[], idx: number): number {
  const total = cum[cum.length - 1];
  const targetAlong = Math.min(total, cum[idx] + 26);
  let k = idx + 1;
  while (k < coords.length - 1 && cum[k] < targetAlong) k++;
  return bearingDeg(coords[idx], coords[k]);
}

function classifyTurnAngle(delta: number, segBefore: BikeRouteSegment, isStreetChange: boolean): BikeManeuverKind {
  const abs = Math.abs(delta);
  if (abs >= 152) return 'uturn';
  if (abs >= 115) return delta > 0 ? 'sharpRight' : 'sharpLeft';
  if (abs >= 42) return delta > 0 ? 'right' : 'left';
  if (abs >= 20) {
    // Rozwidlenie Y: co najmniej 2 odgałęzienia z przodu pod małym kątem.
    const forwardBranches = segBefore.branchAngles.filter((a) => Math.abs(a) <= 75);
    if (forwardBranches.length >= 2) {
      return delta > 0 ? 'forkRight' : 'forkLeft';
    }
    if (abs >= 28 || isStreetChange || segBefore.branchCount >= 2) {
      return delta > 0 ? 'slightRight' : 'slightLeft';
    }
  }
  return 'straight';
}

function isTJunctionTopology(seg: BikeRouteSegment, delta: number): boolean {
  if (Math.abs(delta) < 55 || Math.abs(delta) > 125) return false;
  if (seg.branchAngles.length === 0) return false;
  const hasStraight = seg.branchAngles.some((a) => Math.abs(a) <= 32);
  return !hasStraight;
}

function isCyclewayLike(kind: BikeRoadKind): boolean {
  return kind === 'cycleway';
}

function isCalmRoad(kind: BikeRoadKind): boolean {
  return kind === 'living_street' || kind === 'residential' || kind === 'path' || kind === 'pedestrian';
}

function isMajorRoad(kind: BikeRoadKind): boolean {
  return kind === 'primary' || kind === 'secondary' || kind === 'tertiary';
}

function roadKindSpokenAcc(kind: BikeRoadKind): string | undefined {
  switch (kind) {
    case 'cycleway':
      return 'na drogę rowerową';
    case 'living_street':
      return 'w strefę zamieszkania';
    case 'pedestrian':
      return 'na deptak';
    case 'path':
      return 'na alejkę';
    default:
      return undefined;
  }
}

function roadKindDisplayLabel(kind: BikeRoadKind): string {
  switch (kind) {
    case 'cycleway':
      return 'droga rowerowa';
    case 'living_street':
      return 'strefa zamieszkania';
    case 'residential':
      return 'ulica osiedlowa';
    case 'path':
      return 'alejka';
    case 'pedestrian':
      return 'strefa piesza';
    case 'tertiary':
      return 'ulica zbiorcza';
    case 'secondary':
    case 'primary':
      return 'główna ulica';
    case 'steps':
      return 'schody, przeprowadź rower';
    case 'track':
      return 'droga gruntowa';
    case 'crossing':
      return 'przejazd rowerowy';
    default:
      return 'jezdnia';
  }
}

/**
 * Wybiera najbardziej czytelny i geometrycznie poprawny punkt orientacyjny (POI) dla skrętu.
 * Analizuje pozycję POI względem wektora podejścia (przed skrętem / na rogu / na wprost za skrzyżowaniem).
 */
function findBestLandmarkForTurn(
  turnAt: BikeCoord,
  approachBearingDeg: number,
  pois: readonly BikeLandmarkPoi[],
  usedPoiKeys: Set<string>,
  isTJunction: boolean,
): LandmarkAnchor | undefined {
  if (pois.length === 0) return undefined;

  const rad = (approachBearingDeg * Math.PI) / 180;
  // Wektor jednostkowy kierunku jazdy (wschód = sin, północ = cos).
  const fx = Math.sin(rad);
  const fy = Math.cos(rad);
  // Wektor w prawo (prostopadły do kierunku jazdy).
  const rx = Math.cos(rad);
  const ry = -Math.sin(rad);
  const cosLat = Math.cos((turnAt[0] * Math.PI) / 180);

  let best: LandmarkAnchor | undefined;

  for (const poi of pois) {
    const scored = evaluateLandmarkPoi(poi);
    if (!scored) continue;

    const dLatM = (poi.lat - turnAt[0]) * 111320;
    const dLonM = (poi.lon - turnAt[1]) * 111320 * cosLat;
    const dist = Math.hypot(dLatM, dLonM);
    if (dist > POI_SEARCH_RADIUS_M) continue;

    // Rzut na oś podejścia: ujemny = przed punktem skrętu, dodatni = za punktem skrętu.
    const along = dLonM * fx + dLatM * fy;
    // Rzut na oś poprzeczną: dodatni = po prawej, ujemny = po lewej.
    const lateral = dLonM * rx + dLatM * ry;
    const absLat = Math.abs(lateral);

    // Odrzucamy punkty zbyt głęboko w bocznych przecznicach albo daleko za plecami.
    if (along < -48 || along > 38) continue;
    if (absLat > 42) continue;

    let relation: LandmarkRelation;
    let side: LandmarkSide;
    if (isTJunction && along > 8 && along <= 36 && absLat <= 22) {
      relation = 'ahead';
      side = 'ahead';
    } else if (along <= -9 && along >= -45 && absLat <= 30) {
      relation = 'before';
      side = lateral >= 0 ? 'right' : 'left';
    } else if (along > -9 && along <= 16 && absLat <= 32) {
      relation = 'at';
      side = lateral >= 0 ? 'right' : 'left';
    } else {
      continue;
    }

    const dedupKey = `${scored.displayName.toLowerCase()}|${scored.category}`;
    const repeatPenalty = usedPoiKeys.has(dedupKey) ? 34 : 0;
    const relationBonus = relation === 'before' ? 14 : relation === 'at' ? 10 : 8;
    const distPenalty = dist * 0.72 + absLat * 0.35;
    const score = scored.salience + relationBonus - distPenalty - repeatPenalty;

    if (score < 42) continue;

    if (!best || score > best.score) {
      best = {
        name: scored.displayName,
        spokenPhrase: scored.phraseFor(relation, side),
        relation,
        side,
        category: scored.category,
        lat: poi.lat,
        lon: poi.lon,
        distM: Math.round(dist),
        score,
      };
    }
  }

  return best;
}

function findNearestSpotName(
  at: BikeCoord,
  spots: readonly { name: string; lat: number; lon: number }[],
  maxDistM: number,
): string | undefined {
  let bestDist = maxDistM;
  let bestName: string | undefined;
  for (const s of spots) {
    const d = distM(at, [s.lat, s.lon]);
    if (d < bestDist) {
      bestDist = d;
      bestName = s.name;
    }
  }
  return bestName;
}

function shortActionVerb(kind: BikeManeuverKind, seed: number): string {
  switch (kind) {
    case 'right':
      return pickVariant(['skręć w prawo', 'odbij w prawo', 'skręć w prawo'], seed);
    case 'left':
      return pickVariant(['skręć w lewo', 'odbij w lewo', 'skręć w lewo'], seed);
    case 'slightRight':
      return pickVariant(['odbij lekko w prawo', 'trzymaj się lekko prawej', 'skręć lekko w prawo'], seed);
    case 'slightLeft':
      return pickVariant(['odbij lekko w lewo', 'trzymaj się lekko lewej', 'skręć lekko w lewo'], seed);
    case 'sharpRight':
      return pickVariant(['skręć ostro w prawo', 'zawróć ciasno w prawo'], seed);
    case 'sharpLeft':
      return pickVariant(['skręć ostro w lewo', 'zawróć ciasno w lewo'], seed);
    case 'forkRight':
      return pickVariant(['na rozwidleniu trzymaj się prawej', 'na rozwidleniu odbij w prawo'], seed);
    case 'forkLeft':
      return pickVariant(['na rozwidleniu trzymaj się lewej', 'na rozwidleniu odbij w lewo'], seed);
    case 'uturn':
      return 'zawróć w bezpiecznym miejscu';
    case 'enterCycleway':
      return 'wjedź na drogę rowerową';
    case 'leaveCycleway':
      return 'zjedź z drogi rowerowej';
    case 'bridge':
      return 'wjedź na most';
    case 'tunnel':
      return 'wjedź do tunelu';
    case 'steps':
      return 'uwaga schody, zejdź z roweru';
    case 'surfaceWarn':
      return 'przed tobą gorsza nawierzchnia';
    default:
      return 'jedź prosto';
  }
}

function capitalize(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function ensureSentenceEnd(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
  if (!trimmed) return '';
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function formatChainedSuffix(
  next: ChainedManeuverHint,
  currentStreet: string | undefined,
  seed: number,
): string {
  const verb = shortActionVerb(next.kind, seed + 7);
  const sameStreet = Boolean(
    currentStreet &&
      next.streetName &&
      currentStreet.toLowerCase() === next.streetName.toLowerCase(),
  );
  const intoStreet = sameStreet ? undefined : formatTurnIntoStreet(next.streetName);
  const roadPhrase =
    !intoStreet && next.roadKind === 'cycleway' ? 'na drogę rowerową' : undefined;
  const target = intoStreet ?? roadPhrase ?? '';
  const connector =
    next.gapM <= 35
      ? pickVariant(['a od razu potem', 'i natychmiast potem', 'a zaraz za rogiem'], seed)
      : pickVariant(['a kawałek dalej', 'a zaraz potem', 'a po kilkudziesięciu metrach'], seed);
  return `${connector} ${verb}${target ? ` ${target}` : ''}`;
}

function buildVisualLabels(step: Omit<BikeNavStep, 'visualTitle' | 'visualSubtitle' | 'cues'>): {
  visualTitle: string;
  visualSubtitle: string;
} {
  const streetDisp = formatStreetDisplay(step.streetName);
  const titleMap: Record<BikeManeuverKind, string> = {
    depart: streetDisp ? `Ruszaj · ${streetDisp}` : 'Ruszaj trasą rowerową',
    straight: streetDisp ? `Prosto ${streetDisp}` : 'Jedź prosto',
    slightLeft: streetDisp ? `Lekko w lewo, ${streetDisp}` : 'Lekko w lewo',
    left: streetDisp ? `W lewo w ${streetDisp}` : 'Skręć w lewo',
    sharpLeft: streetDisp ? `Ostro w lewo, ${streetDisp}` : 'Ostro w lewo',
    slightRight: streetDisp ? `Lekko w prawo, ${streetDisp}` : 'Lekko w prawo',
    right: streetDisp ? `W prawo w ${streetDisp}` : 'Skręć w prawo',
    sharpRight: streetDisp ? `Ostro w prawo, ${streetDisp}` : 'Ostro w prawo',
    uturn: 'Zawróć',
    roundabout: step.roundaboutExit
      ? `Rondo, ${step.roundaboutExit}. zjazd${streetDisp ? ` (${streetDisp})` : ''}`
      : 'Przejedź przez rondo',
    forkLeft: streetDisp ? `Rozwidlenie w lewo, ${streetDisp}` : 'Rozwidlenie w lewo',
    forkRight: streetDisp ? `Rozwidlenie w prawo, ${streetDisp}` : 'Rozwidlenie w prawo',
    enterCycleway: streetDisp ? `Droga rowerowa (${streetDisp})` : 'Wjedź na drogę rowerową',
    leaveCycleway: streetDisp ? `Koniec DDR, ${streetDisp}` : 'Koniec drogi rowerowej',
    bridge: step.streetName
      ? formatStreetDisplay(step.streetName) ?? 'Most'
      : step.waterName
        ? `Most nad: ${step.waterName}`
        : 'Przejedź przez most',
    tunnel: 'Przejazd podziemny / tunel',
    steps: 'Schody, przeprowadź rower',
    surfaceWarn: 'Odcinek nieutwardzony',
    arrive: 'Cel podróży, zwrot roweru',
  };

  const parts: string[] = [];
  if (step.landmark) {
    parts.push(capitalize(step.landmark.spokenPhrase));
  }
  if (step.tramCrossing) {
    parts.push('tory tramwajowe');
  }
  if (step.brunnel === 'bridge' && step.waterName && step.kind !== 'bridge') {
    parts.push(`most (${step.waterName})`);
  }
  if (step.roadKind === 'cycleway') {
    parts.push('droga rowerowa');
  } else if (step.dismount) {
    parts.push('przeprowadź rower');
  } else if (step.unpaved) {
    parts.push('nawierzchnia nieutwardzona');
  } else if (step.roadKind !== 'unknown') {
    parts.push(roadKindDisplayLabel(step.roadKind));
  }

  return {
    visualTitle: titleMap[step.kind],
    visualSubtitle: parts.slice(0, 3).join(' · '),
  };
}

function buildStepCues(
  step: Omit<BikeNavStep, 'visualTitle' | 'visualSubtitle' | 'cues'>,
  pickup?: BikeStationMeta,
  dropoff?: BikeStationMeta,
  nextStepGapM?: number,
  prevStepGapM?: number,
): StepVoiceCues {
  const seed = hashSeed(`${step.kind}:${step.streetName ?? ''}:${step.landmark?.name ?? ''}`, step.index);
  const intoStreet = formatTurnIntoStreet(step.streetName);
  const alongStreet = formatAlongStreet(step.streetName);
  const roadAcc = roadKindSpokenAcc(step.roadKind);
  const lm = step.landmark;
  const allowAdvance = prevStepGapM == null || prevStepGapM >= 145;

  // 1. Start podróży ze stacji roweru miejskiego.
  if (step.kind === 'depart') {
    const startStation = pickup?.name ? `ze stacji ${pickup.name.replace(/#/g, 'numer ')}` : 'ze stacji';
    const streetClause = alongStreet ?? intoStreet ?? '';
    const infra =
      step.roadKind === 'cycleway' && !streetClause
        ? 'drogą rowerową'
        : step.roadKind === 'living_street'
          ? 'przez strefę zamieszkania'
          : '';
    const departurePath = [streetClause, infra].filter(Boolean).join(' ');
    const departure = step.roadKind === 'pedestrian'
      ? `Ruszaj prosto. To odcinek pieszy, uważaj na przechodniów.`
      : `Jedź prosto${departurePath ? ` ${departurePath}` : ''}.`;
    const firstTurnDist =
      nextStepGapM != null && nextStepGapM > 65
        ? ` Pierwszy manewr ${formatSpokenDistance(nextStepGapM)}.`
        : '';
    return {
      approach: ensureSentenceEnd(`Ruszamy ${startStation}. ${departure}${firstTurnDist}`),
    };
  }

  // 2. Meta: zwrot roweru miejskiego + informacja o wolnych stojakach i ew. dalszej przesiadce.
  if (step.kind === 'arrive') {
    const stationClean = dropoff?.name ? dropoff.name.replace(/#/g, 'numer ') : 'stacja zwrotu';
    const racksInfo =
      dropoff?.freeRacks != null && dropoff.freeRacks > 0
        ? dropoff.freeRacks === 1
          ? ' Jest tam jeden wolny stojak.'
          : dropoff.freeRacks <= 4
            ? ` Są tam ${dropoff.freeRacks} wolne stojaki.`
            : ` Jest tam ${dropoff.freeRacks} wolnych stojaków.`
        : dropoff?.rackLocks === false
          ? ' Możesz przypiąć rower w strefie zwrotu.'
          : '';
    const transitInfo = dropoff?.nextTransitLine
      ? ` Po oddaniu roweru przejdź na przystanek linii ${dropoff.nextTransitLine}.`
      : '';
    const lmClause = lm ? ` ${capitalize(lm.spokenPhrase)}.` : '';
    return {
      advance: allowAdvance
        ? ensureSentenceEnd(`Za około dwieście metrów dojeżdżasz do stacji zwrotu ${stationClean}.${racksInfo}`)
        : undefined,
      approach: ensureSentenceEnd(`Za około pięćdziesiąt metrów stacja zwrotu ${stationClean}.${lmClause} Zwolnij i przygotuj się do oddania roweru.`),
      now: ensureSentenceEnd(`Jesteś przy stacji ${stationClean}. Zablokuj rower i sprawdź w aplikacji, czy przejazd się zakończył.${transitInfo}`),
    };
  }

  // 3. Rondo z dokładnym numerem zjazdu i intuicyjnym kierunkiem.
  if (step.kind === 'roundabout') {
    const exitOrd = step.roundaboutExit == null ? '' : ` ${formatRoundaboutExitOrdinal(step.roundaboutExit)}`;
    const atRondo = formatAtRoundabout(step.fromStreetName) ?? 'na rondzie';
    const dirHint =
      step.roundaboutDirection === 'straight'
        ? ', czyli prosto przez rondo'
        : step.roundaboutDirection === 'left'
          ? ', czyli w lewo'
          : step.roundaboutDirection === 'right'
            ? ', czyli w prawo'
            : step.roundaboutDirection === 'uturn'
              ? ', czyli zawracasz'
              : '';
    const streetTail = intoStreet && !/^na rondo\b/i.test(intoStreet) ? ` ${intoStreet}` : '';
    const ddrTail = step.roadKind === 'cycleway' ? ' na drogę rowerową' : '';
    const lmTail = lm ? `, ${lm.spokenPhrase}` : '';
    const tramWarn = step.tramCrossing ? ' Uważaj na tory tramwajowe.' : '';
    const advance = allowAdvance
      ? ensureSentenceEnd(
          pickVariant(
            [
              `Za około dwieście metrów ${atRondo} zjedź${exitOrd}${streetTail}${dirHint}.${tramWarn}`,
              `Zbliżasz się do ronda. Zjedź${exitOrd}${streetTail}${dirHint}.${tramWarn}`,
            ],
            seed,
          ),
        )
      : undefined;
    const approach = ensureSentenceEnd(
      `Za około pięćdziesiąt metrów ${atRondo} zjedź${exitOrd}${streetTail}${ddrTail}${dirHint}${lmTail}.${tramWarn}`,
    );
    const now = ensureSentenceEnd(`Wjedź na rondo. Zjedź${exitOrd}${streetTail}${dirHint}.`);
    const reassurance =
      step.segmentLengthM >= LONG_STRAIGHT_REASSURE_M && alongStreet
        ? ensureSentenceEnd(`Dobrze. Teraz ${formatStraightRunLength(step.segmentLengthM)} prosto ${alongStreet}.`)
        : undefined;
    return { advance, approach, now, reassurance };
  }

  // 4. Most / kładka nad rzeką.
  if (step.kind === 'bridge') {
    const overRiver = formatOverRiver(step.waterName);
    const bridgeLabel = intoStreet && /most|kładk/i.test(intoStreet) ? intoStreet : 'na most';
    const tail = overRiver ? ` ${overRiver}` : '';
    const ddr = step.roadKind === 'cycleway' ? ' drogą rowerową' : '';
    return {
      advance: allowAdvance
        ? ensureSentenceEnd(`Za sto pięćdziesiąt metrów wjedziesz ${bridgeLabel}${tail}.`)
        : undefined,
      approach: ensureSentenceEnd(`Przed tobą wjazd ${bridgeLabel}${tail}${ddr}. Trzymaj się prawej strony.`),
      now: ensureSentenceEnd(`Wjedź ${bridgeLabel}.`),
    };
  }

  // 5. Tunel / przejście podziemne.
  if (step.kind === 'tunnel') {
    return {
      advance: allowAdvance
        ? ensureSentenceEnd('Za sto pięćdziesiąt metrów zjazd do przejścia podziemnego. Zwolnij przed wjazdem.')
        : undefined,
      approach: ensureSentenceEnd('Za około pięćdziesiąt metrów wjedź w tunel rowerowy. Uważaj na pieszych i zakręt w środku.'),
      now: ensureSentenceEnd('Zjedź teraz do tunelu.'),
    };
  }

  // 6. Schody / przeprowadzenie roweru.
  if (step.kind === 'steps') {
    return {
      advance: allowAdvance
        ? ensureSentenceEnd('Uwaga, za sto pięćdziesiąt metrów schody albo ciasny przejazd. Przygotuj się do zejścia z roweru.')
        : undefined,
      approach: ensureSentenceEnd('Za około pięćdziesiąt metrów zejdź z roweru i przeprowadź go przez schody.'),
      now: ensureSentenceEnd('Tutaj zejdź z roweru.'),
    };
  }

  // 7. Zmiana infrastruktury (wjazd/zjazd z DDR, gorsza nawierzchnia).
  if (step.kind === 'enterCycleway') {
    const along = alongStreet ? ` ${alongStreet}` : '';
    return {
      approach: ensureSentenceEnd(`Za około pięćdziesiąt metrów wjedź na drogę rowerową${along}.`),
      now: ensureSentenceEnd('Wjedź na ścieżkę rowerową.'),
    };
  }

  if (step.kind === 'leaveCycleway') {
    const into = intoStreet ? ` ${intoStreet}` : ' na jezdnię';
    return {
      advance: allowAdvance
        ? ensureSentenceEnd(`Za sto pięćdziesiąt metrów kończy się droga rowerowa. Włączysz się ostrożnie${into}.`)
        : undefined,
      approach: ensureSentenceEnd(`Koniec drogi rowerowej za pięćdziesiąt metrów. Spójrz za siebie i wjedź${into}.`),
    };
  }

  if (step.kind === 'surfaceWarn') {
    return {
      approach: ensureSentenceEnd('Uwaga, przed tobą odcinek po kostce albo drodze nieutwardzonej. Zwolnij i trzymaj pewnie kierownicę.'),
    };
  }

  // 8. Główne skręty (lewo, prawo, lekko, ostro, rozwidlenie Y, zawrót).
  const verb = shortActionVerb(step.kind, seed);
  const tPrefix = step.isTJunction ? 'na końcu ulicy ' : '';
  const targetStreet = intoStreet ?? '';
  // Infrastrukturę dopowiadamy tylko dla wejścia na DDR albo gdy brak nazwy ulicy.
  const targetInfra =
    step.roadKind === 'cycleway' && step.prevRoadKind !== 'cycleway'
      ? 'na drogę rowerową'
      : !targetStreet
        ? roadAcc ?? ''
        : '';

  const streetAndInfra = [targetStreet, targetInfra].filter(Boolean).join(' ');
  const tramWarn = step.tramCrossing ? ' Uważaj na tory tramwajowe.' : '';
  const chained = step.chainedNext ? `, ${formatChainedSuffix(step.chainedNext, step.streetName, seed)}` : '';

  // Wczesna zapowiedź kontekstowa (advance ~180m), tylko gdy od poprzedniego kroku jest dość miejsca.
  let advanceText: string | undefined;
  if (allowAdvance && (step.segmentLengthM >= 40 || step.chainedNext || lm || step.tramCrossing)) {
    if (lm && lm.relation === 'before') {
      advanceText = pickVariant(
        [
          `Za około dwieście metrów, tuż ${lm.spokenPhrase}, ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${chained}.${tramWarn}`,
          `Za około dwieście metrów ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}, zaraz ${lm.spokenPhrase}${chained}.${tramWarn}`,
        ],
        seed,
      );
    } else if (lm && lm.relation === 'ahead') {
      advanceText = `Za około dwieście metrów dojedź ${lm.spokenPhrase} i ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${chained}.${tramWarn}`;
    } else if (lm && lm.relation === 'at') {
      advanceText = pickVariant(
        [
          `Za około dwieście metrów, ${lm.spokenPhrase}, ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${chained}.${tramWarn}`,
          `Za około dwieście metrów ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}, ${lm.spokenPhrase}${chained}.${tramWarn}`,
        ],
        seed,
      );
    } else {
      advanceText = pickVariant(
        [
          `Za około dwieście metrów ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${chained}.${tramWarn}`,
          `Przygotuj się, za około dwieście metrów ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${chained}.${tramWarn}`,
        ],
        seed,
      );
    }
  }

  // Główna zapowiedź przygotowawcza (approach ~50m): zwięzła, maksymalnie czytelna w ruchu.
  const nearStartLead =
    step.index === 1 && prevStepGapM != null && prevStepGapM < 35
      ? 'Zaraz po starcie'
      : prevStepGapM != null && prevStepGapM < 38
        ? 'Zaraz potem'
        : undefined;
  let approachText: string;
  if (lm && lm.relation === 'before') {
    approachText = pickVariant(
      [
        `${nearStartLead ?? 'Za około pięćdziesiąt metrów'} ${verb}, tuż ${lm.spokenPhrase}${targetStreet ? `, ${targetStreet}` : ''}${chained}.${tramWarn}`,
        `Zaraz ${lm.spokenPhrase} ${verb}${targetStreet ? ` ${targetStreet}` : ''}${chained}.${tramWarn}`,
      ],
      seed + 1,
    );
  } else if (lm && lm.relation === 'ahead') {
    approachText = `Dojedź ${lm.spokenPhrase} i ${verb}${targetStreet ? ` ${targetStreet}` : ''}${chained}.${tramWarn}`;
  } else if (lm && lm.relation === 'at') {
    approachText = pickVariant(
      [
        `${nearStartLead ?? 'Za około pięćdziesiąt metrów'}, ${lm.spokenPhrase}, ${verb}${targetStreet ? ` ${targetStreet}` : ''}${chained}.${tramWarn}`,
        `${nearStartLead ?? 'Za chwilę'} ${verb}${targetStreet ? ` ${targetStreet}` : ''}, ${lm.spokenPhrase}${chained}.${tramWarn}`,
      ],
      seed + 1,
    );
  } else {
    approachText = pickVariant(
      [
        `${nearStartLead ?? 'Za około pięćdziesiąt metrów'} ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${chained}.${tramWarn}`,
        `${nearStartLead ?? 'Za chwilę'} ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${chained}.${tramWarn}`,
      ],
      seed + 1,
    );
  }

  // Komenda natychmiastowa (now ~15m): ultrakrótka (idzie z Phrase Bank w < 5 ms!).
  const nowText = (() => {
    switch (step.kind) {
      case 'right':
        return step.roadKind === 'cycleway' && step.prevRoadKind !== 'cycleway'
          ? 'Teraz w prawo na drogę rowerową.'
          : 'Teraz w prawo.';
      case 'left':
        return step.roadKind === 'cycleway' && step.prevRoadKind !== 'cycleway'
          ? 'Teraz w lewo na drogę rowerową.'
          : 'Teraz w lewo.';
      case 'slightRight':
      case 'forkRight':
        return 'Trzymaj się prawej.';
      case 'slightLeft':
      case 'forkLeft':
        return 'Trzymaj się lewej.';
      case 'sharpRight':
        return 'Teraz ostro w prawo.';
      case 'sharpLeft':
        return 'Teraz ostro w lewo.';
      case 'uturn':
        return 'Teraz zawróć.';
      default:
        return 'Jedź prosto.';
    }
  })();

  // Spokojne potwierdzenie na długich prostych (> 360 m), żeby w słuchawce była pewność trasy.
  let reassuranceText: string | undefined;
  if (step.segmentLengthM >= LONG_STRAIGHT_REASSURE_M) {
    const runLen = formatStraightRunLength(step.segmentLengthM);
    const infra =
      step.roadKind === 'cycleway'
        ? ' drogą rowerową'
        : step.roadKind === 'living_street'
          ? ' spokojną ulicą'
          : '';
    const along = alongStreet ? ` ${alongStreet}` : '';
    const parkHint = step.parkName ? `, mijając ${step.parkName}` : '';
    reassuranceText = ensureSentenceEnd(
      pickVariant(
        [
          `Dobrze. Teraz ${runLen} prosto${infra}${along}${parkHint}.`,
          `Jesteś na dobrej drodze. Jedź ${runLen} prosto${infra}${along}.`,
          `Teraz prosty odcinek, ${runLen}${infra}${along}.`,
        ],
        seed + 2,
      ),
    );
  }

  return {
    advance: advanceText ? ensureSentenceEnd(advanceText) : undefined,
    approach: ensureSentenceEnd(approachText),
    now: nowText,
    reassurance: reassuranceText,
  };
}

/**
 * Główna funkcja budująca kompletny, kontekstowy plan nawigacji rowerowej
 * wraz ze wskazówkami dla Wilgi (głos Marta).
 */
export function buildBikeNavigationPlan(
  route: BikeDetailedRoute,
  options?: {
    pickupStation?: BikeStationMeta;
    dropoffStation?: BikeStationMeta;
    extraPois?: BikeLandmarkPoi[];
  },
): BikeNavigationPlan {
  const { coords, segments } = route;
  const nSeg = Math.min(segments.length, Math.max(0, coords.length - 1));
  const segLens: number[] = new Array(nSeg);
  const cum: number[] = [0];
  let cyclewayM = 0;

  for (let i = 0; i < nSeg; i++) {
    const len = distM(coords[i], coords[i + 1]);
    segLens[i] = len;
    cum.push(cum[i] + len);
    if (segments[i].roadKind === 'cycleway') cyclewayM += len;
  }

  const totalDistanceM = cum[cum.length - 1] ?? 0;
  const cyclewayRatio = totalDistanceM > 0 ? cyclewayM / totalDistanceM : 0;
  const smoothNames = smoothStreetNames(segments.slice(0, nSeg), segLens);
  const allPois = options?.extraPois?.length ? [...route.pois, ...options.extraPois] : route.pois;

  interface RawEvent {
    coordIndex: number;
    alongM: number;
    kind: BikeManeuverKind;
    angleDeg: number;
    roundaboutExit?: number;
    roundaboutDirection?: 'right' | 'straight' | 'left' | 'uturn';
    streetName?: string;
    fromStreetName?: string;
    roadKind: BikeRoadKind;
    prevRoadKind?: BikeRoadKind;
    brunnel: BikeRouteSegment['brunnel'];
    tramCrossing: boolean;
    majorCrossing: boolean;
    unpaved: boolean;
    dismount: boolean;
    isTJunction: boolean;
  }

  const rawEvents: RawEvent[] = [];

  // Zawsze dodajemy krok startowy.
  if (nSeg > 0) {
    rawEvents.push({
      coordIndex: 0,
      alongM: 0,
      kind: 'depart',
      angleDeg: 0,
      streetName: smoothNames[0],
      roadKind: segments[0].roadKind,
      brunnel: segments[0].brunnel,
      tramCrossing: false,
      majorCrossing: false,
      unpaved: segments[0].unpaved,
      dismount: segments[0].dismount,
      isTJunction: false,
    });
  }

  let idx = 1;
  while (idx < nSeg) {
    const segBefore = segments[idx - 1];
    const segAfter = segments[idx];
    const along = cum[idx];
    const remain = totalDistanceM - along;

    // Ostatnie 25 m należy wyłącznie do komunikatu dojazdu na stację zwrotu.
    if (remain < 25) break;

    // A) Wykrywanie prawdziwego ronda (nazwa "Rondo..." albo ciąg >= 3 jednokierunkowych łuków CCW).
    const namedRoundabout = (name?: string) => Boolean(name && /\brondo\b/i.test(name));
    if ((segAfter.roundabout || namedRoundabout(smoothNames[idx])) && !segBefore.roundabout) {
      const entryIdx = idx;
      const entryBearing = windowBearingBefore(coords, cum, entryIdx);
      let exitIdx = idx;
      let arcCount = 0;
      let nonArcGapM = 0;
      let exitsCounted = 0;
      let roundaboutName = namedRoundabout(smoothNames[idx]) ? smoothNames[idx] : undefined;

      while (exitIdx < nSeg - 1 && cum[exitIdx] - along < 240) {
        const cur = segments[exitIdx];
        const isArc = cur.roundabout || namedRoundabout(smoothNames[exitIdx]);
        if (isArc) {
          arcCount++;
          nonArcGapM = 0;
          if (!roundaboutName && namedRoundabout(smoothNames[exitIdx])) {
            roundaboutName = smoothNames[exitIdx];
          }
          const rightExits = cur.branchAngles.filter((a) => a >= 25 && a <= 125).length;
          if (rightExits > 0) exitsCounted += 1;
        } else {
          nonArcGapM += segLens[exitIdx];
          // Krótka przerwa na torach tramwajowych wewnątrz ronda nie kończy ronda.
          if (nonArcGapM > 32) break;
        }
        exitIdx++;
      }

      // Cofamy się z końcowego ogona spoza ronda do faktycznego punktu zjazdu.
      while (exitIdx > entryIdx && !segments[exitIdx - 1].roundabout && !namedRoundabout(smoothNames[exitIdx - 1])) {
        exitIdx--;
      }

      const isRealRoundabout = Boolean(roundaboutName) || arcCount >= 3;
      if (isRealRoundabout && exitIdx > entryIdx && exitIdx < nSeg) {
        const exitBearing = windowBearingAfter(coords, cum, exitIdx);
        const netDelta = turnDeltaDeg(entryBearing, exitBearing);
        const dir: 'right' | 'straight' | 'left' | 'uturn' =
          netDelta >= 40 ? 'right' : netDelta > -40 ? 'straight' : netDelta > -140 ? 'left' : 'uturn';
        const prev = rawEvents[rawEvents.length - 1];
        if (!prev || prev.kind !== 'roundabout' || along - prev.alongM > 110) {
          rawEvents.push({
            coordIndex: entryIdx,
            alongM: along,
            kind: 'roundabout',
            angleDeg: Math.round(netDelta),
            roundaboutExit: exitsCounted > 0 ? exitsCounted : undefined,
            roundaboutDirection: dir,
            streetName: smoothNames[exitIdx],
            fromStreetName: roundaboutName,
            roadKind: segments[exitIdx].roadKind,
            prevRoadKind: segBefore.roadKind,
            brunnel: segments[exitIdx].brunnel,
            tramCrossing: segBefore.tramCrossing || segments[exitIdx].tramCrossing,
            majorCrossing: segBefore.majorCrossing,
            unpaved: segments[exitIdx].unpaved,
            dismount: segments[exitIdx].dismount,
            isTJunction: false,
          });
        }
        idx = exitIdx + 1;
        continue;
      }
    }

    // B) Klasyfikacja skrętu na podstawie okna kierunku przed i po wierzchołku.
    const bBefore = windowBearingBefore(coords, cum, idx);
    const bAfter = windowBearingAfter(coords, cum, idx);
    const delta = turnDeltaDeg(bBefore, bAfter);
    const nameBefore = smoothNames[idx - 1];
    const nameAfter = smoothNames[idx];
    const isStreetChange = Boolean(
      nameBefore && nameAfter && nameBefore.toLowerCase() !== nameAfter.toLowerCase(),
    );

    let kind = classifyTurnAngle(delta, segBefore, isStreetChange);

    // Odsiew fałszywych łagodnych skrętów na łukach tej samej ulicy bez odgałęzień.
    if (
      (kind === 'slightLeft' || kind === 'slightRight') &&
      Math.abs(delta) < 34 &&
      !isStreetChange &&
      segBefore.branchCount <= 1 &&
      segBefore.roadKind === segAfter.roadKind
    ) {
      kind = 'straight';
    }

    // C) Wydarzenia infrastrukturalne, jeśli nie ma wyraźnego skrętu.
    if (kind === 'straight') {
      const prevEv = rawEvents[rawEvents.length - 1];
      const infraCooldown = prevEv && along - prevEv.alongM < 75;
      if (segAfter.dismount && !segBefore.dismount && !(infraCooldown && prevEv.kind === 'steps')) {
        kind = 'steps';
      } else if (segAfter.brunnel === 'bridge' && segBefore.brunnel !== 'bridge' && !(infraCooldown && prevEv.kind === 'bridge')) {
        // Tylko wyraźne mosty (> 35 m).
        let bridgeLen = 0;
        for (let k = idx; k < nSeg && segments[k].brunnel === 'bridge'; k++) bridgeLen += segLens[k];
        if (bridgeLen >= 35) kind = 'bridge';
      } else if (segAfter.brunnel === 'tunnel' && segBefore.brunnel !== 'tunnel' && !(infraCooldown && prevEv.kind === 'tunnel')) {
        kind = 'tunnel';
      } else if (isCyclewayLike(segAfter.roadKind) && isMajorRoad(segBefore.roadKind)) {
        let ddrLen = 0;
        for (let k = idx; k < nSeg && segments[k].roadKind === 'cycleway'; k++) ddrLen += segLens[k];
        if (ddrLen >= 110) kind = 'enterCycleway';
      } else if (isMajorRoad(segAfter.roadKind) && isCyclewayLike(segBefore.roadKind)) {
        let majorLen = 0;
        for (let k = idx; k < nSeg && isMajorRoad(segments[k].roadKind); k++) majorLen += segLens[k];
        if (majorLen >= 90) kind = 'leaveCycleway';
      } else if (segAfter.unpaved && !segBefore.unpaved) {
        let unpavedLen = 0;
        for (let k = idx; k < nSeg && segments[k].unpaved; k++) unpavedLen += segLens[k];
        if (unpavedLen >= 80) kind = 'surfaceWarn';
      }
    }

    if (kind !== 'straight') {
      const prev = rawEvents[rawEvents.length - 1];
      // Scalamy blisko położone wierzchołki tego samego zakrętu (np. rozbite skrzyżowanie albo przejazd rowerowy).
      const isTurnKind = (k: BikeManeuverKind) =>
        k === 'left' ||
        k === 'right' ||
        k === 'slightLeft' ||
        k === 'slightRight' ||
        k === 'sharpLeft' ||
        k === 'sharpRight' ||
        k === 'forkLeft' ||
        k === 'forkRight';

      if (prev && prev.kind !== 'depart' && along - prev.alongM < TURN_MERGE_DIST_M && isTurnKind(prev.kind) && isTurnKind(kind)) {
        const netBefore = windowBearingBefore(coords, cum, prev.coordIndex);
        const netAfter = bAfter;
        const netDelta = turnDeltaDeg(netBefore, netAfter);
        const mergedKind = classifyTurnAngle(netDelta, segments[Math.max(0, prev.coordIndex - 1)], isStreetChange);
        if (mergedKind === 'straight') {
          // Przesunięcie typu "szykana" o kilka metrów (np. zjazd na równoległą DDR).
          rawEvents.pop();
        } else {
          prev.kind = mergedKind;
          prev.angleDeg = Math.round(netDelta);
          prev.streetName = nameAfter ?? prev.streetName;
          prev.roadKind = segAfter.roadKind;
          prev.tramCrossing = prev.tramCrossing || segBefore.tramCrossing;
          prev.majorCrossing = prev.majorCrossing || segBefore.majorCrossing;
        }
      } else {
        // Dla krótkiego fragmentu przejazdu (crossing) szukamy nazwy docelowej ulicy 1 do 2 segmenty dalej.
        let targetStreet = nameAfter;
        if (!targetStreet && (segAfter.roadKind === 'crossing' || segLens[idx] < 20)) {
          for (let k = idx + 1; k < Math.min(nSeg, idx + 4); k++) {
            if (smoothNames[k]) {
              targetStreet = smoothNames[k];
              break;
            }
          }
        }
        rawEvents.push({
          coordIndex: idx,
          alongM: along,
          kind,
          angleDeg: Math.round(delta),
          streetName: targetStreet,
          fromStreetName: nameBefore,
          roadKind: segAfter.roadKind,
          prevRoadKind: segBefore.roadKind,
          brunnel: segAfter.brunnel,
          tramCrossing: segBefore.tramCrossing || segAfter.tramCrossing,
          majorCrossing: segBefore.majorCrossing,
          unpaved: segAfter.unpaved,
          dismount: segAfter.dismount,
          isTJunction: isTJunctionTopology(segBefore, delta),
        });
      }
    }

    idx++;
  }

  // Zawsze dodajemy krok końcowy przy stacji zwrotu.
  if (coords.length >= 2) {
    const lastSeg = segments[Math.max(0, nSeg - 1)];
    rawEvents.push({
      coordIndex: coords.length - 1,
      alongM: totalDistanceM,
      kind: 'arrive',
      angleDeg: 0,
      streetName: smoothNames[Math.max(0, nSeg - 1)],
      roadKind: lastSeg?.roadKind ?? 'unknown',
      brunnel: lastSeg?.brunnel ?? 'surface',
      tramCrossing: false,
      majorCrossing: false,
      unpaved: false,
      dismount: false,
      isTJunction: false,
    });
  }

  // Wzbogacamy każdy krok o: landmark POI, rzekę/park, powiązanie z kolejnym bliskim manewrem (chainedNext) oraz gotowe wskazówki głosowe.
  const usedPoiKeys = new Set<string>();
  const poisUsed: LandmarkAnchor[] = [];
  const steps: BikeNavStep[] = [];

  for (let i = 0; i < rawEvents.length; i++) {
    const ev = rawEvents[i];
    const nextEv = rawEvents[i + 1];
    const segmentLengthM = nextEv ? Math.max(0, nextEv.alongM - ev.alongM) : 0;
    const at = coords[ev.coordIndex];

    let landmark: LandmarkAnchor | undefined;
    if (ev.kind !== 'depart' && ev.kind !== 'enterCycleway' && ev.kind !== 'surfaceWarn') {
      const approachBearing =
        ev.coordIndex > 0 ? windowBearingBefore(coords, cum, ev.coordIndex) : 0;
      landmark = findBestLandmarkForTurn(at, approachBearing, allPois, usedPoiKeys, ev.isTJunction);
      if (landmark) {
        usedPoiKeys.add(`${landmark.name.toLowerCase()}|${landmark.category}`);
        poisUsed.push(landmark);
      }
    }

    const waterName =
      ev.brunnel === 'bridge' || ev.kind === 'bridge'
        ? findNearestSpotName(at, route.waters, 260)
        : undefined;
    const parkName =
      segmentLengthM >= LONG_STRAIGHT_REASSURE_M
        ? findNearestSpotName(at, route.parks, 220)
        : undefined;

    const prevEv = rawEvents[i - 1];
    const prevStepGapM = prevEv ? Math.max(0, ev.alongM - prevEv.alongM) : undefined;
    let chainedNext: ChainedManeuverHint | undefined;
    const chainableNext =
      nextEv &&
      (nextEv.kind === 'left' ||
        nextEv.kind === 'right' ||
        nextEv.kind === 'slightLeft' ||
        nextEv.kind === 'slightRight' ||
        nextEv.kind === 'sharpLeft' ||
        nextEv.kind === 'sharpRight' ||
        nextEv.kind === 'forkLeft' ||
        nextEv.kind === 'forkRight');
    if (
      ev.kind !== 'depart' &&
      ev.kind !== 'arrive' &&
      chainableNext &&
      segmentLengthM >= 16 &&
      segmentLengthM <= CHAINED_MAX_GAP_M
    ) {
      chainedNext = {
        kind: nextEv.kind,
        gapM: Math.round(segmentLengthM),
        streetName: nextEv.streetName,
        roadKind: nextEv.roadKind,
      };
    }

    const partial = {
      id: `step-${i}-${ev.kind}`,
      index: i,
      coordIndex: ev.coordIndex,
      at,
      alongM: Math.round(ev.alongM),
      segmentLengthM: Math.round(segmentLengthM),
      kind: ev.kind,
      angleDeg: ev.angleDeg,
      roundaboutExit: ev.roundaboutExit,
      roundaboutDirection: ev.roundaboutDirection,
      streetName: ev.streetName,
      fromStreetName: ev.fromStreetName,
      roadKind: ev.roadKind,
      prevRoadKind: ev.prevRoadKind,
      brunnel: ev.brunnel,
      waterName,
      parkName,
      landmark,
      tramCrossing: ev.tramCrossing,
      majorCrossing: ev.majorCrossing,
      unpaved: ev.unpaved,
      dismount: ev.dismount,
      isTJunction: ev.isTJunction,
      chainedNext,
    };

    const { visualTitle, visualSubtitle } = buildVisualLabels(partial);
    const cues = buildStepCues(
      partial,
      options?.pickupStation,
      options?.dropoffStation,
      segmentLengthM,
      prevStepGapM,
    );

    steps.push({
      ...partial,
      visualTitle,
      visualSubtitle,
      cues,
    });
  }

  const estimatedDurationSec = Math.max(60, Math.round(totalDistanceM / BIKE_AVG_SPEED_MPS));
  const ddrPct = Math.round(cyclewayRatio * 100);
  const durMin = Math.max(1, Math.round(estimatedDurationSec / 60));
  const distKm = (totalDistanceM / 1000).toFixed(1).replace('.', ' przecinek ');
  const ddrSummary =
    ddrPct >= 45
      ? ` Ponad ${Math.round(ddrPct / 10) * 10} procent pojedziesz drogami rowerowymi.`
      : isCalmRoad(segments[0]?.roadKind ?? 'unknown')
        ? ' Trasa prowadzi spokojniejszymi ulicami.'
        : '';
  const durPhrase = durMin === 1 ? 'około jednej minuty' : `około ${durMin} minut`;
  const routeSummaryCue = ensureSentenceEnd(
    `Trasa gotowa. Masz przed sobą ${distKm} kilometra, ${durPhrase} jazdy.${ddrSummary}`,
  );

  return {
    coords,
    segments: segments.slice(0, nSeg),
    steps,
    totalDistanceM: Math.round(totalDistanceM),
    estimatedDurationSec,
    cyclewayRatio,
    pickupStation: options?.pickupStation,
    dropoffStation: options?.dropoffStation,
    poisUsed,
    routeSummaryCue,
  };
}
