import type { Strings } from '../i18n';
import type { Leg, MetroEntranceRef } from '../types/models';

const POZNAN_PST_STATIONS_RE =
  /^(?:os\.\s*sobieskiego|szymanowskiego|kurpi[nń]skiego|lechicka|al(?:eje|\.)\s*solidarno[sś]ci|s[łl]owia[nń]ska|most\s+teatralny|rondo\s+kaponiera|dworzec\s+zachodni|pozna[nń]\s+g[łl][oó]wny)\b/i;

const RAIL_PLATFORM_PREFIX_RE = /^(?:peron|platform|per\.?|bahnsteig|платформа)\s+/i;
const RAIL_TRACK_PREFIX_RE = /^(?:tor|track|gleis|колія)\s+/i;
const RAIL_COMBINED_RE =
  /^(?:(?:peron|platform|per\.?|bahnsteig|платформа)\s+)?([^\s,]+)\s*[,;]?\s*(?:tor|track|gleis|колія)\s+([^\s,]+)$/i;

export interface ParsedRailPlatform {
  platform?: string;
  track?: string;
}

/**
 * Rozbija oznaczenia peronu i toru kolejowego na czyste symbole tablicy dworcowej
 * (np. "Peron 2", "tor 11" -> { platform: "2", track: "11" }).
 */
export function parseRailPlatformTrack(
  platformCode?: string | null,
  trackCode?: string | null,
): ParsedRailPlatform | null {
  const rawPlatform = String(platformCode ?? '').trim();
  const rawTrack = String(trackCode ?? '').trim();

  let platform = rawPlatform;
  let track = rawTrack;

  if (platform) {
    const combined = platform.match(RAIL_COMBINED_RE);
    if (combined) {
      platform = combined[1].trim();
      if (!track) track = combined[2].trim();
    } else {
      platform = platform.replace(RAIL_PLATFORM_PREFIX_RE, '').trim();
    }
  }

  if (track) {
    track = track.replace(RAIL_TRACK_PREFIX_RE, '').trim();
  }

  if (!platform && !track) return null;
  return {
    ...(platform ? { platform } : {}),
    ...(track ? { track } : {}),
  };
}

/**
 * Etykieta odjazdu: peron / tor / słupek / stanowisko w języku użytkownika.
 */
export function formatPlatformLabel(
  t: Strings,
  code?: string | null,
  mode?: Leg['mode'],
  stopName?: string | null,
  trackCode?: string | null,
): string | null {
  let trimmed = String(code ?? '').trim();
  const trimmedTrack = String(trackCode ?? '').trim();
  if (!trimmed && stopName) {
    const m = stopName.trim().match(/\s(\d{2})$/);
    if (m) {
      trimmed = m[1];
    }
  }
  if (!trimmed && !trimmedTrack) return null;

  if (/^(peron|słupek|słup|stanowisko)\b/i.test(trimmed)) {
    if (trimmedTrack && !trimmed.toLowerCase().includes('tor')) {
      return `${trimmed}, ${t.leg.platformTrack(trimmedTrack)}`;
    }
    return trimmed;
  }

  // Węzły GZM: np. 2469011-00103 -> Stanowisko 3
  const gzmMatch = trimmed.match(/-(\d{3})(\d{2})([a-z]?)$/i);
  if (gzmMatch) {
    return t.leg.platformBay(`${parseInt(gzmMatch[2], 10)}`);
  }

  // Zespoły / Kraków: np. 103-05 -> Słupek 05 (lub Peron 1/2 dla tramwaju)
  const krkMatch = trimmed.match(/^\d{1,4}-(\d{2})$/);
  if (krkMatch) {
    const poleNum = krkMatch[1];
    const n = parseInt(poleNum, 10);
    if (mode === 'tram' && (n === 1 || n === 2)) {
      return t.leg.platformPeron(poleNum);
    }
    return t.leg.platformPole(poleNum);
  }

  // Pociąg / metro
  if (mode === 'train' || mode === 'subway') {
    if (trimmed && trimmedTrack) {
      return t.leg.platformPeronTrack(trimmed, trimmedTrack);
    }
    if (trimmed) {
      return t.leg.platformPeron(trimmed);
    }
    return t.leg.platformTrack(trimmedTrack);
  }

  if (!trimmed && trimmedTrack) {
    return t.leg.platformTrack(trimmedTrack);
  }

  // 1-2 cyfry (np. Warszawa '01', Poznań '71', '42')
  if (/^\d{1,2}$/.test(trimmed)) {
    const n = parseInt(trimmed, 10);
    if (
      mode === 'tram' &&
      n >= 41 &&
      n <= 49 &&
      stopName &&
      POZNAN_PST_STATIONS_RE.test(stopName.trim())
    ) {
      return t.leg.platformPst(trimmed);
    }
    if (trimmed.startsWith('0') || n >= 10) {
      return t.leg.platformPole(trimmed);
    }
    return t.leg.platformPeron(trimmed);
  }

  // 5-cyfrowy kod słupka (np. Wrocław 20820)
  if (/^\d{5}$/.test(trimmed)) {
    return t.leg.platformPole(trimmed);
  }

  return t.leg.platformPeron(trimmed);
}

/** Etykieta wejścia lub wyjścia ze stacji metra (z oznaczeniem windy). */
export function formatMetroEntranceLabel(
  t: Strings,
  kind: 'entrance' | 'exit',
  entrance: MetroEntranceRef,
): string {
  const base =
    kind === 'entrance'
      ? t.leg.metroEntrance(entrance.num)
      : t.leg.metroExit(entrance.num);
  if (entrance.wheelchair && !/winda|lift|aufzug|ліфт/i.test(entrance.num)) {
    return `${base} (${t.leg.metroElevatorTag})`;
  }
  return base;
}
