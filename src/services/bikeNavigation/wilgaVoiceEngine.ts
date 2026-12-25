/**
 * Orkiestrator lokalnego silnika głosowego Wilga (`lion-ai/wilga`, język polski, głos Marta).
 *
 * Zapewnia zerowe opóźnienie podczas jazdy rowerem dzięki:
 * 1. Jednorazowemu pobraniu wyłącznie polskiego modelu ONNX (24 MB) oraz front-endu WASM (4.1 MB),
 * 2. Delegacji inferencji do natywnego modułu `WilgaTts` (Android: NNAPI Tensor FP16 / XNNPACK NEON;
 *    iOS: CoreML Apple Neural Engine / Accelerate + JavaScriptCore WASM),
 * 3. Pre-generowaniu z wyprzedzeniem (Phrase Bank + kolejka 4 do 5 nadchodzących manewrów w tle).
 */

import * as FileSystem from 'expo-file-system/legacy';
import { STATIC_BIKE_PHRASE_BANK } from './tracker';
import type { BikeVoiceQueueItem } from './types';

const WILGA_PL_MODEL_URL =
  'https://huggingface.co/lion-ai/wilga/resolve/21dc156d4550354d88b2d47da02da6f18b86a87c/pl/model.onnx';
const WILGA_PL_WASM_URL =
  'https://huggingface.co/lion-ai/wilga/resolve/21dc156d4550354d88b2d47da02da6f18b86a87c/web/wilga_pl.wasm';

const MIN_MODEL_BYTES = 20_000_000;
const MIN_WASM_BYTES = 2_000_000;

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
let initInFlight: Promise<boolean> | null = null;
let phraseBankWarmed = false;

const listeners = new Set<(state: WilgaEngineState) => void>();
const queuedPrefetch = new Set<string>();
const pendingPrefetch: BikeVoiceQueueItem[] = [];
let prefetchRunning = false;
let speechGeneration = 0;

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

function wilgaPaths(): { dir: string; model: string; wasm: string } {
  const dir = wilgaDirUri();
  return {
    dir,
    model: `${dir}model.onnx`,
    wasm: `${dir}wilga_pl.wasm`,
  };
}

async function fileValid(uri: string, minBytes: number): Promise<boolean> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    return info.exists && typeof info.size === 'number' && info.size >= minBytes;
  } catch {
    return false;
  }
}

async function downloadAsset(
  url: string,
  destUri: string,
  minBytes: number,
  onProgress: (frac: number) => void,
): Promise<boolean> {
  if (await fileValid(destUri, minBytes)) {
    onProgress(1);
    return true;
  }
  const dl = FileSystem.createDownloadResumable(url, destUri, undefined, (p) => {
    if (p.totalBytesExpectedToWrite > 0) {
      onProgress(Math.min(1, p.totalBytesWritten / p.totalBytesExpectedToWrite));
    }
  });
  const res = await dl.downloadAsync();
  if (!res || res.status < 200 || res.status >= 300) {
    return false;
  }
  return fileValid(destUri, minBytes);
}

/**
 * Zapewnia pobranie lokalnego modelu Wilga (`pl`, głos Marta) i inicjalizację
 * natywnego akceleratora (Tensor NNAPI / XNNPACK / CoreML ANE).
 */
export async function ensureWilgaReady(): Promise<boolean> {
  if (!nativeMod) {
    emit({ phase: 'unavailable', provider: 'unavailable' });
    return false;
  }
  if (currentState.phase === 'ready') return true;
  if (initInFlight) return initInFlight;

  initInFlight = (async () => {
    try {
      const paths = wilgaPaths();
      await FileSystem.makeDirectoryAsync(paths.dir, { intermediates: true });

      const hasModel = await fileValid(paths.model, MIN_MODEL_BYTES);
      const hasWasm = await fileValid(paths.wasm, MIN_WASM_BYTES);

      if (!hasModel || !hasWasm) {
        emit({ phase: 'downloading', progress: 0.02, error: undefined });
        const wasmOk = await downloadAsset(WILGA_PL_WASM_URL, paths.wasm, MIN_WASM_BYTES, (f) => {
          emit({ phase: 'downloading', progress: 0.02 + f * 0.14 });
        });
        if (!wasmOk) {
          emit({ phase: 'error', error: 'Nie udało się pobrać polskiego front-endu Wilga.' });
          return false;
        }
        const modelOk = await downloadAsset(WILGA_PL_MODEL_URL, paths.model, MIN_MODEL_BYTES, (f) => {
          emit({ phase: 'downloading', progress: 0.16 + f * 0.74 });
        });
        if (!modelOk) {
          emit({ phase: 'error', error: 'Nie udało się pobrać modelu głosu Marta.' });
          return false;
        }
      }

      emit({ phase: 'warming', progress: 0.92, error: undefined });
      const initRes = await nativeMod.initialize(paths.model, paths.wasm);
      if (!initRes.ready) {
        emit({
          phase: 'error',
          provider: initRes.provider,
          error: initRes.error ?? 'Błąd inicjalizacji modelu Wilga.',
        });
        return false;
      }

      const st = nativeMod.getStatus();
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
      emit({
        phase: 'error',
        error: err instanceof Error ? err.message : String(err),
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
  interrupt = true,
  speed = 1.05,
): Promise<NativeWilgaSynthResult | null> {
  if (!nativeMod || !item.text) return null;
  const generation = speechGeneration;
  if (currentState.phase !== 'ready') {
    const ok = await ensureWilgaReady();
    if (!ok) return null;
  }
  if (generation !== speechGeneration) return null;
  const res = await nativeMod.speak(audioKey(item.text, speed), item.text, speed, interrupt).catch(() => null);
  if (!res || generation !== speechGeneration) return null;
  const st = nativeMod.getStatus();
  emit({ cachedItems: st.cachedItems, avgSynthMs: st.avgSynthMs, provider: res.provider });
  return res;
}

export function stopWilgaSpeech(): void {
  speechGeneration++;
  pendingPrefetch.length = 0;
  queuedPrefetch.clear();
  nativeMod?.stop();
}
