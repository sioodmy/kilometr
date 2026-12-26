/**
 * Monitor zmian opóźnienia docelowego pojazdu komunikacji miejskiej podczas
 * nawigacji pieszej lub rowerowej na przesiadkę.
 *
 * Wypowiada ludzkie komunikaty głosowe bez spamu: stosuje próg istotnej zmiany
 * (>= 2 min), okno wyciszenia (cooldown) i histerezę przy drobnych wahaniach RT.
 */

import type { LegMode } from '../../types/models';

export interface DelayMonitorConfig {
  line: string;
  mode?: LegMode;
  /** Planowany czas odjazdu w ms (Unix epoch), opcjonalnie do oceny zapasu czasu. */
  plannedDepartureMs?: number;
  /** Początkowe znane opóźnienie przy starcie nawigacji (minuty). */
  initialDelayMin?: number;
}

export interface DelayVoiceAlert {
  key: string;
  text: string;
  delayMin: number;
  /** Czy komunikat wymaga pilnego przyspieszenia. */
  urgent: boolean;
}

const MIN_INITIAL_DELAY_MIN = 3;
const MIN_DELTA_MIN = 2;
const STANDARD_COOLDOWN_MS = 95_000;
const URGENT_COOLDOWN_MS = 45_000;
const CONFIRM_WINDOW_MS = 12_000;

function vehicleNoun(mode?: LegMode): { nom: string; possessive: string } {
  switch (mode) {
    case 'tram':
      return { nom: 'tramwaj', possessive: 'Twój tramwaj' };
    case 'train':
      return { nom: 'pociąg', possessive: 'Twój pociąg' };
    case 'subway':
      return { nom: 'metro', possessive: 'Twoje metro' };
    case 'bus':
      return { nom: 'autobus', possessive: 'Twój autobus' };
    default:
      return { nom: 'linia', possessive: 'Twoja linia' };
  }
}

function formatMinutesAcc(min: number): string {
  const n = Math.max(1, Math.round(min));
  if (n === 1) return 'jedną minutę';
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${n} minuty`;
  }
  return `${n} minut`;
}

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export class TransitDelayVoiceMonitor {
  private readonly line: string;
  private readonly mode?: LegMode;
  private readonly plannedDepartureMs?: number;

  private lastAnnouncedDelayMin: number | null = null;
  private lastAnnouncedAtMs = 0;
  private pendingDelayMin: number | null = null;
  private pendingSinceMs = 0;
  private seededFromInitial = false;

  constructor(config: DelayMonitorConfig) {
    this.line = config.line.trim();
    this.mode = config.mode;
    this.plannedDepartureMs = config.plannedDepartureMs;
    if (config.initialDelayMin != null && Number.isFinite(config.initialDelayMin)) {
      const clamped = Math.max(0, Math.round(config.initialDelayMin));
      if (clamped >= MIN_INITIAL_DELAY_MIN) {
        this.lastAnnouncedDelayMin = clamped;
        this.seededFromInitial = true;
      } else {
        this.lastAnnouncedDelayMin = 0;
      }
    }
  }

  /**
   * Przetwarza bieżące opóźnienie kursu (w minutach) i zwraca komunikat głosowy
   * tylko wtedy, gdy zmiana jest istotna i nie przekracza limitu częstotliwości.
   */
  update(params: {
    delayMin: number | null | undefined;
    remainingTravelSec: number;
    nowMs: number;
    hasInitialCueSpoken: boolean;
  }): DelayVoiceAlert | null {
    if (!this.line || !params.hasInitialCueSpoken) return null;
    if (params.delayMin == null || !Number.isFinite(params.delayMin)) return null;

    const delay = Math.max(0, Math.round(params.delayMin));
    const now = params.nowMs;

    // Pierwsza obserwacja bez wcześniejszego komunikatu.
    if (this.lastAnnouncedDelayMin === null) {
      if (delay < MIN_INITIAL_DELAY_MIN) {
        this.lastAnnouncedDelayMin = 0;
        return null;
      }
      if (!this.isStableSample(delay, now)) return null;
      return this.emit(delay, 0, params.remainingTravelSec, now, true);
    }

    // Jeśli przy starcie wiedzieliśmy już o opóźnieniu, ogłoś je raz krótko po starcie
    // nawigacji, jeśli dalej się utrzymuje.
    if (this.seededFromInitial && this.lastAnnouncedAtMs === 0) {
      this.seededFromInitial = false;
      if (delay >= MIN_INITIAL_DELAY_MIN) {
        return this.emit(delay, 0, params.remainingTravelSec, now, true);
      }
      this.lastAnnouncedDelayMin = delay;
      return null;
    }

    const prev = this.lastAnnouncedDelayMin;
    const delta = delay - prev;
    const returnedOnTime = prev >= MIN_INITIAL_DELAY_MIN && delay <= 0;

    if (!returnedOnTime && Math.abs(delta) < MIN_DELTA_MIN) {
      this.pendingDelayMin = null;
      return null;
    }

    // Ocena pilności: nagły skok albo przyspieszenie kursu, gdy pasażer ma mały zapas.
    const slackMin = this.computeSlackMin(delay, params.remainingTravelSec, now);
    const becomingTight = delta < 0 && slackMin != null && slackMin <= 2;
    const bigShift = Math.abs(delta) >= 4;
    const requiredCooldown = becomingTight || bigShift ? URGENT_COOLDOWN_MS : STANDARD_COOLDOWN_MS;

    if (this.lastAnnouncedAtMs > 0 && now - this.lastAnnouncedAtMs < requiredCooldown) {
      return null;
    }

    if (!this.isStableSample(delay, now)) return null;

    return this.emit(delay, prev, params.remainingTravelSec, now, false);
  }

  private isStableSample(delay: number, nowMs: number): boolean {
    if (this.pendingDelayMin !== delay) {
      this.pendingDelayMin = delay;
      this.pendingSinceMs = nowMs;
      return false;
    }
    return nowMs - this.pendingSinceMs >= CONFIRM_WINDOW_MS;
  }

  private computeSlackMin(delayMin: number, remainingTravelSec: number, nowMs: number): number | null {
    if (this.plannedDepartureMs == null) return null;
    const expectedDepartureMs = this.plannedDepartureMs + delayMin * 60_000;
    const expectedArrivalMs = nowMs + Math.max(0, remainingTravelSec) * 1000;
    return Math.floor((expectedDepartureMs - expectedArrivalMs) / 60_000);
  }

  private emit(
    delay: number,
    prev: number,
    remainingTravelSec: number,
    nowMs: number,
    isInitial: boolean,
  ): DelayVoiceAlert {
    this.lastAnnouncedDelayMin = delay;
    this.lastAnnouncedAtMs = nowMs;
    this.pendingDelayMin = null;

    const { nom, possessive } = vehicleNoun(this.mode);
    const lineRef = `${nom} ${this.line}`;
    const possRef = `${possessive} ${this.line}`;
    const slackMin = this.computeSlackMin(delay, remainingTravelSec, nowMs);
    const minTxt = formatMinutesAcc(delay);

    let text: string;
    let urgent = false;

    if (delay <= 0 && prev >= MIN_INITIAL_DELAY_MIN) {
      if (slackMin != null && slackMin <= 2) {
        urgent = true;
        text = `Uwaga, ${lineRef} nadrobił opóźnienie i jedzie o czasie. Warto trochę przyspieszyć.`;
      } else {
        text = `Dobra wiadomość, ${lineRef} jedzie już punktualnie.`;
      }
    } else if (isInitial || prev === 0) {
      if (slackMin != null && slackMin >= 3) {
        text = `${possRef} ma teraz ${minTxt} opóźnienia, masz spokojny zapas czasu.`;
      } else {
        text = `${possRef} ma teraz ${minTxt} opóźnienia.`;
      }
    } else if (delay > prev) {
      if (slackMin != null && slackMin >= 2) {
        text = `${possRef} ma już ${minTxt} opóźnienia, nie musisz się spieszyć.`;
      } else {
        text = `${capitalize(lineRef)} łapie większe opóźnienie, teraz ${minTxt}.`;
      }
    } else {
      // Opóźnienie zmalało, ale kurs nadal jest opóźniony.
      if (slackMin != null && slackMin <= 2) {
        urgent = true;
        text = `Uwaga, ${lineRef} nadrabia opóźnienie, teraz spóźnia się tylko ${minTxt}. Lepiej przyspieszyć.`;
      } else {
        text = `${capitalize(lineRef)} trochę podgonił, ma teraz ${minTxt} opóźnienia.`;
      }
    }

    return {
      key: `delay:${this.line}:${delay}:${Math.floor(nowMs / 30_000)}`,
      text,
      delayMin: delay,
      urgent,
    };
  }
}
