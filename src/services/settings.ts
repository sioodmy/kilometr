import { useCallback, useEffect, useState } from 'react';
import { kvGet, kvSet } from './storage';
import type { AllowedTransferModes, TransitVehicleMode } from './routing/types';
import { tr } from '../i18n/locale';

/** Wariant tempa chodzenia wybierany w ustawieniach. */
export type WalkPaceProfile = 'slow' | 'normal' | 'fast';

/**
 * Tempo (m/s) dla każdego profilu: spokojny spacer ok. 3,6 km/h, typowy chód
 * miejski ok. 4,8 km/h, szybki marsz ok. 6,0 km/h. To jedyne źródło tempa dla
 * planera, kart i powiadomień.
 */
export const WALK_PACE_DEFAULTS_MPS: Record<WalkPaceProfile, number> = {
  slow: 1.0,
  normal: 1.34,
  fast: 1.67,
};

export function profileWalkSpeedMps(pace: WalkPaceProfile): number {
  return WALK_PACE_DEFAULTS_MPS[pace] ?? WALK_PACE_DEFAULTS_MPS.normal;
}

export interface RoutingSettings {
  wheelchairMode?: boolean;
  /** 0–3, default 2 */
  maxTransfers: number;
  /** sekundy, default 120 */
  minTransferSec: number;
  /** metry, default 800 */
  maxWalkM: number;
  /** metry (dystans po drodze), default 5000. Górny limit odcinka rowerem miejskim. */
  maxBikeM: number;
  /** Profil tempa chodzenia. Planer i czasy dojścia liczy `profileWalkSpeedMps`. */
  walkPace: WalkPaceProfile;
  /** metry, default 300. Promień kotwiczenia lokalizacji/przystanku. */
  anchorRadiusM: number;
  /** Czy RAPTOR uwzględnia pociągi KD w trybie 'all'. Default true. */
  trainsEnabled: boolean;
  /** Minimalny zapas na wsiadanie do pociągu po przesiadce. Default 300. */
  trainMinTransferSec: number;
  /**
   * Czy RAPTOR uwzglnia koleje linowe (Polinka) w trybie 'all'. Default true.
   * Działa jak trainsEnabled: kursy są w sklepie zawsze, wyłącznik odcina
   * wzorce na poziomie skanowania.
   */
  cableEnabled: boolean;
  /** Na które pojazdy wolno się przesiadać. Default wszystko true. */
  allowedModes: AllowedTransferModes;
}

export const TRANSIT_MODES: readonly TransitVehicleMode[] = [
  'tram',
  'bus',
  'trolleybus',
  'subway',
  'train',
  'cable',
];

const DEFAULT_ALLOWED_MODES: AllowedTransferModes = {
  tram: true,
  bus: true,
  trolleybus: true,
  subway: true,
  train: true,
  cable: true,
};

const DEFAULT_SETTINGS: RoutingSettings = {
  wheelchairMode: false,
  maxTransfers: 2,
  minTransferSec: 120,
  maxWalkM: 800,
  maxBikeM: 5000,
  walkPace: 'normal',
  anchorRadiusM: 300,
  trainsEnabled: true,
  trainMinTransferSec: 300,
  cableEnabled: true,
  allowedModes: { ...DEFAULT_ALLOWED_MODES },
};

export const SETTINGS_LIMITS = {
  maxTransfers: { min: 0, max: 3, step: 1 },
  minTransferSec: { min: 60, max: 600, step: 30 },
  maxWalkM: { min: 200, max: 1500, step: 100 },
  maxBikeM: { min: 1000, max: 12000, step: 1000 },
  anchorRadiusM: { min: 100, max: 800, step: 50 },
  trainMinTransferSec: { min: 120, max: 1200, step: 60 },
} as const;

export const ROUTING_SETTINGS_STORAGE_KEY = 'kilometr.routingSettings.v1';

function clampInt(value: unknown, def: number, min: number, max: number): number {
  const n = Number(value);
  return Math.max(min, Math.min(max, Math.round(Number.isFinite(n) ? n : def)));
}

const WALK_PACES: readonly WalkPaceProfile[] = ['slow', 'normal', 'fast'];

/** Stare tempo (m/s) na profil: migracja danych z wcześniejszych wersji. */
function paceFromLegacyMps(mps: number): WalkPaceProfile {
  if (mps <= 1.1) return 'slow';
  if (mps <= 1.5) return 'normal';
  return 'fast';
}

/** Wpis, który mógł przyjść ze starego zapisu albo kopii: ma jeszcze walkSpeedMps. */
type StoredSettings = Partial<RoutingSettings> & {
  walkSpeedMps?: number;
  allowedModes?: Partial<Record<TransitVehicleMode, unknown>>;
};

function clampAllowedModes(
  raw: StoredSettings['allowedModes'],
  trainsEnabled: boolean,
  cableEnabled: boolean,
): AllowedTransferModes {
  // Stare zapisy nie znają allowedModes: składamy je z przełączników
  // pociągów i Polinki, reszta domyślnie włączona.
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_ALLOWED_MODES, train: trainsEnabled, cable: cableEnabled };
  }
  const out = { ...DEFAULT_ALLOWED_MODES };
  for (const mode of TRANSIT_MODES) {
    if (typeof raw[mode] === 'boolean') out[mode] = raw[mode] as boolean;
  }
  // Przełączniki pociągów i Polinki to to samo co pille: wygrywa jawny
  // wpis w allowedModes, inaczej bierzemy wartość przełącznika.
  if (typeof raw.train !== 'boolean') out.train = trainsEnabled;
  if (typeof raw.cable !== 'boolean') out.cable = cableEnabled;
  // Zawsze coś musi jeździć, inaczej planer zwraca pustkę.
  if (!TRANSIT_MODES.some((m) => out[m])) return { ...DEFAULT_ALLOWED_MODES };
  return out;
}

function clampSettings(s: StoredSettings): RoutingSettings {
  // Profile nie było wcześniej, tylko tempo w m/s. Mapujemy je raz przy
  // wczytaniu, żeby użytkownik nie stracił ustawienia po aktualizacji.
  const walkPace: WalkPaceProfile = WALK_PACES.includes(s.walkPace as WalkPaceProfile)
    ? (s.walkPace as WalkPaceProfile)
    : s.walkSpeedMps != null
      ? paceFromLegacyMps(s.walkSpeedMps)
      : DEFAULT_SETTINGS.walkPace;
  const trainsEnabled =
    typeof s.trainsEnabled === 'boolean' ? s.trainsEnabled : DEFAULT_SETTINGS.trainsEnabled;
  const cableEnabled =
    typeof s.cableEnabled === 'boolean' ? s.cableEnabled : DEFAULT_SETTINGS.cableEnabled;
  const allowedModes = clampAllowedModes(s.allowedModes, trainsEnabled, cableEnabled);
  return {
    wheelchairMode: s.wheelchairMode === true,
    maxTransfers: clampInt(s.maxTransfers, DEFAULT_SETTINGS.maxTransfers, SETTINGS_LIMITS.maxTransfers.min, SETTINGS_LIMITS.maxTransfers.max),
    minTransferSec: clampInt(s.minTransferSec, DEFAULT_SETTINGS.minTransferSec, SETTINGS_LIMITS.minTransferSec.min, SETTINGS_LIMITS.minTransferSec.max),
    maxWalkM: clampInt(s.maxWalkM, DEFAULT_SETTINGS.maxWalkM, SETTINGS_LIMITS.maxWalkM.min, SETTINGS_LIMITS.maxWalkM.max),
    maxBikeM: clampInt(s.maxBikeM, DEFAULT_SETTINGS.maxBikeM, SETTINGS_LIMITS.maxBikeM.min, SETTINGS_LIMITS.maxBikeM.max),
    walkPace,
    anchorRadiusM: clampInt(s.anchorRadiusM, DEFAULT_SETTINGS.anchorRadiusM, SETTINGS_LIMITS.anchorRadiusM.min, SETTINGS_LIMITS.anchorRadiusM.max),
    trainsEnabled: allowedModes.train,
    trainMinTransferSec: clampInt(s.trainMinTransferSec, DEFAULT_SETTINGS.trainMinTransferSec, SETTINGS_LIMITS.trainMinTransferSec.min, SETTINGS_LIMITS.trainMinTransferSec.max),
    cableEnabled: allowedModes.cable,
    allowedModes,
  };
}

let cached: RoutingSettings = { ...DEFAULT_SETTINGS };
let loaded = false;
const listeners = new Set<(s: RoutingSettings) => void>();

function notify() {
  for (const l of listeners) l({ ...cached });
}

export async function loadSettings(): Promise<RoutingSettings> {
  if (loaded) return { ...cached };
  try {
    const raw = await kvGet(ROUTING_SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredSettings;
      cached = clampSettings(parsed);
    }
  } catch {
    // storage niedostępny - zostają defaulty
  }
  loaded = true;
  notify();
  return { ...cached };
}

export async function saveSettings(next: Partial<RoutingSettings>): Promise<RoutingSettings> {
  // Pille i stare przełączniki to jedno ustawienie: zmiana z jednej strony
  // przepisuje drugą, żeby silnik i kopia zapasowa widziały to samo.
  const merged: StoredSettings = { ...cached, ...next };
  if (next.allowedModes && next.trainsEnabled === undefined) {
    merged.trainsEnabled = next.allowedModes.train;
  }
  if (next.allowedModes && next.cableEnabled === undefined) {
    merged.cableEnabled = next.allowedModes.cable;
  }
  if (!next.allowedModes && (next.trainsEnabled !== undefined || next.cableEnabled !== undefined)) {
    const modes = { ...cached.allowedModes };
    if (next.trainsEnabled !== undefined) modes.train = next.trainsEnabled;
    if (next.cableEnabled !== undefined) modes.cable = next.cableEnabled;
    merged.allowedModes = modes;
  }
  cached = clampSettings(merged);
  notify();
  try {
    await kvSet(ROUTING_SETTINGS_STORAGE_KEY, JSON.stringify(cached));
  } catch {
    // ignoruj błąd zapisu
  }
  return { ...cached };
}

export function getSettingsSync(): RoutingSettings {
  return { ...cached };
}

/** Hook do ekranów: ładuje z kv-store i subskrybuje zmiany. */
export function useRoutingSettings() {
  const [settings, setSettings] = useState<RoutingSettings>({ ...cached });

  useEffect(() => {
    let mounted = true;
    listeners.add(setSettings);
    void loadSettings()
      .then((s) => {
        if (mounted) setSettings(s);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      listeners.delete(setSettings);
    };
  }, []);

  const update = useCallback((next: Partial<RoutingSettings>) => saveSettings(next), []);

  return { settings, update, reset: () => saveSettings({ ...DEFAULT_SETTINGS }) };
}

/**
 * Tempo chodzenia (m/s) z aktualnego profilu. Lekka subskrypcja dla kart
 * połączeń, osi czasu i kompasu, które przeliczają metry na minuty.
 */
export function useWalkSpeedMps(): number {
  const [mps, setMps] = useState(() => profileWalkSpeedMps(cached.walkPace));

  useEffect(() => {
    const onChange = (s: RoutingSettings) => setMps(profileWalkSpeedMps(s.walkPace));
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return mps;
}

/**
 * Minimalne bufory przesiadek z ustawień użytkownika. Lekka subskrypcja
 * dla kart połączeń oceniających ryzyko przesiadek bez zbędnych odczytów storage.
 */
export function useTransferThresholds(): { minTransferSec: number; trainMinTransferSec: number } {
  const [thresholds, setThresholds] = useState(() => ({
    minTransferSec: cached.minTransferSec,
    trainMinTransferSec: cached.trainMinTransferSec,
  }));

  useEffect(() => {
    const onChange = (s: RoutingSettings) =>
      setThresholds((prev) =>
        prev.minTransferSec === s.minTransferSec &&
        prev.trainMinTransferSec === s.trainMinTransferSec
          ? prev
          : { minTransferSec: s.minTransferSec, trainMinTransferSec: s.trainMinTransferSec },
      );
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return thresholds;
}

/** Metry przechodzone w minucie dla danego tempa (1,34 m/s to ok. 80 m/min). */
function walkMetersPerMinute(speedMps: number = WALK_PACE_DEFAULTS_MPS.normal): number {
  return Math.max(1, speedMps * 60);
}

/** Minuty piesza dla dystansu, zgodnie z tempem ustawionym przez użytkownika. */
export function walkMinutesFor(meters: number, speedMps?: number): number {
  return Math.max(1, Math.round(meters / walkMetersPerMinute(speedMps)));
}

export function formatTransferTime(sec: number): string {
  const min = Math.round(sec / 60);
  return `${min} min`;
}

export function formatWalkTime(min: number): string {
  const m = Math.max(1, Math.round(min));
  return tr().settings.walkTime(m);
}

export function formatWalkDistance(m: number, speedMps = WALK_PACE_DEFAULTS_MPS.normal): string {
  const dist = m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`;
  return `${dist} (~${walkMinutesFor(m, speedMps)} min)`;
}

/** Formatuje limit dystansu rowerowego z szacowanym czasem jazdy (~13,3 km/h). */
export function formatBikeDistance(m: number): string {
  const km = m / 1000;
  const dist = Number.isInteger(km) ? `${km} km` : `${km.toFixed(1)} km`;
  const min = Math.max(1, Math.round(m / (3.7 * 60)));
  return `${dist} (~${min} min)`;
}

/**
 * Czytelne formatowanie odległości w metrach lub kilometrach (np. < 10 m, 45 m, 250 m, 1.2 km).
 */
export function formatDistance(meters: number): string {
  if (meters == null || isNaN(meters) || meters < 0) return '';
  if (meters < 10) return tr().common.lessThan10m;
  if (meters < 100) return `${Math.round(meters / 5) * 5} m`;
  if (meters < 950) return `${Math.round(meters / 10) * 10} m`;
  if (meters < 9950) {
    const km = (meters / 1000).toFixed(1);
    return `${km} km`;
  }
  return `${Math.round(meters / 1000)} km`;
}

export function formatWalkSpeed(mps: number): string {
  const kmh = mps * 3.6;
  return tr().common.kmh(kmh.toFixed(1));
}
