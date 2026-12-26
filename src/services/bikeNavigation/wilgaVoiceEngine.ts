import * as FileSystem from 'expo-file-system/legacy';
import { STATIC_BIKE_PHRASE_BANK } from './tracker';
import type { BikeVoiceQueueItem } from './types';

const WILGA_ASSET_URL = 'https://data.kilometr.app/voices/wilga-pl/0.3.0/';

const WILGA_ASSETS = {
  frontend: {
    file: 'wilga_pl.wasm',
    size: 4_290_410,
    sha256: '101fb9ab5bb42ac4dbfce16becba28d214108bce22a2f3eb81fa657abf30dfd7',
  },
  model: {
    file: 'model.onnx',
    size: 24_195_735,
    sha256: '8302b4e8cef3c98b63e65d339495c73caf459a03b5291ba168db78106773f601',
  },
};

const totalBytes = WILGA_ASSETS.frontend.size + WILGA_ASSETS.model.size;

interface NativeWilgaInitResult {
  ready: boolean;
  provider: string;
  warmupMs: number;
  error?: string;
}

export interface NativeWilgaSynthResult {
  cached: boolean;
  synthMs: number;
  audioMs: number;
  provider: string;
}

interface NativeWilgaStatus {
  ready: boolean;
  provider: string;
  cachedItems: number;
  avgSynthMs: number;
}

export interface NativeWilgaModule {
  getStatus(): NativeWilgaStatus;
  sha256(path: string): Promise<string>;
  initialize(modelPath: string, frontendWasmPath: string): Promise<NativeWilgaInitResult>;
  prewarm(key: string, text: string, speed: number): Promise<NativeWilgaSynthResult>;
  speak(key: string, text: string, speed: number, interrupt: boolean): Promise<NativeWilgaSynthResult>;
  isCached(key: string): boolean;
  stop(): void;
  clearCache(): void;
}

type WilgaEnginePhase = 'idle' | 'downloading' | 'warming' | 'ready' | 'error' | 'unavailable';

export interface WilgaEngineState {
  phase: WilgaEnginePhase;
  progress: number;
  provider: string;
  cachedItems: number;
  avgSynthMs: number;
  error?: string;
}

let nativeMod: NativeWilgaModule | null = null;
let currentState: WilgaEngineState = {
  phase: 'idle',
  progress: 0,
  provider: 'uninitialized',
  cachedItems: 0,
  avgSynthMs: 0,
};
let downloadInFlight: Promise<{ model: string; frontend: string } | null> | null = null;
let initInFlight: Promise<boolean> | null = null;
let phraseBankWarmed = false;

const listeners = new Set<(state: WilgaEngineState) => void>();
const queuedPrefetch = new Set<string>();
const pendingPrefetch: BikeVoiceQueueItem[] = [];
let prefetchRunning = false;
let speechGeneration = 0;
let lastSpokenText = '';
let lastSpokenAtMs = 0;
let speakChain: Promise<unknown> = Promise.resolve();

function audioKey(text: string, speed = 1.05): string {
  return JSON.stringify([text, speed]);
}

function emit(patch: Partial<WilgaEngineState>): void {
  currentState = { ...currentState, ...patch };
  for (const fn of listeners) fn(currentState);
}

/** @public Rejestruje natywny moduł Nitro `WilgaTts` przy starcie aplikacji. */
export function installNativeWilgaTts(mod: NativeWilgaModule): void {
  nativeMod = mod;
}

export function getWilgaState(): WilgaEngineState {
  return currentState;
}

export function subscribeWilgaState(listener: (state: WilgaEngineState) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function wilgaDirUri(): string {
  const base = FileSystem.documentDirectory ?? '';
  return `${base.endsWith('/') ? base : `${base}/`}wilga-pl-v030/`;
}

async function hasExpectedSize(uri: string, size: number): Promise<boolean> {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && !info.isDirectory && info.size === size;
}

export async function hasDownloadedWilga(): Promise<boolean> {
  const dir = wilgaDirUri();
  const lengths = await Promise.all(Object.values(WILGA_ASSETS).map(
    (asset) => hasExpectedSize(dir + asset.file, asset.size).catch(() => false),
  ));
  return lengths.every(Boolean);
}

async function ensureAsset(
  native: NativeWilgaModule,
  dir: string,
  asset: (typeof WILGA_ASSETS)[keyof typeof WILGA_ASSETS],
  previousBytes: number,
): Promise<string> {
  const dest = dir + asset.file;
  if (await hasExpectedSize(dest, asset.size) && await native.sha256(dest) === asset.sha256) {
    return dest;
  }

  const temporary = dest + '.pending';
  emit({ phase: 'downloading', progress: previousBytes / totalBytes, error: undefined });
  try {
    const dl = FileSystem.createDownloadResumable(WILGA_ASSET_URL + asset.file, temporary, undefined, (event) => {
      const completed = previousBytes + Math.min(event.totalBytesWritten, asset.size);
      emit({ progress: completed / totalBytes });
    });
    const res = await dl.downloadAsync();
    if (res?.status !== 200 || !await hasExpectedSize(temporary, asset.size)) {
      throw new Error(`Wilga: ${asset.file}, HTTP ${res?.status ?? '?'} lub nieprawidłowy rozmiar.`);
    }
    if (await native.sha256(temporary) !== asset.sha256) {
      throw new Error(`Wilga: niezgodna suma SHA-256 pliku ${asset.file}.`);
    }
    await FileSystem.moveAsync({ from: temporary, to: dest });
    return dest;
  } finally {
    await FileSystem.deleteAsync(temporary, { idempotent: true }).catch(() => undefined);
  }
}

/**
 * Pobiera w tle i weryfikuje SHA-256 obu plików Wilgi (`pl`, głos Marta) bez uruchamiania
 * sesji ONNX Runtime. Współdzieli trwające pobieranie z `ensureWilgaReady()`.
 */
export async function ensureWilgaDownloaded(): Promise<{ model: string; frontend: string } | null> {
  const native = nativeMod;
  if (!native) return null;
  if (downloadInFlight) return downloadInFlight;

  downloadInFlight = (async () => {
    try {
      const dir = wilgaDirUri();
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
      const frontend = await ensureAsset(native, dir, WILGA_ASSETS.frontend, 0);
      const model = await ensureAsset(native, dir, WILGA_ASSETS.model, WILGA_ASSETS.frontend.size);
      if (currentState.phase === 'downloading') {
        emit({ phase: 'idle', progress: 1, error: undefined });
      }
      return { model, frontend };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[Wilga] Błąd pobierania pakietu głosu:', msg);
      emit({ phase: 'error', error: msg });
      return null;
    } finally {
      downloadInFlight = null;
    }
  })();

  return downloadInFlight;
}

/**
 * Zapewnia pobranie lokalnego modelu Wilga (`pl`, głos Marta) i inicjalizację
 * natywnego akceleratora (XNNPACK NEON / CoreML ANE).
 */
export async function ensureWilgaReady(): Promise<boolean> {
  const native = nativeMod;
  if (!native) {
    emit({ phase: 'unavailable', provider: 'unavailable' });
    return false;
  }
  if (currentState.phase === 'ready') return true;
  if (initInFlight) return initInFlight;

  initInFlight = (async () => {
    try {
      const assets = await ensureWilgaDownloaded();
      if (!assets) return false;

      emit({ phase: 'warming', progress: 1, error: undefined });
      const initRes = await native.initialize(assets.model, assets.frontend);
      if (!initRes.ready) {
        const msg = initRes.error ?? 'Błąd inicjalizacji modelu Wilga.';
        console.warn('[Wilga] Inicjalizacja nie powiodła się:', initRes.provider, msg);
        emit({
          phase: 'error',
          provider: initRes.provider,
          error: msg,
        });
        return false;
      }

      const st = native.getStatus();
      emit({
        phase: 'ready',
        progress: 1,
        provider: initRes.provider,
        cachedItems: st.cachedItems,
        avgSynthMs: st.avgSynthMs,
        error: undefined,
      });

      if (!phraseBankWarmed) {
        phraseBankWarmed = true;
        enqueueWilgaPrefetch(
          STATIC_BIKE_PHRASE_BANK.map((item, idx) => ({
            key: item.key,
            text: item.text,
            stage: 'now',
            stepIndex: -1,
            priority: 100 + idx,
          })),
        );
      }

      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[Wilga] Błąd przygotowania głosu:', msg);
      emit({
        phase: 'error',
        error: msg,
      });
      return false;
    } finally {
      initInFlight = null;
    }
  })();

  return initInFlight;
}

async function pumpPrefetchQueue(): Promise<void> {
  if (prefetchRunning || !nativeMod || currentState.phase !== 'ready') return;
  prefetchRunning = true;
  try {
    while (pendingPrefetch.length > 0 && nativeMod && currentState.phase === 'ready') {
      pendingPrefetch.sort((a, b) => a.priority - b.priority);
      const next = pendingPrefetch.shift();
      if (!next) break;
      queuedPrefetch.delete(next.key);
      const key = audioKey(next.text);
      if (nativeMod.isCached(key)) continue;
      await nativeMod.prewarm(key, next.text, 1.05).catch(() => undefined);
      const st = nativeMod.getStatus();
      emit({ cachedItems: st.cachedItems, avgSynthMs: st.avgSynthMs });
    }
  } finally {
    prefetchRunning = false;
  }
}

/**
 * Dodaje nadchodzące wskazówki do kolejki pre-generowania w tle,
 * dzięki czemu audio jest gotowe w pamięci zanim rowerzysta dojedzie do skrzyżowania.
 */
export function enqueueWilgaPrefetch(items: readonly BikeVoiceQueueItem[]): void {
  if (!nativeMod) return;
  for (const item of items) {
    if (!item.text || queuedPrefetch.has(item.key)) continue;
    if (nativeMod.isCached(audioKey(item.text))) continue;
    queuedPrefetch.add(item.key);
    pendingPrefetch.push(item);
  }
  if (currentState.phase === 'ready') {
    void pumpPrefetchQueue();
  }
}

/** Wypowiada wskazówkę głosem Marta (z pamięci w < 5 ms jeśli pre-generowana). */
export async function speakWilgaCue(
  item: Pick<BikeVoiceQueueItem, 'key' | 'text'>,
  interrupt = false,
  speed = 1.05,
): Promise<NativeWilgaSynthResult | null> {
  if (!nativeMod || !item.text) return null;
  const now = Date.now();
  if (!interrupt && item.text === lastSpokenText && now - lastSpokenAtMs < 3500) {
    return null;
  }
  const generation = interrupt ? ++speechGeneration : speechGeneration;
  lastSpokenText = item.text;
  lastSpokenAtMs = now;

  const run = async (): Promise<NativeWilgaSynthResult | null> => {
    if (!nativeMod || generation !== speechGeneration) return null;
    if (currentState.phase !== 'ready') {
      const ok = await ensureWilgaReady();
      if (!ok || generation !== speechGeneration) return null;
    }
    const res = await nativeMod.speak(audioKey(item.text, speed), item.text, speed, interrupt).catch(() => null);
    if (!res || generation !== speechGeneration) return null;
    const st = nativeMod.getStatus();
    emit({ cachedItems: st.cachedItems, avgSynthMs: st.avgSynthMs, provider: res.provider });
    return res;
  };

  if (interrupt) {
    const promise = run();
    speakChain = promise.catch(() => undefined);
    return promise;
  }

  const queued = speakChain.then(run, run);
  speakChain = queued.catch(() => undefined);
  return queued;
}

export function stopWilgaSpeech(): void {
  speechGeneration++;
  lastSpokenText = '';
  lastSpokenAtMs = 0;
  pendingPrefetch.length = 0;
  queuedPrefetch.clear();
  nativeMod?.stop();
}
