/**
 * Kontekstowy generator kroków i wskazówek głosowych dla nawigacji rowerowej.
 *
 * Przekształca szczegółową trasę z lokalnego routera MVT (geometria, nazwy ulic,
 * typ infrastruktury rowerowej, topologia skrzyżowań, tory tramwajowe, mosty, tunele, POI)
 * w serię naturalnych, jednoznacznych instrukcji głosowych dla rowerzysty jadącego ze słuchawką.
 */

import { shortDistanceMeters } from '../../gtfs/geo';
import {
  cleanStationNameForSpeech,
  cleanStreetName,
  evaluateLandmarkPoi,
  formatAlongStreet,
  formatAtRoundabout,
  formatNearPark,
  formatOverRiver,
  formatRoundaboutExitOrdinal,
  formatSpokenDistance,
  formatStraightRunLength,
  formatStreetDisplay,
  formatTurnIntoStreet,
  formatTurnIntoStreetNatural,
  formatViaStreet,
  inflectStopName,
  isBareBikeSystemName,
  normalizeStreetKey,
  sanitizeSpeechText,
} from './polishGrammar';
import type {
  BikeBrunnel,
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
  NavInfraKind,
  NavMode,
  StepVoiceCues,
  WalkDestinationMeta,
} from './types';

const BIKE_AVG_SPEED_MPS = 4.1; // ~14.8 km/h z uwzględnieniem świateł
const WALK_AVG_SPEED_MPS = 1.35; // ~4.9 km/h w mieście
const TURN_MERGE_DIST_M = 28;
const WALK_TURN_MERGE_DIST_M = 18;
const CHAINED_MAX_GAP_M = 78;
const WALK_CHAINED_MAX_GAP_M = 48;
const LONG_STRAIGHT_REASSURE_M = 360;
const WALK_LONG_STRAIGHT_REASSURE_M = 210;
const POI_SEARCH_RADIUS_M = 58;
const WALK_POI_SEARCH_RADIUS_M = 30;
const GENERIC_CLOSE_RANGE_M = 15;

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
    case 'platform':
      return 'peron';
    default:
      return 'jezdnia';
  }
}

function streetsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * Wybiera najbardziej czytelny i geometrycznie poprawny punkt orientacyjny (POI) dla skrętu.
 * Dla pieszego zawęża promień, wymaga zgodnej ulicy frontowej i unika POI na innym poziomie.
 */
function findBestLandmarkForTurn(
  turnAt: BikeCoord,
  approachBearingDeg: number,
  pois: readonly BikeLandmarkPoi[],
  usedPoiKeys: Set<string>,
  isTJunction: boolean,
  options?: {
    mode?: NavMode;
    fromStreetName?: string;
    toStreetName?: string;
    stepBrunnel?: BikeBrunnel;
    allowSide?: boolean;
  },
): LandmarkAnchor | undefined {
  if (pois.length === 0) return undefined;
  // W tunelu / zejściu pod ziemię nie cytujemy obiektów z powierzchni.
  if (options?.stepBrunnel === 'tunnel') return undefined;

  const isWalk = options?.mode === 'walk';
  const allowSide = options?.allowSide ?? true;
  const maxRadiusM = isWalk ? WALK_POI_SEARCH_RADIUS_M : POI_SEARCH_RADIUS_M;
  const minAlong = isWalk ? -28 : -48;
  const maxAlong = isWalk ? 22 : 38;
  const maxAbsLat = isWalk ? 20 : 42;
  const minScore = isWalk ? 58 : 42;
  const fromKey = normalizeStreetKey(options?.fromStreetName);
  const toKey = normalizeStreetKey(options?.toStreetName);
  const hasCornerStreets = Boolean(fromKey || toKey);

  const rad = (approachBearingDeg * Math.PI) / 180;
  const fx = Math.sin(rad);
  const fy = Math.cos(rad);
  const rx = Math.cos(rad);
  const ry = -Math.sin(rad);
  const cosLat = Math.cos((turnAt[0] * Math.PI) / 180);

  let best: LandmarkAnchor | undefined;

  for (const poi of pois) {
    const scored = evaluateLandmarkPoi(poi);
    if (!scored) continue;

    // Reguła ulicy frontowej: obiekt adresowany do innej ulicy niż skrzyżowanie jest zasłonięty.
    const facingKey = normalizeStreetKey(poi.navStreet ?? poi.street);
    if (facingKey && hasCornerStreets) {
      const matchesFrom = fromKey ? streetsMatch(facingKey, fromKey) : false;
      const matchesTo = toKey ? streetsMatch(facingKey, toKey) : false;
      if (!matchesFrom && !matchesTo) continue;
    }

    const dLatM = (poi.lat - turnAt[0]) * 111320;
    const dLonM = (poi.lon - turnAt[1]) * 111320 * cosLat;
    const dist = Math.hypot(dLatM, dLonM);
    if (dist > maxRadiusM) continue;
    if (scored.requiresCloseRange && dist > GENERIC_CLOSE_RANGE_M) continue;

    const along = dLonM * fx + dLatM * fy;
    const lateral = dLonM * rx + dLatM * ry;
    const absLat = Math.abs(lateral);

    if (along < minAlong || along > maxAlong) continue;
    if (absLat > maxAbsLat) continue;

    let relation: LandmarkRelation;
    let side: LandmarkSide;
    if (isTJunction && along > 6 && along <= (isWalk ? 24 : 36) && absLat <= (isWalk ? 12 : 22)) {
      relation = 'ahead';
      side = 'ahead';
    } else if (along <= -9 && along >= (isWalk ? -28 : -45) && absLat <= (isWalk ? 18 : 30)) {
      relation = 'before';
      side = lateral >= 0 ? 'right' : 'left';
    } else if (along > -9 && along <= (isWalk ? 14 : 16) && absLat <= (isWalk ? 18 : 32)) {
      relation = 'at';
      side = lateral >= 0 ? 'right' : 'left';
    } else {
      continue;
    }

    const dedupKey = `${scored.displayName.toLowerCase()}|${scored.category}`;
    const repeatPenalty = usedPoiKeys.has(dedupKey) ? 34 : 0;
    const relationBonus = relation === 'before' ? 14 : relation === 'at' ? 10 : 8;
    const verifiedBonus = scored.verified ? 12 : 0;
    const distPenalty = dist * (isWalk ? 0.95 : 0.72) + absLat * (isWalk ? 0.5 : 0.35);
    const score = scored.salience + relationBonus + verifiedBonus - distPenalty - repeatPenalty;

    if (score < minScore) continue;

    if (!best || score > best.score) {
      best = {
        name: scored.displayName,
        spokenPhrase: scored.phraseFor(relation, side, allowSide),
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

function detectStairsDirection(
  segments: readonly BikeRouteSegment[],
  segLens: readonly number[],
  idx: number,
): 'up' | 'down' | undefined {
  const prev = segments[idx - 1];
  const cur = segments[idx];
  // Jeśli mamy rzeczywisty `layer` z MVT, spadek/wzrost warstwy mówi o kierunku najpewniej.
  if (prev?.layer != null && cur?.layer != null && prev.layer !== cur.layer) {
    return cur.layer < prev.layer ? 'down' : 'up';
  }
  let aheadM = 0;
  for (let k = idx + 1; k < segments.length && aheadM < 45; k++) {
    const seg = segments[k];
    if (seg.brunnel === 'tunnel') return 'down';
    if (seg.brunnel === 'bridge') return 'up';
    if (cur?.layer != null && seg.layer != null && seg.layer !== cur.layer) {
      return seg.layer < cur.layer ? 'down' : 'up';
    }
    aheadM += segLens[k] ?? 0;
  }
  if (prev?.brunnel === 'tunnel') return 'up';
  if (prev?.brunnel === 'bridge') return 'down';
  return undefined;
}

function infraActionPhrase(
  infra: NavInfraKind,
  mode: NavMode,
  stairsDir?: 'up' | 'down',
): string {
  if (mode === 'bike') {
    if (infra === 'steps') return 'uwaga schody, zejdź z roweru';
    if (infra === 'tunnel') return 'wjedź do tunelu';
    if (infra === 'bridge') return 'wjedź na most';
    return 'jedź dalej';
  }
  if (infra === 'steps') {
    if (stairsDir === 'down') return 'zejdź schodami';
    if (stairsDir === 'up') return 'wejdź schodami';
    return 'przejdź schodami';
  }
  if (infra === 'tunnel') return 'zejdź do przejścia podziemnego';
  if (infra === 'bridge') return 'wejdź na most';
  return 'wejdź na peron';
}

function shortenStopHintForSpeech(raw?: string | null): string {
  const cleaned = sanitizeSpeechText(raw);
  if (!cleaned) return '';
  if (cleaned.length <= 95) return cleaned;
  // Wyciągamy najkrótszy fragment przestrzenny (peron/wyspa/stanowisko/wyjście).
  const parts = cleaned
    .split(/[.;•]|\s*,\s*(?=(?:peron|stanowisko|wyspa|wyjście|wejście|słupek|obok|przy|od strony)\b)/i)
    .map((p) => p.trim())
    .filter(Boolean);
  const spatial = parts.find((p) =>
    /\b(?:peron|stanowisko|wyspa|wyjście|wejście|podziem|wiadukt|obok|przy)\b/i.test(p) && p.length <= 95,
  );
  if (spatial) return spatial;
  return cleaned.slice(0, 92).replace(/\s+\S*$/, '').trim();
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

function shortActionVerb(kind: BikeManeuverKind, seed: number, mode: NavMode = 'bike'): string {
  const isWalk = mode === 'walk';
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
      return pickVariant(
        isWalk ? ['skręć ostro w prawo', 'skręć mocno w prawo'] : ['skręć ostro w prawo', 'zawróć ciasno w prawo'],
        seed,
      );
    case 'sharpLeft':
      return pickVariant(
        isWalk ? ['skręć ostro w lewo', 'skręć mocno w lewo'] : ['skręć ostro w lewo', 'zawróć ciasno w lewo'],
        seed,
      );
    case 'forkRight':
      return pickVariant(['na rozwidleniu trzymaj się prawej', 'na rozwidleniu odbij w prawo'], seed);
    case 'forkLeft':
      return pickVariant(['na rozwidleniu trzymaj się lewej', 'na rozwidleniu odbij w lewo'], seed);
    case 'uturn':
      return isWalk ? 'zawróć' : 'zawróć w bezpiecznym miejscu';
    case 'roundabout':
      return isWalk ? 'dojdź do ronda' : 'wjedź na rondo';
    case 'enterCycleway':
      return 'wjedź na drogę rowerową';
    case 'leaveCycleway':
      return 'zjedź z drogi rowerowej';
    case 'bridge':
      return isWalk ? 'wejdź na most' : 'wjedź na most';
    case 'tunnel':
      return isWalk ? 'zejdź do przejścia podziemnego' : 'wjedź do tunelu';
    case 'steps':
      return isWalk ? 'przejdź schodami' : 'uwaga schody, zejdź z roweru';
    case 'platform':
      return 'wejdź na peron';
    case 'surfaceWarn':
      return 'przed tobą gorsza nawierzchnia';
    default:
      return isWalk ? 'idź prosto' : 'jedź prosto';
  }
}

function capitalize(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function ensureSentenceEnd(text: string): string {
  const cleaned = text
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/\s+-\s+/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/,\s*,+/g, ',')
    .replace(/,\s*([.!?])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/([.!?])\s*[,.]+/g, '$1')
    .trim();
  if (!cleaned) return '';
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function formatSummaryDistance(totalDistanceM: number): string {
  if (totalDistanceM < 950) {
    return `${Math.max(50, Math.round(totalDistanceM / 50) * 50)} metrów`;
  }
  const kmRounded = Math.round(totalDistanceM / 100) / 10;
  const whole = Math.floor(kmRounded);
  const tenths = Math.round((kmRounded - whole) * 10);
  if (tenths === 0) {
    return whole === 1 ? 'jeden kilometr' : whole <= 4 ? `${whole} kilometry` : `${whole} kilometrów`;
  }
  // Wilga czyta "1,2" jako "jeden przecinek dwa"; zapis słowny "przecinek 2" psuł przypadek.
  return `${whole},${tenths} kilometra`;
}

function formatFreeRacksPhrase(freeRacks: number): string {
  if (freeRacks === 1) return ' Jest tam jeden wolny stojak.';
  const mod10 = freeRacks % 10;
  const mod100 = freeRacks % 100;
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) {
    return ` Są tam ${freeRacks} wolne stojaki.`;
  }
  return ` Jest tam ${freeRacks} wolnych stojaków.`;
}

function immediateNextActionText(
  kind: BikeManeuverKind,
  nextStreet: string | undefined,
  seed: number,
  mode: NavMode,
): string {
  const isWalk = mode === 'walk';
  if (kind === 'bridge') {
    const bridgeLabel =
      nextStreet && /^na\s+(?:most|kładk)/i.test(nextStreet) ? nextStreet : 'na most';
    return `${isWalk ? 'wejdź' : 'wjedź'} ${bridgeLabel}`;
  }
  if (kind === 'roundabout' || kind === 'tunnel' || kind === 'steps' || kind === 'enterCycleway' || kind === 'surfaceWarn') {
    return shortActionVerb(kind, seed, mode);
  }
  const verb = shortActionVerb(kind, seed, mode);
  return `${verb}${nextStreet ? ` ${nextStreet}` : ''}`;
}

function formatChainedSuffix(
  next: ChainedManeuverHint,
  currentStreet: string | undefined,
  seed: number,
  mode: NavMode = 'bike',
): string {
  const verb = shortActionVerb(next.kind, seed + 7, mode);
  const sameStreet = Boolean(
    currentStreet &&
      next.streetName &&
      currentStreet.toLowerCase() === next.streetName.toLowerCase(),
  );
  const intoStreet = sameStreet ? undefined : formatTurnIntoStreet(next.streetName);
  const roadPhrase =
    !intoStreet && mode === 'bike' && next.roadKind === 'cycleway' ? 'na drogę rowerową' : undefined;
  const target = intoStreet ?? roadPhrase ?? '';
  const connector =
    next.gapM <= (mode === 'walk' ? 24 : 35)
      ? pickVariant(['a od razu potem', 'i natychmiast potem', 'a zaraz za rogiem'], seed)
      : pickVariant(['a kawałek dalej', 'a zaraz potem', 'a po kilkudziesięciu metrach'], seed);
  return `${connector} ${verb}${target ? ` ${target}` : ''}`;
}

function buildVisualLabels(
  step: Omit<BikeNavStep, 'visualTitle' | 'visualSubtitle' | 'cues'>,
  mode: NavMode,
  walkMeta?: WalkDestinationMeta,
): {
  visualTitle: string;
  visualSubtitle: string;
} {
  const isWalk = mode === 'walk';
  const streetDisp = formatStreetDisplay(step.streetName);
  const titleMap: Record<BikeManeuverKind, string> = {
    depart: isWalk
      ? streetDisp
        ? `Idź · ${streetDisp}`
        : 'Rusz pieszo'
      : streetDisp
        ? `Ruszaj · ${streetDisp}`
        : 'Ruszaj trasą rowerową',
    straight: streetDisp ? `Prosto ${streetDisp}` : isWalk ? 'Idź prosto' : 'Jedź prosto',
    slightLeft: streetDisp ? `Lekko w lewo, ${streetDisp}` : 'Lekko w lewo',
    left: streetDisp ? `W lewo w ${streetDisp}` : 'Skręć w lewo',
    sharpLeft: streetDisp ? `Ostro w lewo, ${streetDisp}` : 'Ostro w lewo',
    slightRight: streetDisp ? `Lekko w prawo, ${streetDisp}` : 'Lekko w prawo',
    right: streetDisp ? `W prawo w ${streetDisp}` : 'Skręć w prawo',
    sharpRight: streetDisp ? `Ostro w prawo, ${streetDisp}` : 'Ostro w prawo',
    uturn: 'Zawróć',
    roundabout: step.roundaboutExit
      ? `Rondo, ${step.roundaboutExit}. zjazd${streetDisp ? ` (${streetDisp})` : ''}`
      : isWalk
        ? 'Przejdź przy rondzie'
        : 'Przejedź przez rondo',
    forkLeft: streetDisp ? `Rozwidlenie w lewo, ${streetDisp}` : 'Rozwidlenie w lewo',
    forkRight: streetDisp ? `Rozwidlenie w prawo, ${streetDisp}` : 'Rozwidlenie w prawo',
    enterCycleway: streetDisp ? `Droga rowerowa (${streetDisp})` : 'Wjedź na drogę rowerową',
    leaveCycleway: streetDisp ? `Koniec DDR, ${streetDisp}` : 'Koniec drogi rowerowej',
    bridge: step.streetName
      ? formatStreetDisplay(step.streetName) ?? 'Most'
      : step.waterName
        ? `Most nad: ${step.waterName}`
        : isWalk
          ? 'Przejdź przez most lub kładkę'
          : 'Przejedź przez most',
    tunnel: isWalk ? 'Przejście podziemne' : 'Przejazd podziemny / tunel',
    steps: isWalk
      ? step.stairsDirection === 'up'
        ? 'Wejdź schodami'
        : step.stairsDirection === 'down'
          ? 'Zejdź schodami'
          : 'Schody'
      : 'Schody, przeprowadź rower',
    platform: 'Wejdź na peron',
    surfaceWarn: 'Odcinek nieutwardzony',
    arrive: isWalk
      ? walkMeta?.isTransitStop
        ? `Przystanek ${walkMeta.toName}`
        : walkMeta?.toName
          ? `Cel: ${walkMeta.toName}`
          : 'Cel podróży'
      : 'Cel podróży, zwrot roweru',
  };

  const parts: string[] = [];
  if (step.landmark) {
    parts.push(capitalize(step.landmark.spokenPhrase));
  }
  if (step.infraAfter) {
    parts.push(infraActionPhrase(step.infraAfter, mode, step.stairsDirection));
  }
  if (step.crossingStreetName && isWalk) {
    parts.push(`przejście przez ${formatStreetDisplay(step.crossingStreetName) ?? step.crossingStreetName}`);
  }
  if (step.tramCrossing) {
    parts.push('tory tramwajowe');
  }
  if (isWalk && step.majorCrossing) {
    parts.push('przejście przez jezdnię');
  }
  if (step.brunnel === 'bridge' && step.waterName && step.kind !== 'bridge') {
    parts.push(`most (${step.waterName})`);
  }
  if (!isWalk && step.roadKind === 'cycleway') {
    parts.push('droga rowerowa');
  } else if (!isWalk && step.dismount) {
    parts.push('przeprowadź rower');
  } else if (!isWalk && step.unpaved) {
    parts.push('nawierzchnia nieutwardzona');
  } else if (isWalk && step.roadKind === 'steps' && step.kind !== 'steps') {
    parts.push('schody');
  } else if (step.roadKind !== 'unknown') {
    parts.push(roadKindDisplayLabel(step.roadKind));
  }

  return {
    visualTitle: titleMap[step.kind],
    visualSubtitle: parts.slice(0, 3).join(' · '),
  };
}

function futureActionPhrase(kind: BikeManeuverKind, mode: NavMode): string | undefined {
  const isWalk = mode === 'walk';
  switch (kind) {
    case 'right':
      return 'skręcisz w prawo';
    case 'left':
      return 'skręcisz w lewo';
    case 'slightRight':
    case 'forkRight':
      return 'odbijesz lekko w prawo';
    case 'slightLeft':
    case 'forkLeft':
      return 'odbijesz lekko w lewo';
    case 'sharpRight':
      return 'skręcisz ostro w prawo';
    case 'sharpLeft':
      return 'skręcisz ostro w lewo';
    case 'roundabout':
      return isWalk ? 'dojdziesz do ronda' : 'wjedziesz na rondo';
    case 'bridge':
      return isWalk ? 'wejdziesz na most' : 'wjedziesz na most';
    case 'tunnel':
      return isWalk ? 'zejdziesz do przejścia podziemnego' : 'zjedziesz do tunelu';
    case 'steps':
      return isWalk ? 'dojdziesz do schodów' : 'będą schody';
    case 'platform':
      return 'wejdziesz na peron';
    default:
      return undefined;
  }
}

function buildStepCues(
  step: Omit<BikeNavStep, 'visualTitle' | 'visualSubtitle' | 'cues'>,
  mode: NavMode,
  pickup?: BikeStationMeta,
  dropoff?: BikeStationMeta,
  walkMeta?: WalkDestinationMeta,
  nextStepGapM?: number,
  prevStepGapM?: number,
  nextStepKind?: BikeManeuverKind,
  nextStepStreet?: string,
): StepVoiceCues {
  const isWalk = mode === 'walk';
  const seed = hashSeed(`${mode}:${step.kind}:${step.streetName ?? ''}:${step.landmark?.name ?? ''}`, step.index);
  const intoStreet = formatTurnIntoStreet(step.streetName);
  const compactIntoStreet = formatTurnIntoStreetNatural(step.streetName, true);
  const alongStreet = formatAlongStreet(step.streetName);
  const viaStreet = formatViaStreet(step.streetName);
  const roadAcc = isWalk
    ? step.roadKind === 'pedestrian'
      ? 'na deptak'
      : step.roadKind === 'path'
        ? 'na alejkę'
        : undefined
    : roadKindSpokenAcc(step.roadKind);
  const lm = step.landmark;
  const allowAdvance = prevStepGapM == null || prevStepGapM >= (isWalk ? 85 : 145);
  const advDist = (() => {
    if (isWalk) {
      if (prevStepGapM != null && prevStepGapM < 120) return capitalize(formatSpokenDistance(Math.max(70, prevStepGapM - 15)));
      return pickVariant(['Za sto metrów', 'Za jakieś sto metrów'], seed);
    }
    if (prevStepGapM != null && prevStepGapM < 210) {
      return capitalize(formatSpokenDistance(Math.max(130, prevStepGapM - 25)));
    }
    return pickVariant(['Za dwieście metrów', 'Za jakieś dwieście metrów'], seed);
  })();
  const appDist = isWalk
    ? pickVariant(['Za trzydzieści metrów', 'Za chwilę'], seed + 3)
    : pickVariant(['Za pięćdziesiąt metrów', 'Za chwilę'], seed + 3);
  const reassureThresholdM = isWalk ? WALK_LONG_STRAIGHT_REASSURE_M : LONG_STRAIGHT_REASSURE_M;

  // 1. Start trasy (rower ze stacji albo orientacja początkowa dla pieszego).
  if (step.kind === 'depart') {
    const nextAction = nextStepKind ? futureActionPhrase(nextStepKind, mode) : undefined;
    const nextStreet = formatTurnIntoStreetNatural(nextStepStreet, true);
    if (isWalk) {
      const pathPhrase = viaStreet ?? alongStreet ?? '';
      const lmCue = lm ? `, ${lm.spokenPhrase}` : '';
      const walkToName = sanitizeSpeechText(walkMeta?.toName);
      const targetLine = walkMeta?.nextTransitLine && walkToName
        ? ` Idziesz na przystanek ${walkToName}, linia ${sanitizeSpeechText(walkMeta.nextTransitLine)}.`
        : walkMeta?.isTransitStop && walkToName
          ? ` Idziesz na przystanek ${walkToName}.`
          : '';
      const closeTurn =
        nextStepGapM != null && nextStepGapM <= 38 && nextStepKind && nextStepKind !== 'arrive'
          ? ` Zaraz po starcie ${immediateNextActionText(nextStepKind, nextStreet, seed, mode)}.`
          : nextStepGapM != null && nextStepGapM > 38 && nextAction
            ? ` ${capitalize(formatSpokenDistance(nextStepGapM))} ${nextAction}.`
            : '';
      const departBase = pathPhrase
        ? pickVariant(
            [`Rusz prosto ${pathPhrase}${lmCue}.`, `Idź prosto ${pathPhrase}${lmCue}.`],
            seed,
          )
        : lm
          ? `Rusz pieszo, ${lm.spokenPhrase}.`
          : 'Rusz prosto chodnikiem.';
      return {
        approach: ensureSentenceEnd(`${departBase}${targetLine}${closeTurn}`),
      };
    }

    const cleanStart = isBareBikeSystemName(pickup?.name)
      ? undefined
      : cleanStationNameForSpeech(pickup?.name);
    const startStation = cleanStart ? `Ruszamy ze stacji ${cleanStart}.` : 'Ruszamy.';
    const pathPhrase = viaStreet ?? alongStreet ?? '';
    const infra =
      step.roadKind === 'cycleway' && !pathPhrase
        ? 'drogą rowerową'
        : step.roadKind === 'living_street' && !pathPhrase
          ? 'spokojną ulicą'
          : '';
    const departurePath = [pathPhrase, infra].filter(Boolean).join(' ');
    const immediateStartTurn =
      nextStepGapM != null && nextStepGapM <= 55 && nextStepKind && nextStepKind !== 'arrive';
    const departure = step.roadKind === 'pedestrian'
      ? 'To odcinek pieszy, jedź spokojnie i uważaj na przechodniów.'
      : immediateStartTurn
        ? `Zaraz po starcie ${immediateNextActionText(nextStepKind, nextStreet, seed, mode)}.`
        : `Jedź prosto${departurePath ? ` ${departurePath}` : ''}.`;
    const firstTurnHint =
      !immediateStartTurn && nextStepGapM != null && nextStepGapM > 55 && nextAction
        ? ` ${capitalize(formatSpokenDistance(nextStepGapM))} ${nextAction}.`
        : '';
    return {
      approach: ensureSentenceEnd(`${startStation} ${departure}${firstTurnHint}`),
    };
  }

  // 2. Meta (przystanek / cel pieszy albo stacja zwrotu roweru).
  if (step.kind === 'arrive') {
    if (isWalk) {
      const destName = sanitizeSpeechText(walkMeta?.toName) || 'cel podróży';
      const shortHint = shortenStopHintForSpeech(walkMeta?.stopHint);
      const hintClause = shortHint ? ` ${ensureSentenceEnd(shortHint)}` : '';
      const entranceClause = walkMeta?.entranceNum
        ? ` Wejdź do metra wejściem numer ${sanitizeSpeechText(walkMeta.entranceNum)}${walkMeta.entranceWheelchair ? ', jest tam winda' : ''}.`
        : '';
      // Nie dublujemy losowego POI, gdy mamy precyzyjną wskazówkę słupka lub numer wejścia metra.
      const lmClause = !hintClause && !entranceClause && lm ? ` ${capitalize(lm.spokenPhrase)}.` : '';
      if (walkMeta?.isTransitStop) {
        const cleanDir = sanitizeSpeechText(walkMeta.nextTransitDirection);
        const dirGen = cleanDir ? inflectStopName(cleanDir, 'gen') : undefined;
        const dirClause = !cleanDir
          ? ''
          : dirGen && dirGen !== cleanDir
            ? ` w stronę ${dirGen}`
            : `, kierunek ${cleanDir}`;
        const lineInfo = walkMeta.nextTransitLine
          ? ` Stąd odjeżdża linia ${sanitizeSpeechText(walkMeta.nextTransitLine)}${dirClause}.`
          : '';
        return {
          advance: allowAdvance
            ? ensureSentenceEnd(`Za sto metrów będziesz na przystanku ${destName}.${lineInfo}`)
            : undefined,
          approach: ensureSentenceEnd(`Za trzydzieści metrów przystanek ${destName}.${entranceClause}${hintClause}${lmClause}`),
          now: ensureSentenceEnd(`Jesteś na przystanku ${destName}.${entranceClause}${lineInfo}${hintClause}`),
        };
      }
      const destGen = inflectStopName(destName, 'gen');
      const advanceDest = destGen !== destName
        ? `Za sto metrów dojdziesz do ${destGen}.`
        : `Za sto metrów dojdziesz do celu, ${destName}.`;
      return {
        advance: allowAdvance
          ? ensureSentenceEnd(advanceDest)
          : undefined,
        approach: ensureSentenceEnd(`Już prawie na miejscu, jeszcze trzydzieści metrów.${lmClause}`),
        now: ensureSentenceEnd(`Jesteś na miejscu, to już ${destName}.`),
      };
    }

    const lmClause = lm ? ` ${capitalize(lm.spokenPhrase)}.` : '';
    const cleanDropoff = isBareBikeSystemName(dropoff?.name)
      ? undefined
      : cleanStationNameForSpeech(dropoff?.name);
    const dropoffTail = cleanDropoff ? ` ${cleanDropoff}` : '';
    const racksInfo =
      dropoff?.freeRacks != null && dropoff.freeRacks > 0
        ? formatFreeRacksPhrase(dropoff.freeRacks)
        : dropoff?.rackLocks === false
          ? ' Rower możesz zostawić w strefie zwrotu.'
          : '';
    const transitInfo = dropoff?.nextTransitLine
      ? ` Po oddaniu roweru podejdź na przystanek linii ${sanitizeSpeechText(dropoff.nextTransitLine)}.`
      : '';
    return {
      advance: allowAdvance
        ? ensureSentenceEnd(`Za dwieście metrów dojeżdżasz do stacji zwrotu${dropoffTail}.${racksInfo}`)
        : undefined,
      approach: ensureSentenceEnd(`Za pięćdziesiąt metrów stacja zwrotu${dropoffTail}.${lmClause} Możesz już zwalniać.`),
      now: ensureSentenceEnd(`Jesteś przy stacji${cleanDropoff ? ` ${cleanDropoff}` : ' zwrotu'}. Zablokuj rower i sprawdź w aplikacji, czy przejazd się zakończył.${transitInfo}`),
    };
  }

  // 3. Rondo z dokładnym numerem zjazdu i intuicyjnym kierunkiem.
  if (step.kind === 'roundabout') {
    const exitOrd = step.roundaboutExit == null ? '' : ` ${formatRoundaboutExitOrdinal(step.roundaboutExit)}`;
    const atRondo = formatAtRoundabout(step.fromStreetName) ?? 'na rondzie';
    const dirWord =
      step.roundaboutDirection === 'straight'
        ? 'prosto'
        : step.roundaboutDirection === 'left'
          ? 'w lewo'
          : step.roundaboutDirection === 'right'
            ? 'w prawo'
            : step.roundaboutDirection === 'uturn'
              ? 'z powrotem'
              : '';
    const dirHint = dirWord ? `, czyli ${dirWord}` : '';
    const streetTail = intoStreet && !/^na rondo\b/i.test(intoStreet) ? ` ${intoStreet}` : '';
    const ddrTail = !isWalk && step.roadKind === 'cycleway' ? ' na drogę rowerową' : '';
    const lmTail = lm ? `, ${lm.spokenPhrase}` : '';
    const tramWarn = step.tramCrossing ? ' Uważaj na tory tramwajowe.' : '';

    if (isWalk) {
      const walkDir = dirWord ? ` ${dirWord}` : '';
      const walkContinue = walkDir || streetTail ? `idź${walkDir}${streetTail}` : 'idź dalej trasą';
      return {
        advance: allowAdvance
          ? ensureSentenceEnd(`${advDist} dojdziesz do ronda. Obejdź je i ${walkContinue}.${tramWarn}`)
          : undefined,
        approach: ensureSentenceEnd(`Przed tobą rondo. Trzymaj się przejść dla pieszych i ${walkContinue}${lmTail}.${tramWarn}`),
        now: ensureSentenceEnd(`Przy rondzie ${walkContinue}.`),
        reassurance:
          step.segmentLengthM >= reassureThresholdM && (viaStreet ?? alongStreet)
            ? ensureSentenceEnd(`Dobrze idziesz. Teraz ${formatStraightRunLength(step.segmentLengthM)} prosto ${viaStreet ?? alongStreet}.`)
            : undefined,
      };
    }

    const hasExitDetail = Boolean(exitOrd || streetTail || dirHint);
    const bikeExitPhrase = hasExitDetail
      ? `zjedź${exitOrd}${dirHint}${streetTail}${ddrTail}`
      : 'zjedź z ronda dalej trasą';
    const bikeAdvancePhrase = hasExitDetail
      ? `zjedź${exitOrd}${streetTail}${dirHint}`
      : 'pojedziesz dalej wyznaczonym zjazdem';
    const bikeNowPhrase = exitOrd || streetTail
      ? `zjedź${exitOrd}${streetTail}`
      : 'zjedź z ronda dalej trasą';

    const advance = allowAdvance
      ? ensureSentenceEnd(
          pickVariant(
            [
              `${advDist} ${atRondo} ${bikeAdvancePhrase}.${tramWarn}`,
              `Zbliżasz się do ronda. ${capitalize(atRondo)} ${bikeAdvancePhrase}.${tramWarn}`,
            ],
            seed,
          ),
        )
      : undefined;
    const approach = ensureSentenceEnd(
      `${appDist} ${atRondo} ${bikeExitPhrase}${lmTail}.${tramWarn}`,
    );
    const now = ensureSentenceEnd(
      `Wjedź na rondo i ${bikeNowPhrase}.`,
    );
    const reassurance =
      step.segmentLengthM >= reassureThresholdM && (viaStreet ?? alongStreet)
        ? ensureSentenceEnd(`Dobrze jedziesz. Teraz ${formatStraightRunLength(step.segmentLengthM)} prosto ${viaStreet ?? alongStreet}.`)
        : undefined;
    return { advance, approach, now, reassurance };
  }

  const chainedSuffix = step.chainedNext ? `, ${formatChainedSuffix(step.chainedNext, step.streetName, seed, mode)}` : '';

  // 4. Most / kładka nad rzeką.
  if (step.kind === 'bridge') {
    const overRiver = formatOverRiver(step.waterName);
    const bridgeLabel = intoStreet && /^na\s+(?:most|kładk)/i.test(intoStreet) ? intoStreet : 'na most';
    const tail = overRiver ? ` ${overRiver}` : '';
    const ddr = !isWalk && step.roadKind === 'cycleway' ? ' drogą rowerową' : '';
    if (isWalk) {
      return {
        advance: allowAdvance
          ? ensureSentenceEnd(`Za sto metrów wejdziesz ${bridgeLabel}${tail}${chainedSuffix}.`)
          : undefined,
        approach: ensureSentenceEnd(`Przed tobą wejście ${bridgeLabel}${tail}${chainedSuffix}.`),
        now: ensureSentenceEnd(`Wejdź ${bridgeLabel}.`),
      };
    }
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
    if (isWalk) {
      return {
        advance: allowAdvance
          ? ensureSentenceEnd(`Za sto metrów zejście do przejścia podziemnego${chainedSuffix}.`)
          : undefined,
        approach: ensureSentenceEnd(`Za trzydzieści metrów zejdź do przejścia podziemnego${chainedSuffix}.`),
        now: ensureSentenceEnd('Zejdź teraz do przejścia podziemnego.'),
      };
    }
    return {
      advance: allowAdvance
        ? ensureSentenceEnd('Za sto pięćdziesiąt metrów zjazd do przejścia podziemnego. Zwolnij przed wjazdem.')
        : undefined,
      approach: ensureSentenceEnd('Za pięćdziesiąt metrów wjedź w tunel rowerowy. Uważaj na pieszych w środku.'),
      now: ensureSentenceEnd('Zjedź teraz do tunelu.'),
    };
  }

  // 6. Schody (z kierunkiem góra/dół i łączeniem z kolejnym manewrem).
  if (step.kind === 'steps') {
    if (isWalk) {
      const action =
        step.stairsDirection === 'down'
          ? 'zejdź schodami'
          : step.stairsDirection === 'up'
            ? 'wejdź schodami'
            : 'przejdź nimi prosto';
      const nowText =
        step.stairsDirection === 'down'
          ? 'Tutaj zejdź schodami.'
          : step.stairsDirection === 'up'
            ? 'Tutaj wejdź schodami.'
            : 'Tutaj przejdź schodami.';
      return {
        advance: allowAdvance
          ? ensureSentenceEnd(`Za osiemdziesiąt metrów przed tobą schody${chainedSuffix}.`)
          : undefined,
        approach: ensureSentenceEnd(`Przed tobą schody. ${capitalize(action)}${chainedSuffix}.`),
        now: ensureSentenceEnd(nowText),
      };
    }
    return {
      advance: allowAdvance
        ? ensureSentenceEnd('Uwaga, za sto pięćdziesiąt metrów schody. Trzeba będzie zejść z roweru.')
        : undefined,
      approach: ensureSentenceEnd('Za pięćdziesiąt metrów schody. Zejdź i przeprowadź rower.'),
      now: ensureSentenceEnd('Tutaj zejdź z roweru.'),
    };
  }

  // 6b. Peron (tylko pieszo).
  if (step.kind === 'platform') {
    return {
      advance: allowAdvance
        ? ensureSentenceEnd(`Za osiemdziesiąt metrów wejście na peron${chainedSuffix}.`)
        : undefined,
      approach: ensureSentenceEnd(`Przed tobą wejście na peron${chainedSuffix}.`),
      now: ensureSentenceEnd('Wejdź na peron.'),
    };
  }

  // 7. Zmiana infrastruktury (tylko rower: wjazd/zjazd z DDR, gorsza nawierzchnia).
  if (step.kind === 'enterCycleway') {
    const along = viaStreet ?? alongStreet;
    return {
      approach: ensureSentenceEnd(`Za pięćdziesiąt metrów wjedź na drogę rowerową${along ? ` ${along}` : ''}.`),
      now: ensureSentenceEnd('Wjedź na ścieżkę rowerową.'),
    };
  }

  if (step.kind === 'leaveCycleway') {
    const into = intoStreet ? ` ${intoStreet}` : ' na jezdnię';
    const approachTail = intoStreet ? `skieruj się ${intoStreet}` : 'zjedź na jezdnię';
    return {
      advance: allowAdvance
        ? ensureSentenceEnd(`Za sto pięćdziesiąt metrów kończy się droga rowerowa. Włączysz się ostrożnie${into}.`)
        : undefined,
      approach: ensureSentenceEnd(`Koniec drogi rowerowej za pięćdziesiąt metrów. Spójrz za siebie i ${approachTail}.`),
    };
  }

  if (step.kind === 'surfaceWarn') {
    return {
      approach: ensureSentenceEnd('Uwaga, przed tobą kostka albo gorsza nawierzchnia. Zwolnij i trzymaj pewnie kierownicę.'),
    };
  }

  // 8. Główne skręty (lewo, prawo, lekko, ostro, rozwidlenie Y, zawrót).
  const verb = shortActionVerb(step.kind, seed, mode);
  const tPrefix = step.isTJunction ? 'na końcu ulicy ' : '';
  const targetStreetFull = intoStreet ?? '';
  const targetStreetChoice = pickVariant([targetStreetFull, compactIntoStreet ?? targetStreetFull], seed + 5);
  const targetInfra =
    !isWalk && step.roadKind === 'cycleway' && step.prevRoadKind !== 'cycleway'
      ? 'na drogę rowerową'
      : !targetStreetFull
        ? roadAcc ?? ''
        : '';

  const streetAndInfra = [targetStreetChoice, targetInfra].filter(Boolean).join(' ');
  const tramWarn = step.tramCrossing
    ? isWalk
      ? ' Przejdź ostrożnie przez tory tramwajowe.'
      : ' Uważaj na tory tramwajowe.'
    : '';
  const crossingStreetPhrase = isWalk && step.crossingStreetName
    ? formatAlongStreet(step.crossingStreetName)?.replace(/^(?:wzdłuż|przez|obok)\s+/i, 'przez ')
    : undefined;
  const crossingHint = isWalk && step.majorCrossing && !step.tramCrossing
    ? crossingStreetPhrase
      ? ` Przejdź ${crossingStreetPhrase} na pasach.`
      : ' Przejdź przez jezdnię na pasach.'
    : '';
  const infraTail = step.infraAfter
    ? ` i ${infraActionPhrase(step.infraAfter, mode, step.stairsDirection)}`
    : '';
  const chained = step.chainedNext ? `, ${formatChainedSuffix(step.chainedNext, step.streetName, seed, mode)}` : '';
  const reachVerb = isWalk ? 'dojdź' : 'dojedź';

  const isStandardTurn =
    step.kind === 'left' ||
    step.kind === 'right' ||
    step.kind === 'slightLeft' ||
    step.kind === 'slightRight' ||
    step.kind === 'sharpLeft' ||
    step.kind === 'sharpRight';
  // Wczesna zapowiedź kontekstowa (advance).
  let advanceText: string | undefined;
  if (allowAdvance && (step.segmentLengthM >= (isWalk ? 25 : 40) || step.chainedNext || step.infraAfter || lm || step.tramCrossing)) {
    if (lm && lm.relation === 'before') {
      advanceText = pickVariant(
        [
          `${advDist}, zaraz ${lm.spokenPhrase}, ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
          `${advDist} ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}, tuż ${lm.spokenPhrase}${chained}.${tramWarn}${crossingHint}`,
          isStandardTurn
            ? `Przed tobą skręt, ${advDist.toLowerCase()} ${lm.spokenPhrase} ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}`
            : `${advDist}, ${lm.spokenPhrase}, ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}`,
        ],
        seed,
      );
    } else if (lm && lm.relation === 'ahead') {
      advanceText = pickVariant(
        [
          `${advDist} ${reachVerb} ${lm.spokenPhrase} i tam ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
          `${isWalk ? 'Idź' : 'Jedź'} prosto ${lm.spokenPhrase}, a na końcu ulicy ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}`,
        ],
        seed,
      );
    } else if (lm && lm.relation === 'at') {
      advanceText = pickVariant(
        [
          `${advDist}, ${lm.spokenPhrase}, ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
          `${advDist} ${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}, ${lm.spokenPhrase}${chained}.${tramWarn}${crossingHint}`,
        ],
        seed,
      );
    } else {
      advanceText = pickVariant(
        [
          `${advDist} ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
          isStandardTurn
            ? `${advDist} przygotuj się do skrętu, ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}`
            : `${advDist} przygotuj się, ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}`,
        ],
        seed,
      );
    }
  }

  // Główna zapowiedź przygotowawcza (approach).
  const nearStartLead =
    step.index === 1 && prevStepGapM != null && prevStepGapM < (isWalk ? 24 : 35)
      ? 'Zaraz po starcie'
      : prevStepGapM != null && prevStepGapM < (isWalk ? 28 : 38)
        ? 'Zaraz potem'
        : undefined;
  const approachStreet = compactIntoStreet ?? targetStreetFull;
  let approachText: string;
  if (lm && lm.relation === 'before') {
    approachText = pickVariant(
      [
        `Zaraz ${lm.spokenPhrase} ${verb}${approachStreet ? ` ${approachStreet}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
        `${nearStartLead ?? appDist} ${verb}${approachStreet ? ` ${approachStreet}` : ''}${infraTail}, tuż ${lm.spokenPhrase}${chained}.${tramWarn}${crossingHint}`,
      ],
      seed + 1,
    );
  } else if (lm && lm.relation === 'ahead') {
    approachText = `${capitalize(reachVerb)} ${lm.spokenPhrase} i ${verb}${approachStreet ? ` ${approachStreet}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`;
  } else if (lm && lm.relation === 'at') {
    approachText = pickVariant(
      [
        `${capitalize(lm.spokenPhrase)} ${verb}${approachStreet ? ` ${approachStreet}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
        `${nearStartLead ?? appDist} ${verb}${approachStreet ? ` ${approachStreet}` : ''}${infraTail}, ${lm.spokenPhrase}${chained}.${tramWarn}${crossingHint}`,
      ],
      seed + 1,
    );
  } else {
    approachText = pickVariant(
      [
        `${nearStartLead ?? appDist} ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
        `${nearStartLead ?? 'Za chwilę'} ${tPrefix}${verb}${streetAndInfra ? ` ${streetAndInfra}` : ''}${infraTail}${chained}.${tramWarn}${crossingHint}`,
      ],
      seed + 1,
    );
  }

  // Komenda natychmiastowa (now): idzie z Phrase Bank w < 5 ms.
  const nowText = (() => {
    switch (step.kind) {
      case 'right':
        return !isWalk && step.roadKind === 'cycleway' && step.prevRoadKind !== 'cycleway'
          ? 'Teraz w prawo na drogę rowerową.'
          : 'Teraz w prawo.';
      case 'left':
        return !isWalk && step.roadKind === 'cycleway' && step.prevRoadKind !== 'cycleway'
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
        return isWalk ? 'Idź prosto.' : 'Jedź prosto.';
    }
  })();

  // Spokojne potwierdzenie na długich prostych.
  let reassuranceText: string | undefined;
  if (step.segmentLengthM >= reassureThresholdM) {
    const runLen = formatStraightRunLength(step.segmentLengthM);
    const infra = isWalk
      ? step.roadKind === 'pedestrian'
        ? 'deptakiem'
        : step.roadKind === 'path'
          ? 'alejką'
          : ''
      : step.roadKind === 'cycleway'
        ? 'drogą rowerową'
        : step.roadKind === 'living_street'
          ? 'spokojną ulicą'
          : '';
    // Unikamy zderzenia dwóch narzędników (np. "spokojną ulicą ulicą Szewską" albo "drogą rowerową ulicą Oławską").
    let infraAndStreet = '';
    if (infra && step.roadKind === 'living_street' && viaStreet?.startsWith('ulicą ')) {
      infraAndStreet = ` spokojną ${viaStreet}`;
    } else if (infra && alongStreet) {
      infraAndStreet = ` ${infra} ${alongStreet}`;
    } else {
      const streetWay = pickVariant([viaStreet, alongStreet].filter(Boolean) as string[], seed + 4);
      infraAndStreet = [infra, streetWay].filter(Boolean).length > 0
        ? ` ${[infra, streetWay].filter(Boolean).join(' ')}`
        : '';
    }
    const parkPhrase = formatNearPark(step.parkName);
    const parkHint = parkPhrase ? `, ${parkPhrase}` : '';
    const moveVerb = isWalk ? 'Idź' : 'Jedź';
    const goodPhrase = isWalk ? 'Dobrze idziesz.' : 'Dobrze jedziesz.';
    reassuranceText = ensureSentenceEnd(
      pickVariant(
        [
          `${goodPhrase} Teraz ${runLen} prosto${infraAndStreet}${parkHint}.`,
          `Świetnie, przed tobą prosty odcinek, ${runLen}${infraAndStreet}${parkHint}.`,
          `${moveVerb} teraz prosto, ${runLen}${infraAndStreet}.`,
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
 * Główna funkcja budująca kompletny, kontekstowy plan nawigacji (rowerowej albo pieszej)
 * wraz ze wskazówkami dla Wilgi (głos Marta).
 */
export function buildBikeNavigationPlan(
  route: BikeDetailedRoute,
  options?: {
    mode?: NavMode;
    pickupStation?: BikeStationMeta;
    dropoffStation?: BikeStationMeta;
    walkMeta?: WalkDestinationMeta;
    extraPois?: BikeLandmarkPoi[];
  },
): BikeNavigationPlan {
  const mode: NavMode = options?.mode ?? 'bike';
  const isWalk = mode === 'walk';
  const turnMergeDistM = isWalk ? WALK_TURN_MERGE_DIST_M : TURN_MERGE_DIST_M;
  const chainedMaxGapM = isWalk ? WALK_CHAINED_MAX_GAP_M : CHAINED_MAX_GAP_M;
  const reassureThresholdM = isWalk ? WALK_LONG_STRAIGHT_REASSURE_M : LONG_STRAIGHT_REASSURE_M;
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
  const allPois: BikeLandmarkPoi[] = [
    ...route.pois.map((p) => (p.source ? p : { ...p, source: 'mvt' as const })),
    ...(options?.extraPois ?? []),
  ];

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
    infraAfter?: NavInfraKind;
    stairsDirection?: 'up' | 'down';
    crossingStreetName?: string;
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

    // Ostatnie metry należą wyłącznie do komunikatu dotarcia do celu.
    if (remain < (isWalk ? 16 : 25)) break;

    // A) Wykrywanie prawdziwego ronda (tylko dla roweru albo gdy ulica nosi nazwę "Rondo...").
    const namedRoundabout = (name?: string) => Boolean(name && /\brondo\b/i.test(name));
    if ((!isWalk && segAfter.roundabout || namedRoundabout(smoothNames[idx])) && !segBefore.roundabout) {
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

    // C) Wydarzenia infrastrukturalne (wykrywane osobno, żeby łączyć się ze skrętem).
    const prevEv = rawEvents[rawEvents.length - 1];
    const infraCooldown = prevEv && along - prevEv.alongM < (isWalk ? 45 : 75);
    const isStepStart = isWalk
      ? segAfter.roadKind === 'steps' && segBefore.roadKind !== 'steps'
      : segAfter.dismount && !segBefore.dismount;
    let detectedInfra: NavInfraKind | undefined;
    let detectedStairsDir: 'up' | 'down' | undefined;
    if (isStepStart && !(infraCooldown && (prevEv.kind === 'steps' || prevEv.infraAfter === 'steps'))) {
      detectedInfra = 'steps';
      if (isWalk) detectedStairsDir = detectStairsDirection(segments, segLens, idx);
    } else if (segAfter.brunnel === 'bridge' && segBefore.brunnel !== 'bridge' && !(infraCooldown && (prevEv.kind === 'bridge' || prevEv.infraAfter === 'bridge'))) {
      let bridgeLen = 0;
      for (let k = idx; k < nSeg && segments[k].brunnel === 'bridge'; k++) bridgeLen += segLens[k];
      if (bridgeLen >= (isWalk ? 24 : 35)) detectedInfra = 'bridge';
    } else if (segAfter.brunnel === 'tunnel' && segBefore.brunnel !== 'tunnel' && !(infraCooldown && (prevEv.kind === 'tunnel' || prevEv.infraAfter === 'tunnel'))) {
      detectedInfra = 'tunnel';
    } else if (isWalk && segAfter.roadKind === 'platform' && segBefore.roadKind !== 'platform' && !(infraCooldown && (prevEv.kind === 'platform' || prevEv.infraAfter === 'platform'))) {
      detectedInfra = 'platform';
    }

    if (kind === 'straight') {
      if (detectedInfra) {
        kind = detectedInfra;
      } else if (!isWalk && isCyclewayLike(segAfter.roadKind) && isMajorRoad(segBefore.roadKind)) {
        let ddrLen = 0;
        for (let k = idx; k < nSeg && segments[k].roadKind === 'cycleway'; k++) ddrLen += segLens[k];
        if (ddrLen >= 110) kind = 'enterCycleway';
      } else if (!isWalk && isMajorRoad(segAfter.roadKind) && isCyclewayLike(segBefore.roadKind)) {
        let majorLen = 0;
        for (let k = idx; k < nSeg && isMajorRoad(segments[k].roadKind); k++) majorLen += segLens[k];
        if (majorLen >= 90) kind = 'leaveCycleway';
      } else if (!isWalk && segAfter.unpaved && !segBefore.unpaved) {
        let unpavedLen = 0;
        for (let k = idx; k < nSeg && segments[k].unpaved; k++) unpavedLen += segLens[k];
        if (unpavedLen >= 80) kind = 'surfaceWarn';
      }
    }

    if (kind !== 'straight') {
      const prev = rawEvents[rawEvents.length - 1];
      const infraAfterForTurn = kind !== detectedInfra ? detectedInfra : undefined;
      // Nazwa przecinanej ulicy przy przejściu dla pieszych.
      const crossingStreetName =
        isWalk && (segAfter.roadKind === 'crossing' || segBefore.majorCrossing)
          ? cleanStreetName(
              segAfter.roadKind === 'crossing'
                ? smoothNames[idx] ?? (isStreetChange ? nameAfter : undefined)
                : isStreetChange
                  ? nameAfter
                  : undefined,
            )
          : undefined;
      // Scalamy blisko położone wierzchołki tego samego zakrętu (np. rozbite skrzyżowanie albo przejście).
      const isTurnKind = (k: BikeManeuverKind) =>
        k === 'left' ||
        k === 'right' ||
        k === 'slightLeft' ||
        k === 'slightRight' ||
        k === 'sharpLeft' ||
        k === 'sharpRight' ||
        k === 'forkLeft' ||
        k === 'forkRight';

      if (prev && prev.kind !== 'depart' && along - prev.alongM < turnMergeDistM && isTurnKind(prev.kind) && isTurnKind(kind)) {
        const netBefore = windowBearingBefore(coords, cum, prev.coordIndex);
        const netAfter = bAfter;
        const netDelta = turnDeltaDeg(netBefore, netAfter);
        const mergedKind = classifyTurnAngle(netDelta, segments[Math.max(0, prev.coordIndex - 1)], isStreetChange);
        if (mergedKind === 'straight') {
          rawEvents.pop();
        } else {
          prev.kind = mergedKind;
          prev.angleDeg = Math.round(netDelta);
          prev.streetName = nameAfter ?? prev.streetName;
          prev.roadKind = segAfter.roadKind;
          if (!prev.infraAfter && infraAfterForTurn) {
            prev.infraAfter = infraAfterForTurn;
            prev.stairsDirection = detectedStairsDir;
          }
          if (!prev.crossingStreetName && crossingStreetName) {
            prev.crossingStreetName = crossingStreetName;
          }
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
          infraAfter: infraAfterForTurn,
          stairsDirection: detectedStairsDir,
          crossingStreetName,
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
    if (ev.kind === 'depart' && isWalk && coords.length >= 2) {
      const startBearing = windowBearingAfter(coords, cum, 0);
      // Na starcie bez kursu kompasu nie zgadujemy „po lewej / po prawej”.
      landmark = findBestLandmarkForTurn(at, startBearing, allPois, usedPoiKeys, false, {
        mode,
        fromStreetName: ev.streetName,
        toStreetName: ev.streetName,
        stepBrunnel: ev.brunnel,
        allowSide: false,
      });
      if (landmark) {
        usedPoiKeys.add(`${landmark.name.toLowerCase()}|${landmark.category}`);
        poisUsed.push(landmark);
      }
    } else if (ev.kind !== 'depart' && ev.kind !== 'enterCycleway' && ev.kind !== 'surfaceWarn') {
      const approachBearing =
        ev.coordIndex > 0 ? windowBearingBefore(coords, cum, ev.coordIndex) : 0;
      landmark = findBestLandmarkForTurn(at, approachBearing, allPois, usedPoiKeys, ev.isTJunction, {
        mode,
        fromStreetName: ev.fromStreetName,
        toStreetName: ev.streetName,
        stepBrunnel: ev.brunnel,
        allowSide: true,
      });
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
      segmentLengthM >= reassureThresholdM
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
        nextEv.kind === 'forkRight' ||
        (isWalk &&
          (nextEv.kind === 'steps' ||
            nextEv.kind === 'tunnel' ||
            nextEv.kind === 'bridge' ||
            nextEv.kind === 'platform')));
    if (
      ev.kind !== 'depart' &&
      ev.kind !== 'arrive' &&
      chainableNext &&
      segmentLengthM >= (isWalk ? 12 : 16) &&
      segmentLengthM <= chainedMaxGapM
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
      infraAfter: ev.infraAfter,
      stairsDirection: ev.stairsDirection,
      crossingStreetName: ev.crossingStreetName,
      tramCrossing: ev.tramCrossing,
      majorCrossing: ev.majorCrossing,
      unpaved: ev.unpaved,
      dismount: ev.dismount,
      isTJunction: ev.isTJunction,
      chainedNext,
    };

    const { visualTitle, visualSubtitle } = buildVisualLabels(partial, mode, options?.walkMeta);
    const cues = buildStepCues(
      partial,
      mode,
      options?.pickupStation,
      options?.dropoffStation,
      options?.walkMeta,
      segmentLengthM,
      prevStepGapM,
      nextEv?.kind,
      nextEv?.streetName,
    );

    steps.push({
      ...partial,
      visualTitle,
      visualSubtitle,
      cues,
    });
  }

  const avgSpeed = isWalk ? WALK_AVG_SPEED_MPS : BIKE_AVG_SPEED_MPS;
  const estimatedDurationSec = Math.max(60, Math.round(totalDistanceM / avgSpeed));
  const durMin = Math.max(1, Math.round(estimatedDurationSec / 60));
  const durPhrase = durMin === 1 ? 'około jednej minuty' : `około ${durMin} minut`;
  let routeSummaryCue: string;
  const distPhrase = formatSummaryDistance(totalDistanceM);
  if (isWalk) {
    const walkToName = sanitizeSpeechText(options?.walkMeta?.toName);
    const destTail = options?.walkMeta?.isTransitStop && options.walkMeta.nextTransitLine && walkToName
      ? ` Dojdziesz na przystanek ${walkToName} na linię ${sanitizeSpeechText(options.walkMeta.nextTransitLine)}.`
      : '';
    routeSummaryCue = ensureSentenceEnd(
      `Trasa piesza gotowa, ${distPhrase}, ${durPhrase} marszu.${destTail}`,
    );
  } else {
    const ddrPct = Math.round(cyclewayRatio * 100);
    const ddrSummary =
      ddrPct >= 95
        ? ' Prawie cała trasa po drogach rowerowych.'
        : ddrPct >= 45
          ? ` Ponad ${Math.min(90, Math.round(ddrPct / 10) * 10)} procent po drogach rowerowych.`
          : isCalmRoad(segments[0]?.roadKind ?? 'unknown')
            ? ' Trasa prowadzi spokojniejszymi ulicami.'
            : '';
    routeSummaryCue = ensureSentenceEnd(
      `Trasa gotowa, ${distPhrase}, ${durPhrase} jazdy.${ddrSummary}`,
    );
  }

  return {
    mode,
    coords,
    segments: segments.slice(0, nSeg),
    steps,
    totalDistanceM: Math.round(totalDistanceM),
    estimatedDurationSec,
    cyclewayRatio,
    pickupStation: options?.pickupStation,
    dropoffStation: options?.dropoffStation,
    walkMeta: options?.walkMeta,
    poisUsed,
    routeSummaryCue,
  };
}

export function buildWalkNavigationPlan(
  route: BikeDetailedRoute,
  options: {
    walkMeta: WalkDestinationMeta;
    extraPois?: BikeLandmarkPoi[];
  },
): BikeNavigationPlan {
  return buildBikeNavigationPlan(route, {
    mode: 'walk',
    walkMeta: options.walkMeta,
    extraPois: options.extraPois,
  });
}
